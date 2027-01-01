use crate::ipc::types::{ErrorCode, IpcError};
use reqwest::{Client, Response, Url};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

pub type Reply<T> = Result<T, IpcError>;
pub fn error(code: ErrorCode, message: &str) -> IpcError {
    IpcError {
        code,
        message: message.into(),
    }
}
fn fail(message: &str) -> IpcError {
    error(ErrorCode::Internal, message)
}
fn network(e: reqwest::Error) -> IpcError {
    // Never propagate raw headers, URLs or server error text through IPC.
    if e.is_timeout() {
        fail("请求超时，请检查网络或稍后重试")
    } else if e.is_connect() {
        fail("无法连接模型服务，请检查网络、地址及证书")
    } else {
        fail("模型服务网络请求失败")
    }
}
fn status(code: u16) -> IpcError {
    match code {
        401 | 403 => error(
            ErrorCode::Unauthorized,
            "认证失败，请检查 API Key 和模型权限",
        ),
        404 => error(
            ErrorCode::NotFound,
            "接口或模型不存在，请检查服务地址和模型名称",
        ),
        408 | 504 => fail("模型服务超时，请稍后重试"),
        429 => fail("请求过于频繁或额度不足"),
        400 | 422 => error(
            ErrorCode::InvalidInput,
            "模型拒绝请求，请检查模型名称与输入内容",
        ),
        _ => fail(&format!("模型服务返回 HTTP {code}")),
    }
}
type Params = serde_json::Map<String, Value>;
pub fn extra(raw: Option<&str>) -> Result<Params, &'static str> {
    let Some(raw) = raw.filter(|v| !v.trim().is_empty()) else {
        return Ok(Params::new());
    };
    if raw.len() > 65536 {
        return Err("附加参数超过 64 KiB");
    }
    let Value::Object(params) =
        serde_json::from_str(raw).map_err(|_| "附加参数必须为 JSON 对象")?
    else {
        return Err("附加参数必须为 JSON 对象");
    };
    if ["model", "stream", "messages"]
        .iter()
        .any(|k| params.contains_key(*k))
    {
        return Err("附加参数不能覆盖 model、stream 或 messages");
    }
    Ok(params)
}

#[derive(Default)]
struct LeadingThink {
    prefix: String,
    thinking: bool,
    visible: bool,
}
impl LeadingThink {
    fn push(&mut self, part: &str) -> String {
        if self.visible {
            return part.to_owned();
        }
        self.prefix.push_str(part);
        loop {
            if self.thinking {
                if let Some(end) = self.prefix.find("</think>") {
                    self.prefix.drain(..end + 8);
                    self.thinking = false;
                } else {
                    // Keep only a possible split closing tag.
                    let keep = (1..8)
                        .rev()
                        .find(|&n| self.prefix.ends_with(&"</think>"[..n]))
                        .unwrap_or(0);
                    self.prefix.drain(..self.prefix.len() - keep);
                    return String::new();
                }
            }
            let start = self.prefix.trim_start();
            if "<think>".starts_with(start) && start.len() < 7 {
                if start.is_empty() {
                    self.prefix.clear()
                }
                return String::new();
            }
            if let Some(rest) = start.strip_prefix("<think>") {
                self.prefix = rest.to_string();
                self.thinking = true;
            } else {
                self.visible = true;
                return std::mem::take(&mut self.prefix);
            }
        }
    }
}
fn visible(text: &str) -> Reply<String> {
    let output = LeadingThink::default().push(text);
    if output.trim().is_empty() {
        return Err(fail("模型未返回译文"));
    }
    Ok(output.trim().to_owned())
}

pub struct Connection {
    pub disable: bool,
    pub extra: Params,
    pub url: Url,
    pub model: String,
    pub key: Option<String>,
}
impl Connection {
    fn body(&self, mut body: Value) -> Value {
        body.as_object_mut().unwrap().extend(self.extra.clone());
        if self.disable {
            match (self.url.host_str().unwrap_or(""), self.model.as_str()) {
                ("api.deepseek.com", "deepseek-flash" | "deepseek-v4-pro")
                | (
                    "open.bigmodel.cn",
                    "glm-4.5" | "glm-4.5-air" | "glm-4.5-flash" | "glm-4.6" | "glm-4.7",
                )
                | (
                    "ark.cn-beijing.volces.com",
                    "doubao-seed-1-6-250615"
                    | "doubao-seed-1-6-flash-250715"
                    | "doubao-seed-1-6-251015",
                ) => body["thinking"] = json!({"type":"disabled"}),
                (
                    "dashscope.aliyuncs.com" | "dashscope-intl.aliyuncs.com",
                    "qwen3-235b-a22b" | "qwen3-30b-a3b" | "qwen3-32b" | "qwen3-14b" | "qwen3-8b"
                    | "qwen3-4b" | "qwen3-1.7b" | "qwen3-0.6b" | "qwen-plus" | "qwen-turbo",
                ) => body["enable_thinking"] = json!(false),
                _ => {}
            }
        }
        body
    }
    async fn send(&self, body: Value, seconds: u64) -> Reply<Response> {
        self.request(Some(self.body(body)), seconds).await
    }
    pub async fn models(&self) -> Reply<Vec<String>> {
        let mut response = self.request(None, 20).await?;
        let mut data = vec![];
        while let Some(chunk) = response.chunk().await.map_err(network)? {
            if data.len() + chunk.len() > MAX_EVENT {
                return Err(fail("模型列表过大"));
            }
            data.extend_from_slice(&chunk);
        }
        let json: Value = serde_json::from_slice(&data).map_err(|_| fail("无法解析模型列表"))?;
        let mut ids: Vec<String> = json["data"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| item["id"].as_str())
            .filter(|id| {
                !id.trim().is_empty() && id.len() <= 256 && !id.chars().any(char::is_control)
            })
            .take(2000)
            .map(str::to_owned)
            .collect();
        ids.sort();
        ids.dedup();
        if ids.is_empty() {
            return Err(fail("未获取到模型，可手动填写"));
        }
        Ok(ids)
    }
    async fn request(&self, body: Option<Value>, seconds: u64) -> Reply<Response> {
        let mut builder = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(seconds));
        if matches!(
            self.url.host_str(),
            Some("localhost" | "127.0.0.1" | "[::1]")
        ) {
            builder = builder.no_proxy();
        }
        let client = builder.build().map_err(network)?;
        let mut request = if let Some(body) = body {
            client.post(self.url.clone()).json(&body)
        } else {
            let mut url = self.url.clone();
            url.set_path(&format!(
                "{}/models",
                self.url.path().trim_end_matches("/chat/completions")
            ));
            client.get(url)
        };
        if let Some(key) = &self.key {
            request = request.bearer_auth(key)
        }
        let response = request.send().await.map_err(network)?;
        if !response.status().is_success() {
            return Err(status(response.status().as_u16()));
        }
        Ok(response)
    }
    pub async fn test(&self) -> Reply<u32> {
        let started = Instant::now();
        let body = json!({
            "model":self.model, "messages":[{"role":"user","content":"Reply OK"}],
            "max_tokens":2048, "stream":false
        });
        let mut response = self.send(body, 60).await?;
        let mut buffer = Vec::new();
        while let Some(bytes) = response.chunk().await.map_err(network)? {
            if buffer.len() + bytes.len() > MAX_EVENT {
                return Err(fail("测试响应过大"));
            }
            buffer.extend_from_slice(&bytes);
        }
        let result: Value =
            serde_json::from_slice(&buffer).map_err(|_| fail("服务未返回兼容的 JSON 响应"))?;
        if !result["error"].is_null() || !result["choices"][0]["message"].is_object() {
            return Err(fail("模型测试失败，请检查服务地址和模型名称"));
        }
        visible(
            result["choices"][0]["message"]["content"]
                .as_str()
                .unwrap_or_default(),
        )?;
        Ok(started.elapsed().as_millis().min(u32::MAX as u128) as u32)
    }
    pub async fn translate(
        &self,
        prompt: &str,
        language: &str,
        text: &str,
        mut emit: impl FnMut(String) -> Reply<()>,
    ) -> Reply<()> {
        let prompt = if prompt.trim().is_empty() {
            "准确翻译用户文本，保留原文格式，仅输出译文。"
        } else {
            prompt
        };
        let system = format!(
            "{}\n目标语言：{}",
            prompt.replace("{targetLanguage}", language),
            language
        );
        let body = json!({
            "model":self.model, "stream":true,
            "messages":[{"role":"system","content":system},{"role":"user","content":text}]
        });
        let mut response = self.send(body, 120).await?;
        let mut parser = Sse::default();
        while let Some(bytes) = response.chunk().await.map_err(network)? {
            parser.push(&bytes, &mut emit)?;
            if parser.done {
                break;
            }
        }
        parser.finish(&mut emit)
    }
}
const MAX_EVENT: usize = 1024 * 1024;
#[derive(Default)]
struct Sse {
    line: Vec<u8>,
    data: String,
    done: bool,
    finished: bool,
    filter: LeadingThink,
    content: bool,
}
impl Sse {
    fn push(&mut self, chunk: &[u8], emit: &mut impl FnMut(String) -> Reply<()>) -> Reply<()> {
        // Decode only complete lines so a UTF-8 character can span network packets.
        for &byte in chunk {
            if self.done {
                break;
            }
            if byte != b'\n' {
                if self.line.len() + self.data.len() >= MAX_EVENT {
                    return Err(fail("流式事件过大"));
                }
                self.line.push(byte);
                continue;
            }
            let line = std::str::from_utf8(&self.line)
                .map_err(|_| fail("流式响应编码无效"))?
                .trim_end_matches('\r')
                .trim_start_matches('\u{feff}');
            if line.is_empty() {
                self.dispatch(emit)?;
            } else if let Some(data) = line.strip_prefix("data:") {
                if !self.data.is_empty() {
                    self.data.push('\n')
                }
                self.data.push_str(data.strip_prefix(' ').unwrap_or(data));
            } else if line.starts_with('{') || line == "event: error" {
                return Err(fail("服务返回错误，未能建立翻译流"));
            }
            self.line.clear()
        }
        Ok(())
    }
    fn dispatch(&mut self, emit: &mut impl FnMut(String) -> Reply<()>) -> Reply<()> {
        let data = std::mem::take(&mut self.data);
        if data.trim().is_empty() {
            return Ok(());
        }
        if data.trim() == "[DONE]" {
            self.done = true;
            return Ok(());
        }
        let json: Value = serde_json::from_str(&data).map_err(|_| fail("无法解析模型流式响应"))?;
        if !json["error"].is_null() {
            return Err(fail("模型返回错误，请检查权限、额度及模型配置"));
        }
        let choice = &json["choices"][0];
        if let Some(delta) = choice["delta"]["content"]
            .as_str()
            .filter(|s| !s.is_empty())
        {
            let delta = self.filter.push(delta);
            if !delta.is_empty() {
                self.content |= !delta.trim().is_empty();
                emit(delta)?;
            }
        }
        if choice["finish_reason"].is_string() {
            self.finished = true;
        }
        Ok(())
    }
    fn finish(mut self, emit: &mut impl FnMut(String) -> Reply<()>) -> Reply<()> {
        self.push(b"\n\n", emit)?;
        if !self.done && !self.finished {
            return Err(fail("翻译流意外中断"));
        }
        if !self.content {
            return Err(fail("模型未返回译文"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn list_models_uses_versioned_path_and_bearer() {
        use std::{
            io::{Read, Write},
            net::TcpListener,
        };
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = crate::config::endpoint(&format!("http://{}/v1", server.local_addr().unwrap()))
            .unwrap();
        let thread = std::thread::spawn(move || {
            let (mut socket, _) = server.accept().unwrap();
            let mut bytes = [0; 4096];
            let n = socket.read(&mut bytes).unwrap();
            let request = String::from_utf8_lossy(&bytes[..n]).to_lowercase();
            assert!(request.starts_with("get /v1/models "));
            assert!(request.contains("authorization: bearer test-key"));
            let body = r#"{"data":[{"id":"a"},{"id":"a"},{"id":"b"}]}"#;
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        });
        let client = Connection {
            url,
            model: "".into(),
            key: Some("test-key".into()),
            disable: false,
            extra: Params::new(),
        };
        assert_eq!(client.models().await.ok().unwrap(), ["a", "b"]);
        thread.join().unwrap();
    }
    #[test]
    fn thinking_and_extras() {
        for bad in [
            "[]",
            "null",
            "{",
            "{\"stream\":false}",
            "{\"messages\":[]}",
            "{\"model\":1}",
        ] {
            assert!(extra(Some(bad)).is_err())
        }
        for (host, model, field) in [
            ("api.deepseek.com", "deepseek-flash", "thinking"),
            ("open.bigmodel.cn", "glm-4.5", "thinking"),
            (
                "ark.cn-beijing.volces.com",
                "doubao-seed-1-6-250615",
                "thinking",
            ),
            ("dashscope.aliyuncs.com", "qwen3-32b", "enable_thinking"),
            ("api.deepseek.com", "deepseek-v4-pro", "thinking"),
            ("proxy.example.com", "deepseek-flash", ""),
            ("example.org", "glm-4.5", ""),
        ] {
            let c = Connection {
                url: crate::config::endpoint(&format!("https://{host}")).unwrap(),
                model: model.into(),
                key: None,
                disable: true,
                extra: extra(Some(r#"{"temperature":0.2}"#)).unwrap(),
            };
            let b = c.body(json!({}));
            assert_eq!(b["temperature"], 0.2);
            if field.is_empty() {
                assert_eq!(b.as_object().unwrap().len(), 1)
            } else {
                assert!(b.get(field).is_some())
            }
        }
        for bad in ["", "  ", "<think>secret", "<think>secret</think>"] {
            assert!(visible(bad).is_err())
        }
        let mut f = LeadingThink::default();
        let out: String = " <think>秘密</think>答案<think>"
            .chars()
            .map(|c| f.push(&c.to_string()))
            .collect();
        assert_eq!(out, "答案<think>");
    }
    #[tokio::test]
    async fn loopback_completion_and_stream() {
        use std::{
            io::{BufRead, BufReader, Read, Write},
            net::TcpListener,
        };
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = crate::config::endpoint(&format!("http://{}/v1", server.local_addr().unwrap()))
            .unwrap();
        let worker = std::thread::spawn(move || {
            for streaming in [false, true] {
                let (mut socket, _) = server.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(4)))
                    .unwrap();
                let mut reader = BufReader::new(&socket);
                let mut header = String::new();
                let mut len = 0;
                loop {
                    let mut line = String::new();
                    assert_ne!(reader.read_line(&mut line).unwrap(), 0);
                    if line == "\r\n" {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap()
                    }
                    header.push_str(&line);
                }
                assert!(header.starts_with("POST /v1/chat/completions "));
                assert!(!header.to_lowercase().contains("authorization:"));
                let mut raw = vec![0; len];
                reader.read_exact(&mut raw).unwrap();
                let body: Value = serde_json::from_slice(&raw).unwrap();
                assert_eq!(body["stream"], streaming);
                assert_eq!(body["model"], "local");
                let reply = if streaming {
                    assert_eq!(body["messages"][1]["content"], "hello");
                    assert!(body["messages"][0]["content"]
                        .as_str()
                        .unwrap()
                        .contains("zh-CN"));
                    "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\n\ndata: [DONE]\n\n"
                } else {
                    r#"{"choices":[{"message":{"content":"OK"}}]}"#
                };
                write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                    reply.len(),
                    reply
                )
                .unwrap();
            }
        });
        let client = Connection {
            url,
            model: "local".into(),
            disable: false,
            extra: Params::new(),
            key: None,
        };
        assert!(client.test().await.is_ok());
        let mut output = String::new();
        assert!(client
            .translate("translate to {targetLanguage}", "zh-CN", "hello", |part| {
                output.push_str(&part);
                Ok(())
            })
            .await
            .is_ok());
        assert_eq!(output, "你好");
        worker.join().unwrap();
    }
    #[test]
    fn partial_utf8_coalesced_events_and_done() {
        let raw=": ping\r\n\r\ndata: {\"choices\":[{\"delta\":{}}]}\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"瞬\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"墨\"}}]}\n\ndata: [DONE]";
        for size in [1, 2, 9, raw.len()] {
            let mut parser = Sse::default();
            let mut parts = vec![];
            let mut emit = |s| {
                parts.push(s);
                Ok(())
            };
            for bytes in raw.as_bytes().chunks(size) {
                assert!(parser.push(bytes, &mut emit).is_ok())
            }
            assert!(parser.finish(&mut emit).is_ok());
            assert_eq!(parts, ["瞬", "墨"]);
        }
    }
    #[test]
    fn stream_errors_are_sanitized_and_truncation_detected() {
        for raw in [
            "data: {\"error\":{\"message\":\"secret-sentinel\"}}",
            "data: invalid",
            "data: {\"choices\":[]}",
            "data: [DONE]",
        ] {
            let mut parser = Sse::default();
            let mut emit = |_| Ok(());
            let result = parser
                .push(raw.as_bytes(), &mut emit)
                .and_then(|_| parser.finish(&mut emit));
            assert!(!result.err().unwrap().message.contains("secret-sentinel"));
        }
        assert!(status(401).code == ErrorCode::Unauthorized);
        assert!(status(404).code == ErrorCode::NotFound);
    }
}

pub fn vision_content(png: &[u8], task: &str) -> Value {
    use base64::{engine::general_purpose::STANDARD, Engine};
    json!([{"type":"text","text":task},{"type":"image_url","image_url":{"url":format!("data:image/png;base64,{}",STANDARD.encode(png))}}])
}
impl Connection {
    pub async fn complete(&self, system: &str, user: Value) -> Reply<String> {
        let mut response=self.send(json!({"model":self.model,"stream":false,"messages":[{"role":"system","content":system},{"role":"user","content":user}]}),120).await?;
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(network)? {
            if data.len() + chunk.len() > 8 * 1024 * 1024 {
                return Err(fail("模型响应过大"));
            }
            data.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&data).map_err(|_| fail("无效的模型响应"))?;
        if !value["error"].is_null() {
            return Err(fail("模型调用失败"));
        }
        visible(
            value["choices"][0]["message"]["content"]
                .as_str()
                .unwrap_or_default(),
        )
    }
}
