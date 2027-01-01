use super::{images::*, types::*};
use crate::{
    frames::FrameStore,
    history::Source,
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

impl Capture {
    // Only an image opened by the capture WebView replaces its current editing
    // session. Loads from other windows still get ordinary, expiring frames.
    pub(super) fn owner(&self, window: &WebviewWindow) -> Reply<Option<String>> {
        if window.label() != "capture" {
            return Ok(None);
        }
        let active = self.0.lock().map_err(|_| busy())?;
        Ok(active.as_ref().map(|s| s.ready.frame.frame_id.clone()))
    }

    pub(crate) fn install(
        &self,
        store: &FrameStore,
        owner: Option<&str>,
        bounds: Rect,
        png: Vec<u8>,
    ) -> Reply<Frame> {
        let Some(id) = owner else {
            return store.insert(bounds, FrameFormat::Png, png).map_err(failure);
        };
        // Encoding and disk reads happen outside this lock. A late completion
        // must not take over a new screenshot or resurrect a dismissed one.
        let mut active = self.0.lock().map_err(|_| busy())?;
        let session = active
            .as_mut()
            .filter(|s| s.ready.frame.frame_id == id)
            .ok_or_else(missing)?;
        let frame = store.replace_live_png(id, bounds, png).map_err(failure)?;
        session.ready.frame = frame.clone();
        session.targets.clear();
        Ok(frame)
    }
}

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
    if let Some(scroll) = app.try_state::<super::scroll::Sessions>() {
        scroll.discard();
    }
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
    if let Some(scroll) = app.try_state::<super::scroll::Sessions>() {
        scroll.discard();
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
fn standalone_image_replaces_only_its_original_capture() {
    let store = FrameStore::default();
    let rect = Rect {
        x: -2,
        y: 5,
        width: 5,
        height: 8,
    };
    let png = b"\x89PNG\r\n\x1a\n".to_vec();
    let original = store.live_png(rect.clone(), png.clone()).unwrap();
    let owner = original.frame_id.clone();
    let session = Capture(Mutex::new(Some(Session {
        ready: Ready {
            frame: original,
            monitors: Vec::new(),
            mode: CaptureMode::Capture,
        },
        targets: Vec::new(),
    })));
    // Even a full store still has space to replace the desktop frame.
    for _ in 0..15 {
        store.live_png(rect.clone(), png.clone()).unwrap();
    }
    assert!(session
        .install(&store, Some(&owner), rect.clone(), Vec::new())
        .is_err());
    assert!(store.get(&owner).is_some());
    let next = session
        .install(&store, Some(&owner), rect.clone(), png.clone())
        .ok()
        .unwrap();
    assert!(store.get(&owner).is_none());
    assert!(session.install(&store, Some(&owner), rect, png).is_err());
    store.release_idle(std::time::Instant::now() + std::time::Duration::from_secs(301));
    assert!(store.get(&next.frame_id).is_some());
    assert_eq!(
        session
            .0
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .ready
            .frame
            .frame_id,
        next.frame_id
    );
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
pub async fn capture_detect_windows(app: AppHandle, input: Option<FrameRef>) -> Reply<Vec<Target>> {
    let Some(input) = input else {
        return Native(app).visible_windows().map_err(failure);
    };
    let state = app.state::<Capture>();
    let active = state.0.lock().map_err(|_| busy())?;
    let session = active
        .as_ref()
        .filter(|s| s.ready.frame.frame_id == input.frame_id)
        .ok_or_else(missing)?;
    Ok(session.targets.clone())
}

#[derive(serde::Deserialize)]
pub struct ControlPoint {
    x: i32,
    y: i32,
}

#[tauri::command]
pub async fn capture_detect_control_at(app: AppHandle, input: ControlPoint) -> Option<Target> {
    // A stalled provider must not block the UI or queue a worker per mouse move.
    static PROBE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let permit = PROBE.try_acquire().ok()?;
    let task = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        Native(app).detect_control_at(input.x, input.y)
    });
    tokio::time::timeout(std::time::Duration::from_millis(350), task)
        .await
        .ok()?
        .ok()
        .flatten()
}
#[tauri::command]
pub async fn capture_save_clipboard(
    app: AppHandle,
    input: Selected,
    png_bytes: Option<Vec<u8>>,
) -> Reply<()> {
    blocking(move || {
        let store = app.state::<FrameStore>();
        let ink = store.is_ink(&input.selection.frame_id);
        let pixels = selected(&store, input.selection, input.png_bytes.or(png_bytes))?;
        let bounds = pixels.bounds.clone();
        let png = encode(&pixels, &FrameFormat::Png);
        Native(app.clone()).write_image(pixels).map_err(failure)?;
        if let Ok(png) = png {
            super::history::archive(
                &app,
                &bounds,
                &png,
                if ink { Source::Ink } else { Source::Capture },
            );
        }
        Ok(())
    })
    .await
}
#[tauri::command]
pub async fn capture_save_file(
    app: AppHandle,
    input: FileInput,
    png_bytes: Option<Vec<u8>>,
    path: Option<PathBuf>,
) -> Reply<String> {
    blocking(move || {
        let ink = app
            .state::<FrameStore>()
            .is_ink(&input.save.selection.frame_id);
        let pixels = selected(
            &app.state::<FrameStore>(),
            input.save.selection,
            input.png_bytes.or(png_bytes),
        )?;
        persist(&app, pixels, input.save.format, input.path.or(path), ink)
    })
    .await
}
