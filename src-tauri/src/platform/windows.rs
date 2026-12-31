use super::*;
use std::{
    mem::size_of,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{GetLastError, SetLastError, HWND, LPARAM, RECT},
    Graphics::{Dwm::*, Gdi::*},
    UI::{HiDpi::*, WindowsAndMessaging::*},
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
unsafe extern "system" fn window_callback(hwnd: HWND, data: LPARAM) -> i32 {
    if !eligible_window(hwnd) {
        return 1;
    }
    let mut r = RECT::default();
    if DwmGetWindowAttribute(
        hwnd,
        DWMWA_EXTENDED_FRAME_BOUNDS as u32,
        (&mut r as *mut RECT).cast(),
        size_of::<RECT>() as u32,
    ) < 0
        && GetWindowRect(hwnd, &mut r) == 0
    {
        return 1;
    }
    if let Some(bounds) = rect(r) {
        let mut title = [0u16; 512];
        let n = GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32);
        let targets = &mut *(data as *mut Vec<Target>);
        targets.push(Target {
            bounds,
            title: String::from_utf16_lossy(&title[..n as usize]),
            is_element: false,
        });
    }
    1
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

fn entry(id: &str) -> Result<keyring::Entry> {
    keyring::Entry::new("app.snapink.desktop", id).map_err(|_| "credential unavailable".into())
}
impl SecretStore for Native {
    fn set(&self, id: &str, value: &str) -> Result<()> {
        entry(id)?
            .set_password(value)
            .map_err(|_| "credential write failed".into())
    }
    fn get(&self, id: &str) -> Result<Option<String>> {
        match entry(id)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err("credential read failed".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
