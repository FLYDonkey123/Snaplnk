use super::{capture::busy, images::*, types::*};
use crate::{
    frames::FrameStore,
    platform::{Clipboard, Display, Native, OverlayController, ScreenCapturer},
    windows::obtain,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

const BOARD: &str = "annotation";
const TOOLS: &str = "annotation-toolbar";

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Board {
    Transparent,
    Whiteboard,
    Blackboard,
}

#[derive(Clone, PartialEq, Serialize)]
pub struct AnnotationState {
    active: bool,
    mode: AnnotationMode,
    visible: bool,
    board: Board,
}
impl Default for AnnotationState {
    fn default() -> Self {
        Self {
            active: false,
            mode: AnnotationMode::Draw,
            visible: true,
            board: Board::Transparent,
        }
    }
}
impl AnnotationState {
    fn toggled(&self) -> Self {
        Self {
            active: !self.active,
            ..Default::default()
        }
    }
    fn action(&self, event: &Value) -> Reply<Self> {
        let mut next = self.clone();
        let kind = event
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| invalid("expected action type"))?;
        let value = |key: &str| {
            event
                .get("value")
                .or_else(|| event.get(key))
                .cloned()
                .unwrap_or_default()
        };
        match kind {
            "setSurface" => {
                next.board = serde_json::from_value(value("surface"))
                    .map_err(|_| invalid("invalid surface"))?
            }
            "cycleSurface" => {
                next.board = match self.board {
                    Board::Transparent => Board::Whiteboard,
                    Board::Whiteboard => Board::Blackboard,
                    Board::Blackboard => Board::Transparent,
                }
            }
            "toggleInkHidden" => {
                next.visible = !event
                    .get("hidden")
                    .and_then(Value::as_bool)
                    .unwrap_or(self.visible)
            }
            "setBoard" | "board" => {
                next.board =
                    serde_json::from_value(value("board")).map_err(|_| invalid("invalid board"))?
            }
            "setVisible" | "visible" => {
                next.visible = value("visible")
                    .as_bool()
                    .ok_or_else(|| invalid("invalid visibility"))?
            }
            "toggleVisible" => next.visible = !next.visible,
            "setMode" | "mode" => {
                next.mode =
                    serde_json::from_value(value("mode")).map_err(|_| invalid("invalid mode"))?
            }
            "exit" => next = Self::default(),
            "" => return Err(invalid("empty action type")),
            _ => {} // Tools, undo/redo and stroke data belong to the frontend.
        }
        Ok(next)
    }
}

#[derive(Clone, Copy, Deserialize)]
pub struct ToolbarSize {
    width: f64,
    height: f64,
    x: Option<i32>,
    y: Option<i32>,
}
impl Default for ToolbarSize {
    fn default() -> Self {
        Self {
            width: 640.,
            height: 92.,
            x: None,
            y: None,
        }
    }
}
fn toolbar_bounds(displays: &[Display], size: ToolbarSize) -> Reply<Rect> {
    if !size.width.is_finite() || !size.height.is_finite() || size.width <= 0. || size.height <= 0.
    {
        return Err(invalid("invalid toolbar dimensions"));
    }
    let display = displays
        .iter()
        .find(|d| {
            let r = &d.monitor.bounds;
            let (Some(x), Some(y)) = (size.x, size.y) else {
                return false;
            };
            x >= r.x && y >= r.y && x.abs_diff(r.x) < r.width && y.abs_diff(r.y) < r.height
        })
        .or_else(|| displays.iter().find(|d| d.monitor.primary))
        .or_else(|| displays.first())
        .ok_or_else(missing)?;
    let scale = display.monitor.scale_factor;
    let area = &display.work_area;
    let width = ((size.width * scale).ceil() as u32).clamp(1, area.width);
    let height = ((size.height * scale).ceil() as u32).clamp(1, area.height);
    let dx = (area.width - width) as i32;
    let dy = (area.height - height) as i32;
    Ok(Rect {
        x: size.x.unwrap_or(area.x + dx / 2).clamp(area.x, area.x + dx),
        y: size
            .y
            .unwrap_or(area.y + (20. * scale) as i32)
            .clamp(area.y, area.y + dy),
        width,
        height,
    })
}

#[derive(Default)]
struct Session {
    state: AnnotationState,
    previous: usize,
    size: ToolbarSize,
}
#[derive(Default)]
pub struct Controller(Mutex<Session>);

fn broadcast(app: &AppHandle, state: &AnnotationState, mode_changed: bool) -> Reply<()> {
    app.emit("annotation:state", state).map_err(failure)?;
    if !mode_changed {
        return Ok(());
    }
    app.emit(
        "annotation:mode",
        ModeChange {
            mode: state.mode.clone(),
        },
    )
    .map_err(failure)
}

fn hide(app: &AppHandle, session: &mut Session) -> Reply<()> {
    let native = Native(app.clone());
    let mut result = Ok(());
    for label in [TOOLS, BOARD] {
        if let Some(w) = app.get_webview_window(label) {
            let hidden = if label == BOARD {
                w.hide().map_err(|e| e.to_string())
            } else {
                native.hide_overlay(&w)
            };
            if let Err(e) = hidden {
                result = Err(failure(e))
            }
        }
    }
    if session.state.active {
        // Both webviews stay alive in the pool. Reset their rendered content too.
        let _ = app.emit_to(
            BOARD,
            "annotation:action",
            serde_json::json!({"type":"clear"}),
        );
        let _ = app.emit_to(
            BOARD,
            "annotation:action",
            serde_json::json!({"type":"setSurface","surface":"transparent"}),
        );
        let _ = app.emit_to(
            BOARD,
            "annotation:action",
            serde_json::json!({"type":"toggleInkHidden","hidden":false}),
        );
    }
    let changed = session.state.mode != AnnotationMode::Draw;
    session.state = AnnotationState::default();
    session.previous = 0;
    crate::windows::hidden(app, BOARD);
    broadcast(app, &session.state, changed)?;
    result
}
// Both windows share one lifetime. Never wait on the UI thread for an
// activation which may itself be waiting for a native window operation.
pub(crate) fn destroy_idle(app: &AppHandle, ticket: u64) {
    let controller = app.state::<Controller>();
    let Ok(session) = controller.0.try_lock() else {
        return;
    };
    if session.state.active {
        return;
    }
    crate::windows::destroy_hidden(app, BOARD, ticket, &[TOOLS, BOARD]);
}
pub fn stop(app: &AppHandle, label: &str, generation: u64) -> Reply<()> {
    let Some(controller) = app.try_state::<Controller>() else {
        return Ok(());
    };
    let mut session = controller.0.lock().map_err(|_| busy())?;
    if crate::windows::instance(app, label) != Some(generation) {
        return Ok(());
    }
    hide(app, &mut session)
}

pub fn toggle(app: &AppHandle) -> Reply<bool> {
    let controller = app.state::<Controller>();
    let mut session = controller.0.lock().map_err(|_| busy())?;
    let next = session.state.toggled();
    if !next.active {
        hide(app, &mut session)?;
        return Ok(false);
    }
    let native = Native(app.clone());
    if !crate::windows::before_open(app, BOARD) {
        return Err(busy());
    }
    session.previous = native.foreground();
    let board = obtain(app, BOARD).map_err(failure)?;
    let tools = obtain(app, TOOLS).map_err(failure)?;
    let desktop = native.desktop_bounds().map_err(failure)?;
    let bounds = toolbar_bounds(&native.displays().map_err(failure)?, session.size)?;
    let open = || -> Reply<()> {
        native.place_physical(&board, &desktop).map_err(failure)?;
        native.place_physical(&tools, &bounds).map_err(failure)?;
        // Tao checks its cached VISIBLE flag before it will activate the board.
        board.show().map_err(failure)?;
        native.show_without_focus(&tools).map_err(failure)?;
        native
            .ink_mode(&board, &tools, false, session.previous)
            .map_err(failure)?;
        broadcast(app, &next, true)
    };
    if let Err(e) = open() {
        let _ = hide(app, &mut session);
        return Err(e);
    }
    session.state = next;
    Ok(true)
}

fn window(app: &AppHandle, label: &str) -> Reply<WebviewWindow> {
    app.get_webview_window(label).ok_or_else(missing)
}
fn update(app: &AppHandle, event: Value, forward: bool) -> Reply<()> {
    let controller = app.state::<Controller>();
    let mut session = controller.0.lock().map_err(|_| busy())?;
    if !session.state.active {
        return Err(missing());
    }
    let next = session.state.action(&event)?;
    if !next.active {
        return hide(app, &mut session);
    } else if next != session.state {
        if next.mode != session.state.mode {
            let native = Native(app.clone());
            let pass = next.mode == AnnotationMode::Passthrough;
            if !pass {
                session.previous = native.foreground()
            }
            if let Err(e) = native.ink_mode(
                &window(app, BOARD)?,
                &window(app, TOOLS)?,
                pass,
                session.previous,
            ) {
                let _ = hide(app, &mut session);
                return Err(failure(e));
            }
        }
        let changed = next.mode != session.state.mode;
        session.state = next;
        broadcast(app, &session.state, changed)?;
    }
    if forward {
        // Normalize state shortcuts to action shapes understood by the canvas.
        let event = canvas_action(&session.state, event);
        app.emit_to(BOARD, "annotation:action", &event)
            .map_err(failure)?;
    }
    Ok(())
}

fn canvas_action(state: &AnnotationState, event: Value) -> Value {
    match event["type"].as_str() {
        Some("setBoard" | "board" | "cycleSurface" | "setSurface") => {
            serde_json::json!({"type":"setSurface","surface":state.board})
        }
        Some("setVisible" | "visible" | "toggleVisible" | "toggleInkHidden") => {
            serde_json::json!({"type":"toggleInkHidden","hidden":!state.visible})
        }
        Some("setMode" | "mode") => {
            serde_json::json!({"type":"setMode","mode":state.mode})
        }
        _ => event,
    }
}

#[tauri::command]
pub async fn annotation_toggle(app: AppHandle) -> Reply<bool> {
    tauri::async_runtime::spawn_blocking(move || toggle(&app))
        .await
        .map_err(failure)?
}
#[tauri::command]
pub async fn annotation_get_state(app: AppHandle) -> Reply<AnnotationState> {
    let controller = app.state::<Controller>();
    let session = controller.0.lock().map_err(|_| busy())?;
    Ok(session.state.clone())
}
#[tauri::command]
pub async fn annotation_set_mode(app: AppHandle, input: ModeChange) -> Reply<()> {
    update(
        &app,
        serde_json::json!({"type":"setMode","value":input.mode}),
        false,
    )
}
#[tauri::command]
pub async fn annotation_dispatch_action(app: AppHandle, input: Value) -> Reply<()> {
    update(&app, input, true)
}
#[tauri::command]
pub async fn annotation_resize_toolbar(app: AppHandle, mut input: ToolbarSize) -> Reply<()> {
    let controller = app.state::<Controller>();
    let mut session = controller.0.lock().map_err(|_| busy())?;
    let native = Native(app.clone());
    let tools = window(&app, TOOLS)?;
    if session.state.active {
        let origin = tools.outer_position().map_err(failure)?;
        input.x.get_or_insert(origin.x);
        input.y.get_or_insert(origin.y);
    }
    let bounds = toolbar_bounds(&native.displays().map_err(failure)?, input)?;
    native.place_physical(&tools, &bounds).map_err(failure)?;
    session.size = ToolbarSize {
        x: None,
        y: None,
        ..input
    };
    Ok(())
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
enum Target {
    #[default]
    Frame,
    Clipboard,
    File,
}
#[derive(Deserialize, Default)]
pub struct InkInput {
    #[serde(default)]
    target: Target,
}
#[derive(Serialize)]
pub struct InkResult {
    #[serde(flatten)]
    frame: Frame,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
}

fn grab_ink(app: &AppHandle) -> Reply<crate::platform::Pixels> {
    let controller = app.state::<Controller>();
    let session = controller.0.lock().map_err(|_| busy())?;
    if !session.state.active {
        return Err(missing());
    }
    let tools = window(app, TOOLS)?;
    let native = Native(app.clone());
    native.hide_overlay(&tools).map_err(failure)?;
    // Restore before encoding or doing any I/O, including when the grab failed.
    let pixels = native
        .flush_desktop()
        .and_then(|_| native.capture_desktop());
    native.show_without_focus(&tools).map_err(failure)?;
    pixels.map_err(failure)
}
#[tauri::command]
pub async fn annotation_capture_with_ink(
    app: AppHandle,
    input: Option<InkInput>,
) -> Reply<InkResult> {
    blocking(move || {
        let pixels = grab_ink(&app)?;
        let png = encode(&pixels, &FrameFormat::Png)?;
        let bounds = pixels.bounds.clone();
        let target = input.unwrap_or_default().target;
        let path = match target {
            Target::Frame => None,
            Target::Clipboard => {
                Native(app.clone()).write_image(pixels).map_err(failure)?;
                None
            }
            Target::File => Some(save_encoded(
                &app,
                &png,
                FrameFormat::Png,
                None,
                "SnapInk_Ink",
            )?),
        };
        if !matches!(target, Target::Frame) {
            super::history::archive(&app, &bounds, &png, crate::history::Source::Ink);
        }
        let frame = app
            .state::<FrameStore>()
            .ink_png(bounds, png)
            .map_err(failure)?;
        Ok(InkResult { frame, path })
    })
    .await
}

// Reuse the process-wide Tauri event loop from the desktop lifecycle test.
#[cfg(all(test, windows))]
pub(crate) fn exercise(app: &AppHandle) -> Reply<()> {
    use serde_json::json;
    use std::time::Duration;
    use tauri::Listener;
    assert!(app.get_webview_window(BOARD).is_none() && app.get_webview_window(TOOLS).is_none());
    assert!(toggle(app)?);
    let board = window(app, BOARD)?;
    let tools = window(app, TOOLS)?;
    let native = Native(app.clone());
    let (tx, rx) = std::sync::mpsc::channel();
    for window in [&board, &tools] {
        let tx = tx.clone();
        let label = window.label().to_string();
        window.listen("annotation:action", move |e| {
            let _ = tx.send((label.clone(), e.payload().to_owned()));
        });
    }
    assert!(board.is_visible().map_err(failure)? && tools.is_visible().map_err(failure)?);
    native.verify_annotation_style(&board, &tools, false);
    let undo = json!({"type":"undo"});
    update(app, undo.clone(), true)?;
    let (label, payload) = rx.recv_timeout(Duration::from_secs(2)).unwrap();
    assert_eq!(label, BOARD);
    assert_eq!(serde_json::from_str::<Value>(&payload).unwrap(), undo);
    assert!(rx.try_recv().is_err());
    update(app, json!({"type":"setMode","mode":"passthrough"}), false)?;
    native.verify_annotation_style(&board, &tools, true);
    let pixels = grab_ink(app)?;
    assert!(pixels.bounds == native.desktop_bounds().map_err(failure)?);
    assert!(tools.is_visible().map_err(failure)?);
    native.verify_annotation_style(&board, &tools, true);
    update(app, json!({"type":"setMode","mode":"draw"}), false)?;
    native.verify_annotation_style(&board, &tools, false);
    assert!(!toggle(app)?);
    assert!(!board.is_visible().map_err(failure)? && !tools.is_visible().map_err(failure)?);
    assert!(toggle(app)?);
    tools.close().map_err(failure)?;
    for _ in 0..100 {
        if !board.is_visible().map_err(failure)? {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(!board.is_visible().map_err(failure)? && !tools.is_visible().map_err(failure)?);
    assert!(window(app, BOARD).is_ok() && window(app, TOOLS).is_ok());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn relative_actions_are_absolute_and_idempotent_on_canvas() {
        let mut state = AnnotationState::default().toggled();
        for (kind, expected) in [
            (
                "cycleSurface",
                json!({"type":"setSurface","surface":"whiteboard"}),
            ),
            (
                "cycleSurface",
                json!({"type":"setSurface","surface":"blackboard"}),
            ),
            (
                "toggleInkHidden",
                json!({"type":"toggleInkHidden","hidden":true}),
            ),
            (
                "toggleInkHidden",
                json!({"type":"toggleInkHidden","hidden":false}),
            ),
        ] {
            let action = json!({"type":kind});
            state = state.action(&action).ok().unwrap();
            let output = canvas_action(&state, action);
            assert_eq!(output, expected);
            assert!(state.action(&output).ok().unwrap() == state);
        }
    }
    #[test]
    fn mode_and_board_reset_on_close() {
        let start = AnnotationState::default().toggled();
        assert_eq!(
            serde_json::to_value(&start).unwrap(),
            json!({"active":true,"visible":true,"mode":"draw","board":"transparent"})
        );
        let mut s = start
            .action(&json!({"type":"setMode","mode":"passthrough"}))
            .ok()
            .unwrap();
        assert!(s.mode == AnnotationMode::Passthrough);
        s = s
            .action(&json!({"type":"setBoard","value":"whiteboard"}))
            .ok()
            .unwrap();
        assert!(s.board == Board::Whiteboard);
        s = s.action(&json!({"type":"cycleSurface"})).ok().unwrap();
        assert!(s.board == Board::Blackboard);
        s = s
            .action(&json!({"type":"toggleInkHidden","hidden":true}))
            .ok()
            .unwrap();
        assert!(!s.visible);
        assert!(s.toggled() == AnnotationState::default());
        assert!(s.toggled().toggled() == start);
    }
    #[test]
    fn drawing_actions_do_not_change_native_state() {
        let s = AnnotationState::default().toggled();
        for kind in [
            "undo",
            "redo",
            "setTool",
            "clear",
            "setColor",
            "setStrokeWidth",
        ] {
            assert!(s.action(&json!({"type":kind})).ok().unwrap() == s);
        }
        assert!(s.action(&json!({"type":"setMode","value":"bad"})).is_err());
        assert!(s.action(&json!({"type":"exit"})).ok().unwrap() == AnnotationState::default());
    }
    #[test]
    fn toolbar_uses_work_area_and_negative_dpi_coordinates() {
        let area = Rect {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1040,
        };
        let d = Display {
            monitor: Monitor {
                id: "left".into(),
                name: "left".into(),
                bounds: area.clone(),
                scale_factor: 1.5,
                primary: true,
            },
            work_area: area,
        };
        let bounds = toolbar_bounds(
            &[d],
            ToolbarSize {
                width: 60.,
                height: 500.,
                x: Some(-8),
                y: Some(700),
            },
        )
        .ok()
        .unwrap();
        assert_eq!(
            (bounds.x, bounds.y, bounds.width, bounds.height),
            (-90, 290, 90, 750)
        );
    }
}
