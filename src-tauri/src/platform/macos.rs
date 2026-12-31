use super::*;
pub struct Native(pub tauri::AppHandle);
impl ScreenCapturer for Native {}
impl WindowDetector for Native {}
impl OverlayController for Native {}
impl SecretStore for Native {}
impl Clipboard for Native {}
