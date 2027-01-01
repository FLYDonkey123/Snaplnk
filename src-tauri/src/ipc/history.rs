use super::{
    capture::{Capture, SourceRef},
    images::*,
    types::*,
};
use crate::{
    frames::FrameStore,
    history::{History, HistoryItem, Source},
};
use tauri::{AppHandle, Manager};

#[derive(serde::Deserialize)]
pub struct HistoryRef {
    id: String,
    source: Option<SourceRef>,
}

fn error(e: std::io::Error) -> IpcError {
    match e.kind() {
        std::io::ErrorKind::NotFound => IpcError {
            code: ErrorCode::NotFound,
            message: "history item unavailable".into(),
        },
        _ => failure(e),
    }
}

// Called on blocking workers after the primary operation succeeded. A full or
// unavailable history directory must not turn a successful copy/save into a failure.
pub(super) fn archive(app: &AppHandle, bounds: &Rect, png: &[u8], source: Source) {
    if let Some(history) = app.try_state::<History>() {
        if let Err(e) = history.archive(bounds, png, source) {
            eprintln!("SnapInk: cannot archive screenshot ({})", e.kind());
        }
    }
}

pub(super) fn archive_frame(app: &AppHandle, id: &str, source: Source) {
    if let Some((frame, png)) = app.state::<FrameStore>().get(id) {
        archive(app, &frame.bounds, &png, source);
    }
}

#[tauri::command]
pub async fn history_list(app: AppHandle) -> Reply<Vec<HistoryItem>> {
    blocking(move || app.state::<History>().list().map_err(error)).await
}

#[tauri::command]
pub async fn history_load_frame(
    app: AppHandle,
    window: tauri::WebviewWindow,
    input: HistoryRef,
) -> Reply<FrameSize> {
    blocking(move || {
        let capture = app.state::<Capture>();
        let owner = if window.label() == "capture" {
            let source = input.source.as_ref().ok_or_else(missing)?;
            capture.editing(source, || Ok(()))?;
            Some(source)
        } else {
            None
        };
        let (bounds, png) = app.state::<History>().load(&input.id).map_err(error)?;
        capture
            .install(&app.state::<FrameStore>(), owner, bounds, png)
            .map(FrameSize::from)
    })
    .await
}

#[tauri::command]
pub async fn history_delete(app: AppHandle, input: HistoryRef) -> Reply<()> {
    blocking(move || app.state::<History>().delete(&input.id).map_err(error)).await
}

#[tauri::command]
pub async fn history_clear(app: AppHandle) -> Reply<()> {
    blocking(move || app.state::<History>().clear().map_err(error)).await
}
