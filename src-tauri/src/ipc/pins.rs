use super::{capture::busy, images::*, types::*};
use crate::{
    frames::FrameStore,
    platform::{Clipboard, Native, OverlayController, Pixels},
};
use std::sync::Mutex;
use tauri::{
    menu::{MenuItem, Submenu},
    AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

#[derive(Default)]
pub struct Pins(Mutex<PinList>);
#[derive(Default)]
struct PinList {
    // Insertion order also determines the history position in the tray.
    ids: Vec<String>,
    hidden: bool,
}
impl PinList {
    fn add(&mut self, id: String) {
        self.ids.push(id);
        self.hidden = false;
    }
    fn remove(&mut self, id: &str) -> bool {
        let Some(index) = self.ids.iter().position(|v| v == id) else {
            return false;
        };
        self.ids.remove(index);
        if self.ids.is_empty() {
            self.hidden = false;
        }
        true
    }
    fn window(&self, app: &AppHandle, id: &str) -> Reply<WebviewWindow> {
        if !self.ids.iter().any(|v| v == id) {
            return Err(missing());
        }
        app.get_webview_window(&format!("pin-{id}"))
            .ok_or_else(missing)
    }
    fn visibility(&mut self, app: &AppHandle, show: bool) -> Reply<()> {
        let native = Native(app.clone());
        for id in self.ids.clone() {
            let Ok(w) = self.window(app, &id) else {
                cleanup(app, self, &id);
                continue;
            };
            let result = if show {
                native.show_without_focus(&w)
            } else {
                native.hide_overlay(&w)
            };
            if let Err(err) = result {
                if self.window(app, &id).is_ok() {
                    return Err(failure(err));
                }
                cleanup(app, self, &id);
            }
        }
        self.hidden = !show && !self.ids.is_empty();
        Ok(())
    }
}

fn create(app: &AppHandle, pins: &mut PinList, pixels: Pixels) -> Reply<PinRef> {
    // Leave one slot for the next capture.
    if pins.ids.len() >= 15 {
        return Err(failure("close a pin before creating another"));
    }
    if pins.hidden {
        pins.visibility(app, true)?
    }
    let png = encode(&pixels, &FrameFormat::Png)?;
    let store = app.state::<FrameStore>();
    let frame = store.live_png(pixels.bounds, png).map_err(failure)?;
    let id = &frame.frame_id;
    let label = format!("pin-{id}");
    let url = format!(
        "index.html?pinId={id}&frameId={id}&width={}&height={}#pin",
        frame.bounds.width, frame.bounds.height
    );
    let build = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(url.into()))
        .title("瞬墨 · 贴图")
        .decorations(false)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .focused(false)
        .resizable(false)
        .build();
    let window = match build {
        Ok(w) => w,
        Err(e) => {
            store.remove(id);
            return Err(failure(e));
        }
    };
    let handle = app.clone();
    let pin = id.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            // destroy() may have been called while the manager lock is held.
            // Never block the window thread waiting for that same lock.
            let app = handle.clone();
            let id = pin.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let state = app.state::<Pins>();
                let mut pins = state.0.lock().unwrap_or_else(|e| e.into_inner());
                cleanup(&app, &mut pins, &id);
            });
        }
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let app = handle.clone();
            let id = pin.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let _ = close(&app, &id);
            });
        }
    });
    let native = Native(app.clone());
    let result = native
        .place_physical(&window, &frame.bounds)
        .and_then(|_| native.show_without_focus(&window))
        .map_err(failure);
    if let Err(e) = result {
        let _ = window.destroy();
        store.remove(id);
        return Err(e);
    }
    pins.add(id.clone());
    let caption = format!(
        "{} × {}  ·  {}",
        frame.bounds.width,
        frame.bounds.height,
        &id[..6]
    );
    if let Ok(item) = MenuItem::with_id(app, &label, caption, true, None::<&str>) {
        let _ = app.state::<Submenu<tauri::Wry>>().insert(&item, 0);
    }
    let pin = PinRef { pin_id: id.clone() };
    let _ = app.emit("pin:created", &pin);
    Ok(pin)
}

fn close(app: &AppHandle, id: &str) -> Reply<()> {
    let state = app.state::<Pins>();
    let mut pins = state.0.lock().map_err(|_| busy())?;
    if let Ok(w) = pins.window(app, id) {
        if let Err(e) = w.destroy() {
            if pins.window(app, id).is_ok() {
                return Err(failure(e));
            }
        }
    }
    cleanup(app, &mut pins, id);
    Ok(())
}

fn cleanup(app: &AppHandle, pins: &mut PinList, id: &str) {
    // Only the first removal owns the frame, menu item and close notification.
    if !pins.remove(id) {
        return;
    }
    app.state::<FrameStore>().remove(id);
    let menu = app.state::<Submenu<tauri::Wry>>();
    if let Some(item) = menu.get(&format!("pin-{id}")) {
        let _ = menu.remove(&item);
    }
    let _ = app.emit(
        "pin:closed",
        PinRef {
            pin_id: id.to_string(),
        },
    );
}

pub fn recall(app: &AppHandle, id: &str) -> Reply<()> {
    let state = app.state::<Pins>();
    let mut pins = state.0.lock().map_err(|_| busy())?;
    let Ok(w) = pins.window(app, id) else {
        cleanup(app, &mut pins, id);
        return Ok(());
    };
    if pins.hidden {
        pins.visibility(app, true)?
    }
    let result = Native(app.clone())
        .set_click_through(&w, false)
        .map_err(failure)
        .and_then(|_| w.set_focus().map_err(failure));
    if result.is_err() && pins.window(app, id).is_err() {
        cleanup(app, &mut pins, id);
        return Ok(());
    }
    result
}

pub fn toggle(app: &AppHandle) -> Reply<bool> {
    let state = app.state::<Pins>();
    let mut pins = state.0.lock().map_err(|_| busy())?;
    if pins.ids.is_empty() {
        let Some(pixels) = Native(app.clone()).read_image().map_err(failure)? else {
            return Ok(false);
        };
        create(app, &mut pins, pixels)?;
        return Ok(true);
    }
    let show = pins.hidden;
    pins.visibility(app, show)?;
    Ok(show && !pins.ids.is_empty())
}

#[tauri::command]
pub async fn pin_create(
    app: AppHandle,
    input: Selected,
    png_bytes: Option<Vec<u8>>,
) -> Reply<PinRef> {
    blocking(move || {
        let pixels = selected(
            &app.state::<FrameStore>(),
            input.selection,
            input.png_bytes.or(png_bytes),
        )?;
        let state = app.state::<Pins>();
        let mut pins = state.0.lock().map_err(|_| busy())?;
        let pin = create(&app, &mut pins, pixels)?;
        drop(pins);
        super::history::archive_frame(&app, &pin.pin_id, crate::history::Source::Pin);
        Ok(pin)
    })
    .await
}
#[tauri::command]
pub async fn pin_set_opacity(app: AppHandle, input: Opacity) -> Reply<()> {
    if !input.opacity.is_finite() {
        return Err(invalid("invalid opacity"));
    }
    let state = app.state::<Pins>();
    let pins = state.0.lock().map_err(|_| busy())?;
    let w = pins.window(&app, &input.pin_id)?;
    Native(app.clone())
        .set_opacity(&w, input.opacity)
        .map_err(failure)
}
#[tauri::command]
pub async fn pin_set_click_through(app: AppHandle, input: ClickThrough) -> Reply<()> {
    let state = app.state::<Pins>();
    let pins = state.0.lock().map_err(|_| busy())?;
    let w = pins.window(&app, &input.pin_id)?;
    Native(app.clone())
        .set_click_through(&w, input.enabled)
        .map_err(failure)
}
#[tauri::command]
pub async fn pin_close(app: AppHandle, input: PinRef) -> Reply<()> {
    close(&app, &input.pin_id)
}
#[tauri::command]
pub async fn pin_toggle_all(app: AppHandle) -> Reply<bool> {
    toggle(&app)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    #[test]
    #[ignore = "opens real WebView2 windows on an interactive Windows desktop"]
    fn desktop_lifecycle() {
        use crate::ipc::capture;
        fn exercise(app: &AppHandle) -> Reply<()> {
            use std::time::Duration;
            use tauri::Listener;
            let overlay = app.get_webview_window("capture").unwrap();
            let (tx, rx) = std::sync::mpsc::channel();
            overlay.listen("capture:ready", move |event| {
                let _ = tx.send(event.payload().to_owned());
            });
            let frame = capture::start(
                app,
                CaptureStart {
                    mode: CaptureMode::Capture,
                    monitor_id: None,
                },
            )?;
            capture::start(
                app,
                CaptureStart {
                    mode: CaptureMode::Ocr,
                    monitor_id: None,
                },
            )?;
            for mode in ["capture", "ocr"] {
                let payload = rx.recv_timeout(Duration::from_secs(2)).unwrap();
                let ready: serde_json::Value = serde_json::from_str(&payload).unwrap();
                assert_eq!(ready["frameId"], frame.frame_id);
                assert_eq!(ready["mode"], mode);
            }
            let pos = overlay.outer_position().map_err(failure)?;
            let size = overlay.inner_size().map_err(failure)?;
            assert_eq!(
                (pos.x, pos.y, size.width, size.height),
                (
                    frame.bounds.x,
                    frame.bounds.y,
                    frame.bounds.width,
                    frame.bounds.height
                )
            );
            let store = app.state::<FrameStore>();
            let pixels = selected(
                &store,
                Selection {
                    frame_id: frame.frame_id.clone(),
                    region: Rect {
                        x: 0,
                        y: 0,
                        width: 120,
                        height: 90,
                    },
                },
                None,
            )?;
            let state = app.state::<Pins>();
            let pin = create(app, &mut state.0.lock().unwrap(), pixels)?;
            assert!(capture::close(app, Some("stale")).is_err());
            capture::close(app, Some(""))?;
            assert!(!overlay.is_visible().map_err(failure)?);
            overlay.show().map_err(failure)?;
            capture::close(app, None)?;
            assert!(!overlay.is_visible().map_err(failure)?);
            assert!(store.get(&frame.frame_id).is_none() && store.get(&pin.pin_id).is_some());
            let w = state.0.lock().unwrap().window(app, &pin.pin_id)?;
            let size = w.inner_size().map_err(failure)?;
            assert_eq!((size.width, size.height), (120, 90));
            state.0.lock().unwrap().add("missing".into());
            let native = Native(app.clone());
            native.set_opacity(&w, 0.5).map_err(failure)?;
            native.set_click_through(&w, true).map_err(failure)?;
            native.verify_pin_style(&w, true, 128);
            native.set_opacity(&w, 0.).map_err(failure)?;
            native.verify_pin_style(&w, true, 38);
            assert!(!toggle(app)?);
            assert_eq!(state.0.lock().unwrap().ids.len(), 1);
            assert!(!w.is_visible().map_err(failure)?);
            assert!(toggle(app)?);
            assert!(w.is_visible().map_err(failure)?);
            recall(app, &pin.pin_id)?;
            native.verify_pin_style(&w, false, 38);
            let (closed, events) = std::sync::mpsc::channel();
            app.listen("pin:closed", move |_| {
                let _ = closed.send(());
            });
            w.destroy().map_err(failure)?;
            events.recv_timeout(Duration::from_secs(3)).unwrap();
            assert!(state.0.lock().unwrap().ids.is_empty());
            recall(app, &pin.pin_id)?;
            close(app, &pin.pin_id)?;
            assert!(events.try_recv().is_err());
            assert!(store.get(&pin.pin_id).is_none());
            let next = capture::start(
                app,
                CaptureStart {
                    mode: CaptureMode::Capture,
                    monitor_id: None,
                },
            )?;
            capture::close(app, None)?;
            assert!(store.get(&next.frame_id).is_none());
            assert!(!overlay.is_visible().map_err(failure)?);
            crate::ipc::annotation::exercise(app)?;
            Ok(())
        }
        let app = tauri::Builder::default()
            .any_thread()
            .manage(FrameStore::default())
            .manage(Pins::default())
            .manage(capture::Capture::default())
            .manage(crate::ipc::annotation::Controller::default())
            .setup(|app| {
                app.manage(Submenu::with_id(app, "pin-history-menu", "History", true)?);
                crate::windows::prewarm(app.handle())?;
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        exercise(&handle)
                    }));
                    let code = match res {
                        Ok(Ok(())) => 0,
                        Ok(Err(e)) => {
                            eprintln!("{}", e.message);
                            1
                        }
                        Err(_) => 1,
                    };
                    handle.exit(code);
                });
                Ok(())
            })
            .build(tauri::generate_context!())
            .unwrap();
        assert_eq!(app.run_return(|_, _| {}), 0);
    }
    #[test]
    fn duplicate_cleanup_preserves_other_pins() {
        let mut pins = PinList::default();
        pins.add("first".into());
        pins.add("second".into());
        pins.hidden = true;
        assert!(pins.remove("first"));
        assert!(!pins.remove("first"));
        assert!(pins.hidden);
        assert_eq!(pins.ids, ["second"]);
    }
    #[test]
    fn pin_history_is_ordered_and_last_close_resets_hidden() {
        let mut pins = PinList::default();
        pins.add("a".into());
        pins.add("b".into());
        pins.add("c".into());
        assert!(pins.remove("b"));
        assert!(!pins.remove("missing"));
        assert_eq!(pins.ids, ["a", "c"]);
        pins.hidden = true;
        assert!(pins.remove("a"));
        assert!(pins.hidden);
        assert!(pins.remove("c"));
        assert!(!pins.hidden && pins.ids.is_empty());
    }
}
