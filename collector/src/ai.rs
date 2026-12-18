//! AI usage per day and model, and per project. Only tokens found in the logs are counted; nothing is estimated here.
use crate::{Res, antigravity, config::JsonlSource};
use chrono::{DateTime, Local};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File},
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
};

#[derive(Default, Clone, Debug, PartialEq)]
pub struct Tokens {
    pub replies: u64,
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}

impl Tokens {
    pub fn add(&mut self, o: &Tokens) {
        self.replies += o.replies;
        self.input += o.input;
        self.output += o.output;
        self.cache_read += o.cache_read;
        self.cache_write += o.cache_write;
    }
}

/// (day, model) -> tokens
pub type Days = BTreeMap<(String, String), Tokens>;
/// project -> tokens
pub type Projects = BTreeMap<String, Tokens>;

const TOP_PROJECTS: usize = 10;

/// Folder name only. The home folder is named after the user, so it becomes "~"; temporary folders are grouped.
pub fn project_name(path: &str, home: &Path) -> String {
    let path = Path::new(path);
    if path == home {
        return "~".into();
    }
    if path.starts_with("/tmp") {
        return "tmp".into();
    }
    let name = path.file_name().map_or("?".into(), |n| n.to_string_lossy());
    // Claude Code names its own folders after a full path, with dashes: /home/user/app is "-home-user-app".
    let encoded_home = home.to_string_lossy().replace(['/', '.'], "-");
    match name
        .strip_prefix(&encoded_home)
        .map(|n| n.trim_start_matches('-'))
    {
        Some("") => "~".into(),
        Some(rest) => rest.into(),
        None => name.into_owned(),
    }
}

fn top_projects(projects: &Projects) -> Vec<Value> {
    let total = |t: &Tokens| t.input + t.output + t.cache_read + t.cache_write;
    let mut rows: Vec<_> = projects.iter().collect();
    rows.sort_by_key(|(_, t)| std::cmp::Reverse(total(t)));
    rows.iter()
        .take(TOP_PROJECTS)
        .map(|(name, t)| {
            json!({ "name": name, "total": total(t), "replies": t.replies, "input": t.input, "output": t.output,
                    "cache_read": t.cache_read, "cache_write": t.cache_write })
        })
        .collect()
}

pub fn day_of_secs(secs: i64) -> Option<String> {
    Some(
        DateTime::from_timestamp(secs, 0)?
            .with_timezone(&Local)
            .format("%Y-%m-%d")
            .to_string(),
    )
}

fn n(v: &Value) -> u64 {
    v.as_u64().unwrap_or(0)
}

pub fn jsonl(path: &Path) -> Res<impl Iterator<Item = Value>> {
    Ok(BufReader::new(File::open(path)?)
        .split(b'\n')
        .map_while(Result::ok)
        .filter_map(|l| serde_json::from_slice(&l).ok()))
}

fn jsonl_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = e.path();
        if e.file_type().is_ok_and(|t| t.is_dir()) {
            jsonl_files(&p, out);
        } else if p.extension().is_some_and(|x| x == "jsonl") {
            out.push(p);
        }
    }
}

/// One reply is logged on several lines, and again in resumed sessions: the key is message.id + requestId.
type Replies = HashMap<(String, String), Reply>;

struct Reply {
    day: String,
    model: String,
    project: String,
    tokens: Tokens,
}

/// `project` is the folder where the session started: a later `cd` does not change it.
fn claude_line(line: &[u8], home: &Path, project: &mut Option<String>, replies: &mut Replies) {
    let Ok(v) = serde_json::from_slice::<Value>(line) else {
        return;
    };
    if project.is_none() {
        *project = v["cwd"].as_str().map(|c| project_name(c, home));
    }
    let (m, u) = (&v["message"], &v["message"]["usage"]);
    let (Some(id), Some(model), Some(ts)) = (
        m["id"].as_str(),
        m["model"].as_str(),
        v["timestamp"].as_str(),
    ) else {
        return;
    };
    if v["type"] != "assistant" || model == "<synthetic>" || !u.is_object() {
        return;
    }
    let Ok(time) = DateTime::parse_from_rfc3339(ts) else {
        return;
    };
    let Some(day) = day_of_secs(time.timestamp()) else {
        return;
    };
    let t = Tokens {
        replies: 1,
        input: n(&u["input_tokens"]),
        output: n(&u["output_tokens"]),
        cache_read: n(&u["cache_read_input_tokens"]),
        cache_write: n(&u["cache_creation_input_tokens"]),
    };
    let key = (
        id.to_string(),
        v["requestId"].as_str().unwrap_or("").to_string(),
    );
    // Early lines of a streamed reply can hold a partial output count: keep the largest.
    match replies.get(&key) {
        Some(old) if old.tokens.output >= t.output => {}
        _ => {
            let project = project.clone().unwrap_or_else(|| "?".into());
            replies.insert(
                key,
                Reply {
                    day,
                    model: model.to_string(),
                    project,
                    tokens: t,
                },
            );
        }
    }
}

// shortcut: totals cover only the logs Claude Code still keeps, store history here if older days must survive its cleanup.
fn claude(dir: &Path, home: &Path) -> Res<(Days, Projects)> {
    let mut files = vec![];
    jsonl_files(dir, &mut files);
    if files.is_empty() {
        return Err("aucun journal Claude Code".into());
    }
    // Fixed order: a reply copied into a resumed session must land in the same project on every run.
    files.sort();
    let mut replies = Replies::new();
    for f in files {
        let Ok(file) = File::open(&f) else { continue };
        let mut project = None;
        for line in BufReader::new(file).split(b'\n').map_while(Result::ok) {
            // Cheap filter: most of the volume is tool output, not worth parsing.
            if line.windows(18).any(|w| w == b"\"type\":\"assistant\"") {
                claude_line(&line, home, &mut project, &mut replies);
            }
        }
    }
    let (mut days, mut projects) = (Days::new(), Projects::new());
    for r in replies.into_values() {
        days.entry((r.day, r.model)).or_default().add(&r.tokens);
        projects.entry(r.project).or_default().add(&r.tokens);
    }
    Ok((days, projects))
}

/// Qwen Code writes one record per run; inputTokens includes the cached ones.
fn qwen(records: impl Iterator<Item = Value>, home: &Path) -> (Days, Projects) {
    let (mut days, mut projects) = (Days::new(), Projects::new());
    for r in records {
        let Some(day) = r["timestamp"]
            .as_i64()
            .and_then(|ms| day_of_secs(ms / 1000))
        else {
            continue;
        };
        let project = project_name(r["project"].as_str().unwrap_or(""), home);
        for (model, m) in r["models"].as_object().into_iter().flatten() {
            let cached = n(&m["cachedTokens"]);
            let t = Tokens {
                replies: n(&m["requests"]),
                input: n(&m["inputTokens"]).saturating_sub(cached),
                output: n(&m["outputTokens"]),
                cache_read: cached,
                cache_write: 0,
            };
            days.entry((day.clone(), model.clone()))
                .or_default()
                .add(&t);
            projects.entry(project.clone()).or_default().add(&t);
        }
    }
    (days, projects)
}

/// Generic log: one {ts, model, prompt, completion} object per reply.
fn simple_jsonl(records: impl Iterator<Item = Value>) -> Days {
    let mut days = Days::new();
    for r in records {
        let (Some(ts), Some(model)) = (r["ts"].as_f64(), r["model"].as_str()) else {
            continue;
        };
        let Some(day) = day_of_secs(ts as i64) else {
            continue;
        };
        days.entry((day, model.to_string()))
            .or_default()
            .add(&Tokens {
                replies: 1,
                input: n(&r["prompt"]),
                output: n(&r["completion"]),
                ..Default::default()
            });
    }
    days
}

fn extra(dir: &Path) -> Res<(Days, Projects)> {
    let mut files = vec![];
    jsonl_files(dir, &mut files);
    if files.is_empty() {
        return Err("aucun journal".into());
    }
    let records = files.iter().filter_map(|f| jsonl(f).ok()).flatten();
    Ok((simple_jsonl(records), Projects::new()))
}

fn source(name: &str, usage: Res<(Days, Projects)>) -> Value {
    match usage {
        Err(e) => {
            eprintln!("{name}: {e}");
            json!({ "name": name, "error": "non disponible sur cet appareil" })
        }
        Ok((days, projects)) => {
            let rows: Vec<Value> = days
                .iter()
                .map(|((day, model), t)| {
                    json!({ "day": day, "model": model, "replies": t.replies, "input": t.input,
                            "output": t.output, "cache_read": t.cache_read, "cache_write": t.cache_write })
                })
                .collect();
            let mut out = json!({ "name": name, "rows": rows });
            if !projects.is_empty() {
                out["projects"] = json!(top_projects(&projects));
            }
            out
        }
    }
}

pub fn collect(home: &Path, extra_sources: &[JsonlSource]) -> Res<Value> {
    let (gemini, activity) = match antigravity::collect(&home.join(".gemini/antigravity-cli"), home)
    {
        Ok(a) => (a.tokens, a.activity),
        Err(e) => {
            let activity = json!({ "name": antigravity::NAME, "tokens": null, "error": "non disponible sur cet appareil" });
            (Err(e), activity)
        }
    };
    let claude = claude(&home.join(".claude/projects"), home);
    let qwen = jsonl(&home.join(".qwen/usage_record.jsonl")).map(|r| qwen(r, home));
    let mut sources = vec![source("Claude Code", claude), source("Qwen Code", qwen)];
    sources.extend(extra_sources.iter().map(|s| source(&s.name, extra(&s.dir))));
    sources.push(source(antigravity::NAME, gemini));
    Ok(json!({ "sources": sources, "activity": [activity] }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOME: &str = "/home/user";

    fn line(id: &str, req: &str, model: &str, out: u64) -> Vec<u8> {
        json!({"type":"assistant","timestamp":"2026-12-18T12:00:00Z","requestId":req,
               "message":{"id":id,"model":model,"usage":{"input_tokens":10,"output_tokens":out}}})
        .to_string()
        .into_bytes()
    }

    #[test]
    fn claude_counts_each_reply_once() {
        let mut r = Replies::new();
        for l in [
            line("a", "1", "opus", 3),
            line("a", "1", "opus", 50),
            line("a", "1", "opus", 50),
            line("b", "2", "opus", 7),
            line("c", "3", "<synthetic>", 9),
            b"{broken".to_vec(),
        ] {
            claude_line(&l, Path::new(HOME), &mut None, &mut r);
        }
        assert_eq!(r.len(), 2);
        assert_eq!(r.values().map(|x| x.tokens.output).sum::<u64>(), 57);
    }

    #[test]
    fn qwen_does_not_count_cache_twice() {
        let rec = json!({"timestamp":1797615404341i64,"project":"/home/user/code/app","models":{"q":{"requests":2,"inputTokens":100,"cachedTokens":40,"outputTokens":5}}});
        let (days, projects) = qwen([rec].into_iter(), Path::new(HOME));
        let t = days.into_values().next().unwrap();
        assert_eq!(projects["app"], t);
        assert_eq!(
            t,
            Tokens {
                replies: 2,
                input: 60,
                output: 5,
                cache_read: 40,
                cache_write: 0
            }
        );
    }

    #[test]
    fn project_names_never_show_the_home_path() {
        let name = |p| project_name(p, Path::new(HOME));
        assert_eq!(name("/home/user/code/app"), "app");
        assert_eq!(name("/home/user"), "~");
        assert_eq!(name("/home/user/"), "~");
        assert_eq!(name("/home/user/.claude/projects/-home-user-code"), "code");
        assert_eq!(name("/home/user/.claude/projects/-home-user"), "~");
        assert_eq!(name("/tmp/session-1/x"), "tmp");
        assert_eq!(name(""), "?");
    }

    #[test]
    fn a_session_stays_in_its_first_project() {
        let (mut r, mut project) = (Replies::new(), None);
        for (id, cwd) in [
            ("a", "/home/user/code/app"),
            ("b", "/home/user/code/app/src"),
        ] {
            let mut v: Value = serde_json::from_slice(&line(id, "1", "opus", 5)).unwrap();
            v["cwd"] = json!(cwd);
            claude_line(
                v.to_string().as_bytes(),
                Path::new(HOME),
                &mut project,
                &mut r,
            );
        }
        assert!(r.values().all(|x| x.project == "app"));
    }

    #[test]
    fn projects_are_ranked_by_total_tokens_and_capped() {
        let projects = (0..15).map(|i| {
            (
                format!("p{i}"),
                Tokens {
                    input: i,
                    cache_read: 1,
                    ..Default::default()
                },
            )
        });
        let top = top_projects(&projects.collect());
        assert_eq!(top.len(), TOP_PROJECTS);
        assert_eq!(
            (&top[0]["name"], &top[0]["total"]),
            (&json!("p14"), &json!(15))
        );
    }

    #[test]
    fn simple_jsonl_sums_by_model() {
        let r = || json!({"ts":1797359794,"model":"m","prompt":5,"completion":2});
        let t = simple_jsonl([r(), r(), json!({"bad":1})].into_iter())
            .into_values()
            .next()
            .unwrap();
        assert_eq!((t.replies, t.input, t.output), (2, 10, 4));
    }

    #[test]
    fn extra_source_reads_every_month() {
        let dir =
            std::env::temp_dir().join(format!("vault-dashboards-test-{}", std::process::id()));
        assert!(extra(&dir).is_err());
        fs::create_dir_all(&dir).unwrap();
        for (month, ts) in [("2026-11", 1794600000), ("2026-12", 1797359794)] {
            let line = json!({"ts":ts,"model":"m","prompt":5,"completion":2}).to_string();
            fs::write(dir.join(format!("{month}.jsonl")), line).unwrap();
        }
        let value = source("Local TUI", extra(&dir));
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(value["name"], "Local TUI");
        assert_eq!(value["rows"].as_array().unwrap().len(), 2);
    }
}
