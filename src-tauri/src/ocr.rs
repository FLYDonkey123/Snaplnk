use crate::ipc::types::{OcrProfile, Rect};
use image::{
    imageops::{self, FilterType},
    RgbaImage,
};
use ort::{session::Session, value::Tensor};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

#[derive(Clone, Copy)]
struct Asset {
    name: &'static str,
    url: &'static str,
    var: &'static str,
    size: u64,
    sha: &'static str,
}
// RapidAI RapidOCR v3.10.0 ONNX exports of PaddleOCR (Apache-2.0).
// Mirrors may change the URL but never the pinned content.
const MOBILE: [Asset; 3] = [
    Asset {
        name: "det.onnx",
        var: "SNAPINK_OCR_DET_URL",
        url: "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv4/det/ch_PP-OCRv4_det_mobile.onnx",
        size: 4745517,
        sha: "d2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9",
    },
    Asset {
        name: "rec.onnx",
        var: "SNAPINK_OCR_REC_URL",
        url: "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv4/rec/ch_PP-OCRv4_rec_mobile.onnx",
        size: 10857958,
        sha: "48fc40f24f6d2a207a2b1091d3437eb3cc3eb6b676dc3ef9c37384005483683b",
    },
    Asset {
        name: "dict.txt",
        var: "SNAPINK_OCR_DICT_URL",
        url: "https://cdn.jsdelivr.net/gh/PaddlePaddle/PaddleOCR@release/2.7/ppocr/utils/ppocr_keys_v1.txt",
        size: 26249,
        sha: "28b2362ad4ab2dc38769aa72feb535e3a9ddb3fd2a7585a05920e6393b1dc7f7",
    },
];
const SERVER: [Asset; 3] = [
    Asset {
        name: "det.onnx",
        var: "SNAPINK_OCR_SERVER_DET_URL",
        url: "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv4/det/ch_PP-OCRv4_det_server.onnx",
        size: 113352104,
        sha: "cfa39a3f298f6d3fc71789834d15da36d11a6c59b489fc16ea4733728012f786",
    },
    Asset {
        name: "rec.onnx",
        var: "SNAPINK_OCR_SERVER_REC_URL",
        url: "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv4/rec/ch_PP-OCRv4_rec_server.onnx",
        size: 90530732,
        sha: "6a2676219be9907c7fc9cf61ebaa843bf2898777def567925b78886fcd90c07a",
    },
    Asset { var: "SNAPINK_OCR_SERVER_DICT_URL", ..MOBILE[2] },
];

impl OcrProfile {
    fn assets(self) -> &'static [Asset; 3] {
        match self {
            Self::Mobile => &MOBILE,
            Self::Server => &SERVER,
        }
    }

    fn dir(self, root: &Path) -> PathBuf {
        match self {
            Self::Mobile => root.to_path_buf(),
            Self::Server => root.join("server"),
        }
    }
}
impl Asset {
    fn download_url(&self, lookup: impl Fn(&str) -> Option<String>) -> String {
        // Only the dictionary is byte-identical across profiles. The legacy
        // detector and recognizer overrides always refer to mobile weights.
        lookup(self.var)
            .or_else(|| match self.var {
                "SNAPINK_OCR_SERVER_DICT_URL" => lookup("SNAPINK_OCR_DICT_URL"),
                _ => None,
            })
            .unwrap_or_else(|| self.url.into())
    }

    fn valid(&self, dir: &Path) -> bool {
        // Stream the digest. Even a status check for the server profile must
        // not allocate the 113 MB detector file or instantiate an ONNX session.
        let Ok(mut file) = fs::File::open(dir.join(self.name)) else {
            return false;
        };
        let mut hash = Sha256::new();
        file.metadata().is_ok_and(|m| m.len() == self.size)
            && std::io::copy(&mut file, &mut hash).is_ok_and(|n| n == self.size)
            && format!("{:x}", hash.finalize()) == self.sha
    }
}
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    profile: OcrProfile,
    available_profiles: [OcrProfile; 2],
    state: &'static str,
    version: &'static str,
    dir: PathBuf,
    model_dir: PathBuf,
    files: Vec<&'static str>,
    #[serde(skip)]
    valid: [bool; 3],
    downloaded_bytes: u64,
    total_bytes: u64,
    progress: f64,
    error: Option<String>,
}
impl Status {
    fn scan(dir: &Path, profile: OcrProfile) -> Self {
        let assets = profile.assets();
        let total_bytes = assets.iter().map(|a| a.size).sum();
        let valid = assets.map(|a| a.valid(dir));
        let downloaded_bytes = assets
            .iter()
            .zip(valid)
            .filter_map(|(a, ok)| ok.then_some(a.size))
            .sum();
        Self {
            valid,
            profile,
            available_profiles: [OcrProfile::Mobile, OcrProfile::Server],
            state: if total_bytes == downloaded_bytes {
                "ready"
            } else {
                "not_downloaded"
            },
            version: "PP-OCRv4",
            dir: dir.into(),
            model_dir: dir.into(),
            files: assets.iter().map(|a| a.name).collect(),
            downloaded_bytes,
            total_bytes,
            progress: downloaded_bytes as f64 / total_bytes as f64,
            error: None,
        }
    }
    async fn scan_async(dir: &Path, profile: OcrProfile) -> Result<Self, String> {
        let dir = dir.to_path_buf();
        tokio::task::spawn_blocking(move || Self::scan(&dir, profile))
            .await
            .map_err(|e| e.to_string())
    }
}
fn clean(dir: &Path, profile: OcrProfile, models: bool) -> std::io::Result<()> {
    for asset in profile.assets() {
        let file = dir.join(asset.name);
        for path in [Some(file.with_extension("part")), models.then_some(file)]
            .into_iter()
            .flatten()
        {
            if let Err(e) = fs::remove_file(path) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    return Err(e);
                }
            }
        }
    }
    Ok(())
}
fn allowed(url: &reqwest::Url) -> bool {
    url.scheme() == "https"
        || (url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "localhost")))
}
fn mirror(asset: &Asset, raw: &str) -> Result<reqwest::Url, String> {
    let raw = raw.trim();
    reqwest::Url::parse(if raw.is_empty() { asset.url } else { raw })
        .ok()
        .filter(allowed)
        .ok_or_else(|| "模型镜像必须使用 HTTPS 或本地回环地址".into())
}

async fn fetch(
    asset: &Asset,
    dir: &Path,
    url: &str,
    mut progress: impl FnMut(u64),
) -> Result<(), String> {
    let url = mirror(asset, url)?;
    // ModelScope rejects requests without a User-Agent.
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if !allowed(attempt.url()) || attempt.previous().len() >= 10 {
                attempt.error("invalid model redirect")
            } else {
                attempt.follow()
            }
        }))
        .user_agent(concat!("SnapInk/", env!("CARGO_PKG_VERSION")));
    if matches!(url.host_str(), Some("127.0.0.1" | "localhost")) {
        builder = builder.no_proxy();
    }
    let client = builder
        .timeout(Duration::from_secs(300))
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| "下载服务不可用")?;
    let mut response = client
        .get(url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| match e.status() {
            Some(status) => format!("下载 {} 失败，HTTP {}", asset.name, status.as_u16()),
            None => format!("下载 {} 失败，请检查网络或镜像", asset.name),
        })?;
    let path = dir.join(asset.name);
    let part = path.with_extension("part");
    let mut file = fs::File::create_new(&part).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut size = 0;
    while let Some(bytes) = response.chunk().await.map_err(|_| "模型下载中断")? {
        size += bytes.len() as u64;
        if size > asset.size {
            return Err("模型大小异常".into());
        }
        file.write_all(&bytes).map_err(|e| e.to_string())?;
        hash.update(&bytes);
        progress(size);
    }
    if size != asset.size || format!("{:x}", hash.finalize()) != asset.sha {
        return Err(format!("{} SHA-256 校验失败", asset.name));
    }
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    fs::rename(part, path).map_err(|e| e.to_string())
}

#[derive(Default)]
struct Control {
    cancel: Option<oneshot::Sender<()>>,
    stopping: usize,
}
// Keep new downloads out until every pending cancellation/deletion has drained.
// Dropping a waiting IPC future must also remove its reservation.
struct Stop<'a>(&'a Mutex<Control>);
impl Drop for Stop<'_> {
    fn drop(&mut self) {
        self.0.lock().unwrap().stopping -= 1;
    }
}
#[derive(Default)]
pub struct Downloads {
    profile: OcrProfile,
    operation: Arc<AsyncMutex<()>>,
    control: Mutex<Control>,
    status: Mutex<Option<Status>>,
}
impl Downloads {
    pub fn status(&self, root: &Path) -> Status {
        let mut current = self.status.lock().unwrap();
        if current
            .as_ref()
            .is_some_and(|s| matches!(s.state, "downloading" | "error"))
        {
            return current.clone().unwrap();
        }
        current.take();
        drop(current);
        Status::scan(&self.profile.dir(root), self.profile)
    }
    fn stop(&self) -> Stop<'_> {
        let mut control = self.control.lock().unwrap();
        control.stopping += 1;
        if let Some(tx) = control.cancel.take() {
            let _ = tx.send(());
        }
        Stop(&self.control)
    }
    pub async fn cancel(&self) {
        let _stop = self.stop();
        let _wait = self.operation.lock().await;
    }
    pub async fn download(&self, root: &Path, notify: impl Fn(Status)) -> Result<(), String> {
        self.download_with(root, notify, |asset| {
            asset.download_url(|var| std::env::var(var).ok())
        })
        .await
    }
    async fn download_with(
        &self,
        root: &Path,
        notify: impl Fn(Status),
        url: impl Fn(&Asset) -> String,
    ) -> Result<(), String> {
        // Acquire the operation and install its unique cancellation channel atomically.
        let (_guard, rx) = {
            let mut control = self.control.lock().unwrap();
            if control.stopping != 0 {
                return Err("模型正在取消或删除".into());
            }
            let guard = self
                .operation
                .try_lock()
                .map_err(|_| "模型管理任务正在进行")?;
            let (tx, rx) = oneshot::channel();
            control.cancel = Some(tx);
            (guard, rx)
        };
        let publish = |s: Status| {
            *self.status.lock().unwrap() = Some(s.clone());
            notify(s)
        };
        let profile = self.profile;
        let dir = profile.dir(root);
        let dir = dir.as_path();
        let mut state = Status::scan_async(dir, profile).await?;
        state.state = "downloading";
        publish(state.clone());
        let transfer = async {
            fs::create_dir_all(dir)
                .and_then(|_| clean(dir, profile, false))
                .map_err(|e| e.to_string())?;
            for (asset, valid) in profile.assets().iter().zip(state.valid) {
                if valid {
                    continue;
                }
                let url = url(asset);
                let base = state.downloaded_bytes;
                let mut last = 0;
                fetch(asset, dir, &url, |n| {
                    if n - last >= 65536 || n == asset.size {
                        last = n;
                        state.downloaded_bytes = base + n;
                        state.progress = state.downloaded_bytes as f64 / state.total_bytes as f64;
                        publish(state.clone())
                    }
                })
                .await?;
            }
            Ok::<_, String>(())
        };
        let result = tokio::select! {
            biased;
            _ = rx => Ok(()),
            result = transfer => result,
        };
        self.control.lock().unwrap().cancel.take();
        let result = result.and(clean(dir, profile, false).map_err(|e| e.to_string()));
        let mut status = Status::scan_async(dir, profile).await?;
        if let Err(e) = &result {
            status.state = "error";
            status.error = Some(e.clone())
        }
        publish(status);
        result
    }
}

// Transfers (including errors and cancellation) are profile-local. Inference
// has one shared slot: never allow both engines to remain resident.
struct Runtime<T> {
    profile: OcrProfile,
    loaded: Option<Cached<T>>,
    queue: Admission,
}
impl<T> Runtime<T> {
    fn invalidate(&mut self) {
        self.queue.generation = self.queue.generation.wrapping_add(1);
        self.queue.waiting.clear();
        // Keep the active admission until it drops its image. No new decode
        // may overlap it, even on a rapid mobile/server/mobile switch.
        self.loaded.take();
    }
    fn switch(&mut self, profile: OcrProfile) {
        if self.profile != profile {
            self.invalidate();
            self.profile = profile;
        }
    }
}
#[cfg(windows)]
mod worker;
#[cfg(windows)]
pub(crate) use worker::run_if_requested;
#[cfg(all(windows, not(test)))]
type CachedEngine = worker::Worker;
#[cfg(any(not(windows), test))]
type CachedEngine = Engine;

const QUEUE_WAIT: Duration = Duration::from_secs(8);
const BUSY: &str = "离线识字繁忙，请稍后重试";
const CANCELLED: &str = "离线识字已取消，请重试";

#[derive(Default)]
struct Admission {
    generation: u64,
    next: u64,
    active: Option<u64>,
    waiting: std::collections::VecDeque<(u64, usize)>,
}
impl Admission {
    fn reserve(&mut self, bytes: usize) -> Result<u64, String> {
        // One decoding/in-flight image and at most three more compressed
        // inputs. A single foreground PNG may still use the existing 128 MiB.
        let count = usize::from(self.active.is_some()) + self.waiting.len();
        let queued = self.waiting.iter().map(|(_, bytes)| bytes).sum::<usize>();
        if count >= 4
            || bytes > 128 * 1024 * 1024
            || (count != 0 && queued.saturating_add(bytes) > 32 * 1024 * 1024)
        {
            return Err(BUSY.into());
        }
        self.next = self.next.wrapping_add(1);
        self.waiting.push_back((self.next, bytes));
        Ok(self.next)
    }
    fn ready(&self, id: u64) -> bool {
        self.active.is_none() && self.waiting.front().is_some_and(|item| item.0 == id)
    }
    fn release(&mut self, id: u64) {
        if self.active == Some(id) {
            self.active = None;
        }
        self.waiting.retain(|item| item.0 != id);
    }
}

type Cache = Arc<Mutex<Runtime<CachedEngine>>>;
pub(crate) struct Request {
    cache: Cache,
    changed: Arc<Condvar>,
    generation: u64,
    id: u64,
    since: Instant,
}
impl Drop for Request {
    fn drop(&mut self) {
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        cache.queue.release(self.id);
        self.changed.notify_all();
    }
}
impl Request {
    pub(crate) fn enter(&self) -> Result<(), String> {
        let cache = self.cache.lock().map_err(|_| BUSY)?;
        let (mut cache, _) = self
            .changed
            .wait_timeout_while(
                cache,
                QUEUE_WAIT.saturating_sub(self.since.elapsed()),
                |c| c.queue.generation == self.generation && !c.queue.ready(self.id),
            )
            .map_err(|_| BUSY)?;
        if cache.queue.generation != self.generation {
            return Err(CANCELLED.into());
        }
        if self.since.elapsed() >= QUEUE_WAIT || !cache.queue.ready(self.id) {
            return Err(BUSY.into());
        }
        cache.queue.waiting.pop_front();
        cache.queue.active = Some(self.id);
        Ok(())
    }
    fn current(&self) -> Result<std::sync::MutexGuard<'_, Runtime<CachedEngine>>, String> {
        let cache = self.cache.lock().map_err(|_| BUSY)?;
        if cache.queue.generation != self.generation || cache.queue.active != Some(self.id) {
            return Err(CANCELLED.into());
        }
        Ok(cache)
    }
    pub(crate) fn recognize(self, root: &Path, img: RgbaImage) -> Result<Vec<OcrBlock>, String> {
        let mut cache = self.current()?;
        if cache.loaded.is_none() {
            let profile = cache.profile;
            drop(cache);
            let dir = profile.dir(root);
            if Status::scan(&dir, profile).state != "ready" {
                return Err("MODEL_NOT_DOWNLOADED".into());
            }
            if crate::ipc::capture::timings() {
                eprintln!("SnapInk OCR loading");
            }
            cache = self.current()?;
            cache.loaded = Some(Cached {
                #[cfg(all(windows, not(test)))]
                engine: CachedEngine::load(&dir, profile)?,
                #[cfg(any(not(windows), test))]
                engine: CachedEngine::load(&dir)?,
                last: Instant::now(),
            });
        }
        #[cfg(all(windows, not(test)))]
        let result = {
            let flight = cache.loaded.as_ref().unwrap().engine.submit(img);
            drop(cache);
            let result = flight.and_then(|f| f.wait());
            cache = self.current()?;
            result
        };
        #[cfg(any(not(windows), test))]
        let result = cache.loaded.as_mut().unwrap().engine.run(&img);
        if result.is_err() {
            cache.loaded.take();
        } else if let Some(loaded) = cache.loaded.as_mut() {
            loaded.last = Instant::now();
        }
        if crate::ipc::capture::timings() {
            eprintln!("SnapInk OCR cached ok={}", result.is_ok());
        }
        result
    }
}

pub struct Models {
    mobile: Downloads,
    server: Downloads,
    cache: Cache,
    changed: Arc<Condvar>,
}
impl Default for Models {
    fn default() -> Self {
        Self {
            mobile: Downloads::default(),
            server: Downloads {
                profile: OcrProfile::Server,
                ..Downloads::default()
            },
            changed: Arc::new(Condvar::new()),
            cache: Arc::new(Mutex::new(Runtime {
                queue: Admission::default(),
                profile: OcrProfile::Mobile,
                loaded: None,
            })),
        }
    }
}
impl Models {
    pub fn files(&self, profile: OcrProfile) -> &Downloads {
        match profile {
            OcrProfile::Mobile => &self.mobile,
            OcrProfile::Server => &self.server,
        }
    }
    pub fn switch(&self, profile: OcrProfile) {
        self.cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .switch(profile);
        self.changed.notify_all();
    }
    pub async fn delete(&self, root: &Path, profile: OcrProfile) -> Result<Status, String> {
        let files = self.files(profile);
        let _stop = files.stop();
        let guard = files.operation.clone().lock_owned().await;
        let cache = self.cache.clone();
        let changed = self.changed.clone();
        let dir = profile.dir(root);
        let (status, _guard) = tokio::task::spawn_blocking(move || {
            let mut cache = cache.lock().map_err(|_| "OCR 引擎不可用")?;
            if cache.profile == profile {
                cache.invalidate();
                changed.notify_all();
            }
            drop(cache);
            clean(&dir, profile, true).map_err(|e| e.to_string())?;
            Ok::<_, String>((Status::scan(&dir, profile), guard))
        })
        .await
        .map_err(|e| e.to_string())??;
        files.status.lock().unwrap().take();
        Ok(status)
    }
    pub fn release_idle(&self) {
        if let Ok(mut cache) = self.cache.try_lock() {
            if cache.queue.active.is_some() {
                return;
            }
            let loaded = cache.loaded.is_some();
            expire(&mut cache.loaded, Instant::now());
            if loaded && cache.loaded.is_none() && crate::ipc::capture::timings() {
                eprintln!("SnapInk OCR released");
            }
        }
    }
    pub(crate) fn reserve(&self, bytes: usize) -> Result<Request, String> {
        let mut cache = self.cache.lock().map_err(|_| BUSY)?;
        let id = cache.queue.reserve(bytes)?;
        Ok(Request {
            cache: self.cache.clone(),
            changed: self.changed.clone(),
            generation: cache.queue.generation,
            id,
            since: Instant::now(),
        })
    }
    #[allow(dead_code)] // Synchronous entry point for standalone model fixtures.
    pub fn recognize(&self, root: &Path, img: &RgbaImage) -> Result<Vec<OcrBlock>, String> {
        let request = self.reserve(0)?;
        request.enter()?;
        request.recognize(root, img.clone())
    }
}
struct Cached<T> {
    engine: T,
    last: Instant,
}
fn expire<T>(slot: &mut Option<Cached<T>>, now: Instant) {
    if slot
        .as_ref()
        .is_some_and(|s| now.saturating_duration_since(s.last) >= Duration::from_secs(15))
    {
        slot.take();
    }
}

#[derive(Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrBlock {
    pub id: String,
    pub text: String,
    pub confidence: f32,
    #[serde(rename = "box")]
    pub rect: Rect,
    pub bounds: Rect,
    pub bg_color: String,
    pub fg_color: String,
}

fn cjk(c: char) -> bool {
    matches!(c as u32, 0x3000..=0x30ff | 0x3400..=0x9fff | 0xac00..=0xd7af
        | 0xf900..=0xfaff | 0xff00..=0xffef | 0x20000..=0x323af)
}

fn join_line(text: &mut String, line: &str) {
    let line = line.trim();
    let Some(first) = line.chars().next() else {
        return;
    };
    let mut end = text.chars().rev();
    if let Some(last) = end.next() {
        if matches!(last, '-' | '\u{2010}' | '\u{ad}')
            && first.is_alphabetic()
            && !cjk(first)
            && end.next().is_some_and(|c| c.is_alphabetic() && !cjk(c))
        {
            text.pop();
        } else if !cjk(last)
            && !cjk(first)
            && !"([{-/".contains(last)
            && !",.!?;:)]}/".contains(first)
        {
            text.push(' ');
        }
    }
    text.push_str(line);
}

// Score only adjacent lines, never the growing paragraph's bounding box.
// The latter could bridge columns or absorb a heading after a few merges.
fn line_distance(prev: &Rect, next: &Rect) -> Option<f64> {
    let (a, b) = (f64::from(prev.height), f64::from(next.height));
    let h = (a + b) / 2.;
    let gap = f64::from(next.y) - f64::from(prev.y) - a;
    if a.max(b) > 1.5 * a.min(b) || gap < -0.4 * h || gap > 0.85 * h {
        return None;
    }
    let (x, y) = (f64::from(prev.x), f64::from(next.x));
    let (w, v) = (f64::from(prev.width), f64::from(next.width));
    let overlap = (x + w).min(y + v) - x.max(y);
    let left = (x - y).abs();
    let center = (x + w / 2. - y - v / 2.).abs();
    if overlap <= 0.
        || (overlap < 0.4 * w.min(v) && left > h)
        || (left > 1.5 * h && center > h && overlap < 0.65 * w.max(v))
    {
        return None;
    }
    Some(gap.abs() + left.min(center) + (a - b).abs())
}

pub fn cluster_paragraphs(lines: &[OcrBlock]) -> Vec<OcrBlock> {
    let mut sorted: Vec<_> = lines
        .iter()
        .filter(|line| {
            !line.text.trim().is_empty() && line.bounds.width > 0 && line.bounds.height > 0
        })
        .collect();
    sorted.sort_by_key(|line| (line.bounds.y, line.bounds.x));
    // Multiple paragraphs can be open on the same baseline in a multi-column page.
    let mut groups: Vec<Vec<&OcrBlock>> = Vec::new();
    for line in sorted {
        let best = groups
            .iter()
            .enumerate()
            .filter_map(|(i, group)| {
                line_distance(&group.last()?.bounds, &line.bounds).map(|cost| (i, cost))
            })
            .min_by(|a, b| a.1.total_cmp(&b.1));
        if let Some((i, _)) = best {
            groups[i].push(line);
        } else {
            groups.push(vec![line]);
        }
    }
    groups
        .into_iter()
        .enumerate()
        .map(|(i, group)| {
            let mut representative = group[0];
            let mut bounds = representative.bounds.clone();
            let mut text = String::new();
            let mut confidence = 0.;
            for &line in &group {
                let r = &line.bounds;
                let right = (i64::from(bounds.x) + i64::from(bounds.width))
                    .max(i64::from(r.x) + i64::from(r.width));
                let bottom = (i64::from(bounds.y) + i64::from(bounds.height))
                    .max(i64::from(r.y) + i64::from(r.height));
                bounds.x = bounds.x.min(r.x);
                bounds.y = bounds.y.min(r.y);
                bounds.width = (right - i64::from(bounds.x)).try_into().unwrap_or(u32::MAX);
                bounds.height = (bottom - i64::from(bounds.y))
                    .try_into()
                    .unwrap_or(u32::MAX);
                if r.width > representative.bounds.width {
                    representative = line;
                }
                join_line(&mut text, &line.text);
                confidence += line.confidence;
            }
            OcrBlock {
                id: format!("para-{}", i + 1),
                text,
                confidence: confidence / group.len() as f32,
                rect: bounds.clone(),
                bounds,
                bg_color: representative.bg_color.clone(),
                fg_color: representative.fg_color.clone(),
            }
        })
        .collect()
}

pub fn colors(img: &RgbaImage, r: &Rect) -> (String, String) {
    let mut bins = [[0u32; 4]; 4096];
    let step = ((r.width as f64 * r.height as f64 / 20000.).sqrt() as usize).max(1);
    for y in (r.y as u32..r.y as u32 + r.height).step_by(step) {
        for x in (r.x as u32..r.x as u32 + r.width).step_by(step) {
            let [a, b, c, _] = img.get_pixel(x, y).0;
            let bin =
                &mut bins[((a as usize >> 4) << 8) | ((b as usize >> 4) << 4) | (c as usize >> 4)];
            bin[0] += 1;
            bin[1] += a as u32;
            bin[2] += b as u32;
            bin[3] += c as u32;
        }
    }
    let rgb = |p: &[u32; 4]| [p[1] / p[0], p[2] / p[0], p[3] / p[0]];
    let bg = rgb(bins.iter().max_by_key(|p| p[0]).unwrap());
    let encode = |[r, g, b]: [u32; 3]| format!("#{r:02x}{g:02x}{b:02x}");
    let fg = bins
        .iter()
        .filter(|p| p[0] > 0)
        .max_by_key(|p| {
            let v = rgb(p);
            let diff = (0..3).map(|i| bg[i].abs_diff(v[i]).pow(2)).sum::<u32>();
            diff as u64 * (p[0].min(50) as u64)
        })
        .unwrap();
    (encode(bg), encode(rgb(fg)))
}

// Threshold the DB probability map, then expand each connected text kernel in source pixels.
fn boxes(map: &[f32], w: usize, h: usize, (sw, sh): (u32, u32)) -> Vec<Rect> {
    let mut mask: Vec<_> = map.iter().map(|p| *p > 0.3).collect();
    let mut out = Vec::new();
    let mut stack = Vec::new();
    for start in 0..mask.len() {
        if !std::mem::take(&mut mask[start]) {
            continue;
        }
        stack.push(start);
        let (mut l, mut t, mut r, mut b) = (w, h, 0, 0);
        let mut count = 0;
        let mut score = 0.;
        while let Some(i) = stack.pop() {
            let (x, y) = (i % w, i / w);
            l = l.min(x);
            t = t.min(y);
            r = r.max(x);
            b = b.max(y);
            count += 1;
            score += map[i];
            for yy in y.saturating_sub(1)..=(y + 1).min(h - 1) {
                for xx in x.saturating_sub(1)..=(x + 1).min(w - 1) {
                    let j = yy * w + xx;
                    if std::mem::take(&mut mask[j]) {
                        stack.push(j)
                    }
                }
            }
        }
        if count < 5 || score / (count as f32) < 0.5 {
            continue;
        }
        let pad = ((b + 1 - t).min(r + 1 - l) * 3 / 5).max(2);
        let x = (l.saturating_sub(pad) * sw as usize / w) as u32;
        let y = (t.saturating_sub(pad) * sh as usize / h) as u32;
        let right = ((r + 1 + pad).min(w) * sw as usize).div_ceil(w) as u32;
        let bottom = ((b + 1 + pad).min(h) * sh as usize).div_ceil(h) as u32;
        out.push(Rect {
            x: x as i32,
            y: y as i32,
            width: right - x,
            height: bottom - y,
        });
        if out.len() >= 1024 {
            break;
        }
    }
    out.sort_by_key(|r| (r.y / 10, r.x));
    out
}
fn ctc(data: &[f32], dictionary: &[String]) -> (String, f32) {
    let mut text = String::new();
    let mut previous = 0;
    let mut sum = 0.;
    let mut count = 0;
    for row in data.chunks_exact(dictionary.len() + 1) {
        let (i, &p) = row
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .unwrap();
        if i != 0 && previous != i {
            text.push_str(&dictionary[i - 1]);
            sum += p;
            count += 1
        }
        previous = i;
    }
    (text, sum / count.max(1) as f32)
}
fn input(img: &RgbaImage, width: usize, detect: bool) -> Vec<f32> {
    let plane = width * img.height() as usize;
    let mut data = vec![0.; plane * 3];
    for (x, y, p) in img.enumerate_pixels() {
        for c in 0..3 {
            let v = p[2 - c] as f32 / 255.;
            data[c * plane + y as usize * width + x as usize] = if detect {
                (v - [0.485, 0.456, 0.406][c]) / [0.229, 0.224, 0.225][c]
            } else {
                v * 2. - 1.
            };
        }
    }
    data
}
struct Engine {
    det: Session,
    rec: Session,
    dict: Vec<String>,
}
impl Engine {
    fn load(dir: &Path) -> Result<Self, String> {
        #[cfg(windows)]
        crate::runtime::init_ocr()?;
        let load = |file: &str| -> Result<Session, String> {
            Session::builder()
                .map_err(|e| e.to_string())?
                .with_intra_threads(2)
                .map_err(|e| e.to_string())?
                .commit_from_file(dir.join(file))
                .map_err(|e| e.to_string())
        };
        let mut dict: Vec<String> = fs::read_to_string(dir.join("dict.txt"))
            .map_err(|e| e.to_string())?
            .lines()
            .map(str::to_owned)
            .collect();
        dict.push(" ".into());
        Ok(Self {
            det: load("det.onnx")?,
            rec: load("rec.onnx")?,
            dict,
        })
    }
    fn run(&mut self, img: &RgbaImage) -> Result<Vec<OcrBlock>, String> {
        let ratio = (1280. / img.width().max(img.height()) as f64).min(1.);
        let align = |n: u32| ((n as f64 * ratio / 32.).round() as usize).max(1) * 32;
        let (w, h) = (align(img.width()), align(img.height()));
        let scaled = imageops::resize(img, w as u32, h as u32, FilterType::Triangle);
        let tensor = Tensor::from_array(([1, 3, h, w], input(&scaled, w, true)))
            .map_err(|e| e.to_string())?;
        let detected = self
            .det
            .run(ort::inputs![tensor])
            .map_err(|e| e.to_string())?;
        let (_, map) = detected[0]
            .try_extract_tensor::<f32>()
            .map_err(|e| e.to_string())?;
        if map.len() != w * h {
            return Err("未知检测模型输出".into());
        }
        let mut blocks = Vec::new();
        for rect in boxes(map, w, h, img.dimensions()) {
            let crop =
                imageops::crop_imm(img, rect.x as u32, rect.y as u32, rect.width, rect.height);
            let width = (rect.width as u64 * 48)
                .div_ceil(rect.height as u64)
                .clamp(1, 2048) as usize;
            let line = imageops::resize(&*crop, width as u32, 48, FilterType::Triangle);
            let padded = width.max(320);
            let tensor = Tensor::from_array(([1, 3, 48, padded], input(&line, padded, false)))
                .map_err(|e| e.to_string())?;
            let result = self
                .rec
                .run(ort::inputs![tensor])
                .map_err(|e| e.to_string())?;
            let (shape, values) = result[0]
                .try_extract_tensor::<f32>()
                .map_err(|e| e.to_string())?;
            if shape.last().copied() != Some(self.dict.len() as i64 + 1) {
                return Err("字典不匹配".into());
            }
            let (text, confidence) = ctc(values, &self.dict);
            if text.trim().is_empty() || confidence < 0.4 {
                continue;
            }
            let (bg_color, fg_color) = colors(img, &rect);
            blocks.push(OcrBlock {
                id: format!("b-{}", blocks.len() + 1),
                text,
                confidence,
                rect: rect.clone(),
                bounds: rect,
                bg_color,
                fg_color,
            });
        }
        Ok(blocks)
    }
}

#[tokio::test]
#[ignore = "downloads production models; SNAPINK_OCR_FIXTURE must contain test.png with 123"]
async fn real_model_fixture() {
    let fixture = PathBuf::from(std::env::var_os("SNAPINK_OCR_FIXTURE").unwrap());
    let image = image::open(fixture.join("test.png")).unwrap().into_rgba8();
    let tmp = tempfile::tempdir().unwrap();
    let models = Models::default();
    let profile = match std::env::var("SNAPINK_OCR_TEST_PROFILE").as_deref() {
        Ok("server") => OcrProfile::Server,
        _ => OcrProfile::Mobile,
    };
    models.switch(profile);
    models
        .files(profile)
        .download(tmp.path(), |_| {})
        .await
        .unwrap();
    assert_eq!(models.files(profile).status(tmp.path()).state, "ready");
    assert!(models.cache.lock().unwrap().loaded.is_none());
    let blocks = models.recognize(tmp.path(), &image).unwrap();
    assert!(models.cache.lock().unwrap().loaded.is_some());
    println!("{}", serde_json::to_string(&blocks).unwrap());
    assert!(blocks.iter().any(|b| b.text.contains("123")));
    assert_eq!(
        models.delete(tmp.path(), profile).await.unwrap().state,
        "not_downloaded"
    );
    assert!(models.cache.lock().unwrap().loaded.is_none());
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::Read, net::TcpListener};
    fn serve(partial: bool) -> String {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut stream, _) = server.accept().unwrap();
            let mut buf = [0; 2048];
            stream.read(&mut buf).unwrap();
            let len = if partial { 10000 } else { 3 };
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {len}\r\nConnection: close\r\n\r\nabc"
            )
            .unwrap();
            if partial {
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let _ = stream.read(&mut buf);
            }
        });
        url
    }
    #[tokio::test]
    async fn mock_http_hash_and_cancel() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let models = Models::default();
        let mobile = models.files(OcrProfile::Mobile);
        assert_eq!(mobile.status(dir).state, "not_downloaded");
        let asset = Asset {
            name: "det.onnx",
            size: 3,
            var: "",
            url: "",
            sha: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        };
        fetch(&asset, dir, &serve(false), |_| {}).await.unwrap();
        assert!(asset.valid(dir));
        assert!(!dir.join("det.part").exists());
        let bad = serve(false);
        assert!(mobile
            .download_with(dir, |_| {}, |_| bad.clone())
            .await
            .is_err());
        assert_eq!(mobile.status(dir).state, "error");
        assert_eq!(
            models.files(OcrProfile::Server).status(dir).state,
            "not_downloaded"
        );
        assert!(!dir.join("det.part").exists());
        assert!(asset.valid(dir));
        let slow = serve(true);
        let slow_server = serve(true);
        let server = models.files(OcrProfile::Server);
        let download = mobile.download_with(dir, |_| {}, |_| slow.clone());
        let other = server.download_with(dir, |_| {}, |_| slow_server.clone());
        let cancel = async {
            while !dir.join("det.part").exists() || !dir.join("server/det.part").exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert_eq!(mobile.status(dir).state, "downloading");
            assert_eq!(server.status(dir).state, "downloading");
            server.cancel().await;
            assert_eq!(server.status(dir).state, "not_downloaded");
            assert!(!dir.join("server/det.part").exists());
            assert_eq!(mobile.status(dir).state, "downloading");
            assert!(dir.join("det.part").exists());
            mobile.cancel().await;
        };
        tokio::time::timeout(Duration::from_secs(4), async {
            let (result, other_result, ()) = tokio::join!(download, other, cancel);
            result.unwrap();
            other_result.unwrap();
        })
        .await
        .unwrap();
        assert!(!dir.join("det.part").exists());
        assert_eq!(
            models.delete(dir, OcrProfile::Mobile).await.unwrap().state,
            "not_downloaded"
        );
        assert!(!dir.join("det.onnx").exists());
    }
    #[test]
    fn idle_expiration() {
        let last = Instant::now();
        let mut slot = Some(Cached { engine: (), last });
        expire(&mut slot, last + Duration::from_secs(14));
        assert!(slot.is_some());
        expire(&mut slot, last + Duration::from_secs(15));
        assert!(slot.is_none());
    }
    #[test]
    fn kernels_ctc_colors() {
        let rect = boxes(&[1.; 16], 4, 4, (20, 10)).pop().unwrap();
        assert_eq!((rect.x, rect.y, rect.width, rect.height), (0, 0, 20, 10));
        let mut img = RgbaImage::from_pixel(20, 10, image::Rgba([255, 255, 255, 255]));
        for y in 2..8 {
            img.put_pixel(4, y, image::Rgba([20, 30, 40, 255]))
        }
        assert_eq!(colors(&img, &rect), ("#ffffff".into(), "#141e28".into()));
        let (text, p) = ctc(&[0., 1., 0., 1., 1., 0., 0., 1.], &["文".into()]);
        assert_eq!(text, "文文");
        assert_eq!(p, 1.);
    }
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;
    #[tokio::test]
    async fn profile_paths_status_and_explicit_deletion_are_isolated() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path();
        let models = Models::default();
        let mobile = models.files(OcrProfile::Mobile).status(path);
        let server = models.files(OcrProfile::Server).status(path);
        assert_eq!(mobile.dir, path);
        assert_eq!(server.dir, path.join("server"));
        assert!(server.total_bytes > mobile.total_bytes);
        let wire = serde_json::to_value(&server).unwrap();
        assert_eq!(wire["profile"], "server");
        assert_eq!(
            wire["availableProfiles"],
            serde_json::json!(["mobile", "server"])
        );
        assert_eq!(serde_json::to_value(&mobile).unwrap()["profile"], "mobile");
        assert!(models.cache.lock().unwrap().loaded.is_none());
        fs::create_dir(&server.dir).unwrap();
        for dir in [&server.dir, &mobile.dir] {
            fs::write(dir.join("det.onnx"), b"test").unwrap();
            fs::write(dir.join("rec.part"), b"partial").unwrap();
        }
        models.delete(path, OcrProfile::Mobile).await.unwrap();
        assert!(!mobile.dir.join("det.onnx").exists() && !mobile.dir.join("rec.part").exists());
        assert!(server.dir.join("det.onnx").exists() && server.dir.join("rec.part").exists());
        models.delete(path, OcrProfile::Server).await.unwrap();
        assert!(!server.dir.join("det.onnx").exists() && !server.dir.join("rec.part").exists());
    }
    #[test]
    fn switching_profile_drops_engine_without_loading_another() {
        let mut runtime = Runtime {
            queue: Admission::default(),
            profile: OcrProfile::Mobile,
            loaded: Some(Cached {
                engine: (),
                last: Instant::now(),
            }),
        };
        runtime.switch(OcrProfile::Mobile);
        assert!(runtime.loaded.is_some());
        runtime.switch(OcrProfile::Server);
        assert!(runtime.loaded.is_none());
        assert_eq!(runtime.profile, OcrProfile::Server);
        runtime.switch(OcrProfile::Mobile);
        assert!(runtime.loaded.is_none());
    }
    #[test]
    fn requests_are_bounded_before_decode_and_released_after_failure() {
        let m = Models::default();
        let a = m.reserve(0).unwrap();
        a.enter().unwrap();
        let b = m.reserve(32 * 1024 * 1024).unwrap();
        assert!(m.reserve(1).is_err());
        let mut c = m.reserve(0).unwrap();
        let d = m.reserve(0).unwrap();
        assert!(m.reserve(0).is_err());
        drop(a);
        b.enter().unwrap();
        c.since -= QUEUE_WAIT;
        assert!(c.enter().is_err());
        drop(c);
        drop(b);
        d.enter().unwrap();
    }
    #[test]
    fn switch_cancels_active_and_waiting_even_on_aba() {
        let m = Models::default();
        let a = m.reserve(0).unwrap();
        a.enter().unwrap();
        let b = m.reserve(0).unwrap();
        m.switch(OcrProfile::Server);
        m.switch(OcrProfile::Mobile);
        assert!(a.current().is_err());
        assert!(b.enter().is_err());
        drop(a);
        let c = m.reserve(0).unwrap();
        c.enter().unwrap();
        drop(b);
        assert!(c.current().is_ok());
    }
    #[test]
    fn server_weights_never_use_mobile_mirrors() {
        let mobile_only = |var: &str| match var {
            "SNAPINK_OCR_DET_URL" => Some("mobile-det".into()),
            "SNAPINK_OCR_REC_URL" => Some("mobile-rec".into()),
            "SNAPINK_OCR_DICT_URL" => Some("shared-dict".into()),
            _ => None,
        };
        assert_eq!(MOBILE[0].download_url(mobile_only), "mobile-det");
        assert_eq!(MOBILE[1].download_url(mobile_only), "mobile-rec");
        assert_eq!(SERVER[0].download_url(mobile_only), SERVER[0].url);
        assert_eq!(SERVER[1].download_url(mobile_only), SERVER[1].url);
        assert_eq!(SERVER[2].download_url(mobile_only), "shared-dict");
        let both = |var: &str| match var {
            "SNAPINK_OCR_SERVER_DET_URL" => Some("server-det".into()),
            "SNAPINK_OCR_SERVER_REC_URL" => Some("server-rec".into()),
            "SNAPINK_OCR_SERVER_DICT_URL" => Some("server-dict".into()),
            _ => mobile_only(var),
        };
        assert_eq!(SERVER[0].download_url(both), "server-det");
        assert_eq!(SERVER[1].download_url(both), "server-rec");
        assert_eq!(SERVER[2].download_url(both), "server-dict");
        assert_eq!(MOBILE[0].download_url(both), "mobile-det");
    }
    #[test]
    fn mirror_policy() {
        let a = &MOBILE[0];
        assert_eq!(mirror(a, "  ").unwrap().as_str(), a.url);
        for url in [
            " https://example.org/a ",
            "http://localhost:8888",
            "http://127.0.0.1",
        ] {
            assert!(mirror(a, url).is_ok())
        }
        for url in [
            "file:///abc",
            "http://example.org",
            "http://localhost.example.org",
            "ftp://localhost",
        ] {
            assert!(mirror(a, url).is_err())
        }
    }
    #[tokio::test]
    async fn stop_blocks_new_generation_and_delete_does_not_block_runtime() {
        let models = Models::default();
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let mobile = models.files(OcrProfile::Mobile);
        let stop = mobile.stop();
        assert!(mobile.download(dir, |_| {}).await.is_err());
        drop(stop);
        let cache = models.cache.clone();
        let (locked, ready) = oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let thread = std::thread::spawn(move || {
            let _guard = cache.lock().unwrap();
            locked.send(()).unwrap();
            wait.recv_timeout(Duration::from_secs(3)).unwrap();
        });
        ready.await.unwrap();
        let (result, ()) = tokio::join!(biased;models.delete(dir, OcrProfile::Mobile),async{
        tokio::task::yield_now().await;
        assert!(mobile.download(dir,|_|{}).await.is_err());
        release.send(()).unwrap();
        });
        thread.join().unwrap();
        assert_eq!(result.unwrap().state, "not_downloaded");
    }
}
