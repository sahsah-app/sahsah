// "Link with Amazon": starts app-to-app Alexa linking in the default browser and waits for the Worker.
use crate::models::AppSettings;
use serde::Deserialize;
use serde_json::json;
use std::time::{Duration, Instant};
// Self-hosted: there is no shared default Worker. Each user deploys their own and enters its URL
// in Settings (e.g. https://sahsah.<your-subdomain>.workers.dev). Builders may bake a default here.
pub const DEFAULT_WORKER: &str = "";
#[derive(Deserialize)]
struct Session {
    url: String,
    session: String,
    poll: String,
}
#[derive(Deserialize)]
struct Poll {
    status: String,
    message: Option<String>,
    api_secret: Option<String>,
}
pub fn worker(s: &AppSettings) -> String {
    let url = if s.worker_url.is_empty() { DEFAULT_WORKER } else { &s.worker_url };
    url.trim_end_matches('/').to_string()
}
// Only open the Worker's own start page, never an arbitrary URL returned over the network.
fn valid_start(worker: &str, url: &str) -> bool {
    url.strip_prefix(&format!("{worker}/link/start?s="))
        .is_some_and(|id| id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'))
}
fn open_browser(url: &str) -> Result<(), String> {
    std::process::Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", url])
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Could not open the browser: {e}"))
}
/// Returns the pairing passphrase when the Worker released it to this new PC.
pub async fn sign_in(settings: &AppSettings, name: &str) -> Result<Option<String>, String> {
    let worker = worker(settings);
    if worker.is_empty() {
        return Err("Enter your Cloudflare Worker URL in Settings and save first".into());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let mut req = client.post(format!("{worker}/link/session")).json(&json!({ "name": name }));
    if !settings.api_secret.is_empty() {
        req = req.bearer_auth(&settings.api_secret);
    }
    let res = req.send().await.map_err(|_| "Cloud is unreachable")?;
    if !res.status().is_success() {
        return Err(format!("Amazon linking is not available yet (HTTP {})", res.status().as_u16()));
    }
    let s: Session = res.json().await.map_err(|_| "Invalid cloud response")?;
    if !valid_start(&worker, &s.url) {
        return Err("Invalid cloud response".into());
    }
    open_browser(&s.url)?;
    let deadline = Instant::now() + Duration::from_secs(600);
    while Instant::now() < deadline {
        tokio::time::sleep(Duration::from_secs(2)).await;
        let Ok(res) = client.post(format!("{worker}/link/poll")).json(&json!({ "session": s.session, "poll": s.poll })).send().await else {
            continue;
        };
        let Ok(p) = res.json::<Poll>().await else { continue };
        match p.status.as_str() {
            "pending" => continue,
            "linked" => return Ok(p.api_secret),
            "error" => return Err(p.message.unwrap_or_else(|| "Amazon linking failed".into())),
            _ => return Err("Sign-in expired; press the button again".into()),
        }
    }
    Err("Sign-in timed out; press the button again".into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn default_worker_and_start_url_validation() {
        assert_eq!(worker(&AppSettings::default()), DEFAULT_WORKER.trim_end_matches('/'));
        let s = AppSettings { worker_url: "https://sahsah.example.workers.dev/".into(), ..AppSettings::default() };
        let w = worker(&s);
        assert_eq!(w, "https://sahsah.example.workers.dev");
        assert!(valid_start(&w, &format!("{w}/link/start?s=0f8fad5b-d9cb-469f-a165-70867728950e")));
        assert!(!valid_start(&w, "https://evil.example/link/start?s=0f8fad5b-d9cb-469f-a165-70867728950e"));
        assert!(!valid_start(&w, &format!("{w}/link/start?s=0f8fad5b-d9cb-469f-a165-70867728950e&x=1")));
        assert!(!valid_start(&w, &format!("{w}/link/start?s=\" & calc")));
    }
}
