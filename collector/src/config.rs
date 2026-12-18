//! Settings, read from a TOML file. config.example.toml explains every key.
use crate::Res;
use serde::Deserialize;
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub data_dir: PathBuf,
    #[serde(default)]
    pub pve_ssh_host: String,
    #[serde(default)]
    pub github_accounts: Vec<String>,
    #[serde(default)]
    pub extra_jsonl_sources: Vec<JsonlSource>,
}

/// A tool that logs one JSON object per reply: {ts, model, prompt, completion}.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JsonlSource {
    pub name: String,
    pub dir: PathBuf,
}

fn absolute(path: &mut PathBuf, key: &str, home: &Path) -> Res<()> {
    if let Ok(rest) = path.strip_prefix("~") {
        *path = home.join(rest);
    }
    if !path.is_absolute() {
        return Err(format!("{key} must be an absolute path or start with ~/").into());
    }
    Ok(())
}

fn parse(text: &str, home: &Path) -> Res<Config> {
    let mut config: Config = toml::from_str(text)?;
    absolute(&mut config.data_dir, "data_dir", home)?;
    for source in &mut config.extra_jsonl_sources {
        absolute(&mut source.dir, "extra_jsonl_sources.dir", home)?;
    }
    Ok(config)
}

pub fn load(home: &Path) -> Res<Config> {
    let path = std::env::var_os("VAULT_DASHBOARDS_CONFIG").map_or_else(
        || home.join(".config/vault-dashboards/config.toml"),
        PathBuf::from,
    );
    fs::read_to_string(&path)
        .map_err(Into::into)
        .and_then(|text| parse(&text, home))
        .map_err(|e| format!("{}: {e} (see config.example.toml)", path.display()).into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn load(text: &str) -> Res<Config> {
        parse(text, Path::new("/home/user"))
    }

    #[test]
    fn example_file_is_valid() {
        let c = load(include_str!("../config.example.toml")).unwrap();
        assert_eq!(c.data_dir, Path::new("/path/to/vault/dashboards/data"));
        assert!(c.pve_ssh_host.is_empty() && c.github_accounts.is_empty());
    }

    #[test]
    fn home_is_expanded_and_optional_keys_have_defaults() {
        let c = load("data_dir = \"~/vault/data\"").unwrap();
        assert_eq!(c.data_dir, Path::new("/home/user/vault/data"));
        assert!(c.pve_ssh_host.is_empty());
    }

    #[test]
    fn extra_sources_are_optional_and_expand_home() {
        assert!(
            load("data_dir = \"/d\"")
                .unwrap()
                .extra_jsonl_sources
                .is_empty()
        );
        let c = load("data_dir = \"/d\"\n[[extra_jsonl_sources]]\nname = \"Local TUI\"\ndir = \"~/usage\"\n[[extra_jsonl_sources]]\nname = \"Other\"\ndir = \"/srv/usage\"").unwrap();
        let sources: Vec<_> = c
            .extra_jsonl_sources
            .iter()
            .map(|s| (s.name.as_str(), s.dir.as_path()))
            .collect();
        assert_eq!(
            sources,
            [
                ("Local TUI", Path::new("/home/user/usage")),
                ("Other", Path::new("/srv/usage"))
            ]
        );
    }

    #[test]
    fn mistakes_are_refused() {
        assert!(
            load("data_dir = \"/d\"\n[[extra_jsonl_sources]]\nname = \"x\"\ndir = \"usage\"")
                .is_err()
        );
        assert!(load("data_dir = \"/d\"\n[[extra_jsonl_sources]]\nname = \"x\"").is_err());
        assert!(load("pve_ssh_host = \"node\"").is_err());
        assert!(load("data_dir = \"relative/dir\"").is_err());
        assert!(load("data_dir = \"/d\"\ngithub_acounts = []").is_err());
    }
}
