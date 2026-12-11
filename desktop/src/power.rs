#[derive(Debug, PartialEq)]
pub enum Action {
    Shutdown,
    Sleep,
    Wake,
}
pub fn parse(action: &str) -> Result<Action, String> {
    match action {
        "shutdown" => Ok(Action::Shutdown),
        "sleep" => Ok(Action::Sleep),
        "wake" => Ok(Action::Wake),
        _ => Err("Unknown power action".into()),
    }
}
pub fn execute(action: &str) -> Result<(), String> {
    match parse(action)? {
        Action::Shutdown => {
            use std::os::windows::process::CommandExt;
            let root = std::env::var_os("SystemRoot").ok_or("SystemRoot missing")?;
            let result = std::process::Command::new(std::path::PathBuf::from(root).join("System32/shutdown.exe"))
                .args(["/s", "/t", "0"])
                .creation_flags(0x08000000)
                .status()
                .map_err(|e| e.to_string())?;
            if !result.success() {
                return Err(format!("Windows rejected shutdown: {result}"));
            }
            Ok(())
        }
        Action::Sleep => {
            if unsafe { windows::Win32::System::Power::SetSuspendState(false, false, false) } {
                Ok(())
            } else {
                Err(std::io::Error::last_os_error().to_string())
            }
        }
        Action::Wake => Err("Wake requires a MAC address".into()),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_only_fixed_actions() {
        assert_eq!(parse("shutdown").unwrap(), Action::Shutdown);
        assert_eq!(parse("sleep").unwrap(), Action::Sleep);
        assert_eq!(parse("wake").unwrap(), Action::Wake);
        for s in ["restart", "shutdown /f", "sleep;echo unsafe"] {
            assert!(parse(s).is_err());
        }
    }
    #[test]
    fn wake_cannot_execute_os_command() {
        assert!(execute("wake").is_err());
    }
}
