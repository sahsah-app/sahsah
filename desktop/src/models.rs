use serde::{Deserialize, Serialize};
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct AppSettings {
    pub worker_url: String,
    pub api_secret: String,
    pub autostart: bool,
    pub close_to_tray: bool,
    pub lang: String,
    pub theme: String,
}
impl Default for AppSettings {
    fn default() -> Self {
        Self {
            worker_url: String::new(),
            api_secret: String::new(),
            autostart: true,
            close_to_tray: true,
            lang: "ar".into(),
            theme: "dark".into(),
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Connection {
    pub status: String,
    pub latency_ms: Option<u64>,
    pub last_sync: Option<String>,
    pub error: Option<String>,
}
impl Default for Connection {
    fn default() -> Self {
        Self { status: "disconnected".into(), latency_ms: None, last_sync: None, error: None }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub alexa_name: String,
    pub mac_address: String,
    pub connection_type: String,
    pub is_this_pc: bool,
    pub status: String,
    pub sleep_endpoint_enabled: bool,
    pub last_seen: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ActivityEntry {
    pub id: String,
    pub timestamp: String,
    pub device_name: String,
    pub action: String,
    pub source: String,
    pub success: bool,
    pub message: String,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct AppState {
    pub settings: AppSettings,
    pub connection: Connection,
    pub devices: Vec<Device>,
    pub activity: Vec<ActivityEntry>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LocalPcInfo {
    pub hostname: String,
    pub mac_address: String,
    pub connection_type: String,
}
#[derive(Serialize)]
pub struct ConnectionTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub message: String,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Saved {
    #[serde(flatten)]
    pub state: AppState,
    #[serde(default = "new_id")]
    pub client_id: String,
    #[serde(default)]
    pub outbox: Vec<serde_json::Value>,
}
pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}
pub fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}
impl Default for Saved {
    fn default() -> Self {
        Self { state: AppState::default(), client_id: new_id(), outbox: vec![] }
    }
}
impl Saved {
    pub fn identity(&self) -> String {
        self.state.devices.iter().find(|d| d.is_this_pc).map(|d| d.id.clone()).unwrap_or(self.client_id.clone())
    }
}
