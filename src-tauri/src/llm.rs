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
pub struct Connection {
    pub url: Url,
    pub model: String,
    pub key: Option<String>,
}
impl Connection {
    async fn send(&self, body: Value, seconds: u64) -> Reply<Response> {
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
        let mut request = client.post(self.url.clone()).json(&body);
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
            "max_tokens":4, "stream":false
        });
        let mut response = self.send(body, 25).await?;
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
            self.content = true;
            emit(delta.to_owned())?;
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
        value["choices"][0]["message"]["content"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| fail("模型未返回文本"))
    }
}
