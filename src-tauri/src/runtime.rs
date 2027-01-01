//! Run before initializing Tauri, even when the app is launched from a portable directory.
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    os::windows::{ffi::OsStrExt, fs::OpenOptionsExt},
    path::{Path, PathBuf},
};
use windows_sys::Win32::{
    Foundation::FreeLibrary,
    System::LibraryLoader::{LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32},
};

const DLL: &str = "onnxruntime.dll";
const SHA256: &str = "114947d633e6844ce3c4b51ef6678f776628571d08a5763859c61642c8dcca9c";

#[derive(Clone, Copy, Debug, PartialEq)]
enum Missing {
    WebView = 10,
    Package = 11,
    Runtime = 12,
}

impl Missing {
    fn message(self) -> &'static str {
        match self {
            Self::WebView => "请安装 Microsoft Edge WebView2 Evergreen 后重新启动瞬墨。\nhttps://developer.microsoft.com/microsoft-edge/webview2/",
            Self::Package => "OCR 组件 onnxruntime.dll 缺失或损坏。请重新安装瞬墨，或完整解压官方便携包。其他功能仍可使用。",
            Self::Runtime => "无法加载 OCR 组件。请在受支持的 Windows x64 上安装或修复微软 Visual C++ v14 x64 运行库后重试。其他功能仍可使用。\nhttps://aka.ms/vc14/vc_redist.x64.exe",
        }
    }
}

fn library_path() -> Result<PathBuf, Missing> {
    #[cfg(test)]
    return Ok(Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target/ort-x64")
        .join(DLL));
    #[cfg(not(test))]
    std::env::current_exe()
        .map(|exe| exe.with_file_name(DLL))
        .map_err(|_| Missing::Package)
}

// Keep the verified file open without write/delete sharing until Windows maps it.
// Probe dependencies using System32 only. Do not fall back to PATH or ORT_DYLIB_PATH.
fn load_library(path: &Path, initialize: bool) -> Result<(), Missing> {
    let mut file = File::options()
        .read(true)
        .share_mode(1)
        .open(path)
        .map_err(|_| Missing::Package)?;
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash).map_err(|_| Missing::Package)?;
    if format!("{:x}", hash.finalize()) != SHA256 {
        return Err(Missing::Package);
    }
    let wide: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    let module = unsafe {
        LoadLibraryExW(
            wide.as_ptr(),
            std::ptr::null_mut(),
            LOAD_LIBRARY_SEARCH_SYSTEM32,
        )
    };
    if module.is_null() {
        return Err(Missing::Runtime);
    }
    // init_from retains its own reference. A preflight probe alone must unload the DLL.
    let result = if initialize {
        ort::init_from(path)
            .map(|builder| {
                let _ = builder.commit();
            })
            .map_err(|_| Missing::Runtime)
    } else {
        Ok(())
    };
    unsafe { FreeLibrary(module) };
    result
}

pub fn preflight() {
    let result = if tauri::webview_version().is_err() {
        Err(Missing::WebView)
    } else {
        library_path().and_then(|path| load_library(&path, false))
    };
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--check-runtime")
    {
        std::process::exit(result.err().map_or(0, |missing| missing as i32));
    }
    if let Err(missing) = result {
        crate::platform::Native::notice(missing.message());
        if missing == Missing::WebView {
            std::process::exit(missing as i32);
        }
    }
}

pub(crate) fn init_ocr() -> Result<(), String> {
    library_path()
        .and_then(|path| load_library(&path, true))
        .map_err(|missing| missing.message().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_missing_or_modified_package_before_loading() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DLL);
        assert_eq!(load_library(&path, false), Err(Missing::Package));
        std::fs::write(&path, b"wrong library").unwrap();
        assert_eq!(load_library(&path, false), Err(Missing::Package));
    }

    #[test]
    fn installer_codes_and_repair_links() {
        assert_eq!(Missing::WebView as i32, 10);
        assert_eq!(Missing::Package as i32, 11);
        assert_eq!(Missing::Runtime as i32, 12);
        for failure in [Missing::WebView, Missing::Runtime] {
            let url = failure.message().split_once('\n').unwrap().1;
            assert!(include_str!("../windows/hooks.nsh").contains(url));
        }
    }
}
