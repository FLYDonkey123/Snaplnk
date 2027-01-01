use super::{
    capture::{busy, Capture, SourceRef},
    images::*,
    types::*,
};
use crate::{
    frames::FrameStore,
    platform::{Native, ScreenCapturer},
    scroll_capture::ScrollCapture,
};
use serde::{Deserialize, Serialize};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

#[derive(Deserialize)]
pub struct Start {
    source: SourceRef,
    rect: Rect,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRef {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    session_id: String,
    wheel_delta: Option<i32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    session_id: String,
    frames_count: u32,
    total_height: u32,
    finished: bool,
}

struct Session {
    source: SourceRef,
    id: String,
    capture: ScrollCapture,
    touched: Instant,
}

impl Session {
    fn progress(&self) -> Progress {
        Progress {
            session_id: self.id.clone(),
            frames_count: self.capture.frames_count,
            total_height: self.capture.height(),
            finished: self.capture.finished,
        }
    }
}

// The desktop has one cursor. Serialize input, capture, and stitching, and
// never let a stale cancel/finish consume a newer capture.
#[derive(Default, Clone)]
pub struct Sessions(Arc<Mutex<Option<Session>>>);

fn unknown() -> IpcError {
    IpcError {
        code: ErrorCode::NotFound,
        message: "scroll capture session unavailable".into(),
    }
}

impl Sessions {
    fn take(&self, id: &str) -> Reply<Session> {
        let mut slot = self.0.lock().map_err(|_| busy())?;
        if !slot.as_ref().is_some_and(|s| s.id == id) {
            return Err(unknown());
        }
        slot.take().ok_or_else(unknown)
    }

    pub(crate) fn release_idle(&self, now: Instant) {
        if let Ok(mut slot) = self.0.try_lock() {
            if slot.as_ref().is_some_and(|s| {
                now.saturating_duration_since(s.touched) >= Duration::from_secs(300)
            }) {
                slot.take();
            }
        }
    }

    pub(crate) fn discard(&self) {
        if let Ok(mut slot) = self.0.lock() {
            slot.take();
        }
    }
}

#[tauri::command]
pub async fn scroll_capture_start(
    app: AppHandle,
    window: tauri::WebviewWindow,
    input: Start,
) -> Reply<SessionRef> {
    blocking(move || {
        if window.label() != "capture" {
            return Err(missing());
        }
        app.state::<Capture>().editing(&input.source, || {
            ScrollCapture::check_rect(&input.rect).map_err(|e| invalid(&e))?;
            let sessions = app.state::<Sessions>();
            let mut slot = sessions.0.try_lock().map_err(|_| busy())?;
            if slot.is_some() {
                return Err(busy());
            }
            let first = Native(app.clone())
                .capture_scroll(&input.rect, None)
                .map_err(failure)?;
            let session_id = uuid::Uuid::new_v4().to_string();
            *slot = Some(Session {
                source: input.source.clone(),
                id: session_id.clone(),
                capture: ScrollCapture::new(first).map_err(failure)?,
                touched: Instant::now(),
            });
            Ok(SessionRef { session_id })
        })
    })
    .await
}

#[tauri::command]
pub async fn scroll_capture_step(app: AppHandle, input: Step) -> Reply<Progress> {
    blocking(move || {
        let sessions = app.state::<Sessions>();
        let mut slot = sessions.0.try_lock().map_err(|_| busy())?;
        let session = slot
            .as_mut()
            .filter(|s| s.id == input.session_id)
            .ok_or_else(unknown)?;
        if !session.capture.finished {
            let next = Native(app.clone())
                .capture_scroll(
                    session.capture.rect(),
                    Some(input.wheel_delta.unwrap_or(-360)),
                )
                .map_err(failure)?;
            session.capture.append(next).map_err(failure)?;
        }
        session.touched = Instant::now();
        Ok(session.progress())
    })
    .await
}

#[tauri::command]
pub async fn scroll_capture_finish(
    app: AppHandle,
    window: tauri::WebviewWindow,
    input: SessionRef,
) -> Reply<FrameSize> {
    blocking(move || {
        let capture = app.state::<super::capture::Capture>();
        if window.label() != "capture" {
            return Err(missing());
        }
        let session = app.state::<Sessions>().take(&input.session_id)?;
        let pixels = session.capture.into_pixels();
        let png = encode(&pixels, &FrameFormat::Png)?;
        drop(pixels.rgba);
        let frame = capture.stage(
            &app.state::<FrameStore>(),
            Some(&session.source),
            pixels.bounds,
            png,
            true,
        )?;
        Ok(frame.into())
    })
    .await
}

#[tauri::command]
pub async fn scroll_capture_cancel(app: AppHandle, input: SessionRef) -> Reply<()> {
    blocking(move || app.state::<Sessions>().take(&input.session_id).map(drop)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::Pixels;
    use serde_json::json;

    fn active() -> Session {
        let first = Pixels {
            bounds: Rect {
                x: -15,
                y: 0,
                width: 12,
                height: 8,
            },
            rgba: vec![0; 12 * 8 * 4],
        };
        Session {
            source: SourceRef {
                frame_id: "f".into(),
                request_id: "r".into(),
                sequence: 1,
            },
            id: "s".into(),
            capture: ScrollCapture::new(first).unwrap(),
            touched: Instant::now(),
        }
    }

    #[test]
    fn cancel_drops_buffers_and_stale_id_cannot_cancel_new_capture() {
        let sessions = Sessions::default();
        *sessions.0.lock().unwrap() = Some(active());
        assert!(sessions.take("old").is_err());
        assert!(sessions.take("s").map(drop).is_ok());
        assert!(sessions.0.lock().unwrap().is_none());
        assert!(sessions.take("s").is_err());
        *sessions.0.lock().unwrap() = Some(active());
        sessions.release_idle(Instant::now() + Duration::from_secs(301));
        assert!(sessions.0.lock().unwrap().is_none());
    }

    #[test]
    fn scroll_wire_contract() {
        let start: Start =
            serde_json::from_value(json!({"source":{"sequence":1,"requestId":"r","frameId":"f"},"rect":{"x":-15,"y":0,"width":12,"height":8}})).unwrap();
        assert_eq!(start.rect.x, -15);
        let id = json!({"sessionId":"s"});
        let session: SessionRef = serde_json::from_value(id.clone()).unwrap();
        assert_eq!(serde_json::to_value(session).unwrap(), id);
        let step: Step = serde_json::from_value(id).unwrap();
        assert!(step.wheel_delta.is_none());
        let step: Step =
            serde_json::from_value(json!({"sessionId":"s","wheelDelta":-120})).unwrap();
        assert_eq!(step.wheel_delta, Some(-120));
        assert_eq!(
            serde_json::to_value(active().progress()).unwrap(),
            json!({"sessionId":"s","framesCount":1,"totalHeight":8,"finished":false})
        );
        let frame = FrameSize::from(Frame {
            frame_id: "f".into(),
            bounds: start.rect,
            format: FrameFormat::Png,
        });
        assert_eq!(
            serde_json::to_value(frame).unwrap(),
            json!({"frameId":"f","width":12,"height":8})
        );
    }
}
