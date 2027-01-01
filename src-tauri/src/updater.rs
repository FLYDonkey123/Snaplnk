use crate::github;
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::PublicKey;
use reqwest::{Client, Url};
use serde::Serialize;
use std::{future::Future, time::Duration};
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Update, UpdaterExt};

pub const UNCONFIGURED: &str = "当前版本未配置有效的更新签名公钥，暂时无法自动更新。";
const MIRROR_ERROR: &str = "镜像前缀必须是 HTTPS 地址，不能包含凭据、查询参数或片段。";
const MANIFEST_ERROR: &str = "更新清单无效或缺少适用的安装包，请再次检查更新并重新确认。";
const VERSION_CHANGED: &str = "更新版本已变更或不可用，请再次检查更新并重新确认。";
const NETWORK_ERROR: &str = "无法下载更新，请检查网络、代理或镜像设置。";
const MAX_INSTALLER: usize = 10 * 1024 * 1024;

pub fn normalize_mirror(raw: Option<&str>) -> Result<Option<String>, &'static str> {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let url = Url::parse(raw).map_err(|_| MIRROR_ERROR)?;
    if raw.len() > 2048
        || raw.contains(['\\', '@'])
        || raw.chars().any(char::is_whitespace)
        || !raw.starts_with("https://")
        || raw.starts_with("https:///")
        || url.scheme() != "https"
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(MIRROR_ERROR);
    }
    Ok(Some(url.as_str().trim_end_matches('/').to_owned()))
}

fn mirrored(url: Url, mirror: Option<&str>) -> Result<Url, &'static str> {
    match mirror {
        Some(prefix) => Url::parse(&format!("{prefix}/{url}")).map_err(|_| MIRROR_ERROR),
        None => Ok(url),
    }
}

fn installer_url(repo: &str, url: &Url, mirror: Option<&str>) -> Result<Url, &'static str> {
    let releases = github::url(repo, "releases/download/")?;
    if !url.as_str().starts_with(releases.as_str())
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.path().ends_with("-setup.exe")
    {
        return Err(MANIFEST_ERROR);
    }
    mirrored(url.clone(), mirror)
}

fn valid_key(key: &str) -> bool {
    STANDARD
        .decode(key)
        .ok()
        .and_then(|data| String::from_utf8(data).ok())
        .is_some_and(|data| PublicKey::decode(&data).is_ok())
}

fn public_key(app: &AppHandle) -> Result<String, &'static str> {
    // A shipped trust anchor cannot be replaced by the environment of the process.
    let pinned = option_env!("SNAPINK_UPDATER_PUBKEY")
        .filter(|s| !s.trim().is_empty())
        .or_else(|| app.config().plugins.0.get("updater")?["pubkey"].as_str())
        .unwrap_or_default()
        .trim();
    let key = pinned.to_owned();
    if !valid_key(&key) {
        return Err(UNCONFIGURED);
    }
    Ok(key)
}

// Both endpoints can be served by an untrusted mirror. Bound actual bytes even if
// Content-Length is absent. Never forward errors containing a redirect URL.
async fn fetch(
    client: &Client,
    url: Url,
    limit: usize,
    timeout: Duration,
    mut progress: impl FnMut(u64, Option<u64>),
) -> Result<Vec<u8>, &'static str> {
    let response = client
        .get(url)
        .timeout(timeout)
        .send()
        .await
        .map_err(|_| NETWORK_ERROR)?;
    if matches!(response.status().as_u16(), 404 | 410) {
        return Err(VERSION_CHANGED);
    }
    let mut response = response.error_for_status().map_err(|_| NETWORK_ERROR)?;
    let total = response.content_length();
    let too_large = "更新文件超过大小限制，已停止下载。";
    if total.is_some_and(|n| n > limit as u64) {
        return Err(too_large);
    }
    let mut bytes = Vec::with_capacity(total.unwrap_or_default() as usize);
    while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK_ERROR)? {
        if chunk.len() > limit - bytes.len() {
            return Err(too_large);
        }
        bytes.extend_from_slice(&chunk);
        progress(bytes.len() as u64, total);
    }
    Ok(bytes)
}

pub struct Candidate {
    pub update: Update,
    client: Client,
}

pub async fn check(
    app: &AppHandle,
    mirror: Option<&str>,
) -> Result<Option<Candidate>, &'static str> {
    let repo = github::repository(app)?;
    let key = public_key(app)?;
    let mirror = normalize_mirror(mirror)?;
    let endpoint = mirrored(github::url(repo, github::MANIFEST)?, mirror.as_deref())?;
    let client = Client::builder()
        .user_agent(concat!("SnapInk/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .connect_timeout(Duration::from_secs(8))
        .build()
        .map_err(|_| NETWORK_ERROR)?;
    let bytes = fetch(
        &client,
        endpoint.clone(),
        1024 * 1024,
        Duration::from_secs(15),
        |_, _| {},
    )
    .await?;
    let manifest = serde_json::from_slice(&bytes).map_err(|_| MANIFEST_ERROR)?;
    let updater = app
        .updater_builder()
        .pubkey(key)
        .endpoints(vec![endpoint])
        .map_err(|_| MANIFEST_ERROR)?
        // On Windows this runs BEFORE ShellExecuteW, which can still fail. Override
        // the plugin's default cleanup so a failure leaves windows and tray alive.
        .on_before_exit(|| {})
        .build()
        .map_err(|_| MANIFEST_ERROR)?;
    // Use the official plugin for target selection, semver comparison and signed-version
    // enforcement, while retaining our own network size limits for both downloads.
    let Some(mut update) = updater
        .restore_update(manifest)
        .map_err(|_| MANIFEST_ERROR)?
    else {
        return Ok(None);
    };
    update.download_url = installer_url(repo, &update.download_url, mirror.as_deref())?;
    if update.signature.trim().is_empty() {
        return Err(MANIFEST_ERROR);
    }
    Ok(Some(Candidate { update, client }))
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
enum Stage {
    Downloading,
    Installing,
    Done,
    Error,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress<'a> {
    request_id: &'a str,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    progress: f64,
    stage: Stage,
    error: Option<&'static str>,
}

fn fraction(downloaded: u64, total: Option<u64>) -> f64 {
    total
        .filter(|n| *n > 0)
        .map_or(0., |n| (downloaded as f64 / n as f64).min(1.))
}

impl<'a> Progress<'a> {
    fn new(request_id: &'a str) -> Self {
        Self {
            request_id,
            downloaded_bytes: 0,
            total_bytes: None,
            progress: 0.,
            stage: Stage::Downloading,
            error: None,
        }
    }

    fn finish(mut self, result: Result<(), &'static str>) -> Self {
        self.stage = if result.is_ok() {
            Stage::Done
        } else {
            Stage::Error
        };
        self.error = result.err();
        self
    }

    fn handoff(
        mut self,
        mut notify: impl FnMut(Self),
        launch: impl FnOnce() -> Result<(), &'static str>,
    ) -> Result<(), &'static str> {
        self.total_bytes = Some(self.downloaded_bytes);
        self.progress = 1.;
        self.stage = Stage::Installing;
        notify(self);
        // Windows exits inside a successful install(). A returning error must
        // reach the original listener without any prior success signal.
        let result = launch();
        notify(self.finish(result));
        result
    }

    fn emit(self, app: &AppHandle) {
        let _ = app.emit("updater:progress", self);
    }
}

pub fn check_error(app: &AppHandle, request_id: &str, error: &'static str) {
    Progress::new(request_id).finish(Err(error)).emit(app);
}

fn confirmed<T>(
    candidate: Option<T>,
    expected: &str,
    version: impl FnOnce(&T) -> &str,
) -> Result<T, &'static str> {
    candidate
        .filter(|item| !expected.is_empty() && version(item) == expected)
        .ok_or(VERSION_CHANGED)
}

pub async fn install(
    app: &AppHandle,
    request_id: &str,
    expected_version: &str,
    recheck: impl Future<Output = Result<Option<Candidate>, &'static str>>,
) -> Result<(), &'static str> {
    static INSTALLING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    install_with(
        &INSTALLING,
        request_id,
        expected_version,
        recheck,
        |event| event.emit(app),
    )
    .await
}

async fn install_with(
    installing: &tokio::sync::Mutex<()>,
    request_id: &str,
    expected_version: &str,
    recheck: impl Future<Output = Result<Option<Candidate>, &'static str>>,
    mut notify: impl FnMut(Progress<'_>),
) -> Result<(), &'static str> {
    let mut progress = Progress::new(request_id);
    let prepared = async {
        let guard = installing
            .try_lock()
            .map_err(|_| "已有安装任务正在进行。")?;
        if expected_version.trim().is_empty() {
            return Err(VERSION_CHANGED);
        }
        let candidate = confirmed(recheck.await?, expected_version, |c| &c.update.version)?;
        let update = candidate.update;
        notify(progress);
        let bytes = fetch(
            &candidate.client,
            update.download_url.clone(),
            MAX_INSTALLER,
            Duration::from_secs(180),
            |n, length| {
                progress.downloaded_bytes = n;
                progress.total_bytes = length;
                progress.progress = fraction(n, length);
                notify(progress);
            },
        )
        .await?;
        update
            .verify(&bytes)
            .map_err(|_| "安装包签名或版本校验失败，已取消安装。")?;
        Ok((guard, update, bytes))
    }
    .await;
    match prepared {
        Ok((_guard, update, bytes)) => progress.handoff(notify, || {
            update
                .install(bytes)
                .map_err(|_| "无法启动更新安装程序，请稍后重试。")
        }),
        Err(error) => {
            notify(progress.finish(Err(error)));
            Err(error)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires the signed NSIS release, public key and latest.json"]
    fn verify_signed_release() {
        use minisign_verify::Signature;
        use std::{env, fs, path::PathBuf};
        let dir = PathBuf::from(env::var_os("SNAPINK_RELEASE_DIR").unwrap());
        let repo = env::var("SNAPINK_GITHUB_REPO").unwrap();
        let manifest: tauri_plugin_updater::RemoteRelease =
            serde_json::from_slice(&fs::read(dir.join("latest.json")).unwrap()).unwrap();
        let version = env!("CARGO_PKG_VERSION");
        assert_eq!(manifest.version.to_string(), version);
        assert!(manifest.pub_date.is_some());
        let target = "windows-x86_64";
        let file = format!("SnapInk_{version}_x64-setup.exe");
        let url = manifest.download_url(target).unwrap();
        assert_eq!(
            installer_url(&repo, url, None).unwrap(),
            github::url(&repo, &format!("releases/download/v{version}/{file}")).unwrap()
        );
        let contents = fs::read(dir.join("bundle/nsis").join(file)).unwrap();
        assert!((1..=MAX_INSTALLER).contains(&contents.len()));
        let decode = |s: &str| String::from_utf8(STANDARD.decode(s.trim()).unwrap()).unwrap();
        let public =
            PublicKey::decode(&decode(&env::var("SNAPINK_UPDATER_PUBKEY").unwrap())).unwrap();
        let signature = Signature::decode(&decode(manifest.signature(target).unwrap())).unwrap();
        public.verify(&contents, &signature, true).unwrap();
        assert!(signature
            .trusted_comment()
            .split('\t')
            .any(|s| s == format!("version:{version}")));
    }

    #[test]
    fn mirrors_apply_to_manifest_and_nsis_only_after_validation() {
        for bad in [
            "http://host",
            "file:///path",
            "https://",
            "https:///host",
            "https://u:p@host",
            "https://host?key=token",
            "https://host/#foo",
            "https://a b",
            "https://host\\path",
            "https://host\n.test",
        ] {
            assert!(normalize_mirror(Some(bad)).is_err(), "{bad}");
        }
        assert!(normalize_mirror(Some("  ")).unwrap().is_none());
        let mirror = normalize_mirror(Some(" https://mirror.example/proxy/ ")).unwrap();
        let endpoint = github::url("org/app", github::MANIFEST).unwrap();
        assert_eq!(mirrored(endpoint, mirror.as_deref()).unwrap().as_str(),
            "https://mirror.example/proxy/https://github.com/org/app/releases/latest/download/latest.json");
        let file = github::url(
            "org/app",
            "releases/download/v1.0.0/SnapInk_1.0.0_x64-setup.exe",
        )
        .unwrap();
        assert_eq!(
            installer_url("org/app", &file, mirror.as_deref())
                .unwrap()
                .as_str(),
            format!("https://mirror.example/proxy/{file}")
        );
        assert!(installer_url("someone/else", &file, None).is_err());
        assert!(installer_url(
            "org/app",
            &Url::parse("https://evil.invalid/wrong-setup.exe").unwrap(),
            None
        )
        .is_err());
    }

    #[test]
    fn missing_and_malformed_minisign_keys_are_unconfigured() {
        for bad in [
            "",
            "placeholder",
            "AAAA",
            &STANDARD.encode("untrusted comment: invalid\nAAA"),
        ] {
            assert!(!valid_key(bad));
        }
        let mut raw = [1u8; 42];
        raw[..2].copy_from_slice(b"Ed");
        assert!(valid_key(&STANDARD.encode(format!(
            "untrusted comment: test\n{}",
            STANDARD.encode(raw)
        ))));
    }

    #[test]
    fn progress_is_finite_and_bounded() {
        assert_eq!(fraction(5, None), 0.);
        assert_eq!(fraction(5, Some(0)), 0.);
        assert_eq!(fraction(5, Some(10)), 0.5);
        assert_eq!(fraction(11, Some(10)), 1.);
    }

    #[test]
    fn only_the_exact_confirmed_release_can_start_downloading() {
        let check =
            |version: Option<&str>| confirmed(version.map(String::from), "0.3.0", String::as_str);
        assert_eq!(check(Some("0.3.0")).unwrap(), "0.3.0");
        for version in [
            None,
            Some("0.2.9"),
            Some("0.3.1"),
            Some("0.3.0-beta.1"),
            Some("0.3.0+other"),
        ] {
            assert_eq!(check(version), Err(VERSION_CHANGED));
        }
    }

    #[tokio::test]
    async fn early_failures_emit_one_error_for_their_own_request_and_never_download() {
        let lock = tokio::sync::Mutex::new(());
        for (busy, expected, recheck, message) in [
            (true, "0.3.0", Ok(None), "已有安装任务正在进行。"),
            (false, " ", Ok(None), VERSION_CHANGED),
            (false, "0.3.0", Ok(None), VERSION_CHANGED),
            (false, "0.3.0", Err(NETWORK_ERROR), NETWORK_ERROR),
            (false, "0.3.0", Err(UNCONFIGURED), UNCONFIGURED),
        ] {
            let _other = busy.then(|| lock.try_lock().unwrap());
            let id = uuid::Uuid::new_v4().to_string();
            let mut events = vec![];
            let result = install_with(
                &lock,
                &id,
                expected,
                async {
                    assert!(!busy && !expected.trim().is_empty());
                    recheck
                },
                |p| events.push(serde_json::json!(p)),
            )
            .await;
            assert_eq!(result, Err(message));
            assert_eq!(
                events,
                [serde_json::json!({
                    "requestId":id, "downloadedBytes":0, "totalBytes":null,
                    "stage":"error", "progress":0.0, "error":message
                })]
            );
        }
    }

    #[test]
    fn installer_failure_never_reports_done_and_success_waits_for_return() {
        for outcome in [Err("无法启动安装器"), Ok(())] {
            let id = uuid::Uuid::new_v4().to_string();
            let returned = std::cell::Cell::new(false);
            let mut events = vec![];
            let mut progress = Progress::new(&id);
            progress.downloaded_bytes = 128;
            let result = progress.handoff(
                |event| {
                    assert_eq!(event.request_id, id);
                    assert_eq!(event.total_bytes, Some(128));
                    assert_eq!(returned.get(), !matches!(event.stage, Stage::Installing));
                    events.push(serde_json::json!(event));
                },
                || {
                    returned.set(true);
                    outcome
                },
            );
            assert_eq!(result, outcome);
            assert_eq!(events.len(), 2);
            assert_eq!(events[0]["stage"], "installing");
            assert_eq!(
                events[1]["stage"],
                if outcome.is_ok() { "done" } else { "error" }
            );
            assert_eq!(events[1]["error"], serde_json::json!(outcome.err()));
        }
    }

    #[tokio::test]
    async fn body_limits_hold_without_content_length_and_network_errors_are_redacted() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!("http://{}/hidden", listener.local_addr().unwrap())).unwrap();
        let worker = std::thread::spawn(move || {
            for response in [
                "200 OK\r\nContent-Length: 4\r\n\r\nokay",
                "200 OK\r\nContent-Length: 999999\r\n\r\ntoo big",
                "200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nlarge\r\n0\r\n\r\n",
                "404 Not Found\r\nContent-Length: 6\r\n\r\nsecret",
                "410 Gone\r\nContent-Length: 6\r\n\r\nsecret",
                "503 Unavailable\r\nContent-Length: 6\r\n\r\nsecret",
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let _ = stream.read(&mut [0; 1024]).unwrap();
                let response = response.replacen("\r\n", "\r\nConnection: close\r\n", 1);
                write!(stream, "HTTP/1.1 {response}").unwrap();
            }
        });
        let client = Client::builder().no_proxy().build().unwrap();
        let timeout = Duration::from_secs(3);
        let mut progress = (0, None);
        let body = fetch(&client, url.clone(), 4, timeout, |n, len| {
            progress = (n, len)
        })
        .await
        .unwrap();
        assert_eq!(body, b"okay");
        assert_eq!(progress, (4, Some(4)));
        for _ in 0..2 {
            let error = fetch(&client, url.clone(), 4, timeout, |_, _| {})
                .await
                .unwrap_err();
            assert!(error.contains("大小限制"));
        }
        for expected in [VERSION_CHANGED, VERSION_CHANGED, NETWORK_ERROR] {
            assert_eq!(
                fetch(&client, url.clone(), 4, timeout, |_, _| {})
                    .await
                    .unwrap_err(),
                expected
            );
        }
        worker.join().unwrap();
    }
}
