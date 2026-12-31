use hmac_sha256::HMAC;
use sha2::{Digest, Sha256};
use time::OffsetDateTime;
pub const CONTENT: &str = "application/json; charset=utf-8";

pub fn baidu(app: &str, text: &str, salt: &str, key: &str) -> String {
    format!("{:x}", md5::Md5::digest(format!("{app}{text}{salt}{key}")))
}
fn sha(input: &str) -> String {
    format!("{:x}", Sha256::digest(input))
}
pub fn youdao(app: &str, text: &str, salt: &str, ts: &str, key: &str) -> String {
    let n = text.chars().count();
    let input = if n > 20 {
        format!(
            "{}{n}{}",
            text.chars().take(10).collect::<String>(),
            text.chars().skip(n - 10).collect::<String>()
        )
    } else {
        text.to_owned()
    };
    sha(&format!("{app}{input}{salt}{ts}{key}"))
}
pub fn tc3(url: &reqwest::Url, app: &str, key: &str, body: &str, now: OffsetDateTime) -> String {
    let mut host = url.host_str().unwrap_or_default().to_owned();
    if let Some(port) = url.port() {
        host.push_str(&format!(":{port}"));
    }
    let date = now.date();
    let ts = now.unix_timestamp();
    let scope = format!("{date}/tmt/tc3_request");
    let canonical = format!(
        "POST\n{}\n\ncontent-type:{CONTENT}\nhost:{host}\n\ncontent-type;host\n{}",
        url.path(),
        sha(body)
    );
    let message = format!("TC3-HMAC-SHA256\n{ts}\n{scope}\n{}", sha(&canonical));
    let day = HMAC::mac(date.to_string(), format!("TC3{key}"));
    let service = HMAC::mac("tmt", day);
    let signing = HMAC::mac("tc3_request", service);
    let sig = HMAC::mac(message, signing)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    format!("TC3-HMAC-SHA256 Credential={app}/{scope}, SignedHeaders=content-type;host, Signature={sig}")
}
