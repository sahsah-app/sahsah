use crate::{config, models::*, network, power, publish, record, schedule_power, Request, Shared};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
};
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Incoming {
    Snapshot { devices: Vec<Device>, activity: Vec<ActivityEntry> },
    Result { request_id: String, success: bool, message: Option<String> },
    Command { command_id: String, action: String, device_id: String, mac_address: String },
}
fn request(s: &AppSettings, id: &str, probe: bool) -> Result<tokio_tungstenite::tungstenite::http::Request<()>, String> {
    config::validate_settings(s)?;
    if s.worker_url.is_empty() || s.api_secret.is_empty() {
        return Err("Save the Worker URL and pairing passphrase first".into());
    }
    let mut url = reqwest::Url::parse(&s.worker_url).map_err(|e| e.to_string())?;
    url.set_scheme("wss").map_err(|_| "Invalid WebSocket scheme")?;
    url.set_path("/ws");
    let mut req = url.as_str().into_client_request().map_err(|e| e.to_string())?;
    req.headers_mut().insert("authorization", format!("Bearer {}", s.api_secret).parse().map_err(|_| "Invalid passphrase")?);
    req.headers_mut().insert("x-device-id", id.parse().map_err(|_| "Invalid device id")?);
    if probe {
        req.headers_mut().insert("x-probe", "1".parse().unwrap());
    }
    Ok(req)
}
fn status(app: &tauri::AppHandle, b: &Shared, value: &str, error: Option<String>) {
    {
        let mut s = b.saved.lock().unwrap();
        s.state.connection.status = value.into();
        s.state.connection.error = error;
        if value != "connected" {
            s.state.connection.latency_ms = None;
            for d in &mut s.state.devices {
                if !d.is_this_pc {
                    d.status = "offline".into();
                }
            }
        }
    }
    publish(app, b);
}
fn merge(saved: &mut Saved, mut devices: Vec<Device>, mut activity: Vec<ActivityEntry>) {
    let identity = saved.identity();
    for op in &saved.outbox {
        match op["type"].as_str() {
            Some("upsert") => {
                if let Ok(d) = serde_json::from_value::<Device>(op["device"].clone()) {
                    devices.retain(|x| x.id != d.id);
                    devices.push(d);
                }
            }
            Some("delete") => devices.retain(|d| Some(d.id.as_str()) != op["device_id"].as_str()),
            Some("clear") => activity.clear(),
            Some("activity") => {
                if let Ok(e) = serde_json::from_value::<ActivityEntry>(op["entry"].clone()) {
                    if !activity.iter().any(|a| a.id == e.id) {
                        activity.insert(0, e);
                    }
                }
            }
            _ => (),
        }
    }
    for d in &mut devices {
        d.is_this_pc = d.id == identity;
    }
    saved.state.devices = devices;
    saved.state.activity = activity;
    saved.state.activity.truncate(100);
    saved.state.connection.last_sync = Some(now());
}
pub async fn test(settings: AppSettings) -> ConnectionTestResult {
    let start = Instant::now();
    let result = async {
        let req = request(&settings, &new_id(), true)?;
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(8))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| e.to_string())?;
        let health: Value = client
            .get(format!("{}/health", settings.worker_url.trim_end_matches('/')))
            .send()
            .await
            .map_err(|e| e.to_string())?
            .error_for_status()
            .map_err(|e| e.to_string())?
            .json()
            .await
            .map_err(|e| e.to_string())?;
        if health["ok"] != true || health["version"] != "2.0.0" {
            return Err("Unexpected health response".into());
        }
        let (mut ws, _) = tokio::time::timeout(Duration::from_secs(8), connect_async(req))
            .await
            .map_err(|_| "Handshake timed out")?
            .map_err(|e| e.to_string())?;
        ws.close(None).await.map_err(|e| e.to_string())?;
        Ok::<_, String>(())
    }
    .await;
    ConnectionTestResult {
        ok: result.is_ok(),
        latency_ms: start.elapsed().as_millis() as u64,
        message: result.err().unwrap_or("Health and authenticated WebSocket handshake succeeded".into()),
    }
}
pub async fn run(app: tauri::AppHandle, b: Shared, mut rx: mpsc::Receiver<Request>) {
    let mut backoff = 1u64;
    loop {
        let (settings, identity) = {
            let s = b.saved.lock().unwrap();
            (s.state.settings.clone(), s.identity())
        };
        let req = match request(&settings, &identity, false) {
            Ok(r) => r,
            Err(e) => {
                status(&app, &b, "disconnected", Some(e));
                b.reconnect.notified().await;
                continue;
            }
        };
        status(&app, &b, "connecting", None);
        let start = Instant::now();
        let connection = tokio::select! { _ = b.reconnect.notified() => continue, result = tokio::time::timeout(Duration::from_secs(10), connect_async(req)) => result };
        let mut error = "Cloud connection failed".to_string();
        if let Ok(Ok((mut ws, _))) = connection {
            {
                b.saved.lock().unwrap().state.connection.latency_ms = Some(start.elapsed().as_millis() as u64);
            }
            status(&app, &b, "connected", None);
            let connected_at = Instant::now();
            let mut sent = HashSet::new();
            let mut waiting: HashMap<String, oneshot::Sender<Result<(), String>>> = HashMap::new();
            let mut heartbeat = tokio::time::interval(Duration::from_secs(30));
            let mut last_pong = Instant::now();
            let mut ping = Instant::now();
            loop {
                let ops = b.saved.lock().unwrap().outbox.clone();
                let mut failed = false;
                for op in ops {
                    let id = op["request_id"].as_str().unwrap_or("").to_owned();
                    if sent.insert(id) && ws.send(Message::Text(op.to_string().into())).await.is_err() {
                        failed = true;
                        break;
                    }
                }
                if failed {
                    break;
                }
                tokio::select! {
                    _ = b.reconnect.notified() => { let _ = ws.close(None).await; error.clear(); break; },
                    _ = b.changes.notified() => (),
                    _ = heartbeat.tick() => {
                        waiting.retain(|_, tx| !tx.is_closed());
                        if last_pong.elapsed() > Duration::from_secs(75) { error = "Cloud heartbeat timed out".into(); break; }
                        ping = Instant::now(); if ws.send(Message::Text("ping".into())).await.is_err() { break; }
                    },
                    Some(out) = rx.recv() => {
                        if out.reply.is_closed() { continue; }
                        if ws.send(Message::Text(out.value.to_string().into())).await.is_err() { let _ = out.reply.send(Err("Cloud disconnected".into())); break; }
                        waiting.insert(out.value["request_id"].as_str().unwrap_or("").into(), out.reply);
                    },
                    incoming = ws.next() => {
                        let text = match incoming { Some(Ok(Message::Text(t))) => t, Some(Ok(Message::Ping(_))) => { let _ = ws.flush().await; continue; }, Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break, _ => continue };
                        if text == "pong" { last_pong = Instant::now(); b.saved.lock().unwrap().state.connection.latency_ms = Some(ping.elapsed().as_millis() as u64); continue; }
                        match serde_json::from_str::<Incoming>(&text) {
                            Ok(Incoming::Snapshot { devices, activity }) => {
                                let result = { let mut s = b.saved.lock().unwrap(); merge(&mut s, devices, activity); if s.identity() != identity { b.reconnect.notify_one(); } config::save(&s) };
                                if let Err(e) = result { error = e; break; } publish(&app, &b);
                            },
                            Ok(Incoming::Result { request_id, success, message }) => {
                                sent.remove(&request_id);
                                if let Some(tx) = waiting.remove(&request_id) { let _ = tx.send(if success { Ok(()) } else { Err(message.clone().unwrap_or("Command rejected".into())) }); }
                                { let mut s = b.saved.lock().unwrap(); s.outbox.retain(|op| op["request_id"] != request_id); if let Err(e) = config::save(&s) { error = e; break; } }
                                if !success { record(&app, &b, "Cloud", "error", false, message.unwrap_or("Change rejected".into())); }
                            },
                            Ok(Incoming::Command { command_id, action, device_id, mac_address }) => {
                                let valid = power::parse(&action).is_ok() && (action == "wake" || device_id == b.saved.lock().unwrap().identity());
                                let result = if !valid { Err("Invalid command target".into()) } else if action == "wake" { network::wake(&mac_address) } else { Ok(()) };
                                if ws.send(Message::Text(json!({"type":"ack", "command_id":command_id, "success":result.is_ok()}).to_string().into())).await.is_err() { break; }
                                if result.is_ok() && action != "wake" { schedule_power(app.clone(), b.clone(), device_id, action); }
                            },
                            Err(_) => { error = "Cloud sent an invalid protocol message".into(); break; }
                        }
                    }
                }
            }
            if connected_at.elapsed() > Duration::from_secs(60) {
                backoff = 1;
            }
        } else if let Ok(Err(e)) = connection {
            error = e.to_string();
        }
        while let Ok(out) = rx.try_recv() {
            let _ = out.reply.send(Err("Cloud disconnected".into()));
        }
        status(&app, &b, "disconnected", if error.is_empty() { None } else { Some(error) });
        let jitter = uuid::Uuid::new_v4().as_bytes()[0] as u64 * 3;
        tokio::select! { _ = b.reconnect.notified() => (), _ = tokio::time::sleep(Duration::from_millis(backoff * 1000 + jitter)) => () }
        backoff = (backoff * 2).min(60);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_command_without_executing_it() {
        let m: Incoming = serde_json::from_str(
            r#"{"type":"command","command_id":"test","action":"sleep","device_id":"pc","mac_address":"AA:BB:CC:DD:EE:FF"}"#,
        )
        .unwrap();
        assert!(matches!(m, Incoming::Command { action, .. } if action == "sleep"));
    }
    #[test]
    fn rejects_unknown_or_incomplete_messages() {
        assert!(serde_json::from_str::<Incoming>(r#"{"type":"command","action":"sleep"}"#).is_err());
        assert!(serde_json::from_str::<Incoming>(r#"{"type":"shell","command":"calc"}"#).is_err());
    }
    #[test]
    fn pending_delete_survives_stale_snapshot() {
        let mut s = Saved::default();
        s.outbox.push(json!({"type":"delete","device_id":"pc"}));
        let d = Device {
            id: "pc".into(),
            name: "PC".into(),
            alexa_name: "PC".into(),
            mac_address: "AA:BB:CC:DD:EE:FF".into(),
            connection_type: "ethernet".into(),
            is_this_pc: false,
            status: "offline".into(),
            sleep_endpoint_enabled: true,
            last_seen: None,
        };
        merge(&mut s, vec![d], vec![]);
        assert!(s.state.devices.is_empty());
    }
    #[test]
    fn local_selection_survives_inflight_snapshot() {
        let mut s = Saved::default();
        let mut d: Device = serde_json::from_value(json!({"id":"new-pc","name":"PC","alexa_name":"PC","mac_address":"AA:BB:CC:DD:EE:FF","connection_type":"ethernet","is_this_pc":true,"status":"online","sleep_endpoint_enabled":true,"last_seen":null})).unwrap();
        s.state.devices.push(d.clone());
        d.is_this_pc = false;
        merge(&mut s, vec![d], vec![]);
        assert_eq!(s.identity(), "new-pc");
        assert!(s.state.devices[0].is_this_pc);
    }
}
