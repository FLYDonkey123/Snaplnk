use crate::ipc::types::{Monitor, Rect, Target};
use tauri::WebviewWindow;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::Native;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::Native;

pub type Result<T> = std::result::Result<T, String>;
pub struct Pixels {
    pub bounds: Rect,
    pub rgba: Vec<u8>,
}

pub trait ScreenCapturer {
    fn monitors(&self) -> Result<Vec<Monitor>> {
        Err("monitor enumeration unsupported".into())
    }
    fn capture_desktop(&self) -> Result<Pixels> {
        Err("desktop capture unsupported".into())
    }
    fn capture_monitor(&self, _id: &str) -> Result<Pixels> {
        Err("monitor capture unsupported".into())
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
    fn elements(&self, _x: i32, _y: i32) -> Result<Vec<Target>> {
        Err("UI element detection unsupported".into())
    }
}

pub trait OverlayController {
    fn set_topmost(&self, w: &WebviewWindow, on: bool) -> tauri::Result<()> {
        w.set_always_on_top(on)
    }
    fn set_click_through(&self, w: &WebviewWindow, on: bool) -> tauri::Result<()> {
        w.set_ignore_cursor_events(on)
    }
    fn skip_taskbar(&self, w: &WebviewWindow, on: bool) -> tauri::Result<()> {
        w.set_skip_taskbar(on)
    }
    fn show_without_focus(&self, _w: &WebviewWindow) -> Result<()> {
        Err("nonactivating display unsupported".into())
    }
}

pub trait SecretStore {
    fn set(&self, _id: &str, _value: &str) -> Result<()> {
        Err("credential storage unsupported".into())
    }
    fn get(&self, _id: &str) -> Result<Option<String>> {
        Err("credential storage unsupported".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Displays;
    impl ScreenCapturer for Displays {
        fn monitors(&self) -> Result<Vec<Monitor>> {
            Ok([(-1920, 0), (0, -200)]
                .into_iter()
                .map(|(x, y)| Monitor {
                    id: x.to_string(),
                    name: String::new(),
                    primary: x == 0,
                    scale_factor: 1.5,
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
