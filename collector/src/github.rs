//! Repositories, open issues and open pull requests of the chosen gh accounts. Read only.
use crate::{Res, run};
use serde_json::{Value, json};
use std::process::Command;

const QUERY: &str = "query($issues:String!,$next:String!,$prs:String!){
  viewer{login followers{totalCount} contributionsCollection{contributionCalendar{totalContributions}}
    repositories(first:100,ownerAffiliations:OWNER,orderBy:{field:PUSHED_AT,direction:DESC}){nodes{
      name url isPrivate isArchived pushedAt stargazerCount primaryLanguage{name}
      issues(states:OPEN){totalCount} pullRequests(states:OPEN){totalCount}}}}
  next:search(type:ISSUE,first:30,query:$next){issueCount nodes{...I}}
  issues:search(type:ISSUE,first:15,query:$issues){issueCount nodes{...I}}
  prs:search(type:ISSUE,first:15,query:$prs){totalCount:issueCount nodes{
    ...on PullRequest{number title url updatedAt isDraft repository{name}}}}
}
fragment I on Issue{number title url updatedAt repository{name}}";

fn account(login: &str) -> Res<Value> {
    // The token only goes from gh to gh through the environment: never printed, never written.
    let token = run(Command::new("gh").args(["auth", "token", "-u", login]))?;
    let base = format!("user:{login} is:issue is:open sort:updated-desc");
    let out = run(Command::new("gh")
        .env("GH_TOKEN", token.trim())
        .args(["api", "graphql", "-f", &format!("query={QUERY}")])
        .args(["-f", &format!("issues={base}")])
        .args(["-f", &format!("next={base} label:next-session")])
        .args([
            "-f",
            &format!("prs=user:{login} is:pr is:open sort:updated-desc"),
        ]))?;
    let v: Value = serde_json::from_str(&out)?;
    let (d, me) = (&v["data"], &v["data"]["viewer"]);
    if !me.is_object() {
        return Err("réponse GitHub inattendue".into());
    }
    Ok(json!({
        "login": login,
        "followers": me["followers"]["totalCount"],
        "contributions_year": me["contributionsCollection"]["contributionCalendar"]["totalContributions"],
        "repos": me["repositories"]["nodes"],
        "next": d["next"],
        "issues": d["issues"],
        "prs": d["prs"],
    }))
}

fn logged_in() -> Res<Vec<String>> {
    let status: Value = serde_json::from_str(&run(
        Command::new("gh").args(["auth", "status", "--json", "hosts"])
    )?)?;
    let hosts = status["hosts"]["github.com"]
        .as_array()
        .into_iter()
        .flatten();
    Ok(hosts
        .filter_map(|a| a["login"].as_str().map(String::from))
        .collect())
}

/// An empty list means every account logged in to gh.
pub fn collect(wanted: &[String]) -> Res<Value> {
    let logins = if wanted.is_empty() {
        logged_in()?
    } else {
        wanted.to_vec()
    };
    if logins.is_empty() {
        return Err("aucun compte gh connecté".into());
    }
    let accounts = logins.iter().map(|l| account(l)).collect::<Res<Vec<_>>>()?;
    Ok(json!({ "accounts": accounts }))
}
