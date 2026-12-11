use crate::{models::*, network};
use std::{
    fs,
    path::{Path, PathBuf},
};
pub fn path() -> Result<PathBuf, String> {
    Ok(PathBuf::from(std::env::var_os("APPDATA").ok_or("APPDATA is unavailable")?).join("Sahsah/config.json"))
}
pub fn validate_settings(s: &AppSettings) -> Result<(), String> {
    if !s.worker_url.is_empty() {
        let url = reqwest::Url::parse(&s.worker_url).map_err(|_| "Invalid Worker URL")?;
        if url.scheme() != "https"
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || !["", "/"].contains(&url.path())
        {
            return Err("Use an HTTPS Worker origin without path or credentials".into());
        }
    }
    if s.api_secret.len() > 4096 || s.api_secret.chars().any(char::is_control) {
        return Err("Invalid pairing passphrase".into());
    }
    if !["ar", "en"].contains(&s.lang.as_str()) || !["dark", "light"].contains(&s.theme.as_str()) {
        return Err("Invalid language or theme".into());
    }
    Ok(())
}
pub fn validate_device(d: &mut Device) -> Result<(), String> {
    if d.id.is_empty()
        || d.id.len() > 80
        || !d.id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        || d.name.trim().is_empty()
        || d.name.len() > 128
        || d.alexa_name.len() > 128
    {
        return Err("Invalid device id or name".into());
    }
    d.mac_address = network::normalize_mac(&d.mac_address)?;
    if !["ethernet", "wifi"].contains(&d.connection_type.as_str()) {
        return Err("Invalid connection type".into());
    }
    Ok(())
}
pub fn parse(text: &str) -> Result<Saved, String> {
    if text.len() > 1024 * 1024 {
        return Err("Backup exceeds 1 MB".into());
    }
    let mut saved: Saved = serde_json::from_str(text).map_err(|e| e.to_string())?;
    validate_settings(&saved.state.settings)?;
    if saved.state.devices.len() > 32 || saved.outbox.len() > 256 {
        return Err("Too many devices or pending changes".into());
    }
    let mut ids = std::collections::HashSet::new();
    for d in &mut saved.state.devices {
        validate_device(d)?;
        if !ids.insert(d.id.clone()) {
            return Err("Duplicate device id".into());
        }
        d.status = "offline".into();
    }
    if saved.state.devices.iter().filter(|d| d.is_this_pc).count() > 1 {
        return Err("Only one device can be This PC".into());
    }
    saved.state.connection = Connection::default();
    saved.state.activity.truncate(100);
    Ok(saved)
}
pub fn load() -> Result<Saved, String> {
    match fs::read_to_string(path()?) {
        Ok(text) => parse(&text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Saved::default()),
        Err(e) => Err(e.to_string()),
    }
}
pub fn write_to(path: &Path, saved: &Saved) -> Result<(), String> {
    fs::create_dir_all(path.parent().ok_or("Missing config directory")?).map_err(|e| e.to_string())?;
    let temporary = path.with_extension("tmp");
    let bytes = serde_json::to_vec_pretty(saved).map_err(|e| e.to_string())?;
    use std::io::Write;
    let mut f = fs::File::create(&temporary).map_err(|e| e.to_string())?;
    f.write_all(&bytes).and_then(|_| f.sync_all()).map_err(|e| e.to_string())?;
    drop(f);
    use std::os::windows::ffi::OsStrExt;
    use windows::{
        core::PCWSTR,
        Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH},
    };
    let from: Vec<u16> = temporary.as_os_str().encode_wide().chain(Some(0)).collect();
    let to: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    unsafe { MoveFileExW(PCWSTR(from.as_ptr()), PCWSTR(to.as_ptr()), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) }
        .map_err(|e| e.to_string())
}
pub fn save(s: &Saved) -> Result<(), String> {
    write_to(&path()?, s)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn serialization_round_trip() {
        let s = Saved::default();
        let p = parse(&serde_json::to_string(&s).unwrap()).unwrap();
        assert_eq!(p.client_id, s.client_id);
        assert_eq!(p.state.settings, s.state.settings);
    }
    #[test]
    fn rejects_insecure_worker_url() {
        let mut s = AppSettings::default();
        s.worker_url = "http://example.com".into();
        assert!(validate_settings(&s).is_err());
        s.worker_url = "https://example.com/path".into();
        assert!(validate_settings(&s).is_err());
    }
    #[test]
    fn rejects_malformed_import() {
        assert!(parse("{}").is_err());
        assert!(parse("not-json").is_err());
    }
}
