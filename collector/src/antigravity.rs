//! Gemini (Antigravity CLI): real token counts and daily activity, read from its local SQLite files.
//! The replies are protobuf blobs. Field numbers come from the descriptors inside the CLI:
//! reply.1 = chat, reply.2 = step numbers; chat.4 = usage, chat.19 = model;
//! usage.2 = input, .3 = output, .4 = cache write, .5 = cache read, .9 = thinking, .10 = response;
//! step.1 = creation time, whose field 1 is in seconds.
use crate::{
    Res,
    ai::{Days, Projects, Tokens, day_of_secs, jsonl, project_name},
    run,
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::Path,
    process::Command,
};

#[derive(Clone, Copy)]
enum Field<'a> {
    Int(u64),
    Bytes(&'a [u8]),
}

fn varint(b: &mut &[u8]) -> Option<u64> {
    let mut out = 0;
    for shift in (0..64).step_by(7) {
        let (first, rest) = b.split_first()?;
        *b = rest;
        out |= u64::from(first & 0x7f) << shift;
        if first & 0x80 == 0 {
            return Some(out);
        }
    }
    None
}

/// First field with this number, or None if it is missing or the message is broken.
fn field(mut b: &[u8], wanted: u64) -> Option<Field<'_>> {
    while !b.is_empty() {
        let key = varint(&mut b)?;
        let value = match key & 7 {
            0 => Field::Int(varint(&mut b)?),
            wire => {
                let len = match wire {
                    1 => 8,
                    2 => usize::try_from(varint(&mut b)?).ok()?,
                    5 => 4,
                    _ => return None,
                };
                let (data, rest) = b.split_at_checked(len)?;
                b = rest;
                Field::Bytes(data)
            }
        };
        if key >> 3 == wanted {
            return Some(value);
        }
    }
    None
}

fn bytes(b: &[u8], wanted: u64) -> Option<&[u8]> {
    match field(b, wanted)? {
        Field::Bytes(v) => Some(v),
        Field::Int(_) => None,
    }
}

/// A missing number is 0 in protobuf.
fn int(b: &[u8], wanted: u64) -> u64 {
    match field(b, wanted) {
        Some(Field::Int(v)) => v,
        _ => 0,
    }
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    s.as_bytes()
        .chunks(2)
        .map(|c| u8::from_str_radix(std::str::from_utf8(c).ok()?, 16).ok())
        .collect()
}

fn step_day(metadata: &[u8]) -> Option<String> {
    let secs = int(bytes(metadata, 1)?, 1);
    day_of_secs(i64::try_from(secs).ok().filter(|s| *s > 0)?)
}

/// (first step number, model, tokens). Failed requests hold no model or output: they give Ok(None).
fn reply(blob: &[u8]) -> Res<Option<(u64, String, Tokens)>> {
    let Some(chat) = bytes(blob, 1) else {
        return Ok(None);
    };
    let (Some(usage), Some(model)) = (bytes(chat, 4), bytes(chat, 19)) else {
        return Ok(None);
    };
    let output = int(usage, 3);
    if output == 0 {
        return Ok(None);
    }
    // The format is not documented: refuse it rather than show wrong numbers if it changes.
    if output != int(usage, 9) + int(usage, 10) {
        return Err("format Antigravity inconnu".into());
    }
    let step = bytes(blob, 2)
        .and_then(|mut b| varint(&mut b))
        .ok_or("étape absente")?;
    let tokens = Tokens {
        replies: 1,
        input: int(usage, 2),
        output,
        cache_read: int(usage, 5),
        cache_write: int(usage, 4),
    };
    Ok(Some((
        step,
        String::from_utf8_lossy(model).into_owned(),
        tokens,
    )))
}

#[derive(Default)]
struct Usage {
    tokens: Days,
    /// day -> steps
    steps: BTreeMap<String, u64>,
    /// day -> conversations with at least one step
    conversations: BTreeMap<String, u64>,
}

/// `rows` is the output of CONVERSATION_SQL: "s|number|hex" for steps, then "r|number|hex" for replies.
fn read_conversation(
    rows: &str,
    project: &str,
    usage: &mut Usage,
    projects: &mut Projects,
) -> Res<()> {
    let mut step_days = HashMap::<u64, String>::new();
    for row in rows.lines() {
        let mut cols = row.splitn(3, '|');
        let (Some(kind), Some(idx), Some(blob)) =
            (cols.next(), cols.next(), cols.next().and_then(unhex))
        else {
            return Err("ligne SQLite inattendue".into());
        };
        if kind == "s" {
            if let Some(day) = step_day(&blob) {
                step_days.insert(idx.parse()?, day);
            }
        } else if let Some((step, model, t)) = reply(&blob)? {
            // A live conversation can save the reply before its step: the next run counts it.
            let Some(day) = step_days.get(&step) else {
                eprintln!("antigravity: reply without a dated step, skipped");
                continue;
            };
            usage
                .tokens
                .entry((day.clone(), model))
                .or_default()
                .add(&t);
            projects.entry(project.into()).or_default().add(&t);
        }
    }
    let mut per_day = BTreeMap::<String, u64>::new();
    for day in step_days.into_values() {
        *per_day.entry(day).or_default() += 1;
    }
    for (day, steps) in per_day {
        *usage.conversations.entry(day.clone()).or_default() += 1;
        *usage.steps.entry(day).or_default() += steps;
    }
    Ok(())
}

const CONVERSATION_SQL: &str = "begin; select 's', idx, hex(metadata) from steps; select 'r', idx, hex(data) from gen_metadata; commit";

fn sql(db: &Path, query: &str) -> Res<String> {
    run(Command::new("sqlite3")
        .args(["-readonly", "-list"])
        .arg(db)
        .arg(query))
}

/// Folder name of the first workspace in a list such as ["file:///a/b"].
// shortcut: only spaces are decoded, use a URL decoder if folder names with other special characters matter.
fn workspace_name(uris: &Value, home: &Path) -> String {
    let uri = uris[0].as_str().unwrap_or("").replace("%20", " ");
    project_name(uri.strip_prefix("file://").unwrap_or(&uri), home)
}

fn conversations(dir: &Path, names: &HashMap<String, String>) -> Res<(Usage, Projects)> {
    let (mut usage, mut projects) = (Usage::default(), Projects::new());
    for e in fs::read_dir(dir.join("conversations"))? {
        let path = e?.path();
        if path.extension().is_some_and(|x| x == "db") {
            let id = path.file_stem().unwrap_or_default().to_string_lossy();
            let project = names.get(id.as_ref()).map_or("?", String::as_str);
            read_conversation(
                &sql(&path, CONVERSATION_SQL)?,
                project,
                &mut usage,
                &mut projects,
            )?;
        }
    }
    Ok((usage, projects))
}

pub struct Antigravity {
    pub tokens: Res<(Days, Projects)>,
    pub activity: Value,
}

pub fn collect(dir: &Path, home: &Path) -> Res<Antigravity> {
    let summaries = sql(
        &dir.join("conversation_summaries.db"),
        "select json_object('id', conversation_id, 'steps', step_count, 'uris', json(workspace_uris)) \
         from conversation_summaries",
    )?;
    let (mut names, mut total_steps) = (HashMap::new(), 0);
    let mut workspaces = BTreeMap::<String, u64>::new();
    for line in summaries.lines() {
        let row: Value = serde_json::from_str(line)?;
        let name = workspace_name(&row["uris"], home);
        total_steps += row["steps"].as_u64().unwrap_or(0);
        *workspaces.entry(name.clone()).or_default() += 1;
        names.insert(row["id"].as_str().unwrap_or("").to_string(), name);
    }
    let mut top: Vec<_> = workspaces.into_iter().collect();
    top.sort_by_key(|(_, count)| std::cmp::Reverse(*count));
    let top: Vec<Value> = top
        .iter()
        .take(10)
        .map(|(name, count)| json!({ "name": name, "conversations": count }))
        .collect();

    // day -> the numbers known for that day
    let mut days = BTreeMap::<String, Value>::new();
    let mut prompts = BTreeMap::<String, u64>::new();
    for r in jsonl(&dir.join("history.jsonl"))? {
        if let Some(day) = r["timestamp"]
            .as_i64()
            .and_then(|ms| day_of_secs(ms / 1000))
        {
            *prompts.entry(day).or_default() += 1;
        }
    }
    for (day, count) in prompts {
        days.insert(day.clone(), json!({ "day": day, "prompts": count }));
    }
    let (tokens, note) = match conversations(dir, &names) {
        Ok((usage, projects)) => {
            for (key, counts) in [
                ("steps", usage.steps),
                ("conversations", usage.conversations),
            ] {
                for (day, count) in counts {
                    let row = days
                        .entry(day.clone())
                        .or_insert_with(|| json!({ "day": day, "prompts": 0 }));
                    row[key] = json!(count);
                }
            }
            (
                Ok((usage.tokens, projects)),
                "tokens réels lus dans SQLite, voir les sources",
            )
        }
        Err(e) => (Err(e), "tokens non lisibles"),
    };
    Ok(Antigravity {
        tokens,
        activity: json!({
            "name": NAME,
            "tokens": null,
            "tokens_note": note,
            "conversations": names.len(),
            "total_conversations": names.len(),
            "total_steps": total_steps,
            "top_workspaces": top,
            "days": days.into_values().collect::<Vec<_>>(),
        }),
    })
}

pub const NAME: &str = "Gemini (Antigravity)";

#[cfg(test)]
mod tests {
    use super::*;

    fn put_varint(out: &mut Vec<u8>, mut v: u64) {
        while v >= 0x80 {
            out.push(v as u8 | 0x80);
            v >>= 7;
        }
        out.push(v as u8);
    }

    fn number(id: u64, v: u64) -> Vec<u8> {
        let mut out = vec![];
        put_varint(&mut out, id << 3);
        put_varint(&mut out, v);
        out
    }

    fn message(id: u64, data: &[u8]) -> Vec<u8> {
        let mut out = vec![];
        put_varint(&mut out, id << 3 | 2);
        put_varint(&mut out, data.len() as u64);
        [out, data.to_vec()].concat()
    }

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02X}")).collect()
    }

    fn usage(thinking: u64) -> Vec<u8> {
        [(2, 1000), (3, 300), (5, 5000), (9, thinking), (10, 200)]
            .iter()
            .flat_map(|(id, v)| number(*id, *v))
            .collect()
    }

    fn reply_blob(usage: &[u8]) -> Vec<u8> {
        let chat = [message(4, usage), message(19, b"model-a")].concat();
        [message(2, &[7, 8]), message(1, &chat)].concat()
    }

    #[test]
    fn conversation_gives_tokens_steps_and_days() {
        let step = message(1, &number(1, 1_797_595_200));
        let rows = format!(
            "s|7|{0}\ns|8|{0}\nr|0|{1}\n",
            hex(&step),
            hex(&reply_blob(&usage(100)))
        );
        let (mut u, mut p) = (Usage::default(), Projects::new());
        read_conversation(&rows, "app", &mut u, &mut p).unwrap();
        let day = day_of_secs(1_797_595_200).unwrap();
        let t = Tokens {
            replies: 1,
            input: 1000,
            output: 300,
            cache_read: 5000,
            cache_write: 0,
        };
        assert_eq!(u.tokens[&(day.clone(), "model-a".to_string())], t);
        assert_eq!(p["app"], t);
        assert_eq!((u.steps[&day], u.conversations[&day]), (2, 1));
    }

    #[test]
    fn a_changed_format_is_refused_and_a_failed_request_is_skipped() {
        assert!(reply(&reply_blob(&usage(99))).is_err());
        assert!(reply(&reply_blob(&number(1, 1532))).unwrap().is_none());
        assert!(reply(b"\x0a\xff").unwrap().is_none());
    }

    #[test]
    fn workspaces_keep_only_the_folder_name() {
        let name = |uri| workspace_name(&json!([uri, "file:///other"]), Path::new("/home/user"));
        assert_eq!(name("file:///home/user/code/my%20app"), "my app");
        assert_eq!(name("file:///home/user"), "~");
    }
}
