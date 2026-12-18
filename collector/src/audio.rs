//! Audio actions asked on the command line. Only numbers reach wpctl, and no shell is used.
use crate::{Res, fast, run};
use serde_json::Value;
use std::process::Command;

const MAX_VOLUME: u32 = 150;

#[derive(Debug, PartialEq)]
pub enum Action {
    Volume(u32, u32),
    Mute(u32),
    Default(u32),
}

/// None when no audio flag is given. A wrong audio command is an error, never a normal run.
pub fn parse(args: &[String]) -> Res<Option<Action>> {
    if !args.iter().any(|a| a.starts_with("--audio-")) {
        return Ok(None);
    }
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    Ok(Some(match args[..] {
        ["--audio-volume", id, pct] => {
            Action::Volume(id.parse()?, pct.parse::<u32>()?.min(MAX_VOLUME))
        }
        ["--audio-mute", id] => Action::Mute(id.parse()?),
        ["--audio-default", id] => Action::Default(id.parse()?),
        _ => {
            return Err(
                "usage: --audio-volume <id> <pct> | --audio-mute <id> | --audio-default <id>"
                    .into(),
            );
        }
    }))
}

fn wpctl_args(action: &Action) -> Vec<String> {
    match action {
        Action::Volume(id, pct) => {
            vec!["set-volume".into(), id.to_string(), format!("{pct}%")]
        }
        Action::Mute(id) => vec!["set-mute".into(), id.to_string(), "toggle".into()],
        Action::Default(id) => vec!["set-default".into(), id.to_string()],
    }
}

fn has_node(audio: &Value, id: u32) -> bool {
    audio
        .as_array()
        .into_iter()
        .flatten()
        .any(|n| n["id"] == id)
}

/// PipeWire can give an old id to another object: only a current sink or source is accepted.
pub fn apply(action: &Action) -> Res<()> {
    let (Action::Volume(id, _) | Action::Mute(id) | Action::Default(id)) = action;
    if !has_node(&fast::audio()?, *id) {
        return Err(format!("no audio sink or source with id {id}").into());
    }
    run(Command::new("wpctl").args(wpctl_args(action)))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(args: &[&str]) -> Res<Option<Action>> {
        super::parse(&args.iter().map(|a| a.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn volume_is_clamped() {
        for (given, kept) in [("0", 0), ("75", 75), ("150", 150), ("4000000000", 150)] {
            let action = parse(&["--audio-volume", "60", given]).unwrap();
            assert_eq!(action, Some(Action::Volume(60, kept)));
        }
    }

    #[test]
    fn actions_become_wpctl_arguments() {
        let args = |a: &[&str]| wpctl_args(&parse(a).unwrap().unwrap()).join(" ");
        assert_eq!(args(&["--audio-volume", "60", "200"]), "set-volume 60 150%");
        assert_eq!(args(&["--audio-mute", "60"]), "set-mute 60 toggle");
        assert_eq!(args(&["--audio-default", "60"]), "set-default 60");
    }

    #[test]
    fn wrong_commands_are_refused() {
        assert_eq!(parse(&["--slow"]).unwrap(), None);
        for bad in [
            &["--audio-volume", "60"][..],
            &["--audio-volume", "60", "-5"],
            &["--audio-mute", "60; reboot"],
            &["--audio-default", "@DEFAULT_SINK@"],
            &["--audio-other", "60"],
        ] {
            assert!(parse(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn only_listed_nodes_are_accepted() {
        let audio = json!([{ "id": 60 }]);
        assert!(has_node(&audio, 60) && !has_node(&audio, 61));
    }
}
