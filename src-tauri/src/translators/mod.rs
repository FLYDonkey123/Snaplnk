use crate::{
    config::{credential_name, service_url},
    ipc::types::{ErrorCode, IpcError},
    llm::{error, Reply},
};
use reqwest::{Client, RequestBuilder, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;
use uuid::Uuid;
mod signatures;
#[cfg(test)]
mod tests;

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Bing,
    Google,
    Tencent,
    Baidu,
    Youdao,
    Deepl,
}
use Kind::*;
impl Kind {
    fn endpoint(self, free: bool) -> &'static str {
        match self {
            Bing => "https://www.bing.com/ttranslatev3",
            Google => "https://translate.googleapis.com/translate_a/single",
            Tencent => "https://tmt.tencentcloudapi.com/",
            Baidu => "https://fanyi-api.baidu.com/api/trans/vip/translate",
            Youdao => "https://openapi.youdao.com/api",
            Deepl if free => "https://api-free.deepl.com/v2/translate",
            Deepl => "https://api.deepl.com/v2/translate",
        }
    }
    pub fn needs_key(self) -> bool {
        !matches!(self, Bing | Google)
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslatorEngineConfig {
    pub id: String,
    pub kind: Kind,
    pub enabled: bool,
    pub app_id: Option<String>,
    pub region: Option<String>,
    pub custom_endpoint: Option<String>,
}
pub fn presets() -> Vec<TranslatorEngineConfig> {
    [
        ("bing", Bing),
        ("google", Google),
        ("tencent", Tencent),
        ("baidu", Baidu),
        ("youdao", Youdao),
        ("deepl", Deepl),
    ]
    .into_iter()
    .map(|(id, kind)| TranslatorEngineConfig {
        id: id.into(),
        kind,
        enabled: !kind.needs_key(),
        app_id: None,
        region: None,
        custom_endpoint: None,
    })
    .collect()
}
impl TranslatorEngineConfig {
    fn custom(&self) -> Option<&str> {
        self.custom_endpoint
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }
    pub fn url(&self, free: bool) -> Result<Url, &'static str> {
        let mut url = service_url(self.custom().unwrap_or(self.kind.endpoint(free)))?;
        if url.path() == "/" {
            url.set_path(service_url(self.kind.endpoint(free))?.path());
        }
        Ok(url)
    }
    // Separate Free and Pro origins. Custom endpoints always have one account.
    pub fn accounts(&self) -> Result<Vec<String>, &'static str> {
        let name = |free| {
            self.url(free)
                .map(|url| credential_name(&format!("translator:{}", self.id), &url))
        };
        let mut names = vec![name(false)?];
        if self.kind == Deepl && self.custom().is_none() {
            names.push(name(true)?);
        }
        Ok(names)
    }
}
fn fail(s: &str) -> IpcError {
    error(ErrorCode::Internal, s)
}
fn invalid(s: &str) -> IpcError {
    error(ErrorCode::InvalidInput, s)
}
fn network(e: reqwest::Error) -> IpcError {
    if e.is_timeout() {
        fail("翻译请求超时，请检查网络或切换引擎")
    } else {
        fail("无法访问翻译服务，请检查网络、代理或证书")
    }
}
async fn send(req: RequestBuilder) -> Reply<reqwest::Response> {
    let res = req.send().await.map_err(network)?;
    match res.status().as_u16() {
        200..=299 => Ok(res),
        300..=399 => Err(fail("翻译服务发生重定向，请检查网络、代理或切换引擎")),
        401 | 403 => Err(error(
            ErrorCode::Unauthorized,
            "翻译服务认证失败，请检查凭据或切换引擎",
        )),
        429 | 456 => Err(fail("翻译请求过于频繁或额度已用尽")),
        code => Err(fail(&format!(
            "翻译服务返回 HTTP {code}，请检查地址或切换引擎"
        ))),
    }
}
fn target(kind: Kind, lang: &str) -> String {
    match (kind, lang) {
        (Bing, "zh-CN" | "zh") => "zh-Hans",
        (Bing, "zh-TW") => "zh-Hant",
        (Tencent | Baidu, "zh-CN") => "zh",
        (Tencent, "zh-TW") => "zh-TW",
        (Baidu, "zh-TW") => "cht",
        (Baidu, "ja") => "jp",
        (Baidu, "ko") => "kor",
        (Baidu, "fr") => "fra",
        (Youdao, "zh-CN" | "zh") => "zh-CHS",
        (Youdao, "zh-TW") => "zh-CHT",
        (Deepl, "zh-CN" | "zh") => "ZH-HANS",
        (Deepl, "zh-TW") => "ZH-HANT",
        (Deepl, _) => return lang.to_ascii_uppercase(),
        _ => lang,
    }
    .into()
}
fn parse(kind: Kind, v: &Value) -> Reply<String> {
    let bad = || fail("翻译结果无效，请检查语言、凭据或服务额度");
    let text = match kind {
        Google | Baidu => {
            let rows = if kind == Google {
                &v[0]
            } else {
                &v["trans_result"]
            };
            let parts = rows
                .as_array()
                .ok_or_else(bad)?
                .iter()
                .map(|row| {
                    {
                        if kind == Google {
                            row[0].as_str()
                        } else {
                            row["dst"].as_str()
                        }
                    }
                    .ok_or_else(bad)
                })
                .collect::<Reply<Vec<_>>>()?;
            parts.join(if kind == Google { "" } else { "\n" })
        }
        _ => match kind {
            Bing => &v[0]["translations"][0]["text"],
            Tencent => &v["Response"]["TargetText"],
            Youdao => &v["translation"][0],
            Deepl => &v["translations"][0]["text"],
            _ => &Value::Null,
        }
        .as_str()
        .ok_or_else(bad)?
        .to_owned(),
    };
    if text.trim().is_empty() {
        Err(bad())
    } else {
        Ok(text)
    }
}
fn form(req: RequestBuilder, fields: &[(&str, &str)]) -> RequestBuilder {
    let body = form_urlencoded::Serializer::new(String::new())
        .extend_pairs(fields.iter().copied())
        .finish();
    req.header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
}
fn trusted_bing(url: &Url, initial: bool) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str().is_some_and(|host| {
            (initial && host == "bing.com")
                || host.ends_with(".bing.com")
                || host.ends_with(".microsoft.com")
        })
}
fn allow_redirect(kind: Kind, keyless: bool, previous: &[Url], next: &Url) -> bool {
    kind == Bing
        && keyless
        && !previous.is_empty()
        && previous.len() <= 4
        && previous
            .iter()
            .enumerate()
            .all(|(i, url)| trusted_bing(url, i == 0))
        && trusted_bing(next, false)
        && !previous.contains(next)
}
struct BingPage {
    endpoint: Url,
    origin: String,
    created: Instant,
    ig: String,
    iid: String,
    key: String,
    token: String,
    uses: u64,
}
impl BingPage {
    fn parse(origin: String, endpoint: Url, html: &str) -> Option<Self> {
        let attr = |marker: &str| {
            html.split_once(marker)?
                .1
                .split_once('"')
                .map(|(value, _)| value.to_owned())
        };
        let ig = attr("IG:\"")?;
        let iid = format!("translator{}", attr("data-iid=\"translator")?);
        let start = html
            .split_once("params_AbusePreventionHelper")?
            .1
            .split_once('=')?
            .1
            .trim_start();
        let fields = serde_json::Deserializer::from_str(start)
            .into_iter::<Value>()
            .next()?
            .ok()?;
        let key = fields[0].as_u64()?.to_string();
        let token = fields[1].as_str()?.to_owned();
        if ig.is_empty() || token.is_empty() {
            return None;
        }
        Some(Self {
            endpoint,
            origin,
            created: Instant::now(),
            ig,
            iid,
            key,
            token,
            uses: 0,
        })
    }
}
static PAGE: Mutex<Option<BingPage>> = Mutex::const_new(None);
pub struct TranslatorEngine {
    config: TranslatorEngineConfig,
    client: Client,
    url: Url,
    key: String,
}
impl TranslatorEngine {
    pub fn new(config: TranslatorEngineConfig, key: Option<String>) -> Reply<Self> {
        let key = key.unwrap_or_default().trim().to_owned();
        if config.kind.needs_key() && key.is_empty() {
            return Err(error(ErrorCode::Unauthorized, "请先配置翻译引擎密钥"));
        }
        let url = config.url(key.ends_with(":fx")).map_err(invalid)?;
        let kind = config.kind;
        let keyless = key.is_empty();
        let redirects = if kind == Bing && keyless {
            reqwest::redirect::Policy::custom(move |attempt| {
                if allow_redirect(kind, keyless, attempt.previous(), attempt.url()) {
                    attempt.follow()
                } else {
                    attempt.stop()
                }
            })
        } else {
            reqwest::redirect::Policy::none()
        };
        let client = Client::builder()
            .timeout(Duration::from_secs(15))
            .connect_timeout(Duration::from_secs(6))
            .redirect(redirects)
            .build()
            .map_err(network)?;
        Ok(Self {
            config,
            client,
            url,
            key,
        })
    }
    async fn bing(&self, text: &str, to: &str) -> Reply<RequestBuilder> {
        let page = self
            .url
            .join("/translator")
            .map_err(|_| invalid("翻译页面地址无效"))?;
        let origin = self.url.to_string();
        let mut cache = PAGE.lock().await;
        let bad = || fail("Bing 翻译页面不可用，请稍后重试或切换引擎");
        if !cache
            .as_ref()
            .is_some_and(|p| p.origin == origin && p.created.elapsed() < Duration::from_secs(300))
        {
            let response = send(self.client.get(page)).await?;
            // Submit the form to the same regional origin that issued the token.
            let mut endpoint = response.url().clone();
            endpoint.set_query(None);
            endpoint.set_fragment(None);
            endpoint.set_path(self.url.path());
            let html = response.text().await.map_err(network)?;
            *cache = BingPage::parse(origin, endpoint, &html);
        }
        let p = cache.as_mut().ok_or_else(bad)?;
        p.uses += 1;
        let mut url = p.endpoint.clone();
        url.query_pairs_mut()
            .append_pair("isVertical", "1")
            .append_pair("IG", &p.ig)
            .append_pair("IID", &format!("{}.{}", p.iid, p.uses));
        Ok(form(
            self.client.post(url),
            &[
                ("fromLang", "auto-detect"),
                ("text", text),
                ("to", to),
                ("token", &p.token),
                ("key", &p.key),
            ],
        ))
    }
    pub async fn translate(&self, text: &str, lang: &str) -> Reply<String> {
        if lang.trim().is_empty() {
            return Err(invalid("请选择目标语言"));
        }
        let kind = self.config.kind;
        let to = target(kind, lang);
        let app = self.config.app_id.as_deref().unwrap_or_default().trim();
        if matches!(kind, Tencent | Baidu | Youdao) && app.is_empty() {
            return Err(invalid("请填写 App ID、App Key 或 SecretId"));
        }
        let salt = Uuid::new_v4().simple().to_string();
        let now = time::OffsetDateTime::now_utc();
        let ts = now.unix_timestamp().to_string();
        let key = &self.key;
        let mut url = self.url.clone();
        let req = match kind {
            Bing => self.bing(text, &to).await?,
            Google => {
                url.query_pairs_mut().extend_pairs([
                    ("client", "gtx"),
                    ("sl", "auto"),
                    ("tl", &to),
                    ("dt", "t"),
                    ("q", text),
                ]);
                self.client.get(url)
            }
            Tencent => {
                let body = json!({"SourceText":text,"Source":"auto","Target":to,"ProjectId":0})
                    .to_string();
                let auth = signatures::tc3(&url, app, key, &body, now);
                self.client
                    .post(url)
                    .header("Content-Type", signatures::CONTENT)
                    .header("Authorization", auth)
                    .header("X-TC-Action", "TextTranslate")
                    .header("X-TC-Version", "2018-03-21")
                    .header(
                        "X-TC-Region",
                        self.config
                            .region
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("ap-guangzhou"),
                    )
                    .header("X-TC-Timestamp", ts)
                    .body(body)
            }
            Baidu => form(
                self.client.post(url),
                &[
                    ("q", text),
                    ("from", "auto"),
                    ("to", &to),
                    ("appid", app),
                    ("salt", &salt),
                    ("sign", &signatures::baidu(app, text, &salt, key)),
                ],
            ),
            Youdao => form(
                self.client.post(url),
                &[
                    ("q", text),
                    ("from", "auto"),
                    ("to", &to),
                    ("appKey", app),
                    ("salt", &salt),
                    ("signType", "v3"),
                    ("curtime", &ts),
                    ("sign", &signatures::youdao(app, text, &salt, &ts, key)),
                ],
            ),
            Deepl => self
                .client
                .post(url)
                .header("Authorization", format!("DeepL-Auth-Key {key}"))
                .json(&json!({"text":[text],"target_lang":to})),
        };
        let res = send(req).await?;
        let v = res
            .json::<Value>()
            .await
            .map_err(|_| fail("翻译服务返回格式异常，请检查网络或切换引擎"))?;
        let result = parse(kind, &v);
        if kind == Bing && result.is_err() {
            let mut cache = PAGE.lock().await;
            if cache
                .as_ref()
                .is_some_and(|p| p.origin == self.url.as_str())
            {
                *cache = None;
            }
        }
        result
    }
}
