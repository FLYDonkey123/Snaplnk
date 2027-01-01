//! The cold WebView can take over a second. This short-lived, thread-owned
//! Win32 surface shows the frozen pixels and accepts a drag in the meantime.
//! No global hotkey is registered, so there is nothing to leak on unregister.
use super::*;
use crate::ipc::capture::{cancel_pending, timings};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, Once,
};
use windows_sys::Win32::{
    System::LibraryLoader::GetModuleHandleW,
    UI::Input::KeyboardAndMouse::{GetCapture, ReleaseCapture, SetCapture, VK_ESCAPE},
};

pub struct Escape(Arc<AtomicBool>);
impl Escape {
    pub fn watch(app: tauri::AppHandle, seq: u64) -> Self {
        let running = Arc::new(AtomicBool::new(true));
        let guard = Self(running.clone());
        // Handles Esc even during a conflicting RegisterHotKey or before the
        // first paint. Do not cancel on a key held since before the shortcut.
        let mut held = escape_down();
        let _ = std::thread::Builder::new()
            .name("capture-cancel".into())
            .spawn(move || {
                while running.load(Ordering::Acquire) {
                    let down = escape_down();
                    if down && !held && running.load(Ordering::Acquire) {
                        cancel_pending(&app, seq); // A failed hide must still allow another Esc.
                    }
                    held = down;
                    std::thread::sleep(Duration::from_millis(6));
                }
            });
        guard
    }
}
fn escape_down() -> bool {
    unsafe { GetAsyncKeyState(VK_ESCAPE as i32) < 0 }
}
impl Drop for Escape {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

// A sent WM_CANCELMODE or WM_CAPTURECHANGED can run inside PeekMessageW.
// Do not take the drag lock from the window procedure, including on ReleaseCapture.
thread_local! { static LOST: std::cell::Cell<bool> = const { std::cell::Cell::new(false) }; }
unsafe extern "system" fn preview_proc(hwnd: HWND, msg: u32, w: usize, l: LPARAM) -> isize {
    if matches!(msg, WM_CANCELMODE | WM_CAPTURECHANGED) {
        LOST.set(true);
    }
    DefWindowProcW(hwnd, msg, w, l)
}

#[derive(Default)]
struct Drag {
    hwnd: usize,
    origin: Option<(i32, i32)>,
    outline: Option<Rect>,
    completed: Option<Rect>,
    editor_ready: bool,
    yielded: bool,
    cancelled: bool,
}
impl Drag {
    fn begin(&mut self, x: i32, y: i32, captured: bool) {
        self.completed = None;
        self.outline = None;
        self.origin = captured.then_some((x, y));
    }
    fn lost(&mut self) {
        self.origin = None;
        self.outline = None;
    }
    fn pointer(&mut self, x: i32, y: i32, captured: bool, up: bool) {
        if !captured {
            return self.lost();
        }
        let Some((ax, ay)) = self.origin else { return };
        self.outline = Some(Rect {
            x: ax.min(x),
            y: ay.min(y),
            width: ax.abs_diff(x),
            height: ay.abs_diff(y),
        });
        // Only a matching WM_LBUTTONUP may initiate an automatic OCR/translation.
        if up {
            self.origin = None;
            self.completed = self
                .outline
                .take()
                .filter(|r| r.width >= 2 && r.height >= 2);
        }
    }
    fn can_yield(&self) -> bool {
        self.editor_ready && self.origin.is_none() && !self.cancelled
    }
}

fn supported(bounds: &Rect) -> bool {
    // WM_MOUSE* lParam holds two signed WORDs. Fall back to the WebView on
    // very wide desktops rather than turning e.g. x=33000 into a negative x.
    bounds.width <= i16::MAX as u32 && bounds.height <= i16::MAX as u32
}

pub struct Preview {
    drag: Arc<Mutex<Drag>>,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}
impl Preview {
    pub fn start(
        app: tauri::AppHandle,
        seq: u64,
        pixels: &Pixels,
        started: Instant,
    ) -> Result<Self> {
        if !supported(&pixels.bounds) {
            return Err("preview coordinate range exceeded".into());
        }
        let drag = Arc::new(Mutex::new(Drag::default()));
        let stop = Arc::new(AtomicBool::new(false));
        let (state, done) = (drag.clone(), stop.clone());
        let bounds = pixels.bounds.clone();
        let mut bgra = pixels.rgba.clone();
        let thread = std::thread::Builder::new()
            .name("capture-preview".into())
            .spawn(move || {
                let _scope = match DpiScope::enter() {
                    Ok(s) => s,
                    Err(_) => return,
                };
                for p in bgra.chunks_exact_mut(4) {
                    p.swap(0, 2);
                }
                if done.load(Ordering::Acquire) {
                    return;
                }
                let Ok(window) = SurfaceWindow::new(&bounds) else {
                    return;
                };
                let hwnd = window.0;
                state.lock().unwrap_or_else(|e| e.into_inner()).hwnd = hwnd as usize;
                let cancel = || {
                    state.lock().unwrap_or_else(|e| e.into_inner()).cancelled = true;
                    cancel_pending(&app, seq);
                };
                let mut input_seen = false;
                let mut msg = MSG::default();
                let mut draw = true;
                let mut first = true;
                let trace = timings();
                while !done.load(Ordering::Acquire) {
                    // The thread owns all HWND operations. No session lock or UI
                    // callback is awaited here, including during synchronous teardown.
                    while unsafe { PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) } != 0 {
                        if msg.hwnd != hwnd && msg.message != WM_QUIT {
                            unsafe {
                                DispatchMessageW(&msg);
                            }
                            continue;
                        }
                        match msg.message {
                            WM_QUIT => return,
                            WM_CLOSE | WM_RBUTTONDOWN => {
                                cancel();
                                return;
                            }
                            WM_KEYDOWN if msg.wParam == VK_ESCAPE as usize => {
                                cancel();
                                return;
                            }
                            WM_PAINT => {
                                unsafe { ValidateRect(hwnd, null()) };
                                draw = true;
                            }
                            WM_LBUTTONDOWN | WM_LBUTTONUP | WM_MOUSEMOVE => {
                                let mut drag = state.lock().unwrap_or_else(|e| e.into_inner());
                                let x = (msg.lParam as i16 as i32).clamp(0, bounds.width as i32);
                                let y = ((msg.lParam >> 16) as i16 as i32)
                                    .clamp(0, bounds.height as i32);
                                if msg.message == WM_LBUTTONDOWN {
                                    LOST.set(false);
                                    unsafe {
                                        SetCapture(hwnd);
                                    }
                                    drag.begin(
                                        x,
                                        y,
                                        unsafe { GetCapture() } == hwnd && !LOST.get(),
                                    );
                                    draw = true;
                                    if trace && !input_seen {
                                        eprintln!(
                                            "SnapInk capture seq={seq} preview_input_us={}",
                                            started.elapsed().as_micros()
                                        );
                                        input_seen = true;
                                    }
                                }
                                if drag.origin.is_some() {
                                    let up = msg.message == WM_LBUTTONUP;
                                    let captured = unsafe { GetCapture() } == hwnd;
                                    drag.pointer(x, y, captured && !LOST.get(), up);
                                    if up && captured {
                                        unsafe {
                                            ReleaseCapture();
                                        }
                                    }
                                    draw = true;
                                }
                            }
                            _ => unsafe {
                                DispatchMessageW(&msg);
                            },
                        }
                    }
                    if unsafe { IsWindow(hwnd) } == 0 {
                        cancel();
                        return;
                    }
                    let (yield_now, selection) = {
                        let mut drag = state.lock().unwrap_or_else(|e| e.into_inner());
                        if drag.origin.is_some() && (unsafe { GetCapture() } != hwnd || LOST.get())
                        {
                            drag.lost();
                            draw = true;
                        }
                        (
                            drag.can_yield(),
                            drag.outline.clone().or_else(|| drag.completed.clone()),
                        )
                    };
                    if yield_now {
                        // The editor is already visible directly underneath. Keep dispatching
                        // presses up to the actual hide, including any queued during it.
                        unsafe {
                            ShowWindow(hwnd, SW_HIDE);
                            if PeekMessageW(
                                &mut msg,
                                hwnd,
                                WM_LBUTTONDOWN,
                                WM_LBUTTONDOWN,
                                PM_NOREMOVE,
                            ) != 0
                            {
                                ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                                continue;
                            }
                        }
                        state.lock().unwrap_or_else(|e| e.into_inner()).yielded = true;
                        return;
                    }
                    if draw {
                        if !window.paint(&bgra, &bounds, selection) {
                            return;
                        }
                        if first && trace {
                            unsafe {
                                DwmFlush();
                            }
                            eprintln!(
                                "SnapInk capture seq={seq} preview_displayed_us={}",
                                started.elapsed().as_micros()
                            );
                        }
                        draw = false;
                        first = false;
                    }
                    unsafe {
                        MsgWaitForMultipleObjects(0, null(), 0, 5, QS_ALLINPUT);
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(Self {
            drag,
            stop,
            thread: Some(thread),
        })
    }
    pub fn dragging(&self) -> bool {
        self.drag
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .origin
            .is_some()
    }
    pub fn handoff(&self, window: &tauri::WebviewWindow) -> Result<Option<Option<Rect>>> {
        let hwnd = {
            let drag = self.drag.lock().unwrap_or_else(|e| e.into_inner());
            if drag.cancelled {
                return Err("preview cancelled".into());
            }
            if drag.yielded {
                return Ok(Some(drag.completed.clone()));
            }
            if self.thread.as_ref().is_some_and(|t| t.is_finished()) {
                return Ok(Some(None));
            }
            if drag.editor_ready || drag.origin.is_some() || drag.hwnd == 0 {
                return Ok(None);
            }
            drag.hwnd as HWND
        };
        // Never freeze the preview before the editor can receive mouse input.
        // Reveal without activation or moving focus/capture during the transition.
        let editor = window.hwnd().map_err(|e| e.to_string())?.0 as HWND;
        unsafe {
            if !owns_window(hwnd)
                || SetWindowPos(
                    editor,
                    hwnd,
                    0,
                    0,
                    0,
                    0,
                    SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOOWNERZORDER,
                ) == 0
                || IsWindowVisible(editor) == 0
            {
                return Err("cannot reveal capture editor".into());
            }
        }
        self.drag
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .editor_ready = true;
        Ok(None)
    }
}
impl Drop for Preview {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(worker) = self.thread.take() {
            let _ = worker.join();
        }
    }
}
struct SurfaceWindow(HWND);
impl SurfaceWindow {
    fn new(bounds: &Rect) -> Result<Self> {
        static REGISTER: Once = Once::new();
        let class = windows_sys::w!("SnapInkSelection");
        // No borrowed pointers are stored in this window or in its window proc.
        unsafe {
            let instance = GetModuleHandleW(null());
            REGISTER.call_once(|| {
                RegisterClassW(&WNDCLASSW {
                    lpfnWndProc: Some(preview_proc),
                    hInstance: instance,
                    hCursor: LoadCursorW(null_mut(), IDC_CROSS),
                    lpszClassName: class,
                    ..Default::default()
                });
            });
            let hwnd = CreateWindowExW(
                WS_EX_TOOLWINDOW | WS_EX_TOPMOST,
                class,
                windows_sys::w!("SnapInk"),
                WS_POPUP,
                bounds.x,
                bounds.y,
                bounds.width as i32,
                bounds.height as i32,
                null_mut(),
                null_mut(),
                instance,
                null(),
            );
            if hwnd.is_null() {
                return Err(last_error());
            }
            let view = Self(hwnd);
            exclude_capture(hwnd);
            ShowWindow(hwnd, SW_SHOW);
            SetForegroundWindow(hwnd);
            if IsWindowVisible(hwnd) == 0 || !matches_bounds(hwnd, bounds) {
                return Err("invalid preview bounds".into());
            }
            Ok(view)
        }
    }
    fn paint(&self, bytes: &[u8], bounds: &Rect, selection: Option<Rect>) -> bool {
        let (w, h) = (bounds.width as i32, bounds.height as i32);
        let bitmap = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                ..Default::default()
            },
            ..Default::default()
        };
        // bytes comes from the same checked top-down DIB as the frozen frame.
        unsafe {
            let dc = GetDC(self.0);
            if dc.is_null() {
                return false;
            }
            let rows = StretchDIBits(
                dc,
                0,
                0,
                w,
                h,
                0,
                0,
                w,
                h,
                bytes.as_ptr().cast(),
                &bitmap,
                DIB_RGB_COLORS,
                SRCCOPY,
            );
            if let Some(r) = selection {
                DrawFocusRect(
                    dc,
                    &RECT {
                        left: r.x,
                        top: r.y,
                        right: r.x + r.width as i32,
                        bottom: r.y + r.height as i32,
                    },
                );
            }
            GdiFlush();
            ReleaseDC(self.0, dc);
            rows != 0 && rows != -1
        }
    }
}
impl Drop for SurfaceWindow {
    fn drop(&mut self) {
        unsafe {
            DestroyWindow(self.0);
        }
    }
}

#[test]
fn handoff_never_splits_a_drag_and_uses_local_physical_pixels() {
    let mut drag = Drag {
        editor_ready: true,
        ..Default::default()
    };
    // A press arriving while the editor is being revealed must still be taken.
    assert!(drag.can_yield());
    drag.begin(30, 40, true);
    drag.pointer(15, 25, true, false);
    assert!(!drag.can_yield() && drag.completed.is_none());
    drag.pointer(10, 20, true, true);
    assert!(drag.can_yield());
    let r = drag.completed.unwrap();
    assert_eq!((r.x, r.y, r.width, r.height), (10, 20, 20, 20));
}

#[test]
fn lost_capture_or_failed_acquisition_never_commits_a_partial_drag() {
    for captured in [false, true] {
        let mut drag = Drag::default();
        drag.begin(5, 12, true);
        drag.pointer(80, 40, true, true);
        assert!(drag.completed.is_some());
        drag.begin(10, 20, captured);
        drag.pointer(77, 80, captured, false);
        assert_eq!(drag.outline.is_some(), captured);
        drag.pointer(78, 81, false, true);
        drag.pointer(79, 82, true, true); // stale up after cancellation
        assert!(drag.completed.is_none() && drag.outline.is_none() && drag.origin.is_none());
    }
}
#[test]
fn signed_mouse_coordinates_fall_back_on_large_virtual_desktops() {
    let mut r = Rect {
        x: -17000,
        y: 0,
        width: 34560,
        height: 1080,
    };
    assert!(!supported(&r));
    r.width = 32767;
    assert!(supported(&r));
    r.height = 34560;
    assert!(!supported(&r));
}
