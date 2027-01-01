use super::{
    config::effective_config,
    images::{blocking, failure, invalid, Reply},
    types::{Monitor, OcrProfile},
};
use crate::{
    config::{Models, TranslatorKind},
    github,
    platform::{Native, ScreenCapturer},
    translators::Kind,
};
use serde::{Deserialize, Serialize};
use std::{fmt::Write, path::Path, time::Duration};
use tauri::{AppHandle, Manager};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Screen {
    width: u32,
    height: u32,
    scale_factor: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostics {
    app_version: &'static str,
    os: &'static str,
    arch: &'static str,
    monitors: Vec<Screen>,
    active_translator: &'static str,
    ocr_profile: OcrProfile,
    recent_crash_summary: Option<&'static str>,
    markdown: String,
}

// IDs, model names, endpoints, monitor names and even log lines may contain user text.
// Only fixed strings and typed numeric values may cross this boundary.
fn translator(models: &Models) -> &'static str {
    let Some(active) = &models.active_translator else {
        return "none";
    };
    if active.kind == TranslatorKind::Llm {
        return "llm";
    }
    match models.engine(&active.id).map(|e| e.kind) {
        Some(Kind::Bing) => "bing",
        Some(Kind::Google) => "google",
        Some(Kind::Tencent) => "tencent",
        Some(Kind::Baidu) => "baidu",
        Some(Kind::Youdao) => "youdao",
        Some(Kind::Deepl) => "deepl",
        None => "none",
    }
}

fn recent_crash(path: &Path) -> Option<&'static str> {
    let meta = path.symlink_metadata().ok()?;
    (meta.is_file()
        && meta.len() > 0
        && meta.modified().ok()?.elapsed().ok()? < Duration::from_secs(30 * 86400))
    .then_some("近 30 天有崩溃记录")
}

fn report(models: &Models, displays: &[Monitor], log: Option<&Path>) -> Diagnostics {
    let mut info = Diagnostics {
        app_version: env!("CARGO_PKG_VERSION"),
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        monitors: displays
            .iter()
            .map(|m| Screen {
                width: m.bounds.width,
                height: m.bounds.height,
                scale_factor: m.scale_factor,
            })
            .collect(),
        active_translator: translator(models),
        ocr_profile: models.ocr_profile,
        recent_crash_summary: log.and_then(recent_crash),
        markdown: String::new(),
    };
    let profile = match info.ocr_profile {
        OcrProfile::Mobile => "mobile",
        OcrProfile::Server => "server",
    };
    let mut md = format!(
        "### SnapInk {}\n- OS: {} ({})\n- Translator: {}\n- OCR: {profile}\n",
        info.app_version, info.os, info.arch, info.active_translator,
    );
    for screen in &info.monitors {
        let _ = writeln!(
            md,
            "- Display: {} × {} @ {:.0}%",
            screen.width,
            screen.height,
            screen.scale_factor * 100.
        );
    }
    if let Some(summary) = info.recent_crash_summary {
        let _ = writeln!(md, "- {summary}");
    }
    info.markdown = md;
    info
}

fn collect(app: &AppHandle) -> Reply<Diagnostics> {
    let models = effective_config(app)?;
    let displays = Native(app.clone()).monitors().unwrap_or_default();
    let log = app
        .path()
        .app_log_dir()
        .ok()
        .map(|dir| dir.join("panic.log"));
    Ok(report(&models, &displays, log.as_deref()))
}

#[tauri::command]
pub async fn diagnostics_collect(app: AppHandle) -> Reply<Diagnostics> {
    blocking(move || collect(&app)).await
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum IssueKind {
    #[default]
    Bug,
    Feature,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct IssueInput {
    kind: IssueKind,
    include_diagnostics: bool,
}

#[derive(Serialize)]
pub struct Issue {
    url: String,
}

fn issue_url(
    repo: &str,
    kind: IssueKind,
    diagnostics: Option<&Diagnostics>,
) -> Reply<reqwest::Url> {
    let mut url = github::url(repo, "issues/new").map_err(invalid)?;
    let template = match kind {
        IssueKind::Bug => "bug_report.yml",
        IssueKind::Feature => "feature_request.yml",
    };
    url.query_pairs_mut().append_pair("template", template);
    if let Some(info) = diagnostics {
        // Both GitHub issue forms expose the same optional textarea id.
        url.query_pairs_mut()
            .append_pair("diagnostics", &info.markdown);
    }
    Ok(url)
}

#[tauri::command]
pub async fn feedback_open_issue(app: AppHandle, input: Option<IssueInput>) -> Reply<Issue> {
    blocking(move || {
        let input = input.unwrap_or_default();
        let repo = github::repository(&app).map_err(invalid)?;
        let report = input
            .include_diagnostics
            .then(|| collect(&app))
            .transpose()?;
        let url = issue_url(repo, input.kind, report.as_ref())?;
        Native::open_github(&url).map_err(failure)?;
        Ok(Issue { url: url.into() })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::types::Rect;
    use serde_json::json;

    #[test]
    fn diagnostics_collect_excludes_user_content_even_in_ids_and_logs() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("panic.log");
        let sensitive = r"C:\Users\private-name\sk-sentinel secret-clipboard 原始译文";
        std::fs::write(&log, sensitive).unwrap();
        let mut models = Models::default();
        models.system_prompt = sensitive.into();
        models.providers[0].provider.model = sensitive.into();
        models.engines[0].id = sensitive.into();
        models.engines[0].app_id = Some(sensitive.into());
        models.engines[0].custom_endpoint = Some(sensitive.into());
        let active = models.active_translator.as_mut().unwrap();
        active.id = sensitive.into();
        let screen = Monitor {
            id: sensitive.into(),
            name: sensitive.into(),
            primary: true,
            scale_factor: 1.25,
            bounds: Rect {
                x: -1920,
                y: 50,
                width: 1920,
                height: 1080,
            },
        };
        let report = report(&models, &[screen], Some(&log));
        let raw = json!(report);
        assert_eq!(raw.as_object().unwrap().len(), 8);
        assert_eq!(
            raw["monitors"],
            json!([{"width":1920,"height":1080,"scaleFactor":1.25}])
        );
        assert_eq!(raw["activeTranslator"], "bing");
        assert_eq!(raw["ocrProfile"], "mobile");
        assert!(report.recent_crash_summary.is_some());
        assert!(report.markdown.contains("125%"));
        let serialized = raw.to_string();
        for forbidden in [
            "Users",
            "private-name",
            "sk-sentinel",
            "secret-clipboard",
            "原始译文",
            "apiKey",
            "panic.log",
            "-1920",
        ] {
            assert!(!serialized.contains(forbidden));
        }
        let repo = github::local_release_repo();
        let tray = IssueInput::default();
        assert!(!tray.include_diagnostics);
        let empty = issue_url(&repo, tray.kind, None).unwrap_or_else(|_| panic!());
        assert_eq!(
            empty.as_str(),
            "https://github.com/FLYDonkey123/Snaplnk/issues/new?template=bug_report.yml"
        );
        for (kind, template) in [
            ("bug", "bug_report.yml"),
            ("feature", "feature_request.yml"),
        ] {
            let input: IssueInput = serde_json::from_value(json!({
                "kind": kind, "includeDiagnostics": kind == "bug"
            }))
            .unwrap();
            let target = issue_url(
                &repo,
                input.kind,
                input.include_diagnostics.then_some(&report),
            )
            .unwrap_or_else(|_| panic!());
            assert_eq!(target.path(), "/FLYDonkey123/Snaplnk/issues/new");
            let mut pairs = target.query_pairs();
            let (key, value) = pairs.next().unwrap();
            assert_eq!((key.as_ref(), value.as_ref()), ("template", template));
            if kind == "bug" {
                let (key, value) = pairs.next().unwrap();
                assert_eq!(key, "diagnostics");
                assert_eq!(value, report.markdown);
                assert!(!value.contains(sensitive));
            }
            assert!(pairs.next().is_none());
            assert!(target.fragment().is_none());
        }
        models.active_translator.as_mut().unwrap().kind = TranslatorKind::Llm;
        assert_eq!(translator(&models), "llm");
    }

    #[test]
    fn issue_forms_exist_and_accept_the_diagnostics_query_field() {
        for (kind, file) in [
            (IssueKind::Bug, "bug_report.yml"),
            (IssueKind::Feature, "feature_request.yml"),
        ] {
            let url = issue_url("org/repo", kind, None).unwrap_or_else(|_| panic!());
            assert_eq!(url.path(), "/org/repo/issues/new");
            assert_eq!(url.query_pairs().next().unwrap().1, file);
            let path = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../.github/ISSUE_TEMPLATE")
                .join(file);
            let form = std::fs::read_to_string(path).unwrap().replace("\r\n", "\n");
            assert!(form.contains("- type: textarea\n    id: diagnostics\n"));
        }
    }

    #[test]
    fn github_issue_only_prefills_opted_in_diagnostics_and_encodes_query() {
        let defaults: IssueInput = serde_json::from_value(json!({})).unwrap();
        assert!(!defaults.include_diagnostics);
        let bug = issue_url("org/repo", defaults.kind, None).unwrap_or_else(|_| panic!());
        assert_eq!(
            bug.as_str(),
            "https://github.com/org/repo/issues/new?template=bug_report.yml"
        );
        let mut info = report(&Models::default(), &[], None);
        info.markdown.push_str("# &labels=test + 中文");
        let feature =
            issue_url("org/repo", IssueKind::Feature, Some(&info)).unwrap_or_else(|_| panic!());
        assert!(feature.fragment().is_none());
        let pairs: Vec<_> = feature.query_pairs().collect();
        assert_eq!(pairs.len(), 2);
        assert_eq!(pairs[0].1, "feature_request.yml");
        assert_eq!(pairs[1].0, "diagnostics");
        assert_eq!(pairs[1].1, info.markdown);
        assert!(issue_url("../org/repo", IssueKind::Bug, None).is_err());
    }
}
