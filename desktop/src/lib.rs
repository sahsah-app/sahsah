mod config;
mod link;
mod models;
mod network;
mod power;
mod ws_client;
use models::*;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, State};
use tauri_plugin_autostart::ManagerExt;
use tokio::sync::{mpsc, oneshot, Notify};
pub struct Request {
    value: Value,
    reply: oneshot::Sender<Result<(), String>>,
}
pub struct Bridge {
    saved: Mutex<Saved>,
    outgoing: mpsc::Sender<Request>,
    reconnect: Notify,
    changes: Notify,
}
type Shared = Arc<Bridge>;
fn snapshot(b: &Bridge) -> AppState {
    b.saved.lock().unwrap().state.clone()
}
pub fn publish(app: &tauri::AppHandle, b: &Bridge) {
    let s = snapshot(b);
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(format!("Sahsah — {}", s.connection.status)));
    }
    let _ = app.emit("bridge://state_updated", &s);
}
fn queue(b: &Bridge, mut value: Value) -> Result<(), String> {
    let mut saved = b.saved.lock().unwrap();
    if saved.outbox.len() >= 256 {
        return Err("Too many offline changes; reconnect first".into());
    }
    value["request_id"] = json!(new_id());
    saved.outbox.push(value);
    config::save(&saved)?;
    b.changes.notify_one();
    Ok(())
}
pub fn record(app: &tauri::AppHandle, b: &Bridge, device: &str, action: &str, success: bool, message: String) {
    let entry = ActivityEntry {
        id: new_id(),
        timestamp: now(),
        device_name: device.into(),
        action: action.into(),
        source: "local".into(),
        success,
        message,
    };
    {
        let mut saved = b.saved.lock().unwrap();
        saved.state.activity.insert(0, entry.clone());
        saved.state.activity.truncate(100);
    }
    let _ = queue(b, json!({"type":"activity", "entry":entry}));
    publish(app, b);
}
pub fn schedule_power(app: tauri::AppHandle, b: Shared, device: String, action: String) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(250));
        if let Err(e) = power::execute(&action) {
            record(&app, &b, &device, "error", false, e);
        }
    });
}
#[tauri::command]
fn get_state(b: State<'_, Shared>) -> AppState {
    snapshot(&b)
}
#[tauri::command]
fn detect_local_pc() -> Result<LocalPcInfo, String> {
    network::detect()
}
#[tauri::command]
fn upsert_device(app: tauri::AppHandle, b: State<'_, Shared>, mut device: Device) -> Result<AppState, String> {
    config::validate_device(&mut device)?;
    let changed;
    {
        let mut saved = b.saved.lock().unwrap();
        let old = saved.identity();
        if saved.outbox.len() >= 256 || (!saved.state.devices.iter().any(|d| d.id == device.id) && saved.state.devices.len() >= 32) {
            return Err("Device or pending change limit reached".into());
        }
        if device.is_this_pc {
            for d in &mut saved.state.devices {
                d.is_this_pc = false;
            }
        }
        if let Some(d) = saved.state.devices.iter_mut().find(|d| d.id == device.id) {
            *d = device.clone();
        } else {
            saved.state.devices.push(device.clone());
        }
        changed = old != saved.identity();
    }
    queue(&b, json!({"type":"upsert", "device":device}))?;
    if changed {
        b.reconnect.notify_one();
    }
    publish(&app, &b);
    Ok(snapshot(&b))
}
#[tauri::command]
fn delete_device(app: tauri::AppHandle, b: State<'_, Shared>, device_id: String) -> Result<AppState, String> {
    {
        let mut s = b.saved.lock().unwrap();
        if s.outbox.len() >= 256 {
            return Err("Reconnect before making more changes".into());
        }
        s.state.devices.retain(|d| d.id != device_id);
    }
    queue(&b, json!({"type":"delete", "device_id":device_id}))?;
    b.reconnect.notify_one();
    publish(&app, &b);
    Ok(snapshot(&b))
}
#[tauri::command]
async fn execute_power_action(app: tauri::AppHandle, b: State<'_, Shared>, device_id: String, action: String) -> Result<AppState, String> {
    power::parse(&action)?;
    let device = snapshot(&b).devices.into_iter().find(|d| d.id == device_id).ok_or("Unknown device")?;
    if action == "wake" {
        let result = network::wake(&device.mac_address);
        record(&app, &b, &device.name, "turn_on", result.is_ok(), result.clone().err().unwrap_or("Local wake packet sent".into()));
        result?;
    } else if device.is_this_pc {
        record(&app, &b, &device.name, if action == "sleep" { "sleep" } else { "turn_off" }, true, format!("{action} accepted"));
        schedule_power(app.clone(), b.inner().clone(), device.name, action);
    } else {
        if snapshot(&b).connection.status != "connected" {
            return Err("Cloud is disconnected".into());
        }
        let (tx, rx) = oneshot::channel();
        b.outgoing
            .send(Request { value: json!({"type":"action", "request_id":new_id(), "device_id":device_id, "action":action}), reply: tx })
            .await
            .map_err(|_| "Cloud task stopped")?;
        tokio::time::timeout(std::time::Duration::from_secs(6), rx)
            .await
            .map_err(|_| "Cloud command timed out")?
            .map_err(|_| "Cloud disconnected")??;
    }
    Ok(snapshot(&b))
}
fn apply_settings(app: &tauri::AppHandle, settings: &AppSettings) -> Result<(), String> {
    config::validate_settings(settings)?;
    if settings.autostart { app.autolaunch().enable() } else { app.autolaunch().disable() }.map_err(|e| e.to_string())
}
#[tauri::command]
fn save_settings(app: tauri::AppHandle, b: State<'_, Shared>, settings: AppSettings) -> Result<AppState, String> {
    apply_settings(&app, &settings)?;
    let reconnect;
    {
        let mut s = b.saved.lock().unwrap();
        reconnect = s.state.settings.worker_url != settings.worker_url || s.state.settings.api_secret != settings.api_secret;
        s.state.settings = settings;
        config::save(&s)?;
    }
    if reconnect {
        b.reconnect.notify_one();
    }
    publish(&app, &b);
    Ok(snapshot(&b))
}
#[tauri::command]
async fn test_cloud_connection(b: State<'_, Shared>) -> Result<ConnectionTestResult, String> {
    Ok(ws_client::test(snapshot(&b).settings).await)
}
#[tauri::command]
async fn link_amazon(app: tauri::AppHandle, b: State<'_, Shared>) -> Result<AppState, String> {
    let settings = snapshot(&b).settings;
    let name = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "Windows PC".into());
    let secret = link::sign_in(&settings, &name).await?;
    let changed;
    {
        let mut s = b.saved.lock().unwrap();
        let mut next = s.state.settings.clone();
        next.worker_url = link::worker(&next);
        if let Some(secret) = secret {
            next.api_secret = secret;
        }
        config::validate_settings(&next)?;
        changed = next != s.state.settings;
        if changed {
            s.state.settings = next;
            config::save(&s)?;
        }
    }
    if changed {
        b.reconnect.notify_one();
    }
    publish(&app, &b);
    Ok(snapshot(&b))
}
#[tauri::command]
fn clear_activity_log(app: tauri::AppHandle, b: State<'_, Shared>) -> Result<AppState, String> {
    b.saved.lock().unwrap().state.activity.clear();
    queue(&b, json!({"type":"clear"}))?;
    publish(&app, &b);
    Ok(snapshot(&b))
}
#[tauri::command]
fn export_config_json(b: State<'_, Shared>) -> Result<String, String> {
    serde_json::to_string_pretty(&snapshot(&b)).map_err(|e| e.to_string())
}
#[tauri::command]
fn import_config_json(app: tauri::AppHandle, b: State<'_, Shared>, json_str: String) -> Result<AppState, String> {
    let mut imported = config::parse(&json_str)?;
    apply_settings(&app, &imported.state.settings)?;
    {
        let mut s = b.saved.lock().unwrap();
        imported.client_id = s.client_id.clone();
        imported.outbox.clear();
        for d in &imported.state.devices {
            imported.outbox.push(json!({"type":"upsert", "request_id":new_id(), "device":d}));
        }
        config::save(&imported)?;
        *s = imported;
    }
    b.reconnect.notify_one();
    publish(&app, &b);
    Ok(snapshot(&b))
}
fn open(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| open(app)))
        .plugin(tauri_plugin_autostart::Builder::new().args(["--background"]).build())
        .setup(|app| {
            let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png"))?;
            if let Some(window) = app.get_webview_window("main") {
                window.set_icon(icon.clone())?;
            }
            let saved = config::load().map_err(std::io::Error::other)?;
            let (outgoing, rx) = mpsc::channel(32);
            let b = Arc::new(Bridge { saved: Mutex::new(saved), outgoing, reconnect: Notify::new(), changes: Notify::new() });
            apply_settings(app.handle(), &snapshot(&b).settings).map_err(std::io::Error::other)?;
            app.manage(b.clone());
            use tauri::{
                menu::{Menu, MenuItem},
                tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
            };
            let menu = Menu::with_items(
                app,
                &[
                    &MenuItem::with_id(app, "open", "Open Sahsah", true, None::<&str>)?,
                    &MenuItem::with_id(app, "sleep", "Sleep This PC", true, None::<&str>)?,
                    &MenuItem::with_id(app, "shutdown", "Shutdown This PC", true, None::<&str>)?,
                    &MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?,
                ],
            )?;
            TrayIconBuilder::with_id("main")
                .icon(icon)
                .menu(&menu)
                .tooltip("Sahsah — Disconnected")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => open(app),
                    "quit" => app.exit(0),
                    action @ ("sleep" | "shutdown") => {
                        let b = app.state::<Shared>();
                        record(
                            app,
                            &b,
                            "This PC",
                            if action == "sleep" { "sleep" } else { "turn_off" },
                            true,
                            format!("{action} accepted from tray"),
                        );
                        schedule_power(app.clone(), b.inner().clone(), "This PC".into(), action.into());
                    }
                    _ => (),
                })
                .on_tray_icon_event(|tray, event| {
                    if matches!(event, TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. }) {
                        open(tray.app_handle());
                    }
                })
                .build(app)?;
            if std::env::args().any(|a| a == "--background") {
                if let Some(w) = app.get_webview_window("main") {
                    w.hide()?;
                }
            }
            tauri::async_runtime::spawn(ws_client::run(app.handle().clone(), b, rx));
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if snapshot(&window.state::<Shared>()).settings.close_to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                } else {
                    window.app_handle().exit(0);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_state,
            detect_local_pc,
            upsert_device,
            delete_device,
            execute_power_action,
            save_settings,
            test_cloud_connection,
            link_amazon,
            clear_activity_log,
            export_config_json,
            import_config_json
        ])
        .run(tauri::generate_context!())
        .expect("Sahsah could not start");
}
