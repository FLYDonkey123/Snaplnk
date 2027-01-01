use super::*;
pub struct Native(pub tauri::AppHandle);
impl Native {
    pub fn open_github(_: &reqwest::Url) -> Result<()> {
        Err("当前平台尚未支持打开浏览器".into())
    }
    pub fn notice(message: &str) {
        eprintln!("SnapInk: {message}");
    }
    pub fn confirm_update(_: &str) -> bool {
        false
    }
}
impl ScreenCapturer for Native {}
impl WindowDetector for Native {}
impl OverlayController for Native {}

impl Clipboard for Native {}
