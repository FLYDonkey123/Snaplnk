use super::{
    images::{blocking, failure, invalid, Reply},
    translate::Streams,
};
use crate::{
    platform::{Clipboard, Native, OverlayController},
    windows,
};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BubbleSession {
    session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    notice: Option<String>,
    text: String,
    x: i32,
    y: i32,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct TranslatePrefill {
    text: String,
}

// Scope cold-start data to the native window instance. Repeated mounts may
// read it until the window closes, even if the first listener was torn down.
#[derive(Default)]
struct Sessions {
    bubble: Option<(u64, BubbleSession)>,
    prefill: Option<(u64, TranslatePrefill)>,
}
impl Sessions {
    fn release(&mut self, label: &str, owner: u64) {
        match label {
            "bubble" => {
                self.bubble.take_if(|(id, _)| *id == owner);
            }
            "translate" => {
                self.prefill.take_if(|(id, _)| *id == owner);
            }
            _ => {}
        }
    }
}
fn read_owned<T: Clone>(slot: &Option<(u64, T)>, owner: u64) -> Option<T> {
    slot.as_ref()
        .filter(|(id, _)| *id == owner)
        .map(|(_, value)| value.clone())
}

#[derive(Default)]
pub struct CurrentBubble {
    copying: tokio::sync::Mutex<()>,
    sessions: Mutex<Sessions>,
}

pub fn release(app: &AppHandle, label: &str, owner: u64) {
    if let Some(state) = app.try_state::<CurrentBubble>() {
        if let Ok(mut sessions) = state.sessions.lock() {
            sessions.release(label, owner);
        }
    }
    if let Some(streams) = app.try_state::<Streams>() {
        streams.cancel(label, None);
    }
}

#[tauri::command]
pub fn bubble_get_session(window: WebviewWindow) -> Option<BubbleSession> {
    if window.label() != "bubble" {
        return None;
    }
    let owner = windows::instance(window.app_handle(), "bubble")?;
    let state = window.state::<CurrentBubble>();
    let sessions = state.sessions.lock().ok()?;
    read_owned(&sessions.bubble, owner)
}

#[tauri::command]
pub fn translate_get_prefill(window: WebviewWindow) -> Option<TranslatePrefill> {
    if window.label() != "translate" {
        return None;
    }
    let owner = windows::instance(window.app_handle(), "translate")?;
    let state = window.state::<CurrentBubble>();
    let sessions = state.sessions.lock().ok()?;
    read_owned(&sessions.prefill, owner)
}

fn hide(app: &AppHandle, label: &'static str) -> Reply<()> {
    if let Some(owner) = windows::instance(app, label) {
        if let Some(window) = app.get_webview_window(label) {
            window.hide().map_err(failure)?;
            windows::hidden(app, label);
        }
        release(app, label, owner);
    }
    Ok(())
}

#[tauri::command]
pub fn bubble_close(app: AppHandle) -> Reply<()> {
    hide(&app, "bubble")
}

async fn present(
    app: &AppHandle,
    label: &'static str,
    display: impl FnOnce(&AppHandle, WebviewWindow, u64) -> Reply<()> + Send + 'static,
) -> Reply<()> {
    let waiting = app.clone();
    if !blocking(move || Ok(windows::before_open(&waiting, label))).await? {
        return Err(failure("翻译窗口正在释放"));
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let result = (|| {
            let window = windows::obtain(&handle, label).map_err(failure)?;
            let owner =
                windows::instance(&handle, label).ok_or_else(|| failure("翻译窗口不可用"))?;
            release(&handle, label, owner);
            if let Err(e) = display(&handle, window, owner) {
                let _ = hide(&handle, label);
                return Err(e);
            }
            Ok(())
        })();
        let _ = tx.send(result);
    })
    .map_err(failure)?;
    rx.await.map_err(failure)?
}

pub async fn trigger(app: AppHandle) -> Reply<()> {
    // Ignore key repeats while another copy/restore sequence is in flight.
    let state = app.state::<CurrentBubble>();
    let Ok(_guard) = state.copying.try_lock() else {
        return Ok(());
    };
    let native = Native(app.clone());
    let (text, notice) = match blocking(move || Ok(native.selected_text())).await? {
        Ok(Some(text)) => (text, None),
        Ok(None) => return Ok(()),
        Err(reason) => (
            String::new(),
            Some(if reason.starts_with("剪贴板") {
                reason
            } else {
                "无法安全读取剪贴板，请稍后重试。".into()
            }),
        ),
    };
    present(&app, "bubble", move |app, window, owner| {
        let bounds = Native(app.clone()).place_bubble(&window).map_err(failure)?;
        let session = BubbleSession {
            notice,
            session_id: uuid::Uuid::new_v4().to_string(),
            text,
            x: bounds.x,
            y: bounds.y,
        };
        app.state::<CurrentBubble>()
            .sessions
            .lock()
            .map_err(|_| failure("划词会话不可用"))?
            .bubble = Some((owner, session.clone()));
        windows::show(window).map_err(failure)?;
        app.emit_to("bubble", "bubble:session", &session)
            .map_err(failure)
    })
    .await
}

#[tauri::command]
pub async fn bubble_expand_to_translate(app: AppHandle, input: TranslatePrefill) -> Reply<()> {
    if input.text.trim().is_empty() {
        return Err(invalid("待译文本不能为空"));
    }
    hide(&app, "bubble")?;
    present(&app, "translate", move |app, window, owner| {
        app.state::<CurrentBubble>()
            .sessions
            .lock()
            .map_err(|_| failure("翻译会话不可用"))?
            .prefill = Some((owner, input.clone()));
        windows::show(window).map_err(failure)?;
        app.emit_to("translate", "translate:prefill", &input)
            .map_err(failure)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn repeated_cold_reads_survive_an_old_bubble_destroy() {
        let mut state = Sessions::default();
        for id in [1, 2] {
            state.bubble = Some((
                id,
                BubbleSession {
                    notice: None,
                    session_id: id.to_string(),
                    text: "选词".into(),
                    x: -1600,
                    y: 320,
                },
            ));
        }
        state.release("bubble", 1);
        assert!(read_owned(&state.bubble, 1).is_none());
        for _ in 0..2 {
            assert_eq!(
                json!(read_owned(&state.bubble, 2)),
                json!({"sessionId":"2", "text":"选词", "x":-1600, "y":320})
            );
        }
        state.release("bubble", 2);
        assert!(state.bubble.is_none());
    }

    #[test]
    fn translate_prefill_is_bound_to_its_own_window_until_close() {
        let input: TranslatePrefill = serde_json::from_value(json!({"text":"Hello 世界"})).unwrap();
        let mut state = Sessions {
            prefill: Some((3, input)),
            ..Default::default()
        };
        state.release("bubble", 3);
        state.release("translate", 2);
        assert!(read_owned(&state.prefill, 2).is_none());
        assert_eq!(
            json!(read_owned(&state.prefill, 3)),
            json!({"text":"Hello 世界"})
        );
        state.release("translate", 3);
        assert!(read_owned(&state.prefill, 3).is_none());
    }
}
