use super::*;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    thread,
};

#[test]
fn signatures_match_independent_vectors() {
    let now = time::OffsetDateTime::from_unix_timestamp(1700000000).unwrap();
    let url = service_url(Tencent.endpoint(false)).unwrap();
    assert_eq!(signatures::tc3(&url,"id","secret","{}",now),
 "TC3-HMAC-SHA256 Credential=id/2023-11-14/tmt/tc3_request, SignedHeaders=content-type;host, Signature=237db2467dc0647a5679114a4807158c3c84598c165e883676dc68b89e16ac93");
    assert_eq!(
        signatures::baidu("id", "hello", "salt", "secret"),
        "8897456f8562c74873221974d79f8515"
    );
    assert_eq!(
        signatures::youdao(
            "id",
            "0123456789🦀中文abcdefgh",
            "salt",
            "1700000000",
            "secret"
        ),
        "6009ed88c5c235da1e46550d3cc037ed7d8ff66987db5644747f83408d7609cf"
    );
}
#[test]
fn deepl_origin_binding() {
    let mut cfg = presets().pop().unwrap();
    let names = cfg.accounts().unwrap();
    for (i, key, host) in [
        (0, "pro", "api.deepl.com"),
        (1, "free:fx", "api-free.deepl.com"),
    ] {
        let engine = TranslatorEngine::new(cfg.clone(), Some(key.into()))
            .ok()
            .unwrap();
        assert_eq!(engine.url.host_str(), Some(host));
        assert_eq!(names[i], credential_name("translator:deepl", &engine.url));
    }
    cfg.custom_endpoint = Some("https://custom.example".into());
    assert!(cfg
        .accounts()
        .unwrap()
        .iter()
        .all(|name| !names.contains(name)));
    cfg.custom_endpoint = Some("https://custom.example?key=bad".into());
    assert!(cfg.accounts().is_err());
}
fn serve(listener: TcpListener, replies: Vec<&'static str>) -> Vec<String> {
    replies
        .into_iter()
        .map(|reply| {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(4)))
                .unwrap();
            let mut reader = BufReader::new(&socket);
            let mut request = String::new();
            while !request.ends_with("\r\n\r\n") {
                assert_ne!(reader.read_line(&mut request).unwrap(), 0);
            }
            let len = request
                .lines()
                .find_map(|s| {
                    s.to_ascii_lowercase()
                        .strip_prefix("content-length:")?
                        .trim()
                        .parse()
                        .ok()
                })
                .unwrap_or(0);
            let mut bytes = vec![0; len];
            reader.read_exact(&mut bytes).unwrap();
            request.push_str(std::str::from_utf8(&bytes).unwrap());
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                reply.len(),
                reply
            )
            .unwrap();
            request
        })
        .collect()
}

#[test]
fn six_engines_over_local_http() {
    tauri::async_runtime::block_on(async {
        for mut cfg in presets() {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            cfg.custom_endpoint = Some(format!("http://{}", listener.local_addr().unwrap()));
            cfg.app_id = Some("client".into());
            let kind = cfg.kind;
            let bing = r#"[{"translations":[{"text":"你好"}]}]"#;
            let replies = match kind {
                Bing => vec![
                    r#"<div data-iid="translator.1"><script>var x={IG:"ABC"};var params_AbusePreventionHelper = [123,"mock-token",600000];</script>"#,
                    bing,
                    bing,
                ],
                Google => vec![r#"[[["你","Hi"],["好","!"]],null,"en"]"#],
                Tencent => vec![r#"{"Response":{"TargetText":"你好"}}"#],
                Baidu => vec![r#"{"trans_result":[{"dst":"你好"}]}"#],
                Youdao => vec![r#"{"errorCode":"0","translation":["你好"]}"#],
                Deepl => vec![r#"{"translations":[{"text":"你好"}]}"#],
            };
            let mock = thread::spawn(move || serve(listener, replies));
            let mut e = TranslatorEngine::new(cfg, Some("mock-key".into()))
                .ok()
                .unwrap();
            e.client = Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap();
            for _ in 0..if kind == Bing { 2 } else { 1 } {
                let result = e
                    .translate("Hi &!", "zh-CN")
                    .await
                    .map_err(|e| e.message)
                    .unwrap();
                assert_eq!(result, "你好");
            }
            let requests = mock.join().unwrap();
            let req = requests.last().unwrap();
            match kind {
                Bing => {
                    assert!(requests[0].starts_with("GET /translator "));
                    assert!(req
                        .starts_with("POST /ttranslatev3?isVertical=1&IG=ABC&IID=translator.1.2 "));
                    assert!(req.ends_with(
                        "fromLang=auto-detect&text=Hi+%26%21&to=zh-Hans&token=mock-token&key=123"
                    ));
                }
                Google => assert!(req.starts_with(
                    "GET /translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=Hi+%26%21 "
                )),
                Tencent => {
                    assert!(req.contains("TC3-HMAC-SHA256 Credential=client/"));
                    assert!(
                        req.contains("ap-guangzhou")
                            && req.contains("TextTranslate")
                            && req.contains("2018-03-21")
                    );
                    assert!(req.contains(r#""Source":"auto""#) && req.contains(r#""Target":"zh""#));
                }
                Baidu | Youdao => {
                    let body = req.split_once("\r\n\r\n").unwrap().1;
                    let fields = form_urlencoded::parse(body.as_bytes())
                        .into_owned()
                        .collect::<std::collections::HashMap<_, _>>();
                    assert_eq!(fields["q"], "Hi &!");
                    assert_eq!(fields["from"], "auto");
                    let sign = if kind == Baidu {
                        assert!(req.starts_with("POST /api/trans/vip/translate "));
                        assert_eq!(fields["appid"], "client");
                        signatures::baidu("client", "Hi &!", &fields["salt"], "mock-key")
                    } else {
                        assert!(req.starts_with("POST /api "));
                        assert_eq!(fields["appKey"], "client");
                        assert_eq!(fields["signType"], "v3");
                        signatures::youdao(
                            "client",
                            "Hi &!",
                            &fields["salt"],
                            &fields["curtime"],
                            "mock-key",
                        )
                    };
                    assert_eq!(fields["sign"], sign);
                }
                Deepl => {
                    assert!(req.starts_with("POST /v2/translate "));
                    assert!(req.contains("DeepL-Auth-Key mock-key"));
                    assert!(req.contains("ZH-HANS"));
                }
            }
        }
    });
}
#[test]
fn malformed_responses_never_echo_server_body() {
    for cfg in presets() {
        let err = parse(cfg.kind, &json!({"error":"mock-sensitive"}))
            .err()
            .unwrap();
        assert!(!err.message.contains("mock-sensitive"));
    }
}

#[test]
fn only_keyless_bing_follows_bounded_https_redirects() {
    let history = [Url::parse("https://www.bing.com/translator").unwrap()];
    let cn = Url::parse("https://cn.bing.com/translator").unwrap();
    assert!(allow_redirect(Bing, true, &history, &cn));
    assert!(allow_redirect(
        Bing,
        true,
        &[Url::parse("https://bing.com/translator").unwrap()],
        &cn
    ));
    assert!(allow_redirect(
        Bing,
        true,
        &history,
        &Url::parse("https://translate.microsoft.com/").unwrap()
    ));
    for url in [
        "http://cn.bing.com/",
        "https://bing.com.example/",
        "https://fakebing.com/",
        "https://user@cn.bing.com/",
        "https://cn.bing.com:8443/",
        "https://www.bing.com/translator",
    ] {
        assert!(!allow_redirect(
            Bing,
            true,
            &history,
            &Url::parse(url).unwrap()
        ));
    }
    assert!(!allow_redirect(Bing, false, &history, &cn));
    assert!(!allow_redirect(
        Bing,
        true,
        &vec![history[0].clone(); 5],
        &cn
    ));
    assert!(!allow_redirect(
        Bing,
        true,
        &[Url::parse("https://custom.example/").unwrap()],
        &cn
    ));
    for kind in [Google, Tencent, Baidu, Youdao, Deepl] {
        assert!(!allow_redirect(kind, true, &history, &cn));
        assert!(!allow_redirect(kind, false, &history, &cn));
    }
}
