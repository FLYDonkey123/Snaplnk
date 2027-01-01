use crate::ipc::types::{Monitor, Rect, Target};
use tauri::WebviewWindow;

#[cfg(target_os = "windows")]
mod windows;
#[cfg(windows)]
pub(crate) use windows::preview::{Escape, Preview};
#[cfg(target_os = "windows")]
pub use windows::Native;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::Native;

pub type Result<T> = std::result::Result<T, String>;
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Display {
    #[serde(flatten)]
    pub monitor: Monitor,
    pub work_area: Rect,
}
pub fn byte_len(bounds: &Rect) -> Result<usize> {
    let n = u64::from(bounds.width) * u64::from(bounds.height);
    if n == 0 || n > 64 * 1024 * 1024 {
        return Err("image exceeds 64 megapixels or is empty".into());
    }
    Ok(n as usize * 4)
}
pub trait Clipboard {
    fn selected_text(&self) -> Result<Option<String>> {
        Ok(None)
    }
    fn read_image(&self) -> Result<Option<Pixels>> {
        Err("image clipboard unsupported".into())
    }
    fn write_image(&self, _image: Pixels) -> Result<()> {
        Err("image clipboard unsupported".into())
    }
}
pub struct Pixels {
    pub bounds: Rect,
    pub rgba: Vec<u8>,
}

pub trait ScreenCapturer {
    fn displays(&self) -> Result<Vec<Display>> {
        Err("display enumeration unsupported".into())
    }
    fn monitors(&self) -> Result<Vec<Monitor>> {
        Err("monitor enumeration unsupported".into())
    }
    fn capture_desktop(&self) -> Result<Pixels> {
        Err("desktop capture unsupported".into())
    }
    fn capture_monitor(&self, _id: &str) -> Result<Pixels> {
        Err("monitor capture unsupported".into())
    }
    fn capture_scroll(&self, _bounds: &Rect, _wheel_delta: Option<i32>) -> Result<Pixels> {
        Err("scroll capture unsupported".into())
    }
    fn desktop_bounds(&self) -> Result<Rect> {
        let monitors = self.monitors()?;
        let mut iter = monitors.iter().map(|m| &m.bounds);
        let first = iter.next().ok_or("no displays")?;
        let mut bounds = first.clone();
        for rect in iter {
            let x = bounds.x.min(rect.x);
            let y = bounds.y.min(rect.y);
            let right = (i64::from(bounds.x) + i64::from(bounds.width))
                .max(i64::from(rect.x) + i64::from(rect.width));
            let bottom = (i64::from(bounds.y) + i64::from(bounds.height))
                .max(i64::from(rect.y) + i64::from(rect.height));
            bounds = Rect {
                x,
                y,
                width: (right - i64::from(x))
                    .try_into()
                    .map_err(|_| "width overflow")?,
                height: (bottom - i64::from(y))
                    .try_into()
                    .map_err(|_| "height overflow")?,
            };
        }
        Ok(bounds)
    }
}

pub trait WindowDetector {
    fn visible_windows(&self) -> Result<Vec<Target>> {
        Err("window detection unsupported".into())
    }
    fn detect_control_at(&self, _x: i32, _y: i32) -> Option<Target> {
        None
    }
}

pub(crate) const BUBBLE_SIZE: (f64, f64) = (372., 390.);

pub trait OverlayController {
    fn place_bubble(&self, _window: &WebviewWindow) -> Result<Rect> {
        Err("selection bubble unsupported".into())
    }
    fn foreground(&self) -> usize {
        0
    }
    fn ink_mode(
        &self,
        _board: &WebviewWindow,
        _tools: &WebviewWindow,
        _pass: bool,
        _previous: usize,
    ) -> Result<()> {
        Err("annotation unsupported".into())
    }
    fn flush_desktop(&self) -> Result<()> {
        Ok(())
    }
    fn place_physical(&self, _w: &WebviewWindow, _bounds: &Rect) -> Result<()> {
        Err("physical window positioning unsupported".into())
    }
    fn hide_overlay(&self, w: &WebviewWindow) -> Result<()> {
        w.hide().map_err(|e| e.to_string())
    }
    fn set_topmost(&self, w: &WebviewWindow, on: bool) -> tauri::Result<()> {
        w.set_always_on_top(on)
    }
    fn set_click_through(&self, w: &WebviewWindow, on: bool) -> Result<()> {
        w.set_ignore_cursor_events(on).map_err(|e| e.to_string())
    }
    fn set_opacity(&self, _w: &WebviewWindow, _opacity: f64) -> Result<()> {
        Err("window opacity unsupported".into())
    }
    fn skip_taskbar(&self, w: &WebviewWindow, on: bool) -> tauri::Result<()> {
        w.set_skip_taskbar(on)
    }
    fn show_without_focus(&self, _w: &WebviewWindow) -> Result<()> {
        Err("nonactivating display unsupported".into())
    }
}

pub trait SecretStore {
    fn delete(&self, id: &str) -> Result<()>;
    fn set(&self, _id: &str, _value: &str) -> Result<()> {
        Err("credential storage unsupported".into())
    }
    fn get(&self, _id: &str) -> Result<Option<String>> {
        Err("credential storage unsupported".into())
    }
}

fn entry(id: &str) -> Result<keyring::Entry> {
    keyring::Entry::new("app.snapink.desktop", id).map_err(|_| "credential unavailable".into())
}
impl SecretStore for Native {
    fn delete(&self, id: &str) -> Result<()> {
        match entry(id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("无法删除系统凭据".into()),
        }
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "requires an unlocked system credential vault"]
    fn temporary_vault_roundtrip() {
        let id = crate::config::credential_name(
            &format!("smoke-{}", uuid::Uuid::new_v4()),
            &crate::config::endpoint("https://example.invalid/v1").unwrap(),
        );
        let item = entry(&id).unwrap();
        assert!(matches!(item.get_password(), Err(keyring::Error::NoEntry)));
        item.set_password("snapink-test-only").unwrap();
        let read = item.get_password();
        item.delete_credential().unwrap();
        assert!(read.is_ok_and(|s| s == "snapink-test-only"));
        assert!(matches!(item.get_password(), Err(keyring::Error::NoEntry)));
    }
    struct Displays;
    impl ScreenCapturer for Displays {
        fn monitors(&self) -> Result<Vec<Monitor>> {
            Ok([(-1920, 0), (0, -200)]
                .into_iter()
                .map(|(x, y)| Monitor {
                    id: x.to_string(),
                    name: String::new(),
                    primary: x == 0,
                    scale_factor: if x == 0 { 1.5 } else { 1.25 },
                    bounds: Rect {
                        x,
                        y,
                        width: 1920,
                        height: 1080,
                    },
                })
                .collect())
        }
    }
    #[test]
    fn bounds_use_physical_pixels_and_negative_origins() {
        let bounds = Displays.desktop_bounds().unwrap();
        assert_eq!(
            (bounds.x, bounds.y, bounds.width, bounds.height),
            (-1920, -200, 3840, 1280)
        );
    }
}
