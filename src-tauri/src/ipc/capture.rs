use super::{images::*, types::*};
use crate::{
    frames::FrameStore,
    platform::{Clipboard, Display, Native, OverlayController, ScreenCapturer, WindowDetector},
};
use std::{path::PathBuf, sync::Mutex};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

#[derive(Clone, serde::Serialize)]
struct Ready {
    #[serde(flatten)]
    frame: Frame,
    monitors: Vec<Display>,
    mode: CaptureMode,
}
struct Session {
    ready: Ready,
    targets: Vec<Target>,
}
#[derive(Default)]
pub struct Capture(Mutex<Option<Session>>);

fn present(window: &WebviewWindow, ready: &Ready) -> Reply<()> {
    window
        .emit_to("capture", "capture:ready", ready)
        .map_err(failure)?;
    window.show().map_err(failure)?;
    window.set_focus().map_err(failure)
}

pub fn start(app: &AppHandle, input: CaptureStart) -> Reply<Frame> {
    let state = app.state::<Capture>();
    let mut active = state.0.try_lock().map_err(|_| busy())?;
    let window = app.get_webview_window("capture").ok_or_else(missing)?;
    let native = Native(app.clone());
    // A repeated shortcut may follow a dock/DPI change. Never capture our old overlay.
    if active.is_some() {
        window.hide().map_err(failure)?;
        if let Some(previous) = active.take() {
            app.state::<FrameStore>()
                .remove(&previous.ready.frame.frame_id);
        }
        native.flush_desktop().map_err(failure)?;
    }
    let monitors = native.displays().map_err(failure)?;
    let pixels = match input.monitor_id {
        Some(id) => {
            if !monitors.iter().any(|m| m.monitor.id == id) {
                return Err(missing());
            }
            native.capture_monitor(&id)
        }
        None => native.capture_desktop(),
    }
    .map_err(failure)?;
    let targets = native.visible_windows().unwrap_or_default();
    let bytes = encode(&pixels, &FrameFormat::Png)?;
    let store = app.state::<FrameStore>();
    let frame = store.live_png(pixels.bounds, bytes).map_err(failure)?;
    let ready = Ready {
        frame: frame.clone(),
        monitors,
        mode: input.mode,
    };
    let show = || -> Reply<()> {
        native
            .place_physical(&window, &frame.bounds)
            .map_err(failure)?;
        present(&window, &ready)
    };
    if let Err(e) = show() {
        let _ = window.hide();
        store.remove(&frame.frame_id);
        return Err(e);
    }
    *active = Some(Session { ready, targets });
    Ok(frame)
}

pub fn busy() -> IpcError {
    IpcError {
        code: ErrorCode::Conflict,
        message: "operation in progress".into(),
    }
}
pub fn close(app: &AppHandle, id: Option<&str>) -> Reply<()> {
    let state = app.state::<Capture>();
    // Serialize Esc behind a pending capture so it cannot reopen after Esc.
    let mut active = state.0.lock().unwrap_or_else(|e| e.into_inner());
    if let (Some(session), Some(requested)) = (active.as_ref(), id.filter(|s| !s.trim().is_empty()))
    {
        if requested != session.ready.frame.frame_id {
            return Err(missing());
        }
    }
    let hidden = app
        .get_webview_window("capture")
        .map_or(Ok(()), |w| w.hide().map_err(failure));
    if let Some(session) = active.take() {
        let current = session.ready.frame.frame_id;
        app.state::<FrameStore>().remove(&current);
        let _ = app.emit("capture:closed", FrameRef { frame_id: current });
    }
    hidden
}

#[tauri::command]
pub async fn capture_start(app: AppHandle, input: CaptureStart) -> Reply<Frame> {
    start(&app, input)
}
#[tauri::command]
pub async fn capture_close(app: AppHandle, input: Option<CloseInput>) -> Reply<()> {
    close(&app, input.as_ref().and_then(|v| v.frame_id.as_deref()))
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseInput {
    frame_id: Option<String>,
}

#[cfg(test)]
#[test]
fn close_accepts_absent_null_and_blank_ids() {
    for json in [
        r#"{}"#,
        r#"{"frameId":null}"#,
        r#"{"frameId":""}"#,
        r#"{"frameId":"   "}"#,
    ] {
        let input: CloseInput = serde_json::from_str(json).unwrap();
        assert!(input
            .frame_id
            .as_deref()
            .unwrap_or_default()
            .trim()
            .is_empty());
    }
}
#[tauri::command]
pub async fn capture_detect_windows(app: AppHandle, input: FrameRef) -> Reply<Vec<Target>> {
    let state = app.state::<Capture>();
    let active = state.0.lock().map_err(|_| busy())?;
    let session = active
        .as_ref()
        .filter(|s| s.ready.frame.frame_id == input.frame_id)
        .ok_or_else(missing)?;
    Ok(session.targets.clone())
}
#[tauri::command]
pub async fn capture_save_clipboard(
    app: AppHandle,
    input: Selected,
    png_bytes: Option<Vec<u8>>,
) -> Reply<()> {
    let pixels = selected(
        &app.state::<FrameStore>(),
        input.selection,
        input.png_bytes.or(png_bytes),
    )?;
    Native(app).write_image(pixels).map_err(failure)
}
#[tauri::command]
pub async fn capture_save_file(
    app: AppHandle,
    input: FileInput,
    png_bytes: Option<Vec<u8>>,
    path: Option<PathBuf>,
) -> Reply<String> {
    let ink = app
        .state::<FrameStore>()
        .is_ink(&input.save.selection.frame_id);
    let pixels = selected(
        &app.state::<FrameStore>(),
        input.save.selection,
        input.png_bytes.or(png_bytes),
    )?;
    persist(&app, pixels, input.save.format, input.path.or(path), ink)
}
