use reqwest::Url;
use tauri::AppHandle;

pub const MANIFEST: &str = "releases/latest/download/latest.json";
pub const UNCONFIGURED: &str =
    "此构建未配置 GitHub 仓库，在线更新与反馈不可用。仍可在本地查看和复制诊断信息。";
const INVALID_REPO: &str = "GitHub 仓库配置无效，请使用 owner/repo 格式";

// Never route user diagnostics to a repository selected by the launch environment.
pub fn repository(app: &AppHandle) -> Result<&str, &'static str> {
    let endpoint = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config["endpoints"][0].as_str());
    configured_repository(option_env!("SNAPINK_GITHUB_REPO"), endpoint)
}

fn configured_repository<'a>(
    injected: Option<&'a str>,
    endpoint: Option<&'a str>,
) -> Result<&'a str, &'static str> {
    if let Some(repo) = injected.filter(|s| !s.is_empty()) {
        return validate_repo(repo);
    }
    let repo = endpoint
        .ok_or(UNCONFIGURED)?
        .strip_prefix("https://github.com/")
        .and_then(|s| s.strip_suffix(MANIFEST))
        .and_then(|s| s.strip_suffix('/'))
        .ok_or(INVALID_REPO)?;
    validate_repo(repo)
}

fn validate_repo(repo: &str) -> Result<&str, &'static str> {
    let (owner, name) = repo.split_once('/').ok_or(INVALID_REPO)?;
    if owner.is_empty()
        || owner.len() > 39
        || owner.starts_with('-')
        || owner.ends_with('-')
        || !owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        || matches!(name, "" | "." | "..")
        || name.len() > 100
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(INVALID_REPO);
    }
    Ok(repo)
}

pub fn url(repo: &str, path: &str) -> Result<Url, &'static str> {
    let repo = validate_repo(repo)?;
    Url::parse(&format!("https://github.com/{repo}/{path}")).map_err(|_| INVALID_REPO)
}

#[cfg(test)]
pub(crate) fn local_release_repo() -> String {
    let overlay: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.unsigned.conf.json")).unwrap();
    let endpoint = overlay["plugins"]["updater"]["endpoints"][0].as_str();
    configured_repository(None, endpoint).unwrap().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn official_local_endpoint_and_actions_override_are_distinct() {
        let repo = local_release_repo();
        assert_eq!(repo, "FLYDonkey123/Snaplnk");
        let manifest = url(&repo, MANIFEST).unwrap();
        assert_eq!(
            manifest.as_str(),
            "https://github.com/FLYDonkey123/Snaplnk/releases/latest/download/latest.json"
        );
        assert_eq!(
            configured_repository(Some("fork/actual"), Some(manifest.as_str())),
            Ok("fork/actual")
        );
        assert!(configured_repository(Some("bad/path/x"), Some(manifest.as_str())).is_err());
    }
    #[test]
    fn only_a_trusted_build_can_supply_the_repository() {
        assert_eq!(configured_repository(None, None), Err(UNCONFIGURED));
        assert_eq!(configured_repository(Some(""), None), Err(UNCONFIGURED));
        assert_eq!(
            configured_repository(Some("org/project"), None),
            Ok("org/project")
        );
        assert_eq!(
            configured_repository(
                None,
                Some("https://github.com/team/app/releases/latest/download/latest.json")
            ),
            Ok("team/app")
        );
        assert!(configured_repository(
            None,
            Some("https://github.com.evil.invalid/team/app/releases/latest/download/latest.json")
        )
        .is_err());
        assert!(configured_repository(Some("org/../other"), None).is_err());
    }

    #[test]
    fn repository_is_exactly_two_path_segments() {
        for bad in [
            "user",
            "a/../b",
            "a/b/c",
            "owner/..",
            "a/b#c",
            "a/b?key",
            "bad@host/repo",
            "a/b%2Fc",
        ] {
            assert!(url(bad, MANIFEST).is_err());
        }
        assert_eq!(
            url("my-org/repo_1.2", MANIFEST).unwrap().as_str(),
            "https://github.com/my-org/repo_1.2/releases/latest/download/latest.json"
        );
    }
}
