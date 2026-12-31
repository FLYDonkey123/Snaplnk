use super::*;
use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOWNOACTIVATE};

pub struct Native(pub tauri::AppHandle);
impl ScreenCapturer for Native {
    fn monitors(&self) -> Result<Vec<Monitor>> {
        let primary = self.0.primary_monitor().map_err(|e| e.to_string())?;
        Ok(self
            .0
            .available_monitors()
            .map_err(|e| e.to_string())?
            .into_iter()
            .enumerate()
            .map(|(index, m)| {
                let p = m.position();
                let s = m.size();
                Monitor {
                    id: index.to_string(),
                    name: m.name().cloned().unwrap_or_default(),
                    bounds: Rect {
                        x: p.x,
                        y: p.y,
                        width: s.width,
                        height: s.height,
                    },
                    scale_factor: m.scale_factor(),
                    primary: primary
                        .as_ref()
                        .is_some_and(|a| a.position() == p && a.name() == m.name()),
                }
            })
            .collect())
    }
}
impl WindowDetector for Native {}
impl OverlayController for Native {
    fn show_without_focus(&self, w: &WebviewWindow) -> Result<()> {
        let hwnd = w.hwnd().map_err(|e| e.to_string())?;
        // SAFETY: the borrowed Tauri window owns this HWND for this call.
        unsafe {
            ShowWindow(hwnd.0 as _, SW_SHOWNOACTIVATE);
        }
        Ok(())
    }
}
fn entry(id: &str) -> Result<keyring::Entry> {
    keyring::Entry::new("app.snapink.desktop", id).map_err(|_| "credential unavailable".into())
}
impl SecretStore for Native {
    fn set(&self, id: &str, value: &str) -> Result<()> {
        entry(id)?
            .set_password(value)
            .map_err(|_| "credential write failed".into())
    }
    fn get(&self, id: &str) -> Result<Option<String>> {
        match entry(id)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err("credential read failed".into()),
        }
    }
}
