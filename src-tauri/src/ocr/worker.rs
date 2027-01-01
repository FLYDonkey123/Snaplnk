//! ONNX keeps process-wide allocators and mappings after sessions drop. Keep
//! the Windows engine in a lazy child of this executable, reusing it until the
//! existing cache expires. Only private anonymous pipes carry image/text data.
#[cfg(not(test))]
use super::OcrBlock;
use super::{Engine, OcrProfile, RgbaImage, Status};
use std::{
    io::{self, Read, Write},
    path::PathBuf,
};

const FLAG: &str = "--snapink-ocr-worker";
const MAX_REPLY: usize = 16 * 1024 * 1024;
fn integer(reader: &mut impl Read) -> io::Result<u32> {
    let mut b = [0; 4];
    reader.read_exact(&mut b)?;
    Ok(u32::from_le_bytes(b))
}
fn width(reader: &mut impl Read) -> io::Result<Option<u32>> {
    let mut b = [0; 4];
    // EOF is clean only before the very first byte of the next width.
    match reader.read_exact(&mut b[..1]) {
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        result => result?,
    }
    reader.read_exact(&mut b[1..])?;
    Ok(Some(u32::from_le_bytes(b)))
}

fn read_blob(reader: &mut impl Read, limit: usize) -> io::Result<Vec<u8>> {
    let n = integer(reader)? as usize;
    if n == 0 || n > limit {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut data = vec![0; n];
    reader.read_exact(&mut data)?;
    Ok(data)
}
fn write_blob(w: &mut impl Write, data: &[u8]) -> io::Result<()> {
    let n = u32::try_from(data.len()).map_err(|_| io::ErrorKind::InvalidData)?;
    w.write_all(&n.to_le_bytes())?;
    w.write_all(data)?;
    w.flush()
}
fn pixels(w: u32, h: u32) -> io::Result<usize> {
    let count = u64::from(w) * u64::from(h);
    if count == 0 || count > 64 * 1024 * 1024 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(count as usize * 4)
}

pub(crate) fn run_if_requested() -> bool {
    if !std::env::args_os().nth(1).is_some_and(|arg| arg == FLAG) {
        return false;
    }
    if watch_parent().and_then(|_| serve()).is_err() {
        std::process::exit(1);
    }
    true
}

fn serve() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let (dir, profile): (PathBuf, OcrProfile) =
        serde_json::from_slice(&read_blob(&mut input, 128 * 1024)?)?;
    // Verify the exact built-in model profile even on direct invocation.
    if Status::scan(&dir, profile).state != "ready" {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut engine = Engine::load(&dir).map_err(|_| io::ErrorKind::InvalidData)?;
    loop {
        let Some(w) = width(&mut input)? else {
            return Ok(());
        };
        let h = integer(&mut input)?;
        let mut data = vec![0; pixels(w, h)?];
        input.read_exact(&mut data)?;
        let img = RgbaImage::from_raw(w, h, data).ok_or(io::ErrorKind::InvalidData)?;
        let lines = engine.run(&img).map_err(|_| io::ErrorKind::InvalidData)?;
        let reply = serde_json::to_vec(&lines)?;
        if reply.len() > MAX_REPLY {
            return Err(io::ErrorKind::InvalidData.into());
        }
        write_blob(&mut output, &reply)?;
    }
}

use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use windows_sys::Win32::{
    Foundation::{INVALID_HANDLE_VALUE, WAIT_OBJECT_0},
    System::{
        Diagnostics::ToolHelp::*,
        Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    },
};

// Also cover direct worker invocation outside the app's Job. Watch a process
// handle, never a PID poll. No stdout or user data is touched by the watcher.
fn watch_parent() -> io::Result<()> {
    let parent = unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let snapshot = OwnedHandle::from_raw_handle(snapshot);
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut found = Process32FirstW(snapshot.as_raw_handle(), &mut entry);
        while found != 0 && entry.th32ProcessID != std::process::id() {
            found = Process32NextW(snapshot.as_raw_handle(), &mut entry);
        }
        if found == 0 {
            return Err(io::Error::last_os_error());
        }
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, entry.th32ParentProcessID);
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        OwnedHandle::from_raw_handle(handle)
    };
    std::thread::Builder::new()
        .name("ocr-parent".into())
        .spawn(move || {
            if unsafe { WaitForSingleObject(parent.as_raw_handle(), u32::MAX) } == WAIT_OBJECT_0 {
                // Do not depend on ONNX returning or a pipe read happening again.
                unsafe {
                    windows_sys::Win32::System::Threading::ExitProcess(1);
                }
            }
        })?;
    Ok(())
}

#[cfg(not(test))]
mod parent {
    use super::*;
    use std::{
        os::windows::process::CommandExt,
        path::Path,
        process::{Child, Command, Stdio},
        sync::{
            atomic::{AtomicBool, Ordering},
            mpsc, Arc,
        },
        time::{Duration, Instant},
    };
    use windows_sys::Win32::System::JobObjects::*;

    // The non-inheritable job belongs to exactly one incarnation of the
    // engine. Closing the app also kills a suspended worker inside inference.
    struct Job {
        handle: OwnedHandle,
        stopped: AtomicBool,
    }
    impl Job {
        fn new() -> io::Result<Self> {
            unsafe {
                let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if raw.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let handle = OwnedHandle::from_raw_handle(raw);
                let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(
                    raw,
                    JobObjectExtendedLimitInformation,
                    (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                ) == 0
                {
                    return Err(io::Error::last_os_error());
                }
                Ok(Self {
                    handle,
                    stopped: AtomicBool::new(false),
                })
            }
        }
        fn stop(&self) {
            self.stopped.store(true, Ordering::Release);
            unsafe {
                TerminateJobObject(self.handle.as_raw_handle(), 1);
            }
        }
        fn stopped(&self) -> bool {
            self.stopped.load(Ordering::Acquire)
        }
    }

    struct OwnedChild(Child);
    impl Drop for OwnedChild {
        fn drop(&mut self) {
            // Runs on the I/O thread only. Never wait for the child in a
            // configuration setter or while holding the engine cache lock.
            self.0.stdin.take();
            self.0.stdout.take();
            let _ = self.0.kill();
            unsafe {
                WaitForSingleObject(self.0.as_raw_handle(), 500);
            }
        }
    }
    type Response = io::Result<Vec<OcrBlock>>;
    type Request = (RgbaImage, mpsc::Sender<Response>);
    pub(in crate::ocr) struct Worker {
        job: Arc<Job>,
        send: mpsc::SyncSender<Request>,
        timeout: Duration,
    }
    pub(in crate::ocr) struct Flight {
        job: Arc<Job>,
        reply: mpsc::Receiver<Response>,
        deadline: Instant,
    }
    const FAILED: &str = "离线识字进程异常，请重试";
    impl Flight {
        pub(in crate::ocr) fn wait(self) -> Result<Vec<OcrBlock>, String> {
            loop {
                if self.job.stopped() {
                    return Err("离线识字已取消，请重试".into());
                }
                let left = self.deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    self.job.stop();
                    return Err("离线识字超时，进程已终止，请重试".into());
                }
                match self.reply.recv_timeout(left.min(Duration::from_millis(50))) {
                    Ok(Ok(blocks)) => return Ok(blocks),
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    _ => return Err(FAILED.into()),
                }
            }
        }
    }
    impl Worker {
        pub(in crate::ocr) fn load(dir: &Path, profile: OcrProfile) -> Result<Self, String> {
            let job = Arc::new(Job::new().map_err(|_| FAILED)?);
            let (send, rx) = mpsc::sync_channel(1);
            let target = job.clone();
            let dir = dir.to_owned();
            std::thread::Builder::new()
                .name("ocr-io".into())
                .spawn(move || {
                    let _ = serve_child(target, dir, profile, rx);
                })
                .map_err(|_| "无法启动离线识字进程")?;
            Ok(Self {
                job,
                send,
                timeout: Duration::from_secs(match profile {
                    OcrProfile::Mobile => 30,
                    OcrProfile::Server => 180,
                }),
            })
        }
        pub(in crate::ocr) fn submit(&self, img: RgbaImage) -> Result<Flight, String> {
            let (tx, reply) = mpsc::channel();
            self.send.try_send((img, tx)).map_err(|_| FAILED)?;
            Ok(Flight {
                job: self.job.clone(),
                reply,
                deadline: Instant::now() + self.timeout,
            })
        }
    }
    impl Drop for Worker {
        fn drop(&mut self) {
            self.job.stop();
        }
    }
    fn serve_child(
        job: Arc<Job>,
        dir: PathBuf,
        profile: OcrProfile,
        requests: mpsc::Receiver<Request>,
    ) -> io::Result<()> {
        if job.stopped() {
            return Ok(());
        }
        let mut child = OwnedChild(
            Command::new(std::env::current_exe()?)
                .arg(FLAG)
                .creation_flags(0x08000000) // CREATE_NO_WINDOW
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()?,
        );
        // No initialization bytes until membership succeeds. Recheck cancellation
        // in case the profile switched between CreateProcess and assignment.
        if unsafe { AssignProcessToJobObject(job.handle.as_raw_handle(), child.0.as_raw_handle()) }
            == 0
        {
            return Err(io::Error::last_os_error());
        }
        if job.stopped() {
            return Ok(());
        }
        let mut tx = child.0.stdin.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let mut rx = child.0.stdout.take().ok_or(io::ErrorKind::BrokenPipe)?;
        write_blob(&mut tx, &serde_json::to_vec(&(dir, profile))?)?;
        // All blocking pipe calls, including initialization, are confined to this
        // thread. Stop/timeout terminates the job, closing the other pipe ends.
        while let Ok((image, reply)) = requests.recv() {
            if job.stopped() {
                break;
            }
            let result = exchange(&mut tx, &mut rx, image);
            let failed = result.is_err();
            if reply.send(result).is_err() || failed {
                break;
            }
        }
        Ok(())
    }
    fn exchange(tx: &mut impl Write, rx: &mut impl Read, img: RgbaImage) -> Response {
        pixels(img.width(), img.height())?;
        tx.write_all(&img.width().to_le_bytes())?;
        tx.write_all(&img.height().to_le_bytes())?;
        tx.write_all(img.as_raw())?;
        drop(img);
        tx.flush()?;
        let data = read_blob(rx, MAX_REPLY)?;
        Ok(serde_json::from_slice(&data)?)
    }
}
#[cfg(not(test))]
pub(super) use parent::Worker;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn frame_boundary_is_distinct_from_truncated_width() {
        assert_eq!(width(&mut &[][..]).unwrap(), None);
        let bytes = 123u32.to_le_bytes();
        for i in 1..4 {
            assert_eq!(
                width(&mut &bytes[..i]).unwrap_err().kind(),
                io::ErrorKind::UnexpectedEof
            );
        }
        assert_eq!(width(&mut &bytes[..]).unwrap(), Some(123));
    }
    #[test]
    fn pipe_frames_are_bounded_and_truncation_is_rejected() {
        assert!(pixels(u32::MAX, u32::MAX).is_err());
        assert!(pixels(1, 0).is_err());
        let mut data = vec![];
        write_blob(&mut data, b"[]").unwrap();
        assert_eq!(read_blob(&mut &data[..], 2).unwrap(), b"[]");
        assert!(read_blob(&mut &data[..], 1).is_err());
        assert!(read_blob(&mut &data[..5], 2).is_err());
    }
}
