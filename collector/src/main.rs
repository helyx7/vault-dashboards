//! Collects dashboard data and writes it as JSON into the folder set in config.toml.
//! fast-local.json: this device only, every run. slow-<host>.json: synced, written only when changed.
//! `--slow` refreshes the slow file now.
//! `--audio-volume <id> <pct>`, `--audio-mute <id>` (toggle), `--audio-default <id>`: act on one audio node.
mod ai;
mod antigravity;
mod audio;
mod config;
mod fast;
mod github;

use chrono::Local;
use serde_json::{Value, json};
use std::{
    error::Error,
    fs, io,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

pub type Res<T> = Result<T, Box<dyn Error>>;

/// Syncthing sends every change of the slow file to all devices, so it is recomputed at this pace.
const SLOW_EVERY: Duration = Duration::from_secs(15 * 60);

/// Runs a command with a time limit and returns its stdout. Errors never contain the environment.
pub fn run(cmd: &mut Command) -> Res<String> {
    let name = cmd.get_program().to_string_lossy().into_owned();
    let mut limited = Command::new("timeout");
    limited
        .arg("25")
        .arg(cmd.get_program())
        .args(cmd.get_args());
    limited.envs(cmd.get_envs().filter_map(|(k, v)| Some((k, v?))));
    let out = limited.output()?;
    if !out.status.success() {
        return Err(format!("{name} : échec ({})", out.status).into());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

pub fn section(name: &str, result: Res<Value>) -> Value {
    result.unwrap_or_else(|e| {
        eprintln!("{name}: {e}");
        json!({ "error": e.to_string() })
    })
}

/// The temp file lives outside the vault so Syncthing never sees it. One per process: a manual run can overlap a timer run.
/// If the vault is on another disk, a rename cannot cross: the temp file then goes beside the target.
fn write_atomic(path: &Path, state: &Path, value: &Value) -> io::Result<()> {
    let name = format!(".vault-dashboards-{}.tmp", std::process::id());
    let text = serde_json::to_string_pretty(value)? + "\n";
    let replace = |tmp: PathBuf| {
        fs::write(&tmp, &text)?;
        fs::rename(&tmp, path).inspect_err(|_| _ = fs::remove_file(&tmp))
    };
    match replace(state.join(&name)) {
        Err(e) if e.kind() == io::ErrorKind::CrossesDevices => replace(path.with_file_name(&name)),
        result => result,
    }
}

fn same_content(old: &Value, new: &Value) -> bool {
    let strip = |v: &Value| {
        let mut v = v.clone();
        if let Some(o) = v.as_object_mut() {
            o.remove("updated_at");
        }
        v
    };
    strip(old) == strip(new)
}

/// A failed section keeps its last good data, marked as stale, instead of erasing it.
fn keep_last_good(old: &Value, new: &mut Value) {
    for key in ["ai", "github"] {
        if new[key].get("error").is_some()
            && old[key].is_object()
            && old[key].get("error").is_none()
        {
            new[key] = old[key].clone();
            new[key]["stale"] = json!(true);
        }
    }
}

fn read_json(path: &Path) -> Res<Value> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}

fn is_recent(stamp: &Path) -> bool {
    let age = fs::metadata(stamp)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.elapsed().ok());
    age.is_some_and(|a| a < SLOW_EVERY)
}

fn main() -> Res<()> {
    let home = PathBuf::from(std::env::var("HOME")?);
    let config = config::load(&home)?;
    let data = &config.data_dir;
    let state = home.join(".local/state/vault-dashboards");
    fs::create_dir_all(data)?;
    fs::create_dir_all(&state)?;
    let fast_path = data.join("fast-local.json");
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(action) = audio::parse(&args)? {
        audio::apply(&action)?;
        // Only the audio part is read again: a full run can wait several seconds for the server.
        if let Ok(mut fast) = read_json(&fast_path)
            && fast["devices"].is_object()
        {
            fast["devices"]["audio"] = section("audio", fast::audio());
            write_atomic(&fast_path, &state, &fast)?;
            return Ok(());
        }
    }
    let host = fs::read_to_string("/proc/sys/kernel/hostname")?
        .trim()
        .to_lowercase();
    let now = || Local::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, false);

    let mut fast = fast::collect(&home, &state, &config.pve_ssh_host);
    fast["device"] = json!(host);
    fast["updated_at"] = json!(now());
    write_atomic(&fast_path, &state, &fast)?;

    let stamp = state.join("slow-stamp");
    let force = args.iter().any(|a| a == "--slow");
    if !force && is_recent(&stamp) {
        return Ok(());
    }
    let path = data.join(format!("slow-{host}.json"));
    let old = read_json(&path).unwrap_or_default();
    let mut slow = json!({
        "device": host,
        "ai": section("ai", ai::collect(&home, &config.extra_jsonl_sources)),
        "github": section("github", github::collect(&config.github_accounts)),
    });
    keep_last_good(&old, &mut slow);
    if !same_content(&old, &slow) {
        slow["updated_at"] = json!(now());
        write_atomic(&path, &state, &slow)?;
    }
    fs::write(stamp, "")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timestamp_alone_is_not_a_change() {
        let a = json!({"updated_at": "1", "ai": 1});
        assert!(same_content(&a, &json!({"updated_at": "2", "ai": 1})));
        assert!(!same_content(&a, &json!({"updated_at": "1", "ai": 2})));
    }

    #[test]
    fn failure_keeps_last_good_data() {
        let mut new = json!({"ai": {"error": "x"}, "github": {"error": "x"}});
        keep_last_good(
            &json!({"ai": {"sources": [1]}, "github": {"error": "y"}}),
            &mut new,
        );
        assert_eq!(new["ai"], json!({"sources": [1], "stale": true}));
        assert_eq!(new["github"], json!({"error": "x"}));
    }
}
