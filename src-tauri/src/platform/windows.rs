use super::*;
use crate::ipc::types::TargetKind;
use ::windows::core::Interface;
use ::windows::Win32::{
    Foundation::{HWND as UiaHwnd, POINT as UiaPoint, RECT as UiaRect, RPC_E_CHANGED_MODE},
    System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    },
    UI::Accessibility::{
        CUIAutomation, CUIAutomation8, IUIAutomation, IUIAutomation2, IUIAutomationElement,
        TreeScope_Children, UIA_BoundingRectanglePropertyId, UIA_WindowControlTypeId,
    },
};
use std::{
    mem::size_of,
    ptr::{null, null_mut},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{GetLastError, SetLastError, HWND, LPARAM, POINT, RECT},
    Graphics::{Dwm::*, Gdi::*},
    UI::{
        HiDpi::*,
        Input::KeyboardAndMouse::{
            SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_WHEEL, MOUSEINPUT,
        },
        WindowsAndMessaging::*,
    },
};

pub struct Native(pub tauri::AppHandle);

#[cfg(test)]
impl Native {
    pub(crate) fn verify_annotation_style(
        &self,
        board: &WebviewWindow,
        tools: &WebviewWindow,
        pass: bool,
    ) {
        let canvas = board.hwnd().unwrap().0 as HWND;
        let bar = tools.hwnd().unwrap().0 as HWND;
        unsafe {
            let flags = GetWindowLongW(canvas, GWL_EXSTYLE) as u32;
            let tool_flags = GetWindowLongW(bar, GWL_EXSTYLE) as u32;
            let mask = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE;
            assert_eq!(flags & mask, if pass { mask } else { 0 });
            assert_eq!(tool_flags & WS_EX_TRANSPARENT, 0);
            assert_ne!(tool_flags & WS_EX_TOPMOST, 0);
            assert_eq!(GetWindow(bar, GW_OWNER), canvas);
            assert!(!focus_candidate(canvas));
            assert!(!focus_candidate(bar));
            if pass {
                assert_ne!(GetForegroundWindow(), canvas);
                assert_ne!(GetForegroundWindow(), bar);
            } else {
                assert_eq!(GetForegroundWindow(), canvas);
                let mut info = GUITHREADINFO {
                    cbSize: size_of::<GUITHREADINFO>() as u32,
                    ..Default::default()
                };
                assert_ne!(GetGUIThreadInfo(0, &mut info), 0);
                assert!(info.hwndFocus == canvas || IsChild(canvas, info.hwndFocus) != 0);
            }
        }
    }
    pub(crate) fn verify_pin_style(&self, w: &WebviewWindow, through: bool, alpha: u8) {
        let hwnd = w.hwnd().unwrap().0 as HWND;
        let mut actual = 0;
        let mut flags = 0;
        unsafe {
            let style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            assert_ne!(style & WS_EX_LAYERED, 0);
            assert_eq!(style & WS_EX_TRANSPARENT != 0, through);
            assert_ne!(
                GetLayeredWindowAttributes(hwnd, null_mut(), &mut actual, &mut flags),
                0
            );
        }
        assert_ne!(flags & LWA_ALPHA, 0);
        assert_eq!(actual, alpha);
    }
}

struct DpiScope(DPI_AWARENESS_CONTEXT);
impl DpiScope {
    fn enter() -> Result<Self> {
        // The worker thread may be reused by the runtime. Restore its context on exit.
        let old =
            unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        if old.is_null() {
            return Err(last_error());
        }
        Ok(Self(old))
    }
}
impl Drop for DpiScope {
    fn drop(&mut self) {
        unsafe {
            SetThreadDpiAwarenessContext(self.0);
        }
    }
}
fn last_error() -> String {
    std::io::Error::last_os_error().to_string()
}

fn rect(r: RECT) -> Option<Rect> {
    (r.right > r.left && r.bottom > r.top).then(|| Rect {
        x: r.left,
        y: r.top,
        width: r.right.abs_diff(r.left),
        height: r.bottom.abs_diff(r.top),
    })
}

fn contains(outer: &Rect, inner: &Rect) -> bool {
    inner.width > 0
        && inner.height > 0
        && inner.x >= outer.x
        && inner.y >= outer.y
        && i64::from(inner.x) + i64::from(inner.width)
            <= i64::from(outer.x) + i64::from(outer.width)
        && i64::from(inner.y) + i64::from(inner.height)
            <= i64::from(outer.y) + i64::from(outer.height)
}

fn owns_window(hwnd: HWND) -> bool {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    pid == std::process::id()
}

unsafe extern "system" fn monitor_callback(
    handle: HMONITOR,
    _: HDC,
    _: *mut RECT,
    data: LPARAM,
) -> i32 {
    // EnumDisplayMonitors borrows this vector synchronously for the duration of the call.
    let displays = &mut *(data as *mut Vec<Display>);
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    if GetMonitorInfoW(handle, &mut info.monitorInfo) == 0 {
        return 0;
    }
    let (Some(bounds), Some(work_area)) = (
        rect(info.monitorInfo.rcMonitor),
        rect(info.monitorInfo.rcWork),
    ) else {
        return 0;
    };
    let (mut x, mut y) = (0, 0);
    if GetDpiForMonitor(handle, MDT_EFFECTIVE_DPI, &mut x, &mut y) < 0 || x == 0 {
        return 0;
    }
    let len = info
        .szDevice
        .iter()
        .position(|v| *v == 0)
        .unwrap_or(info.szDevice.len());
    let name = String::from_utf16_lossy(&info.szDevice[..len]);
    displays.push(Display {
        monitor: Monitor {
            id: name.clone(),
            name,
            bounds,
            scale_factor: x as f64 / 96.,
            primary: info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY != 0,
        },
        work_area,
    });
    1
}

fn enumerate() -> Result<Vec<Display>> {
    let _scope = DpiScope::enter()?;
    let mut displays = Vec::new();
    if unsafe {
        EnumDisplayMonitors(
            null_mut(),
            null(),
            Some(monitor_callback),
            &mut displays as *mut _ as LPARAM,
        )
    } == 0
        || displays.is_empty()
    {
        return Err("cannot enumerate physical displays".into());
    }
    Ok(displays)
}

struct Surface {
    screen: HDC,
    memory: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
}
impl Drop for Surface {
    fn drop(&mut self) {
        // A selected bitmap must be deselected before deletion, including on BitBlt failure.
        unsafe {
            if !self.previous.is_null() {
                SelectObject(self.memory, self.previous);
            }
            if !self.bitmap.is_null() {
                DeleteObject(self.bitmap);
            }
            if !self.memory.is_null() {
                DeleteDC(self.memory);
            }
            if !self.screen.is_null() {
                ReleaseDC(null_mut(), self.screen);
            }
        }
    }
}

fn grab(bounds: Rect) -> Result<Pixels> {
    let _scope = DpiScope::enter()?;
    let len = byte_len(&bounds)?;
    let (w, h) = (bounds.width as i32, bounds.height as i32);
    let mut info = BITMAPINFO::default();
    info.bmiHeader = BITMAPINFOHEADER {
        biSize: size_of::<BITMAPINFOHEADER>() as u32,
        biWidth: w,
        biHeight: -h,
        biPlanes: 1,
        biBitCount: 32,
        biCompression: BI_RGB,
        ..Default::default()
    };
    // SAFETY: the top-down 32-bit DIB has width * 4 bytes per row with no padding.
    // Surface owns both DCs and the bitmap until the flushed bytes have been copied.
    let mut rgba = unsafe {
        let mut s = Surface {
            screen: GetDC(null_mut()),
            memory: null_mut(),
            bitmap: null_mut(),
            previous: null_mut(),
        };
        if s.screen.is_null() {
            return Err(last_error());
        }
        s.memory = CreateCompatibleDC(s.screen);
        if s.memory.is_null() {
            return Err(last_error());
        }
        let mut bits = null_mut();
        s.bitmap = CreateDIBSection(s.screen, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
        if s.bitmap.is_null() || bits.is_null() {
            return Err(last_error());
        }
        s.previous = SelectObject(s.memory, s.bitmap);
        if s.previous.is_null() {
            return Err(last_error());
        }
        if BitBlt(
            s.memory,
            0,
            0,
            w,
            h,
            s.screen,
            bounds.x,
            bounds.y,
            SRCCOPY | CAPTUREBLT,
        ) == 0
            || GdiFlush() == 0
        {
            return Err(last_error());
        }
        std::slice::from_raw_parts(bits as *const u8, len).to_vec()
    };
    for pixel in rgba.chunks_exact_mut(4) {
        pixel.swap(0, 2);
        pixel[3] = 255;
    }
    Ok(Pixels { bounds, rgba })
}

// Hide only visible SnapInk windows intersecting the selection. In particular,
// the fullscreen frozen capture WebView must not consume the wheel event.
struct HiddenOverlays {
    area: RECT,
    handles: Vec<HWND>,
    foreground: HWND,
}

unsafe extern "system" fn collect_overlays(hwnd: HWND, data: LPARAM) -> i32 {
    let overlays = &mut *(data as *mut HiddenOverlays);
    if owns_window(hwnd) && IsWindowVisible(hwnd) != 0 && IsIconic(hwnd) == 0 {
        let mut r = RECT::default();
        let a = &overlays.area;
        if GetWindowRect(hwnd, &mut r) != 0
            && r.left < a.right
            && r.right > a.left
            && r.top < a.bottom
            && r.bottom > a.top
        {
            overlays.handles.push(hwnd);
        }
    }
    1
}

impl HiddenOverlays {
    fn hide(bounds: &Rect) -> Result<Self> {
        let area = RECT {
            left: bounds.x,
            top: bounds.y,
            right: bounds
                .x
                .checked_add_unsigned(bounds.width)
                .ok_or("invalid right edge")?,
            bottom: bounds
                .y
                .checked_add_unsigned(bounds.height)
                .ok_or("invalid bottom edge")?,
        };
        let mut guard = Self {
            area,
            handles: Vec::new(),
            foreground: unsafe { GetForegroundWindow() },
        };
        // EnumWindows and ShowWindow run synchronously. Restore in reverse Z order
        // on every return path, including failed SendInput, flush, or BitBlt.
        unsafe {
            if EnumWindows(Some(collect_overlays), &mut guard as *mut _ as LPARAM) == 0 {
                guard.handles.clear();
                return Err(last_error());
            }
            for &hwnd in &guard.handles {
                ShowWindow(hwnd, SW_HIDE);
            }
            if guard.handles.iter().any(|&hwnd| IsWindowVisible(hwnd) != 0) {
                return Err("cannot hide SnapInk overlays".into());
            }
        }
        Ok(guard)
    }
}

impl Drop for HiddenOverlays {
    fn drop(&mut self) {
        unsafe {
            for &hwnd in self.handles.iter().rev() {
                if owns_window(hwnd) {
                    ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                }
            }
            if self.handles.contains(&self.foreground) && owns_window(self.foreground) {
                SetForegroundWindow(self.foreground);
            }
        }
    }
}

fn wheel_at(point: POINT, delta: i32) -> Result<()> {
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                mouseData: delta as u32,
                dwFlags: MOUSEEVENTF_WHEEL,
                ..Default::default()
            },
        },
    };
    unsafe {
        let mut previous = POINT::default();
        if GetCursorPos(&mut previous) == 0 || SetCursorPos(point.x, point.y) == 0 {
            return Err(last_error());
        }
        let sent = SendInput(1, &input, size_of::<INPUT>() as i32);
        if sent == 1 {
            // Let the target process the wheel and complete smooth scrolling.
            std::thread::sleep(Duration::from_millis(240));
        }
        let mut current = POINT::default();
        if GetCursorPos(&mut current) != 0 && current.x == point.x && current.y == point.y {
            SetCursorPos(previous.x, previous.y);
        }
        if sent != 1 {
            return Err("Windows rejected the scroll event".into());
        }
    }
    Ok(())
}

impl ScreenCapturer for Native {
    fn displays(&self) -> Result<Vec<Display>> {
        enumerate()
    }
    fn monitors(&self) -> Result<Vec<Monitor>> {
        Ok(enumerate()?.into_iter().map(|d| d.monitor).collect())
    }
    fn capture_monitor(&self, id: &str) -> Result<Pixels> {
        let monitor = self
            .monitors()?
            .into_iter()
            .find(|m| m.id == id)
            .ok_or("monitor unavailable")?;
        grab(monitor.bounds)
    }
    fn capture_desktop(&self) -> Result<Pixels> {
        grab(self.desktop_bounds()?)
    }
    fn capture_scroll(&self, bounds: &Rect, wheel_delta: Option<i32>) -> Result<Pixels> {
        let _scope = DpiScope::enter()?;
        byte_len(bounds)?;
        if !contains(&self.desktop_bounds()?, bounds) {
            return Err("scroll selection outside desktop".into());
        }
        let center = POINT {
            x: bounds
                .x
                .checked_add_unsigned(bounds.width / 2)
                .ok_or("invalid scroll x")?,
            y: bounds
                .y
                .checked_add_unsigned(bounds.height / 2)
                .ok_or("invalid scroll y")?,
        };
        if unsafe { MonitorFromPoint(center, MONITOR_DEFAULTTONULL) }.is_null() {
            return Err("scroll selection is between displays".into());
        }
        let _overlays = HiddenOverlays::hide(bounds)?;
        if let Some(delta) = wheel_delta {
            wheel_at(center, delta)?;
        }
        self.flush_desktop()?;
        grab(bounds.clone())
    }
}

fn eligible(visible: bool, minimized: bool, cloaked: u32, pid: u32) -> bool {
    visible && !minimized && cloaked == 0 && pid != 0 && pid != std::process::id()
}
unsafe fn eligible_window(hwnd: HWND) -> bool {
    let mut pid = 0;
    GetWindowThreadProcessId(hwnd, &mut pid);
    let mut cloaked = 0u32;
    DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED as u32,
        (&mut cloaked as *mut u32).cast(),
        size_of::<u32>() as u32,
    );
    eligible(
        IsWindowVisible(hwnd) != 0,
        IsIconic(hwnd) != 0,
        cloaked,
        pid,
    )
}
unsafe fn window_bounds(hwnd: HWND) -> Option<Rect> {
    let mut r = RECT::default();
    if DwmGetWindowAttribute(
        hwnd,
        DWMWA_EXTENDED_FRAME_BOUNDS as u32,
        (&mut r as *mut RECT).cast(),
        size_of::<RECT>() as u32,
    ) < 0
        && GetWindowRect(hwnd, &mut r) == 0
    {
        return None;
    }
    rect(r)
}
unsafe extern "system" fn window_callback(hwnd: HWND, data: LPARAM) -> i32 {
    if !eligible_window(hwnd) {
        return 1;
    }
    if let Some(bounds) = window_bounds(hwnd) {
        let mut title = [0u16; 512];
        let n = GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32);
        let targets = &mut *(data as *mut Vec<Target>);
        targets.push(Target {
            id: format!("window-{:x}", hwnd as usize),
            z_order: targets.len() as u32,
            kind: TargetKind::Window,
            bounds,
            title: String::from_utf16_lossy(&title[..n as usize]),
            is_element: false,
        });
    }
    1
}

struct ComScope;
impl Drop for ComScope {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

struct HitWindow {
    point: Rect,
    hwnd: HWND,
}

unsafe extern "system" fn underlying_window(hwnd: HWND, data: LPARAM) -> i32 {
    let hit = &mut *(data as *mut HitWindow);
    if eligible_window(hwnd)
        && GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TRANSPARENT == 0
        && window_bounds(hwnd).is_some_and(|bounds| contains(&bounds, &hit.point))
    {
        hit.hwnd = hwnd;
        return 0;
    }
    1
}

fn uia_bounds(r: UiaRect) -> Option<Rect> {
    rect(RECT {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
    })
}

fn valid_control(bounds: &Rect, point: &Rect, desktop: &Rect) -> bool {
    bounds.width >= 4
        && bounds.height >= 4
        && contains(bounds, point)
        && contains(desktop, bounds)
        && bounds != desktop
}

// ElementFromPoint would otherwise hit our frozen fullscreen WebView. Start
// at the first foreign HWND under it, and only descend into children covering
// the physical point. Cache each level's rectangles in a single provider call.
unsafe fn beneath_overlay(uia: &IUIAutomation, point: &Rect) -> Option<IUIAutomationElement> {
    let mut hit = HitWindow {
        point: point.clone(),
        hwnd: null_mut(),
    };
    EnumWindows(Some(underlying_window), &mut hit as *mut _ as LPARAM);
    if hit.hwnd.is_null() {
        return None;
    }
    let mut node = uia.ElementFromHandle(UiaHwnd(hit.hwnd)).ok()?;
    let all = uia.CreateTrueCondition().ok()?;
    let cache = uia.CreateCacheRequest().ok()?;
    cache.AddProperty(UIA_BoundingRectanglePropertyId).ok()?;
    let start = Instant::now();
    for _ in 0..32 {
        if start.elapsed() > Duration::from_millis(250) {
            break;
        }
        let children = node
            .FindAllBuildCache(TreeScope_Children, &all, &cache)
            .ok()?;
        let mut best = None;
        let mut area = u64::MAX;
        for i in 0..children.Length().ok()?.min(1024) {
            let child = children.GetElement(i).ok()?;
            let Some(bounds) = child.CachedBoundingRectangle().ok().and_then(uia_bounds) else {
                continue;
            };
            let size = u64::from(bounds.width) * u64::from(bounds.height);
            if size < area && bounds.width >= 4 && bounds.height >= 4 && contains(&bounds, point) {
                best = Some(child);
                area = size;
            }
        }
        let Some(child) = best else { break };
        node = child;
    }
    Some(node)
}

impl WindowDetector for Native {
    fn visible_windows(&self) -> Result<Vec<Target>> {
        let _scope = DpiScope::enter()?;
        let mut targets = Vec::new();
        // Synchronous callbacks preserve the top-to-bottom enumeration order.
        if unsafe { EnumWindows(Some(window_callback), &mut targets as *mut _ as LPARAM) } == 0 {
            return Err(last_error());
        }
        Ok(targets)
    }

    fn detect_control_at(&self, x: i32, y: i32) -> Option<Target> {
        let _scope = DpiScope::enter().ok()?;
        let desktop = self.desktop_bounds().ok()?;
        let point = Rect {
            x,
            y,
            width: 1,
            height: 1,
        };
        if !contains(&desktop, &point) {
            return None;
        }
        // The blocking pool may reuse a COM apartment. Balance S_OK and S_FALSE
        // exactly once, but never uninitialize an apartment owned by another caller.
        unsafe {
            let status = CoInitializeEx(None, COINIT_MULTITHREADED);
            let _com = if status.is_ok() {
                Some(ComScope)
            } else if status == RPC_E_CHANGED_MODE {
                None
            } else {
                return None;
            };
            let uia: IUIAutomation = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
                .or_else(|_| CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER))
                .ok()?;
            if let Ok(client) = uia.cast::<IUIAutomation2>() {
                let _ = client.SetConnectionTimeout(200);
                let _ = client.SetTransactionTimeout(200);
            }
            let hwnd = WindowFromPoint(POINT { x, y });
            if hwnd.is_null() {
                return None;
            }
            let element = if owns_window(hwnd) || owns_window(GetAncestor(hwnd, GA_ROOT)) {
                beneath_overlay(&uia, &point)?
            } else {
                uia.ElementFromPoint(UiaPoint { x, y }).ok()?
            };
            let pid = element.CurrentProcessId().ok()?;
            if pid <= 0
                || pid as u32 == std::process::id()
                || element.CurrentIsOffscreen().ok()?.as_bool()
                || element.CurrentControlType().ok()? == UIA_WindowControlTypeId
            {
                return None;
            }
            let bounds = uia_bounds(element.CurrentBoundingRectangle().ok()?)?;
            if !valid_control(&bounds, &point, &desktop) {
                return None;
            }
            let name = element.CurrentName().ok()?;
            Some(Target {
                id: format!(
                    "control-{pid}-{}-{}-{}-{}",
                    bounds.x, bounds.y, bounds.width, bounds.height
                ),
                title: String::from_utf16_lossy(&name[..name.len().min(512)]),
                bounds,
                z_order: 0,
                kind: TargetKind::Control,
                is_element: true,
            })
        }
    }
}

fn layered(w: &WebviewWindow, through: Option<bool>, alpha: u8) -> Result<()> {
    let hwnd = w.hwnd().map_err(|e| e.to_string())?.0 as HWND;
    unsafe {
        SetLastError(0);
        let current = GetWindowLongW(hwnd, GWL_EXSTYLE);
        if current == 0 && GetLastError() != 0 {
            return Err(last_error());
        }
        let mut style = current as u32 | WS_EX_LAYERED;
        match through {
            Some(true) => style |= WS_EX_TRANSPARENT,
            Some(false) => style &= !WS_EX_TRANSPARENT,
            None => {}
        }
        SetLastError(0);
        if SetWindowLongW(hwnd, GWL_EXSTYLE, style as i32) == 0 && GetLastError() != 0 {
            return Err(last_error());
        }
        if SetLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA) == 0 {
            let err = last_error();
            SetWindowLongW(hwnd, GWL_EXSTYLE, current);
            return Err(err);
        }
    }
    Ok(())
}
fn ink_style(hwnd: HWND, add: u32, remove: u32) -> Result<()> {
    // Preserve unrelated Tao styles and refresh hit testing without activation.
    unsafe {
        SetLastError(0);
        let old = GetWindowLongW(hwnd, GWL_EXSTYLE);
        if old == 0 && GetLastError() != 0 {
            return Err(last_error());
        }
        let style = (old as u32 | add) & !remove;
        SetLastError(0);
        if SetWindowLongW(hwnd, GWL_EXSTYLE, style as i32) == 0 && GetLastError() != 0 {
            return Err(last_error());
        }
        if SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_FRAMECHANGED,
        ) == 0
        {
            return Err(last_error());
        }
    }
    Ok(())
}
unsafe fn focus_candidate(hwnd: HWND) -> bool {
    !hwnd.is_null()
        && eligible_window(hwnd)
        && GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_NOACTIVATE == 0
        && hwnd != GetShellWindow()
}
unsafe extern "system" fn next_application(hwnd: HWND, data: LPARAM) -> i32 {
    if focus_candidate(hwnd) {
        // EnumWindows calls us synchronously with a pointer to a local HWND.
        *(data as *mut HWND) = hwnd;
        return 0;
    }
    1
}

fn focus_board(board: &WebviewWindow, canvas: HWND) -> Result<()> {
    if board.is_minimized().map_err(|e| e.to_string())? {
        board.unminimize().map_err(|e| e.to_string())?;
    }
    board.show().map_err(|e| e.to_string())?;
    // Foreground activation can be denied by Windows. Tao's focus request
    // is queued on the owning UI thread, so verify it from this worker.
    if unsafe { SetForegroundWindow(canvas) } == 0 || unsafe { GetForegroundWindow() } != canvas {
        board.set_focus().map_err(|e| e.to_string())?;
    }
    for _ in 0..30 {
        if unsafe { GetForegroundWindow() } == canvas
            && board.is_visible().map_err(|e| e.to_string())?
        {
            return board.as_ref().set_focus().map_err(|e| e.to_string());
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    Err("Windows denied keyboard focus to the annotation board".into())
}
impl OverlayController for Native {
    fn foreground(&self) -> usize {
        unsafe { GetForegroundWindow() as usize }
    }
    fn flush_desktop(&self) -> Result<()> {
        if unsafe { DwmFlush() } < 0 {
            return Err("desktop composition flush failed".into());
        }
        Ok(())
    }
    fn ink_mode(
        &self,
        board: &WebviewWindow,
        tools: &WebviewWindow,
        pass: bool,
        previous: usize,
    ) -> Result<()> {
        let canvas = board.hwnd().map_err(|e| e.to_string())?.0 as HWND;
        let toolbar = tools.hwnd().map_err(|e| e.to_string())?.0 as HWND;
        let flags = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE;
        if pass {
            ink_style(canvas, flags, 0)?;
            if unsafe { SetLayeredWindowAttributes(canvas, 0, 255, LWA_ALPHA) } == 0 {
                return Err(last_error());
            }
        } else {
            // A layered window can pass fully transparent pixels through even in draw mode.
            ink_style(canvas, 0, flags)?;
        }
        ink_style(toolbar, WS_EX_NOACTIVATE, WS_EX_TRANSPARENT)?;
        unsafe {
            let owns_focus = || {
                let foreground = GetForegroundWindow();
                foreground == canvas || foreground == toolbar
            };
            if !pass {
                focus_board(board, canvas)?;
            } else if owns_focus() {
                let target = previous as HWND;
                // eligible_window excludes every SnapInk HWND by process ID,
                // including the toolbar and any floating pins.
                if focus_candidate(target) {
                    SetForegroundWindow(target);
                }
                if owns_focus() {
                    let mut next: HWND = null_mut();
                    EnumWindows(Some(next_application), &mut next as *mut HWND as LPARAM);
                    if focus_candidate(next) {
                        SetForegroundWindow(next);
                    }
                }
                if owns_focus() {
                    // No eligible foreground application. Hide both overlays to
                    // release activation, then restore the pair without activating.
                    ShowWindow(toolbar, SW_HIDE);
                    ShowWindow(canvas, SW_HIDE);
                    ShowWindow(canvas, SW_SHOWNOACTIVATE);
                    ShowWindow(toolbar, SW_SHOWNOACTIVATE);
                }
                if owns_focus() {
                    return Err("cannot release annotation keyboard focus".into());
                }
            }
        }
        Ok(())
    }
    fn place_physical(&self, w: &WebviewWindow, bounds: &Rect) -> Result<()> {
        let _scope = DpiScope::enter()?;
        let hwnd = w.hwnd().map_err(|e| e.to_string())?.0 as HWND;
        let width = i32::try_from(bounds.width).map_err(|_| "invalid width")?;
        let height = i32::try_from(bounds.height).map_err(|_| "invalid height")?;
        // Borderless windows use the same outer and client bounds. Do not let
        // a cross-monitor WM_DPICHANGED land between separate move/resize calls.
        if unsafe {
            SetWindowPos(
                hwnd,
                null_mut(),
                bounds.x,
                bounds.y,
                width,
                height,
                SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER,
            )
        } == 0
        {
            return Err(last_error());
        }
        Ok(())
    }
    // Native non-activating show bypasses Tao's visible flag. Pair it with
    // native hide so a hidden-at-construction pin can always be dismissed.
    fn hide_overlay(&self, w: &WebviewWindow) -> Result<()> {
        let hwnd = w.hwnd().map_err(|e| e.to_string())?;
        unsafe {
            ShowWindow(hwnd.0 as _, SW_HIDE);
        }
        Ok(())
    }
    fn set_click_through(&self, w: &WebviewWindow, on: bool) -> Result<()> {
        let hwnd = w.hwnd().map_err(|e| e.to_string())?.0 as HWND;
        let mut alpha = 255;
        let mut flags = 0;
        if unsafe { GetLayeredWindowAttributes(hwnd, null_mut(), &mut alpha, &mut flags) } == 0
            || flags & LWA_ALPHA == 0
        {
            alpha = 255
        }
        layered(w, Some(on), alpha)
    }
    fn set_opacity(&self, w: &WebviewWindow, opacity: f64) -> Result<()> {
        layered(w, None, (opacity.clamp(0.15, 1.) * 255.).round() as u8)
    }
    fn show_without_focus(&self, w: &WebviewWindow) -> Result<()> {
        let hwnd = w.hwnd().map_err(|e| e.to_string())?;
        unsafe {
            ShowWindow(hwnd.0 as _, SW_SHOWNOACTIVATE);
        }
        Ok(())
    }
}

impl Clipboard for Native {
    fn write_image(&self, image: Pixels) -> Result<()> {
        let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
        clipboard
            .set_image(arboard::ImageData {
                width: image.bounds.width as usize,
                height: image.bounds.height as usize,
                bytes: image.rgba.into(),
            })
            .map_err(|e| e.to_string())
    }
    fn read_image(&self) -> Result<Option<Pixels>> {
        let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
        let image = match clipboard.get_image() {
            Ok(v) => v,
            Err(arboard::Error::ContentNotAvailable) => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        let mut bounds = Rect {
            x: 0,
            y: 0,
            width: image.width.try_into().map_err(|_| "image too wide")?,
            height: image.height.try_into().map_err(|_| "image too tall")?,
        };
        if byte_len(&bounds)? != image.bytes.len() {
            return Err("invalid clipboard image".into());
        }
        let area = enumerate()?
            .into_iter()
            .find(|d| d.monitor.primary)
            .ok_or("no primary display")?
            .work_area;
        bounds.x = area.x + (area.width.saturating_sub(bounds.width) / 2) as i32;
        bounds.y = area.y + (area.height.saturating_sub(bounds.height) / 2) as i32;
        Ok(Some(Pixels {
            bounds,
            rgba: image.bytes.into_owned(),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn control_bounds_use_physical_pixels_and_reject_unsafe_edges() {
        let desktop = Rect {
            x: -1920,
            y: -100,
            width: 3840,
            height: 1080,
        };
        let control = Rect {
            x: -101,
            y: 20,
            width: 100,
            height: 50,
        };
        let point = Rect {
            x: -100,
            y: 20,
            width: 1,
            height: 1,
        };
        assert!(valid_control(&control, &point, &desktop));
        for bad in [
            Rect {
                width: 3,
                ..control.clone()
            },
            Rect {
                width: u32::MAX,
                ..control.clone()
            },
            Rect {
                y: i32::MAX,
                ..control.clone()
            },
            Rect {
                x: -200,
                ..control.clone()
            },
            Rect {
                y: -101,
                height: 200,
                ..control.clone()
            },
            desktop.clone(),
        ] {
            assert!(!valid_control(&bad, &point, &desktop));
        }
    }
    #[test]
    fn focus_transfer_excludes_minimized_and_snapink_windows() {
        let own = std::process::id();
        assert!(!eligible(true, true, 0, own + 1));
        assert!(!eligible(true, false, 0, own));
        assert!(!eligible(true, false, 1, own + 1));
        assert!(eligible(true, false, 0, own + 1));
    }
    #[test]
    fn filters_hidden_minimized_cloaked_and_own_windows() {
        let other = std::process::id() + 1;
        assert!(eligible(true, false, 0, other));
        assert!(!eligible(false, false, 0, other));
        assert!(!eligible(true, true, 0, other));
        assert!(!eligible(true, false, 2, other));
        assert!(!eligible(true, false, 0, std::process::id()));
        assert!(rect(RECT::default()).is_none());
    }
    #[test]
    #[ignore = "requires an interactive Windows desktop"]
    fn physical_capture_smoke() {
        let displays = enumerate().unwrap();
        assert!(displays.iter().any(|d| d.monitor.primary));
        for display in displays {
            let frame = grab(display.monitor.bounds).unwrap();
            assert_eq!(frame.rgba.len(), byte_len(&frame.bounds).unwrap());
            assert!(frame.rgba.chunks_exact(4).all(|p| p[3] == 255));
        }
    }
}
