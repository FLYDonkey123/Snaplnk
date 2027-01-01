# SnapInk 0.3.0 第三方许可清单

按 Cargo.lock 解析全部目标平台，排除 SnapInk 本身，共 516 个 crate 版本，其中直接依赖 25 个（含构建和条件依赖），其余为间接依赖。**GPL 0 个，AGPL 0 个**。两个版本的 r-efi 还提供 LGPL 选项，本项目选择 MIT。MPL-2.0 等其他许可按下表单独列出。

在仓库根目录运行 `cargo metadata --manifest-path src-tauri/Cargo.toml --locked --format-version 1` 可复核。以 packages 的 id 去重，按 resolve.root 找到根节点，取其 dependencies 标记直接依赖。按独立 SPDX 标识符匹配 GPL、AGPL，未发现缺少许可表达式的 crate。表格链接指向对应版本的源码及许可文件。许可表达式按上游原文保留。该统计仅覆盖 Rust 元数据，不等同于原生二进制、模型或 npm 包的许可审计。

## 随包分发的许可正文

NSIS 和便携 ZIP 均包含 `LICENSE`、本清单与 `THIRD_PARTY_NOTICES.txt`。安装或完整解压后可在主程序目录离线阅读。正文按相同文本合并，每节上方列出适用的组件和版本。涵盖 x64 Windows 的 315 个 Rust 依赖版本（含构建依赖）、Rust 标准库、React、React DOM、scheduler、Tauri JS API、Vite 预加载代码、ONNX Runtime、WebView2Loader 和 NSIS 安装组件。多许可项目在可选时优先使用 MIT，组合条件保留相应附加声明。MPL-2.0 组件提供原版源代码下载地址。

刷新依赖后，在 Windows 已完成 npm ci、NSIS 构建且安装了 Rust 文档的环境，使用 PowerShell 7 在根目录运行 `cargo metadata --manifest-path src-tauri/Cargo.toml --locked --format-version 1 --filter-platform x86_64-pc-windows-msvc > src-tauri/target/pe-meta.json` 和 `python scripts/generate-notices.py`（Python 3.10+）。脚本读取本地依赖和官方归档，并按上游提交及摘要补齐未随 crate 发布的许可。复核新增依赖的授权与版权，按需更新原生版本及来源，再运行 README 中的许可校验和打包步骤。

## 原生运行时与按需模型

- [ONNX Runtime 1.24.2](https://github.com/microsoft/onnxruntime/releases/tag/v1.24.2) 采用 MIT。仅分发微软官方 x64 CPU 压缩包内的 `onnxruntime.dll`，附带该版本的 LICENSE 和 ThirdPartyNotices.txt 全文。VC++ 运行库和 DirectML 均未打包。
- [Microsoft.Web.WebView2 1.0.3800.47](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3800.47) 的静态加载器附带 SDK 的 LICENSE.txt 与 NOTICE.txt。安装器使用 NSIS 3.13 和 nsis_tauri_utils 0.6.1，附带其许可与压缩模块例外条款。
- [RapidOCR](https://www.modelscope.cn/models/RapidAI/RapidOCR) 的 PP-OCRv4 中文移动版、服务器版检测与识别模型以及 [PaddleOCR 字典](https://github.com/PaddlePaddle/PaddleOCR/blob/release/2.7/ppocr/utils/ppocr_keys_v1.txt) 按 Apache-2.0 提供。模型不随程序分发。固定下载地址与摘要见 [模型清单](src-tauri/src/ocr.rs)。
- Windows 使用系统 WebView2 和系统凭据服务。云端提供商的模型和服务不随此项目分发。

## 前端运行时

| npm 包 | 版本 | 许可 |
|---|---|---|
| @tauri-apps/api | 2.13.0 | Apache-2.0 OR MIT |
| react | 19.3.1 | MIT |
| react-dom | 19.3.1 | MIT |
| scheduler | 0.28.0 | MIT |

## Rust 依赖

| crate | 版本 | 关系 | 上游许可 |
|---|---|---|---|
| [adler2](https://docs.rs/crate/adler2/2.0.1/source/) | 2.0.1 | 间接 | 0BSD OR MIT OR Apache-2.0 |
| [adler32furious](https://docs.rs/crate/adler32furious/0.1.3/source/) | 0.1.3 | 间接 | MIT OR Apache-2.0 |
| [aho-corasick](https://docs.rs/crate/aho-corasick/1.1.5/source/) | 1.1.5 | 间接 | Unlicense OR MIT |
| [alloc-no-stdlib](https://docs.rs/crate/alloc-no-stdlib/3.0.0/source/) | 3.0.0 | 间接 | BSD-3-Clause |
| [alloc-stdlib](https://docs.rs/crate/alloc-stdlib/0.3.0/source/) | 0.3.0 | 间接 | BSD-3-Clause |
| [android_system_properties](https://docs.rs/crate/android_system_properties/0.1.7/source/) | 0.1.7 | 间接 | MIT OR Apache-2.0 |
| [anyhow](https://docs.rs/crate/anyhow/1.0.105/source/) | 1.0.105 | 间接 | MIT OR Apache-2.0 |
| [arboard](https://docs.rs/crate/arboard/3.7.0/source/) | 3.7.0 | 直接 | MIT OR Apache-2.0 |
| [async-broadcast](https://docs.rs/crate/async-broadcast/0.7.2/source/) | 0.7.2 | 间接 | MIT OR Apache-2.0 |
| [async-channel](https://docs.rs/crate/async-channel/2.5.0/source/) | 2.5.0 | 间接 | Apache-2.0 OR MIT |
| [async-executor](https://docs.rs/crate/async-executor/1.14.1/source/) | 1.14.1 | 间接 | Apache-2.0 OR MIT |
| [async-io](https://docs.rs/crate/async-io/2.7.0/source/) | 2.7.0 | 间接 | Apache-2.0 OR MIT |
| [async-lock](https://docs.rs/crate/async-lock/3.5.0/source/) | 3.5.0 | 间接 | Apache-2.0 OR MIT |
| [async-process](https://docs.rs/crate/async-process/2.6.0/source/) | 2.6.0 | 间接 | Apache-2.0 OR MIT |
| [async-recursion](https://docs.rs/crate/async-recursion/1.2.0/source/) | 1.2.0 | 间接 | MIT OR Apache-2.0 |
| [async-signal](https://docs.rs/crate/async-signal/0.2.15/source/) | 0.2.15 | 间接 | Apache-2.0 OR MIT |
| [async-task](https://docs.rs/crate/async-task/4.8.0/source/) | 4.8.0 | 间接 | Apache-2.0 OR MIT |
| [async-trait](https://docs.rs/crate/async-trait/0.1.95/source/) | 0.1.95 | 间接 | MIT OR Apache-2.0 |
| [atk](https://docs.rs/crate/atk/0.19.0/source/) | 0.19.0 | 间接 | MIT |
| [atk-sys](https://docs.rs/crate/atk-sys/0.19.0/source/) | 0.19.0 | 间接 | MIT |
| [atomic-waker](https://docs.rs/crate/atomic-waker/1.1.2/source/) | 1.1.2 | 间接 | Apache-2.0 OR MIT |
| [auto-launch](https://docs.rs/crate/auto-launch/0.6.1/source/) | 0.6.1 | 间接 | MIT |
| [autocfg](https://docs.rs/crate/autocfg/1.5.2/source/) | 1.5.2 | 间接 | Apache-2.0 OR MIT |
| [base64](https://docs.rs/crate/base64/0.21.7/source/) | 0.21.7 | 间接 | MIT OR Apache-2.0 |
| [base64](https://docs.rs/crate/base64/0.22.1/source/) | 0.22.1 | 直接 | MIT OR Apache-2.0 |
| [base64](https://docs.rs/crate/base64/0.23.1/source/) | 0.23.1 | 间接 | MIT OR Apache-2.0 |
| [bit-set](https://docs.rs/crate/bit-set/0.11.1/source/) | 0.11.1 | 间接 | Apache-2.0 OR MIT |
| [bit-vec](https://docs.rs/crate/bit-vec/0.10.2/source/) | 0.10.2 | 间接 | Apache-2.0 OR MIT |
| [bitflags](https://docs.rs/crate/bitflags/2.13.4/source/) | 2.13.4 | 间接 | MIT OR Apache-2.0 |
| [block-buffer](https://docs.rs/crate/block-buffer/0.10.4/source/) | 0.10.4 | 间接 | MIT OR Apache-2.0 |
| [block-buffer](https://docs.rs/crate/block-buffer/0.12.3/source/) | 0.12.3 | 间接 | MIT OR Apache-2.0 |
| [block2](https://docs.rs/crate/block2/0.6.2/source/) | 0.6.2 | 间接 | MIT |
| [blocking](https://docs.rs/crate/blocking/1.7.0/source/) | 1.7.0 | 间接 | Apache-2.0 OR MIT |
| [brotli](https://docs.rs/crate/brotli/9.1.6/source/) | 9.1.6 | 间接 | BSD-3-Clause AND MIT |
| [brotli-decompressor](https://docs.rs/crate/brotli-decompressor/6.4.2/source/) | 6.4.2 | 间接 | BSD-3-Clause/MIT |
| [bumpalo](https://docs.rs/crate/bumpalo/3.20.4/source/) | 3.20.4 | 间接 | MIT OR Apache-2.0 |
| [bytemuck](https://docs.rs/crate/bytemuck/1.25.2/source/) | 1.25.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [byteorder](https://docs.rs/crate/byteorder/1.5.1/source/) | 1.5.1 | 间接 | Unlicense OR MIT |
| [byteorder-lite](https://docs.rs/crate/byteorder-lite/0.1.0/source/) | 0.1.0 | 间接 | Unlicense OR MIT |
| [bytes](https://docs.rs/crate/bytes/1.12.2/source/) | 1.12.2 | 间接 | MIT |
| [cairo-rs](https://docs.rs/crate/cairo-rs/0.22.11/source/) | 0.22.11 | 间接 | MIT |
| [cairo-sys-rs](https://docs.rs/crate/cairo-sys-rs/0.22.9/source/) | 0.22.9 | 间接 | MIT |
| [camino](https://docs.rs/crate/camino/1.2.6/source/) | 1.2.6 | 间接 | MIT OR Apache-2.0 |
| [cargo-platform](https://docs.rs/crate/cargo-platform/0.3.5/source/) | 0.3.5 | 间接 | MIT OR Apache-2.0 |
| [cargo_metadata](https://docs.rs/crate/cargo_metadata/0.23.1/source/) | 0.23.1 | 间接 | MIT |
| [cargo_toml](https://docs.rs/crate/cargo_toml/1.0.1/source/) | 1.0.1 | 间接 | Apache-2.0 OR MIT |
| [cc](https://docs.rs/crate/cc/1.16.0/source/) | 1.16.0 | 间接 | MIT OR Apache-2.0 |
| [cesu8](https://docs.rs/crate/cesu8/1.1.0/source/) | 1.1.0 | 间接 | Apache-2.0/MIT |
| [cfb](https://docs.rs/crate/cfb/0.14.0/source/) | 0.14.0 | 间接 | MIT |
| [cfg-expr](https://docs.rs/crate/cfg-expr/0.20.11/source/) | 0.20.11 | 间接 | MIT OR Apache-2.0 |
| [cfg-if](https://docs.rs/crate/cfg-if/1.0.5/source/) | 1.0.5 | 间接 | MIT OR Apache-2.0 |
| [cfg_aliases](https://docs.rs/crate/cfg_aliases/0.2.2/source/) | 0.2.2 | 间接 | MIT |
| [clipboard-win](https://docs.rs/crate/clipboard-win/5.5.1/source/) | 5.5.1 | 间接 | BSL-1.0 |
| [combine](https://docs.rs/crate/combine/4.6.10/source/) | 4.6.10 | 间接 | MIT |
| [concurrent-queue](https://docs.rs/crate/concurrent-queue/2.5.0/source/) | 2.5.0 | 间接 | Apache-2.0 OR MIT |
| [const-oid](https://docs.rs/crate/const-oid/0.10.3/source/) | 0.10.3 | 间接 | Apache-2.0 OR MIT |
| [cookie](https://docs.rs/crate/cookie/0.18.4/source/) | 0.18.4 | 间接 | MIT OR Apache-2.0 |
| [core-foundation](https://docs.rs/crate/core-foundation/0.9.4/source/) | 0.9.4 | 间接 | MIT OR Apache-2.0 |
| [core-foundation](https://docs.rs/crate/core-foundation/0.10.1/source/) | 0.10.1 | 间接 | MIT OR Apache-2.0 |
| [core-foundation-sys](https://docs.rs/crate/core-foundation-sys/0.8.7/source/) | 0.8.7 | 间接 | MIT OR Apache-2.0 |
| [cpufeatures](https://docs.rs/crate/cpufeatures/0.2.17/source/) | 0.2.17 | 间接 | MIT OR Apache-2.0 |
| [cpufeatures](https://docs.rs/crate/cpufeatures/0.3.2/source/) | 0.3.2 | 间接 | MIT OR Apache-2.0 |
| [crc32fast](https://docs.rs/crate/crc32fast/1.5.6/source/) | 1.5.6 | 间接 | MIT OR Apache-2.0 |
| [crossbeam-channel](https://docs.rs/crate/crossbeam-channel/0.5.17/source/) | 0.5.17 | 间接 | MIT OR Apache-2.0 |
| [crossbeam-utils](https://docs.rs/crate/crossbeam-utils/0.8.23/source/) | 0.8.23 | 间接 | MIT OR Apache-2.0 |
| [crunchy](https://docs.rs/crate/crunchy/0.2.4/source/) | 0.2.4 | 间接 | MIT |
| [crypto-common](https://docs.rs/crate/crypto-common/0.1.7/source/) | 0.1.7 | 间接 | MIT OR Apache-2.0 |
| [crypto-common](https://docs.rs/crate/crypto-common/0.2.2/source/) | 0.2.2 | 间接 | MIT OR Apache-2.0 |
| [cssparser](https://docs.rs/crate/cssparser/0.38.0/source/) | 0.38.0 | 间接 | MPL-2.0 |
| [cssparser-macros](https://docs.rs/crate/cssparser-macros/0.7.1/source/) | 0.7.1 | 间接 | MPL-2.0 |
| [ctor](https://docs.rs/crate/ctor/1.0.15/source/) | 1.0.15 | 间接 | Apache-2.0 OR MIT |
| [darling](https://docs.rs/crate/darling/0.24.1/source/) | 0.24.1 | 间接 | MIT |
| [darling_core](https://docs.rs/crate/darling_core/0.24.1/source/) | 0.24.1 | 间接 | MIT |
| [darling_macro](https://docs.rs/crate/darling_macro/0.24.1/source/) | 0.24.1 | 间接 | MIT |
| [dbus](https://docs.rs/crate/dbus/0.9.12/source/) | 0.9.12 | 间接 | Apache-2.0/MIT |
| [deranged](https://docs.rs/crate/deranged/0.5.9/source/) | 0.5.9 | 间接 | MIT OR Apache-2.0 |
| [derive_more](https://docs.rs/crate/derive_more/2.1.1/source/) | 2.1.1 | 间接 | MIT |
| [derive_more-impl](https://docs.rs/crate/derive_more-impl/2.1.1/source/) | 2.1.1 | 间接 | MIT |
| [digest](https://docs.rs/crate/digest/0.10.7/source/) | 0.10.7 | 间接 | MIT OR Apache-2.0 |
| [digest](https://docs.rs/crate/digest/0.11.3/source/) | 0.11.3 | 间接 | MIT OR Apache-2.0 |
| [dirs](https://docs.rs/crate/dirs/6.0.0/source/) | 6.0.0 | 间接 | MIT OR Apache-2.0 |
| [dirs](https://docs.rs/crate/dirs/7.0.0/source/) | 7.0.0 | 间接 | MIT OR Apache-2.0 |
| [dirs-sys](https://docs.rs/crate/dirs-sys/0.5.0/source/) | 0.5.0 | 间接 | MIT OR Apache-2.0 |
| [dispatch2](https://docs.rs/crate/dispatch2/0.3.1/source/) | 0.3.1 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [displaydoc](https://docs.rs/crate/displaydoc/0.2.7/source/) | 0.2.7 | 间接 | MIT OR Apache-2.0 |
| [dlopen2](https://docs.rs/crate/dlopen2/0.8.2/source/) | 0.8.2 | 间接 | MIT |
| [dlopen2_derive](https://docs.rs/crate/dlopen2_derive/0.4.3/source/) | 0.4.3 | 间接 | MIT |
| [dom_query](https://docs.rs/crate/dom_query/0.30.1/source/) | 0.30.1 | 间接 | MIT |
| [dpi](https://docs.rs/crate/dpi/0.1.2/source/) | 0.1.2 | 间接 | Apache-2.0 AND MIT |
| [dtoa](https://docs.rs/crate/dtoa/1.0.11/source/) | 1.0.11 | 间接 | MIT OR Apache-2.0 |
| [dtoa-short](https://docs.rs/crate/dtoa-short/0.3.5/source/) | 0.3.5 | 间接 | MPL-2.0 |
| [dunce](https://docs.rs/crate/dunce/1.0.5/source/) | 1.0.5 | 间接 | CC0-1.0 OR MIT-0 OR Apache-2.0 |
| [dyn-clone](https://docs.rs/crate/dyn-clone/1.0.20/source/) | 1.0.20 | 间接 | MIT OR Apache-2.0 |
| [embed-resource](https://docs.rs/crate/embed-resource/3.0.12/source/) | 3.0.12 | 间接 | MIT |
| [embed_plist](https://docs.rs/crate/embed_plist/1.2.2/source/) | 1.2.2 | 间接 | MIT OR Apache-2.0 |
| [endi](https://docs.rs/crate/endi/1.1.1/source/) | 1.1.1 | 间接 | MIT |
| [enumflags2](https://docs.rs/crate/enumflags2/0.7.12/source/) | 0.7.12 | 间接 | MIT OR Apache-2.0 |
| [enumflags2_derive](https://docs.rs/crate/enumflags2_derive/0.7.12/source/) | 0.7.12 | 间接 | MIT OR Apache-2.0 |
| [equivalent](https://docs.rs/crate/equivalent/1.0.3/source/) | 1.0.3 | 间接 | Apache-2.0 OR MIT |
| [erased-serde](https://docs.rs/crate/erased-serde/0.4.12/source/) | 0.4.12 | 间接 | MIT OR Apache-2.0 |
| [errno](https://docs.rs/crate/errno/0.3.15/source/) | 0.3.15 | 间接 | MIT OR Apache-2.0 |
| [error-code](https://docs.rs/crate/error-code/3.4.1/source/) | 3.4.1 | 间接 | BSL-1.0 |
| [event-listener](https://docs.rs/crate/event-listener/5.4.2/source/) | 5.4.2 | 间接 | Apache-2.0 OR MIT |
| [event-listener-strategy](https://docs.rs/crate/event-listener-strategy/0.5.4/source/) | 0.5.4 | 间接 | Apache-2.0 OR MIT |
| [fastrand](https://docs.rs/crate/fastrand/2.5.0/source/) | 2.5.0 | 间接 | Apache-2.0 OR MIT |
| [fax](https://docs.rs/crate/fax/0.2.7/source/) | 0.2.7 | 间接 | MIT |
| [fdeflate](https://docs.rs/crate/fdeflate/0.3.7/source/) | 0.3.7 | 间接 | MIT OR Apache-2.0 |
| [field-offset](https://docs.rs/crate/field-offset/0.3.8/source/) | 0.3.8 | 间接 | MIT OR Apache-2.0 |
| [filetime](https://docs.rs/crate/filetime/0.2.30/source/) | 0.2.30 | 间接 | MIT/Apache-2.0 |
| [find-msvc-tools](https://docs.rs/crate/find-msvc-tools/0.1.18/source/) | 0.1.18 | 间接 | MIT OR Apache-2.0 |
| [flate2](https://docs.rs/crate/flate2/1.2.0/source/) | 1.2.0 | 间接 | MIT OR Apache-2.0 |
| [fnv](https://docs.rs/crate/fnv/1.0.7/source/) | 1.0.7 | 间接 | Apache-2.0 / MIT |
| [foldhash](https://docs.rs/crate/foldhash/0.2.0/source/) | 0.2.0 | 间接 | Zlib |
| [foreign-types](https://docs.rs/crate/foreign-types/0.3.2/source/) | 0.3.2 | 间接 | MIT/Apache-2.0 |
| [foreign-types-shared](https://docs.rs/crate/foreign-types-shared/0.1.1/source/) | 0.1.1 | 间接 | MIT/Apache-2.0 |
| [form_urlencoded](https://docs.rs/crate/form_urlencoded/1.2.3/source/) | 1.2.3 | 直接 | MIT OR Apache-2.0 |
| [futures-channel](https://docs.rs/crate/futures-channel/0.3.34/source/) | 0.3.34 | 间接 | MIT OR Apache-2.0 |
| [futures-core](https://docs.rs/crate/futures-core/0.3.34/source/) | 0.3.34 | 间接 | MIT OR Apache-2.0 |
| [futures-executor](https://docs.rs/crate/futures-executor/0.3.34/source/) | 0.3.34 | 间接 | MIT OR Apache-2.0 |
| [futures-io](https://docs.rs/crate/futures-io/0.3.34/source/) | 0.3.34 | 间接 | MIT OR Apache-2.0 |
| [futures-lite](https://docs.rs/crate/futures-lite/2.7.0/source/) | 2.7.0 | 间接 | Apache-2.0 OR MIT |
| [futures-macro](https://docs.rs/crate/futures-macro/0.3.34/source/) | 0.3.34 | 间接 | MIT OR Apache-2.0 |
| [futures-sink](https://docs.rs/crate/futures-sink/0.3.34/source/) | 0.3.34 | 间接 | MIT OR Apache-2.0 |
| [futures-task](https://docs.rs/crate/futures-task/0.3.34/source/) | 0.3.34 | 间接 | MIT OR Apache-2.0 |
| [futures-util](https://docs.rs/crate/futures-util/0.3.34/source/) | 0.3.34 | 间接 | MIT OR Apache-2.0 |
| [gdk](https://docs.rs/crate/gdk/0.19.0/source/) | 0.19.0 | 间接 | MIT |
| [gdk-pixbuf](https://docs.rs/crate/gdk-pixbuf/0.22.11/source/) | 0.22.11 | 间接 | MIT |
| [gdk-pixbuf-sys](https://docs.rs/crate/gdk-pixbuf-sys/0.22.9/source/) | 0.22.9 | 间接 | MIT |
| [gdk-sys](https://docs.rs/crate/gdk-sys/0.19.0/source/) | 0.19.0 | 间接 | MIT |
| [gdkwayland-sys](https://docs.rs/crate/gdkwayland-sys/0.19.0/source/) | 0.19.0 | 间接 | MIT |
| [gdkx11](https://docs.rs/crate/gdkx11/0.19.0/source/) | 0.19.0 | 间接 | MIT |
| [gdkx11-sys](https://docs.rs/crate/gdkx11-sys/0.19.0/source/) | 0.19.0 | 间接 | MIT |
| [generic-array](https://docs.rs/crate/generic-array/0.14.7/source/) | 0.14.7 | 间接 | MIT |
| [gethostname](https://docs.rs/crate/gethostname/1.1.0/source/) | 1.1.0 | 间接 | Apache-2.0 |
| [getrandom](https://docs.rs/crate/getrandom/0.3.4/source/) | 0.3.4 | 间接 | MIT OR Apache-2.0 |
| [getrandom](https://docs.rs/crate/getrandom/0.4.4/source/) | 0.4.4 | 间接 | MIT OR Apache-2.0 |
| [gio](https://docs.rs/crate/gio/0.22.11/source/) | 0.22.11 | 间接 | MIT |
| [gio-sys](https://docs.rs/crate/gio-sys/0.22.11/source/) | 0.22.11 | 间接 | MIT |
| [glib](https://docs.rs/crate/glib/0.22.11/source/) | 0.22.11 | 间接 | MIT |
| [glib-macros](https://docs.rs/crate/glib-macros/0.22.11/source/) | 0.22.11 | 间接 | MIT |
| [glib-sys](https://docs.rs/crate/glib-sys/0.22.11/source/) | 0.22.11 | 间接 | MIT |
| [glob](https://docs.rs/crate/glob/0.3.4/source/) | 0.3.4 | 间接 | MIT OR Apache-2.0 |
| [global-hotkey](https://docs.rs/crate/global-hotkey/0.8.0/source/) | 0.8.0 | 间接 | Apache-2.0 OR MIT |
| [gobject-sys](https://docs.rs/crate/gobject-sys/0.22.9/source/) | 0.22.9 | 间接 | MIT |
| [gtk](https://docs.rs/crate/gtk/0.19.0/source/) | 0.19.0 | 间接 | MIT |
| [gtk-sys](https://docs.rs/crate/gtk-sys/0.19.0/source/) | 0.19.0 | 间接 | MIT |
| [gtk3-macros](https://docs.rs/crate/gtk3-macros/0.19.0/source/) | 0.19.0 | 间接 | MIT |
| [half](https://docs.rs/crate/half/2.7.1/source/) | 2.7.1 | 间接 | MIT OR Apache-2.0 |
| [hashbrown](https://docs.rs/crate/hashbrown/0.12.3/source/) | 0.12.3 | 间接 | MIT OR Apache-2.0 |
| [hashbrown](https://docs.rs/crate/hashbrown/0.17.2/source/) | 0.17.2 | 间接 | MIT OR Apache-2.0 |
| [heck](https://docs.rs/crate/heck/0.5.0/source/) | 0.5.0 | 间接 | MIT OR Apache-2.0 |
| [hermit-abi](https://docs.rs/crate/hermit-abi/0.5.3/source/) | 0.5.3 | 间接 | MIT OR Apache-2.0 |
| [hex](https://docs.rs/crate/hex/0.4.3/source/) | 0.4.3 | 间接 | MIT OR Apache-2.0 |
| [hmac-sha256](https://docs.rs/crate/hmac-sha256/1.1.17/source/) | 1.1.17 | 直接 | ISC |
| [html5ever](https://docs.rs/crate/html5ever/0.40.1/source/) | 0.40.1 | 间接 | MIT OR Apache-2.0 |
| [http](https://docs.rs/crate/http/1.6.0/source/) | 1.6.0 | 间接 | MIT OR Apache-2.0 |
| [http-body](https://docs.rs/crate/http-body/1.1.0/source/) | 1.1.0 | 间接 | MIT |
| [http-body-util](https://docs.rs/crate/http-body-util/0.1.5/source/) | 0.1.5 | 间接 | MIT |
| [httparse](https://docs.rs/crate/httparse/1.10.1/source/) | 1.10.1 | 间接 | MIT OR Apache-2.0 |
| [hybrid-array](https://docs.rs/crate/hybrid-array/0.4.16/source/) | 0.4.16 | 间接 | MIT OR Apache-2.0 |
| [hyper](https://docs.rs/crate/hyper/1.13.1/source/) | 1.13.1 | 间接 | MIT |
| [hyper-tls](https://docs.rs/crate/hyper-tls/0.6.0/source/) | 0.6.0 | 间接 | MIT/Apache-2.0 |
| [hyper-util](https://docs.rs/crate/hyper-util/0.1.23/source/) | 0.1.23 | 间接 | MIT |
| [ico](https://docs.rs/crate/ico/0.6.0/source/) | 0.6.0 | 间接 | MIT |
| [icu_collections](https://docs.rs/crate/icu_collections/2.4.0/source/) | 2.4.0 | 间接 | Unicode-3.0 |
| [icu_locale_core](https://docs.rs/crate/icu_locale_core/2.4.0/source/) | 2.4.0 | 间接 | Unicode-3.0 |
| [icu_normalizer](https://docs.rs/crate/icu_normalizer/2.4.0/source/) | 2.4.0 | 间接 | Unicode-3.0 |
| [icu_normalizer_data](https://docs.rs/crate/icu_normalizer_data/2.4.0/source/) | 2.4.0 | 间接 | Unicode-3.0 |
| [icu_properties](https://docs.rs/crate/icu_properties/2.4.0/source/) | 2.4.0 | 间接 | Unicode-3.0 |
| [icu_properties_data](https://docs.rs/crate/icu_properties_data/2.4.0/source/) | 2.4.0 | 间接 | Unicode-3.0 |
| [icu_provider](https://docs.rs/crate/icu_provider/2.4.0/source/) | 2.4.0 | 间接 | Unicode-3.0 |
| [ident_case](https://docs.rs/crate/ident_case/1.0.1/source/) | 1.0.1 | 间接 | MIT/Apache-2.0 |
| [idna](https://docs.rs/crate/idna/1.1.0/source/) | 1.1.0 | 间接 | MIT OR Apache-2.0 |
| [idna_adapter](https://docs.rs/crate/idna_adapter/1.2.2/source/) | 1.2.2 | 间接 | Apache-2.0 OR MIT |
| [image](https://docs.rs/crate/image/0.25.10/source/) | 0.25.10 | 直接 | MIT OR Apache-2.0 |
| [indexmap](https://docs.rs/crate/indexmap/1.9.3/source/) | 1.9.3 | 间接 | Apache-2.0 OR MIT |
| [indexmap](https://docs.rs/crate/indexmap/2.15.0/source/) | 2.15.0 | 间接 | Apache-2.0 OR MIT |
| [infer](https://docs.rs/crate/infer/0.22.0/source/) | 0.22.0 | 间接 | MIT |
| [ipnet](https://docs.rs/crate/ipnet/2.12.3/source/) | 2.12.3 | 间接 | MIT OR Apache-2.0 |
| [itoa](https://docs.rs/crate/itoa/1.0.19/source/) | 1.0.19 | 间接 | MIT OR Apache-2.0 |
| [javascriptcore-rs](https://docs.rs/crate/javascriptcore-rs/2.1.0/source/) | 2.1.0 | 间接 | MIT |
| [javascriptcore-rs-sys](https://docs.rs/crate/javascriptcore-rs-sys/2.1.0/source/) | 2.1.0 | 间接 | MIT |
| [jni](https://docs.rs/crate/jni/0.21.1/source/) | 0.21.1 | 间接 | MIT/Apache-2.0 |
| [jni-sys](https://docs.rs/crate/jni-sys/0.3.1/source/) | 0.3.1 | 间接 | MIT OR Apache-2.0 |
| [jni-sys](https://docs.rs/crate/jni-sys/0.4.1/source/) | 0.4.1 | 间接 | MIT OR Apache-2.0 |
| [jni-sys-macros](https://docs.rs/crate/jni-sys-macros/0.4.1/source/) | 0.4.1 | 间接 | MIT OR Apache-2.0 |
| [js-sys](https://docs.rs/crate/js-sys/0.3.109/source/) | 0.3.109 | 间接 | MIT OR Apache-2.0 |
| [json-patch](https://docs.rs/crate/json-patch/5.0.0/source/) | 5.0.0 | 间接 | MIT/Apache-2.0 |
| [jsonptr](https://docs.rs/crate/jsonptr/0.8.2/source/) | 0.8.2 | 间接 | MIT OR Apache-2.0 |
| [keyboard-types](https://docs.rs/crate/keyboard-types/0.7.0/source/) | 0.7.0 | 间接 | MIT OR Apache-2.0 |
| [keyboard-types](https://docs.rs/crate/keyboard-types/0.8.3/source/) | 0.8.3 | 间接 | MIT OR Apache-2.0 |
| [keyring](https://docs.rs/crate/keyring/3.6.3/source/) | 3.6.3 | 直接 | MIT OR Apache-2.0 |
| [libappindicator](https://docs.rs/crate/libappindicator/0.10.0/source/) | 0.10.0 | 间接 | Apache-2.0 OR MIT |
| [libappindicator-sys](https://docs.rs/crate/libappindicator-sys/0.10.0/source/) | 0.10.0 | 间接 | Apache-2.0 OR MIT |
| [libc](https://docs.rs/crate/libc/0.2.192/source/) | 0.2.192 | 间接 | MIT OR Apache-2.0 |
| [libdbus-sys](https://docs.rs/crate/libdbus-sys/0.2.7/source/) | 0.2.7 | 间接 | Apache-2.0/MIT |
| [libloading](https://docs.rs/crate/libloading/0.9.1/source/) | 0.9.1 | 间接 | ISC |
| [libredox](https://docs.rs/crate/libredox/0.1.25/source/) | 0.1.25 | 间接 | MIT |
| [link-section](https://docs.rs/crate/link-section/0.19.5/source/) | 0.19.5 | 间接 | Apache-2.0 OR MIT |
| [linux-raw-sys](https://docs.rs/crate/linux-raw-sys/0.12.1/source/) | 0.12.1 | 间接 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT |
| [litemap](https://docs.rs/crate/litemap/0.8.3/source/) | 0.8.3 | 间接 | Unicode-3.0 |
| [lock_api](https://docs.rs/crate/lock_api/0.4.14/source/) | 0.4.14 | 间接 | MIT OR Apache-2.0 |
| [log](https://docs.rs/crate/log/0.4.35/source/) | 0.4.35 | 间接 | MIT OR Apache-2.0 |
| [markup5ever](https://docs.rs/crate/markup5ever/0.40.0/source/) | 0.40.0 | 间接 | MIT OR Apache-2.0 |
| [matrixmultiply](https://docs.rs/crate/matrixmultiply/0.3.11/source/) | 0.3.11 | 间接 | MIT/Apache-2.0 |
| [md-5](https://docs.rs/crate/md-5/0.10.6/source/) | 0.10.6 | 直接 | MIT OR Apache-2.0 |
| [memchr](https://docs.rs/crate/memchr/2.8.4/source/) | 2.8.4 | 间接 | Unlicense OR MIT |
| [memoffset](https://docs.rs/crate/memoffset/0.9.1/source/) | 0.9.1 | 间接 | MIT |
| [mime](https://docs.rs/crate/mime/0.3.18/source/) | 0.3.18 | 间接 | MIT OR Apache-2.0 |
| [minisign-verify](https://docs.rs/crate/minisign-verify/0.3.2/source/) | 0.3.2 | 直接 | MIT |
| [miniz_oxide](https://docs.rs/crate/miniz_oxide/0.8.9/source/) | 0.8.9 | 间接 | MIT OR Zlib OR Apache-2.0 |
| [miniz_oxide](https://docs.rs/crate/miniz_oxide/0.9.1/source/) | 0.9.1 | 间接 | MIT OR Zlib OR Apache-2.0 |
| [mio](https://docs.rs/crate/mio/1.2.6/source/) | 1.2.6 | 间接 | MIT |
| [moxcms](https://docs.rs/crate/moxcms/0.8.2/source/) | 0.8.2 | 间接 | BSD-3-Clause OR Apache-2.0 |
| [muda](https://docs.rs/crate/muda/0.22.3/source/) | 0.22.3 | 间接 | Apache-2.0 OR MIT |
| [native-tls](https://docs.rs/crate/native-tls/0.2.18/source/) | 0.2.18 | 间接 | MIT OR Apache-2.0 |
| [ndarray](https://docs.rs/crate/ndarray/0.17.2/source/) | 0.17.2 | 间接 | MIT OR Apache-2.0 |
| [ndk](https://docs.rs/crate/ndk/0.9.0/source/) | 0.9.0 | 间接 | MIT OR Apache-2.0 |
| [ndk-context](https://docs.rs/crate/ndk-context/0.1.1/source/) | 0.1.1 | 间接 | MIT OR Apache-2.0 |
| [ndk-sys](https://docs.rs/crate/ndk-sys/0.6.0+11769913/source/) | 0.6.0+11769913 | 间接 | MIT OR Apache-2.0 |
| [new_debug_unreachable](https://docs.rs/crate/new_debug_unreachable/1.0.6/source/) | 1.0.6 | 间接 | MIT |
| [nix](https://docs.rs/crate/nix/0.31.4/source/) | 0.31.4 | 间接 | MIT |
| [num-complex](https://docs.rs/crate/num-complex/0.4.6/source/) | 0.4.6 | 间接 | MIT OR Apache-2.0 |
| [num-conv](https://docs.rs/crate/num-conv/0.2.2/source/) | 0.2.2 | 间接 | MIT OR Apache-2.0 |
| [num-integer](https://docs.rs/crate/num-integer/0.1.47/source/) | 0.1.47 | 间接 | MIT OR Apache-2.0 |
| [num-traits](https://docs.rs/crate/num-traits/0.2.19/source/) | 0.2.19 | 间接 | MIT OR Apache-2.0 |
| [num_enum](https://docs.rs/crate/num_enum/0.7.7/source/) | 0.7.7 | 间接 | BSD-3-Clause OR MIT OR Apache-2.0 |
| [num_enum_derive](https://docs.rs/crate/num_enum_derive/0.7.7/source/) | 0.7.7 | 间接 | BSD-3-Clause OR MIT OR Apache-2.0 |
| [num_threads](https://docs.rs/crate/num_threads/0.1.8/source/) | 0.1.8 | 间接 | MIT OR Apache-2.0 |
| [objc2](https://docs.rs/crate/objc2/0.6.5/source/) | 0.6.5 | 间接 | MIT |
| [objc2-app-kit](https://docs.rs/crate/objc2-app-kit/0.3.2/source/) | 0.3.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [objc2-cloud-kit](https://docs.rs/crate/objc2-cloud-kit/0.3.2/source/) | 0.3.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [objc2-core-data](https://docs.rs/crate/objc2-core-data/0.3.2/source/) | 0.3.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [objc2-core-foundation](https://docs.rs/crate/objc2-core-foundation/0.3.2/source/) | 0.3.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [objc2-core-graphics](https://docs.rs/crate/objc2-core-graphics/0.3.2/source/) | 0.3.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [objc2-core-image](https://docs.rs/crate/objc2-core-image/0.3.2/source/) | 0.3.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [objc2-core-location](https://docs.rs/crate/objc2-core-location/0.3.2/source/) | 0.3.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [objc2-core-text](https://docs.rs/crate/objc2-core-text/0.3.2/source/) | 0.3.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [objc2-core-video](https://docs.rs/crate/objc2-core-video/0.3.2/source/) | 0.3.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [objc2-encode](https://docs.rs/crate/objc2-encode/4.1.0/source/) | 4.1.0 | 间接 | MIT |
| [objc2-exception-helper](https://docs.rs/crate/objc2-exception-helper/0.1.1/source/) | 0.1.1 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [objc2-foundation](https://docs.rs/crate/objc2-foundation/0.3.2/source/) | 0.3.2 | 间接 | MIT |
| [objc2-io-surface](https://docs.rs/crate/objc2-io-surface/0.3.2/source/) | 0.3.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [objc2-osa-kit](https://docs.rs/crate/objc2-osa-kit/0.3.2/source/) | 0.3.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [objc2-quartz-core](https://docs.rs/crate/objc2-quartz-core/0.3.2/source/) | 0.3.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [objc2-security](https://docs.rs/crate/objc2-security/0.3.2/source/) | 0.3.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [objc2-service-management](https://docs.rs/crate/objc2-service-management/0.3.2/source/) | 0.3.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [objc2-ui-kit](https://docs.rs/crate/objc2-ui-kit/0.3.2/source/) | 0.3.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [objc2-user-notifications](https://docs.rs/crate/objc2-user-notifications/0.3.2/source/) | 0.3.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [objc2-web-kit](https://docs.rs/crate/objc2-web-kit/0.3.2/source/) | 0.3.2 | 间接 | Zlib OR Apache-2.0 OR MIT |
| [once_cell](https://docs.rs/crate/once_cell/1.21.4/source/) | 1.21.4 | 间接 | MIT OR Apache-2.0 |
| [openssl](https://docs.rs/crate/openssl/0.10.83/source/) | 0.10.83 | 间接 | Apache-2.0 |
| [openssl-macros](https://docs.rs/crate/openssl-macros/0.1.2/source/) | 0.1.2 | 间接 | MIT OR Apache-2.0 |
| [openssl-probe](https://docs.rs/crate/openssl-probe/0.2.2/source/) | 0.2.2 | 间接 | MIT OR Apache-2.0 |
| [openssl-sys](https://docs.rs/crate/openssl-sys/0.9.119/source/) | 0.9.119 | 间接 | MIT |
| [option-ext](https://docs.rs/crate/option-ext/0.2.0/source/) | 0.2.0 | 间接 | MPL-2.0 |
| [ordered-stream](https://docs.rs/crate/ordered-stream/0.2.1/source/) | 0.2.1 | 间接 | MIT OR Apache-2.0 |
| [ort](https://docs.rs/crate/ort/2.0.0-rc.12/source/) | 2.0.0-rc.12 | 直接 | MIT OR Apache-2.0 |
| [ort-sys](https://docs.rs/crate/ort-sys/2.0.0-rc.12/source/) | 2.0.0-rc.12 | 间接 | MIT OR Apache-2.0 |
| [os_info](https://docs.rs/crate/os_info/3.15.0/source/) | 3.15.0 | 间接 | MIT |
| [osakit](https://docs.rs/crate/osakit/0.3.1/source/) | 0.3.1 | 间接 | MIT OR Apache-2.0 |
| [pango](https://docs.rs/crate/pango/0.22.9/source/) | 0.22.9 | 间接 | MIT |
| [pango-sys](https://docs.rs/crate/pango-sys/0.22.11/source/) | 0.22.11 | 间接 | MIT |
| [parking](https://docs.rs/crate/parking/2.2.1/source/) | 2.2.1 | 间接 | Apache-2.0 OR MIT |
| [parking_lot](https://docs.rs/crate/parking_lot/0.12.5/source/) | 0.12.5 | 间接 | MIT OR Apache-2.0 |
| [parking_lot_core](https://docs.rs/crate/parking_lot_core/0.9.12/source/) | 0.9.12 | 间接 | MIT OR Apache-2.0 |
| [percent-encoding](https://docs.rs/crate/percent-encoding/2.3.2/source/) | 2.3.2 | 间接 | MIT OR Apache-2.0 |
| [phf](https://docs.rs/crate/phf/0.14.0/source/) | 0.14.0 | 间接 | MIT |
| [phf_codegen](https://docs.rs/crate/phf_codegen/0.14.0/source/) | 0.14.0 | 间接 | MIT |
| [phf_generator](https://docs.rs/crate/phf_generator/0.14.0/source/) | 0.14.0 | 间接 | MIT |
| [phf_macros](https://docs.rs/crate/phf_macros/0.14.0/source/) | 0.14.0 | 间接 | MIT |
| [phf_shared](https://docs.rs/crate/phf_shared/0.14.0/source/) | 0.14.0 | 间接 | MIT |
| [pin-project-lite](https://docs.rs/crate/pin-project-lite/0.2.19/source/) | 0.2.19 | 间接 | Apache-2.0 OR MIT |
| [piper](https://docs.rs/crate/piper/0.2.5/source/) | 0.2.5 | 间接 | MIT OR Apache-2.0 |
| [pkg-config](https://docs.rs/crate/pkg-config/0.3.34/source/) | 0.3.34 | 间接 | MIT OR Apache-2.0 |
| [plist](https://docs.rs/crate/plist/1.11.1/source/) | 1.11.1 | 间接 | MIT |
| [png](https://docs.rs/crate/png/0.18.1/source/) | 0.18.1 | 间接 | MIT OR Apache-2.0 |
| [polling](https://docs.rs/crate/polling/3.12.0/source/) | 3.12.0 | 间接 | Apache-2.0 OR MIT |
| [portable-atomic](https://docs.rs/crate/portable-atomic/1.15.0/source/) | 1.15.0 | 间接 | Apache-2.0 OR MIT |
| [portable-atomic-util](https://docs.rs/crate/portable-atomic-util/0.2.8/source/) | 0.2.8 | 间接 | Apache-2.0 OR MIT |
| [potential_utf](https://docs.rs/crate/potential_utf/0.1.6/source/) | 0.1.6 | 间接 | Unicode-3.0 |
| [powerfmt](https://docs.rs/crate/powerfmt/0.2.1/source/) | 0.2.1 | 间接 | MIT OR Apache-2.0 |
| [precomputed-hash](https://docs.rs/crate/precomputed-hash/0.1.1/source/) | 0.1.1 | 间接 | MIT |
| [proc-macro-crate](https://docs.rs/crate/proc-macro-crate/3.5.0/source/) | 3.5.0 | 间接 | MIT OR Apache-2.0 |
| [proc-macro2](https://docs.rs/crate/proc-macro2/1.0.113/source/) | 1.0.113 | 间接 | MIT OR Apache-2.0 |
| [pxfm](https://docs.rs/crate/pxfm/0.2.5/source/) | 0.2.5 | 间接 | BSD-3-Clause OR Apache-2.0 |
| [quick-error](https://docs.rs/crate/quick-error/2.0.1/source/) | 2.0.1 | 间接 | MIT/Apache-2.0 |
| [quick-xml](https://docs.rs/crate/quick-xml/0.43.0/source/) | 0.43.0 | 间接 | MIT |
| [quote](https://docs.rs/crate/quote/1.0.47/source/) | 1.0.47 | 间接 | MIT OR Apache-2.0 |
| [r-efi](https://docs.rs/crate/r-efi/5.3.0/source/) | 5.3.0 | 间接 | MIT OR Apache-2.0 OR LGPL-2.1-or-later |
| [r-efi](https://docs.rs/crate/r-efi/7.2.0/source/) | 7.2.0 | 间接 | MIT OR Apache-2.0 OR LGPL-2.1-or-later |
| [raw-window-handle](https://docs.rs/crate/raw-window-handle/0.6.2/source/) | 0.6.2 | 间接 | MIT OR Apache-2.0 OR Zlib |
| [rawpointer](https://docs.rs/crate/rawpointer/0.2.1/source/) | 0.2.1 | 间接 | MIT/Apache-2.0 |
| [redox_syscall](https://docs.rs/crate/redox_syscall/0.5.18/source/) | 0.5.18 | 间接 | MIT |
| [redox_users](https://docs.rs/crate/redox_users/0.5.3/source/) | 0.5.3 | 间接 | MIT |
| [regex](https://docs.rs/crate/regex/1.13.2/source/) | 1.13.2 | 间接 | MIT OR Apache-2.0 |
| [regex-automata](https://docs.rs/crate/regex-automata/0.4.19/source/) | 0.4.19 | 间接 | MIT OR Apache-2.0 |
| [regex-syntax](https://docs.rs/crate/regex-syntax/0.8.12/source/) | 0.8.12 | 间接 | MIT OR Apache-2.0 |
| [reqwest](https://docs.rs/crate/reqwest/0.13.6/source/) | 0.13.6 | 直接 | MIT OR Apache-2.0 |
| [rustc-hash](https://docs.rs/crate/rustc-hash/2.1.5/source/) | 2.1.5 | 间接 | Apache-2.0 OR MIT |
| [rustc_version](https://docs.rs/crate/rustc_version/0.4.1/source/) | 0.4.1 | 间接 | MIT OR Apache-2.0 |
| [rustix](https://docs.rs/crate/rustix/1.1.7/source/) | 1.1.7 | 间接 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT |
| [rustls-pki-types](https://docs.rs/crate/rustls-pki-types/1.16.0/source/) | 1.16.0 | 间接 | MIT OR Apache-2.0 |
| [rustversion](https://docs.rs/crate/rustversion/1.0.23/source/) | 1.0.23 | 间接 | MIT OR Apache-2.0 |
| [same-file](https://docs.rs/crate/same-file/1.0.6/source/) | 1.0.6 | 间接 | Unlicense/MIT |
| [schannel](https://docs.rs/crate/schannel/0.1.31/source/) | 0.1.31 | 间接 | MIT |
| [schemars](https://docs.rs/crate/schemars/0.8.22/source/) | 0.8.22 | 间接 | MIT |
| [schemars_derive](https://docs.rs/crate/schemars_derive/0.8.22/source/) | 0.8.22 | 间接 | MIT |
| [scopeguard](https://docs.rs/crate/scopeguard/1.2.0/source/) | 1.2.0 | 间接 | MIT OR Apache-2.0 |
| [security-framework](https://docs.rs/crate/security-framework/2.11.1/source/) | 2.11.1 | 间接 | MIT OR Apache-2.0 |
| [security-framework](https://docs.rs/crate/security-framework/3.7.0/source/) | 3.7.0 | 间接 | MIT OR Apache-2.0 |
| [security-framework-sys](https://docs.rs/crate/security-framework-sys/2.17.0/source/) | 2.17.0 | 间接 | MIT OR Apache-2.0 |
| [selectors](https://docs.rs/crate/selectors/0.41.0/source/) | 0.41.0 | 间接 | MPL-2.0 |
| [semver](https://docs.rs/crate/semver/1.0.28/source/) | 1.0.28 | 间接 | MIT OR Apache-2.0 |
| [serde](https://docs.rs/crate/serde/1.0.230/source/) | 1.0.230 | 直接 | MIT OR Apache-2.0 |
| [serde-untagged](https://docs.rs/crate/serde-untagged/0.1.9/source/) | 0.1.9 | 间接 | MIT OR Apache-2.0 |
| [serde_core](https://docs.rs/crate/serde_core/1.0.230/source/) | 1.0.230 | 间接 | MIT OR Apache-2.0 |
| [serde_derive](https://docs.rs/crate/serde_derive/1.0.230/source/) | 1.0.230 | 间接 | MIT OR Apache-2.0 |
| [serde_derive_internals](https://docs.rs/crate/serde_derive_internals/0.29.1/source/) | 0.29.1 | 间接 | MIT OR Apache-2.0 |
| [serde_json](https://docs.rs/crate/serde_json/1.0.158/source/) | 1.0.158 | 直接 | MIT OR Apache-2.0 |
| [serde_repr](https://docs.rs/crate/serde_repr/0.1.21/source/) | 0.1.21 | 间接 | MIT OR Apache-2.0 |
| [serde_spanned](https://docs.rs/crate/serde_spanned/1.1.3/source/) | 1.1.3 | 间接 | MIT OR Apache-2.0 |
| [serde_with](https://docs.rs/crate/serde_with/3.25.0/source/) | 3.25.0 | 间接 | MIT OR Apache-2.0 |
| [serde_with_macros](https://docs.rs/crate/serde_with_macros/3.25.0/source/) | 3.25.0 | 间接 | MIT OR Apache-2.0 |
| [serialize-to-javascript](https://docs.rs/crate/serialize-to-javascript/0.1.2/source/) | 0.1.2 | 间接 | MIT OR Apache-2.0 |
| [serialize-to-javascript-impl](https://docs.rs/crate/serialize-to-javascript-impl/0.1.2/source/) | 0.1.2 | 间接 | MIT OR Apache-2.0 |
| [servo_arc](https://docs.rs/crate/servo_arc/0.5.0/source/) | 0.5.0 | 间接 | MIT OR Apache-2.0 |
| [sha2](https://docs.rs/crate/sha2/0.10.9/source/) | 0.10.9 | 直接 | MIT OR Apache-2.0 |
| [sha2](https://docs.rs/crate/sha2/0.11.3/source/) | 0.11.3 | 间接 | MIT OR Apache-2.0 |
| [shlex](https://docs.rs/crate/shlex/2.0.1/source/) | 2.0.1 | 间接 | MIT OR Apache-2.0 |
| [signal-hook-registry](https://docs.rs/crate/signal-hook-registry/1.4.9/source/) | 1.4.9 | 间接 | MIT OR Apache-2.0 |
| [simd-adler32](https://docs.rs/crate/simd-adler32/0.3.10/source/) | 0.3.10 | 间接 | MIT |
| [siphasher](https://docs.rs/crate/siphasher/1.0.6/source/) | 1.0.6 | 间接 | MIT OR Apache-2.0 |
| [sirocco](https://docs.rs/crate/sirocco/0.4.3/source/) | 0.4.3 | 间接 | MIT OR Apache-2.0 |
| [slab](https://docs.rs/crate/slab/0.4.12/source/) | 0.4.12 | 间接 | MIT |
| [smallvec](https://docs.rs/crate/smallvec/1.16.8/source/) | 1.16.8 | 间接 | MIT OR Apache-2.0 |
| [smappservice-rs](https://docs.rs/crate/smappservice-rs/0.1.3/source/) | 0.1.3 | 间接 | MIT |
| [socket2](https://docs.rs/crate/socket2/0.6.7/source/) | 0.6.7 | 间接 | MIT OR Apache-2.0 |
| [soup3](https://docs.rs/crate/soup3/0.9.0/source/) | 0.9.0 | 间接 | MIT |
| [soup3-sys](https://docs.rs/crate/soup3-sys/0.9.0/source/) | 0.9.0 | 间接 | MIT |
| [stable_deref_trait](https://docs.rs/crate/stable_deref_trait/1.2.1/source/) | 1.2.1 | 间接 | MIT OR Apache-2.0 |
| [static_vcruntime](https://docs.rs/crate/static_vcruntime/3.0.0/source/) | 3.0.0 | 间接 | MIT OR Apache-2.0 OR Zlib |
| [string_cache](https://docs.rs/crate/string_cache/0.11.0/source/) | 0.11.0 | 间接 | MIT OR Apache-2.0 |
| [string_cache_codegen](https://docs.rs/crate/string_cache_codegen/0.11.2/source/) | 0.11.2 | 间接 | MIT OR Apache-2.0 |
| [strsim](https://docs.rs/crate/strsim/0.11.1/source/) | 0.11.1 | 间接 | MIT |
| [swift-rs](https://docs.rs/crate/swift-rs/1.0.9/source/) | 1.0.9 | 间接 | MIT OR Apache-2.0 |
| [syn](https://docs.rs/crate/syn/2.0.119/source/) | 2.0.119 | 间接 | MIT OR Apache-2.0 |
| [syn](https://docs.rs/crate/syn/3.0.14/source/) | 3.0.14 | 间接 | MIT OR Apache-2.0 |
| [sync_wrapper](https://docs.rs/crate/sync_wrapper/1.0.3/source/) | 1.0.3 | 间接 | Apache-2.0 |
| [synstructure](https://docs.rs/crate/synstructure/0.14.0/source/) | 0.14.0 | 间接 | MIT |
| [system-configuration](https://docs.rs/crate/system-configuration/0.8.0/source/) | 0.8.0 | 间接 | MIT OR Apache-2.0 |
| [system-configuration-sys](https://docs.rs/crate/system-configuration-sys/0.6.0/source/) | 0.6.0 | 间接 | MIT OR Apache-2.0 |
| [system-deps](https://docs.rs/crate/system-deps/7.0.8/source/) | 7.0.8 | 间接 | MIT OR Apache-2.0 |
| [system-deps](https://docs.rs/crate/system-deps/9.0.1/source/) | 9.0.1 | 间接 | MIT OR Apache-2.0 |
| [tao](https://docs.rs/crate/tao/0.38.1/source/) | 0.38.1 | 间接 | Apache-2.0 |
| [tao-macros](https://docs.rs/crate/tao-macros/0.1.4/source/) | 0.1.4 | 间接 | MIT OR Apache-2.0 |
| [tar](https://docs.rs/crate/tar/0.4.47/source/) | 0.4.47 | 间接 | MIT OR Apache-2.0 |
| [target-lexicon](https://docs.rs/crate/target-lexicon/0.13.5/source/) | 0.13.5 | 间接 | Apache-2.0 WITH LLVM-exception |
| [tauri](https://docs.rs/crate/tauri/2.13.1/source/) | 2.13.1 | 直接 | Apache-2.0 OR MIT |
| [tauri-build](https://docs.rs/crate/tauri-build/2.8.1/source/) | 2.8.1 | 直接 | Apache-2.0 OR MIT |
| [tauri-codegen](https://docs.rs/crate/tauri-codegen/2.8.1/source/) | 2.8.1 | 间接 | Apache-2.0 OR MIT |
| [tauri-macros](https://docs.rs/crate/tauri-macros/2.8.1/source/) | 2.8.1 | 间接 | Apache-2.0 OR MIT |
| [tauri-plugin](https://docs.rs/crate/tauri-plugin/2.8.1/source/) | 2.8.1 | 间接 | Apache-2.0 OR MIT |
| [tauri-plugin-autostart](https://docs.rs/crate/tauri-plugin-autostart/2.7.0/source/) | 2.7.0 | 直接 | Apache-2.0 OR MIT |
| [tauri-plugin-global-shortcut](https://docs.rs/crate/tauri-plugin-global-shortcut/2.4.1/source/) | 2.4.1 | 直接 | Apache-2.0 OR MIT |
| [tauri-plugin-single-instance](https://docs.rs/crate/tauri-plugin-single-instance/2.5.5/source/) | 2.5.5 | 直接 | Apache-2.0 OR MIT |
| [tauri-plugin-updater](https://docs.rs/crate/tauri-plugin-updater/2.14.1/source/) | 2.14.1 | 直接 | Apache-2.0 OR MIT |
| [tauri-runtime](https://docs.rs/crate/tauri-runtime/2.13.1/source/) | 2.13.1 | 间接 | Apache-2.0 OR MIT |
| [tauri-runtime-wry](https://docs.rs/crate/tauri-runtime-wry/2.14.0/source/) | 2.14.0 | 间接 | Apache-2.0 OR MIT |
| [tauri-utils](https://docs.rs/crate/tauri-utils/2.11.1/source/) | 2.11.1 | 间接 | Apache-2.0 OR MIT |
| [tauri-winres](https://docs.rs/crate/tauri-winres/0.3.7/source/) | 0.3.7 | 间接 | MIT |
| [tempfile](https://docs.rs/crate/tempfile/3.27.0/source/) | 3.27.0 | 直接 | MIT OR Apache-2.0 |
| [tendril](https://docs.rs/crate/tendril/0.5.1/source/) | 0.5.1 | 间接 | MIT OR Apache-2.0 |
| [thiserror](https://docs.rs/crate/thiserror/1.0.69/source/) | 1.0.69 | 间接 | MIT OR Apache-2.0 |
| [thiserror](https://docs.rs/crate/thiserror/2.0.28/source/) | 2.0.28 | 间接 | MIT OR Apache-2.0 |
| [thiserror-impl](https://docs.rs/crate/thiserror-impl/1.0.69/source/) | 1.0.69 | 间接 | MIT OR Apache-2.0 |
| [thiserror-impl](https://docs.rs/crate/thiserror-impl/2.0.28/source/) | 2.0.28 | 间接 | MIT OR Apache-2.0 |
| [tiff](https://docs.rs/crate/tiff/0.11.3/source/) | 0.11.3 | 间接 | MIT |
| [time](https://docs.rs/crate/time/0.3.55/source/) | 0.3.55 | 直接 | MIT OR Apache-2.0 |
| [time-core](https://docs.rs/crate/time-core/0.1.9/source/) | 0.1.9 | 间接 | MIT OR Apache-2.0 |
| [time-macros](https://docs.rs/crate/time-macros/0.2.32/source/) | 0.2.32 | 间接 | MIT OR Apache-2.0 |
| [tinystr](https://docs.rs/crate/tinystr/0.8.5/source/) | 0.8.5 | 间接 | Unicode-3.0 |
| [tokio](https://docs.rs/crate/tokio/1.55.1/source/) | 1.55.1 | 直接 | MIT |
| [tokio-macros](https://docs.rs/crate/tokio-macros/2.7.2/source/) | 2.7.2 | 间接 | MIT |
| [tokio-native-tls](https://docs.rs/crate/tokio-native-tls/0.3.1/source/) | 0.3.1 | 间接 | MIT |
| [tokio-util](https://docs.rs/crate/tokio-util/0.7.20/source/) | 0.7.20 | 间接 | MIT |
| [toml](https://docs.rs/crate/toml/1.2.3+spec-1.1.0/source/) | 1.2.3+spec-1.1.0 | 间接 | MIT OR Apache-2.0 |
| [toml_datetime](https://docs.rs/crate/toml_datetime/1.1.3+spec-1.1.0/source/) | 1.1.3+spec-1.1.0 | 间接 | MIT OR Apache-2.0 |
| [toml_edit](https://docs.rs/crate/toml_edit/0.25.22+spec-1.1.0/source/) | 0.25.22+spec-1.1.0 | 间接 | MIT OR Apache-2.0 |
| [toml_parser](https://docs.rs/crate/toml_parser/1.1.7+spec-1.1.0/source/) | 1.1.7+spec-1.1.0 | 间接 | MIT OR Apache-2.0 |
| [toml_writer](https://docs.rs/crate/toml_writer/1.2.0+spec-1.1.0/source/) | 1.2.0+spec-1.1.0 | 间接 | MIT OR Apache-2.0 |
| [tower](https://docs.rs/crate/tower/0.5.3/source/) | 0.5.3 | 间接 | MIT |
| [tower-http](https://docs.rs/crate/tower-http/0.7.1/source/) | 0.7.1 | 间接 | MIT |
| [tower-layer](https://docs.rs/crate/tower-layer/0.3.3/source/) | 0.3.3 | 间接 | MIT |
| [tower-service](https://docs.rs/crate/tower-service/0.3.3/source/) | 0.3.3 | 间接 | MIT |
| [tracing](https://docs.rs/crate/tracing/0.1.45/source/) | 0.1.45 | 间接 | MIT |
| [tracing-attributes](https://docs.rs/crate/tracing-attributes/0.1.32/source/) | 0.1.32 | 间接 | MIT |
| [tracing-core](https://docs.rs/crate/tracing-core/0.1.37/source/) | 0.1.37 | 间接 | MIT |
| [tray-icon](https://docs.rs/crate/tray-icon/0.27.0/source/) | 0.27.0 | 间接 | MIT OR Apache-2.0 |
| [try-lock](https://docs.rs/crate/try-lock/0.2.5/source/) | 0.2.5 | 间接 | MIT |
| [typeid](https://docs.rs/crate/typeid/1.0.3/source/) | 1.0.3 | 间接 | MIT OR Apache-2.0 |
| [typenum](https://docs.rs/crate/typenum/1.20.1/source/) | 1.20.1 | 间接 | MIT OR Apache-2.0 |
| [uds_windows](https://docs.rs/crate/uds_windows/1.2.1/source/) | 1.2.1 | 间接 | MIT |
| [unicode-ident](https://docs.rs/crate/unicode-ident/1.0.27/source/) | 1.0.27 | 间接 | (MIT OR Apache-2.0) AND Unicode-3.0 |
| [unicode-segmentation](https://docs.rs/crate/unicode-segmentation/1.14.0/source/) | 1.14.0 | 间接 | MIT OR Apache-2.0 |
| [url](https://docs.rs/crate/url/2.5.9/source/) | 2.5.9 | 间接 | MIT OR Apache-2.0 |
| [urlpattern](https://docs.rs/crate/urlpattern/0.6.0/source/) | 0.6.0 | 间接 | MIT |
| [utf8_iter](https://docs.rs/crate/utf8_iter/1.1.0/source/) | 1.1.0 | 间接 | Apache-2.0 OR MIT |
| [utf_types](https://docs.rs/crate/utf_types/1.0.0/source/) | 1.0.0 | 间接 | Apache-2.0 OR MIT |
| [uuid](https://docs.rs/crate/uuid/1.30.1/source/) | 1.30.1 | 直接 | Apache-2.0 OR MIT |
| [vcpkg](https://docs.rs/crate/vcpkg/0.2.15/source/) | 0.2.15 | 间接 | MIT/Apache-2.0 |
| [version-compare](https://docs.rs/crate/version-compare/0.2.2/source/) | 0.2.2 | 间接 | MIT |
| [version_check](https://docs.rs/crate/version_check/0.9.5/source/) | 0.9.5 | 间接 | MIT/Apache-2.0 |
| [vswhom](https://docs.rs/crate/vswhom/0.1.0/source/) | 0.1.0 | 间接 | MIT |
| [vswhom-sys](https://docs.rs/crate/vswhom-sys/0.1.3/source/) | 0.1.3 | 间接 | MIT |
| [walkdir](https://docs.rs/crate/walkdir/2.5.1/source/) | 2.5.1 | 间接 | Unlicense/MIT |
| [want](https://docs.rs/crate/want/0.3.2/source/) | 0.3.2 | 间接 | MIT |
| [wasi](https://docs.rs/crate/wasi/0.11.1+wasi-snapshot-preview1/source/) | 0.11.1+wasi-snapshot-preview1 | 间接 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT |
| [wasip2](https://docs.rs/crate/wasip2/1.0.4+wasi-0.2.12/source/) | 1.0.4+wasi-0.2.12 | 间接 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT |
| [wasm-bindgen](https://docs.rs/crate/wasm-bindgen/0.2.132/source/) | 0.2.132 | 间接 | MIT OR Apache-2.0 |
| [wasm-bindgen-futures](https://docs.rs/crate/wasm-bindgen-futures/0.4.82/source/) | 0.4.82 | 间接 | MIT OR Apache-2.0 |
| [wasm-bindgen-macro](https://docs.rs/crate/wasm-bindgen-macro/0.2.132/source/) | 0.2.132 | 间接 | MIT OR Apache-2.0 |
| [wasm-bindgen-macro-support](https://docs.rs/crate/wasm-bindgen-macro-support/0.2.132/source/) | 0.2.132 | 间接 | MIT OR Apache-2.0 |
| [wasm-bindgen-shared](https://docs.rs/crate/wasm-bindgen-shared/0.2.132/source/) | 0.2.132 | 间接 | MIT OR Apache-2.0 |
| [wasm-streams](https://docs.rs/crate/wasm-streams/0.5.0/source/) | 0.5.0 | 间接 | MIT OR Apache-2.0 |
| [web-sys](https://docs.rs/crate/web-sys/0.3.109/source/) | 0.3.109 | 间接 | MIT OR Apache-2.0 |
| [web-time](https://docs.rs/crate/web-time/1.1.0/source/) | 1.1.0 | 间接 | MIT OR Apache-2.0 |
| [web_atoms](https://docs.rs/crate/web_atoms/0.3.0/source/) | 0.3.0 | 间接 | MIT OR Apache-2.0 |
| [webkit2gtk](https://docs.rs/crate/webkit2gtk/3.1.0/source/) | 3.1.0 | 间接 | MIT |
| [webkit2gtk-sys](https://docs.rs/crate/webkit2gtk-sys/3.1.0/source/) | 3.1.0 | 间接 | MIT |
| [webview2-com](https://docs.rs/crate/webview2-com/0.39.1/source/) | 0.39.1 | 间接 | MIT |
| [webview2-com-macros](https://docs.rs/crate/webview2-com-macros/0.8.1/source/) | 0.8.1 | 间接 | MIT |
| [webview2-com-sys](https://docs.rs/crate/webview2-com-sys/0.39.1/source/) | 0.39.1 | 间接 | MIT |
| [weezl](https://docs.rs/crate/weezl/0.1.12/source/) | 0.1.12 | 间接 | MIT OR Apache-2.0 |
| [winapi](https://docs.rs/crate/winapi/0.3.9/source/) | 0.3.9 | 间接 | MIT/Apache-2.0 |
| [winapi-i686-pc-windows-gnu](https://docs.rs/crate/winapi-i686-pc-windows-gnu/0.4.0/source/) | 0.4.0 | 间接 | MIT/Apache-2.0 |
| [winapi-util](https://docs.rs/crate/winapi-util/0.1.11/source/) | 0.1.11 | 间接 | Unlicense OR MIT |
| [winapi-x86_64-pc-windows-gnu](https://docs.rs/crate/winapi-x86_64-pc-windows-gnu/0.4.0/source/) | 0.4.0 | 间接 | MIT/Apache-2.0 |
| [window-vibrancy](https://docs.rs/crate/window-vibrancy/0.8.1/source/) | 0.8.1 | 间接 | Apache-2.0 OR MIT |
| [windows](https://docs.rs/crate/windows/0.62.2/source/) | 0.62.2 | 直接 | MIT OR Apache-2.0 |
| [windows-collections](https://docs.rs/crate/windows-collections/0.3.2/source/) | 0.3.2 | 间接 | MIT OR Apache-2.0 |
| [windows-core](https://docs.rs/crate/windows-core/0.62.2/source/) | 0.62.2 | 间接 | MIT OR Apache-2.0 |
| [windows-future](https://docs.rs/crate/windows-future/0.3.2/source/) | 0.3.2 | 间接 | MIT OR Apache-2.0 |
| [windows-implement](https://docs.rs/crate/windows-implement/0.60.2/source/) | 0.60.2 | 间接 | MIT OR Apache-2.0 |
| [windows-interface](https://docs.rs/crate/windows-interface/0.59.3/source/) | 0.59.3 | 间接 | MIT OR Apache-2.0 |
| [windows-link](https://docs.rs/crate/windows-link/0.2.1/source/) | 0.2.1 | 间接 | MIT OR Apache-2.0 |
| [windows-link](https://docs.rs/crate/windows-link/0.101.0/source/) | 0.101.0 | 间接 | MIT OR Apache-2.0 |
| [windows-numerics](https://docs.rs/crate/windows-numerics/0.3.1/source/) | 0.3.1 | 间接 | MIT OR Apache-2.0 |
| [windows-registry](https://docs.rs/crate/windows-registry/0.6.1/source/) | 0.6.1 | 间接 | MIT OR Apache-2.0 |
| [windows-result](https://docs.rs/crate/windows-result/0.4.1/source/) | 0.4.1 | 间接 | MIT OR Apache-2.0 |
| [windows-strings](https://docs.rs/crate/windows-strings/0.5.1/source/) | 0.5.1 | 间接 | MIT OR Apache-2.0 |
| [windows-sys](https://docs.rs/crate/windows-sys/0.45.0/source/) | 0.45.0 | 间接 | MIT OR Apache-2.0 |
| [windows-sys](https://docs.rs/crate/windows-sys/0.59.0/source/) | 0.59.0 | 间接 | MIT OR Apache-2.0 |
| [windows-sys](https://docs.rs/crate/windows-sys/0.60.2/source/) | 0.60.2 | 间接 | MIT OR Apache-2.0 |
| [windows-sys](https://docs.rs/crate/windows-sys/0.61.2/source/) | 0.61.2 | 直接 | MIT OR Apache-2.0 |
| [windows-sys](https://docs.rs/crate/windows-sys/0.101.0/source/) | 0.101.0 | 间接 | MIT OR Apache-2.0 |
| [windows-targets](https://docs.rs/crate/windows-targets/0.42.2/source/) | 0.42.2 | 间接 | MIT OR Apache-2.0 |
| [windows-targets](https://docs.rs/crate/windows-targets/0.52.6/source/) | 0.52.6 | 间接 | MIT OR Apache-2.0 |
| [windows-targets](https://docs.rs/crate/windows-targets/0.53.5/source/) | 0.53.5 | 间接 | MIT OR Apache-2.0 |
| [windows-threading](https://docs.rs/crate/windows-threading/0.2.1/source/) | 0.2.1 | 间接 | MIT OR Apache-2.0 |
| [windows-version](https://docs.rs/crate/windows-version/0.1.7/source/) | 0.1.7 | 间接 | MIT OR Apache-2.0 |
| [windows_aarch64_gnullvm](https://docs.rs/crate/windows_aarch64_gnullvm/0.42.2/source/) | 0.42.2 | 间接 | MIT OR Apache-2.0 |
| [windows_aarch64_gnullvm](https://docs.rs/crate/windows_aarch64_gnullvm/0.52.6/source/) | 0.52.6 | 间接 | MIT OR Apache-2.0 |
| [windows_aarch64_gnullvm](https://docs.rs/crate/windows_aarch64_gnullvm/0.53.1/source/) | 0.53.1 | 间接 | MIT OR Apache-2.0 |
| [windows_aarch64_msvc](https://docs.rs/crate/windows_aarch64_msvc/0.42.2/source/) | 0.42.2 | 间接 | MIT OR Apache-2.0 |
| [windows_aarch64_msvc](https://docs.rs/crate/windows_aarch64_msvc/0.52.6/source/) | 0.52.6 | 间接 | MIT OR Apache-2.0 |
| [windows_aarch64_msvc](https://docs.rs/crate/windows_aarch64_msvc/0.53.1/source/) | 0.53.1 | 间接 | MIT OR Apache-2.0 |
| [windows_i686_gnu](https://docs.rs/crate/windows_i686_gnu/0.42.2/source/) | 0.42.2 | 间接 | MIT OR Apache-2.0 |
| [windows_i686_gnu](https://docs.rs/crate/windows_i686_gnu/0.52.6/source/) | 0.52.6 | 间接 | MIT OR Apache-2.0 |
| [windows_i686_gnu](https://docs.rs/crate/windows_i686_gnu/0.53.1/source/) | 0.53.1 | 间接 | MIT OR Apache-2.0 |
| [windows_i686_gnullvm](https://docs.rs/crate/windows_i686_gnullvm/0.52.6/source/) | 0.52.6 | 间接 | MIT OR Apache-2.0 |
| [windows_i686_gnullvm](https://docs.rs/crate/windows_i686_gnullvm/0.53.1/source/) | 0.53.1 | 间接 | MIT OR Apache-2.0 |
| [windows_i686_msvc](https://docs.rs/crate/windows_i686_msvc/0.42.2/source/) | 0.42.2 | 间接 | MIT OR Apache-2.0 |
| [windows_i686_msvc](https://docs.rs/crate/windows_i686_msvc/0.52.6/source/) | 0.52.6 | 间接 | MIT OR Apache-2.0 |
| [windows_i686_msvc](https://docs.rs/crate/windows_i686_msvc/0.53.1/source/) | 0.53.1 | 间接 | MIT OR Apache-2.0 |
| [windows_x86_64_gnu](https://docs.rs/crate/windows_x86_64_gnu/0.42.2/source/) | 0.42.2 | 间接 | MIT OR Apache-2.0 |
| [windows_x86_64_gnu](https://docs.rs/crate/windows_x86_64_gnu/0.52.6/source/) | 0.52.6 | 间接 | MIT OR Apache-2.0 |
| [windows_x86_64_gnu](https://docs.rs/crate/windows_x86_64_gnu/0.53.1/source/) | 0.53.1 | 间接 | MIT OR Apache-2.0 |
| [windows_x86_64_gnullvm](https://docs.rs/crate/windows_x86_64_gnullvm/0.42.2/source/) | 0.42.2 | 间接 | MIT OR Apache-2.0 |
| [windows_x86_64_gnullvm](https://docs.rs/crate/windows_x86_64_gnullvm/0.52.6/source/) | 0.52.6 | 间接 | MIT OR Apache-2.0 |
| [windows_x86_64_gnullvm](https://docs.rs/crate/windows_x86_64_gnullvm/0.53.1/source/) | 0.53.1 | 间接 | MIT OR Apache-2.0 |
| [windows_x86_64_msvc](https://docs.rs/crate/windows_x86_64_msvc/0.42.2/source/) | 0.42.2 | 间接 | MIT OR Apache-2.0 |
| [windows_x86_64_msvc](https://docs.rs/crate/windows_x86_64_msvc/0.52.6/source/) | 0.52.6 | 间接 | MIT OR Apache-2.0 |
| [windows_x86_64_msvc](https://docs.rs/crate/windows_x86_64_msvc/0.53.1/source/) | 0.53.1 | 间接 | MIT OR Apache-2.0 |
| [winnow](https://docs.rs/crate/winnow/1.0.5/source/) | 1.0.5 | 间接 | MIT |
| [winreg](https://docs.rs/crate/winreg/0.56.0/source/) | 0.56.0 | 间接 | MIT |
| [wit-bindgen](https://docs.rs/crate/wit-bindgen/0.57.1/source/) | 0.57.1 | 间接 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT |
| [writeable](https://docs.rs/crate/writeable/0.6.4/source/) | 0.6.4 | 间接 | Unicode-3.0 |
| [wry](https://docs.rs/crate/wry/0.58.3/source/) | 0.58.3 | 间接 | Apache-2.0 OR MIT |
| [x11](https://docs.rs/crate/x11/2.21.0/source/) | 2.21.0 | 间接 | MIT |
| [x11-dl](https://docs.rs/crate/x11-dl/2.21.0/source/) | 2.21.0 | 间接 | MIT |
| [x11rb](https://docs.rs/crate/x11rb/0.13.2/source/) | 0.13.2 | 间接 | MIT OR Apache-2.0 |
| [x11rb-protocol](https://docs.rs/crate/x11rb-protocol/0.13.2/source/) | 0.13.2 | 间接 | MIT OR Apache-2.0 |
| [xattr](https://docs.rs/crate/xattr/1.7.0/source/) | 1.7.0 | 间接 | MIT OR Apache-2.0 |
| [xkeysym](https://docs.rs/crate/xkeysym/0.2.1/source/) | 0.2.1 | 间接 | MIT OR Apache-2.0 OR Zlib |
| [yoke](https://docs.rs/crate/yoke/0.8.4/source/) | 0.8.4 | 间接 | Unicode-3.0 |
| [yoke-derive](https://docs.rs/crate/yoke-derive/0.8.4/source/) | 0.8.4 | 间接 | Unicode-3.0 |
| [zbus](https://docs.rs/crate/zbus/5.19.2/source/) | 5.19.2 | 间接 | MIT |
| [zbus_macros](https://docs.rs/crate/zbus_macros/5.19.2/source/) | 5.19.2 | 间接 | MIT |
| [zbus_names](https://docs.rs/crate/zbus_names/4.3.5/source/) | 4.3.5 | 间接 | MIT |
| [zcheapstr](https://docs.rs/crate/zcheapstr/1.4.0/source/) | 1.4.0 | 间接 | MIT |
| [zerocopy](https://docs.rs/crate/zerocopy/0.8.66/source/) | 0.8.66 | 间接 | BSD-2-Clause OR Apache-2.0 OR MIT |
| [zerocopy-derive](https://docs.rs/crate/zerocopy-derive/0.8.66/source/) | 0.8.66 | 间接 | BSD-2-Clause OR Apache-2.0 OR MIT |
| [zerofrom](https://docs.rs/crate/zerofrom/0.1.8/source/) | 0.1.8 | 间接 | Unicode-3.0 |
| [zerofrom-derive](https://docs.rs/crate/zerofrom-derive/0.1.8/source/) | 0.1.8 | 间接 | Unicode-3.0 |
| [zeroize](https://docs.rs/crate/zeroize/1.9.2/source/) | 1.9.2 | 间接 | Apache-2.0 OR MIT |
| [zerotrie](https://docs.rs/crate/zerotrie/0.2.5/source/) | 0.2.5 | 间接 | Unicode-3.0 |
| [zerovec](https://docs.rs/crate/zerovec/0.11.9/source/) | 0.11.9 | 间接 | Unicode-3.0 |
| [zerovec-derive](https://docs.rs/crate/zerovec-derive/0.11.7/source/) | 0.11.7 | 间接 | Unicode-3.0 |
| [zlib-rs](https://docs.rs/crate/zlib-rs/0.6.10/source/) | 0.6.10 | 间接 | Zlib |
| [zmij](https://docs.rs/crate/zmij/1.0.23/source/) | 1.0.23 | 间接 | MIT |
| [zune-core](https://docs.rs/crate/zune-core/0.5.6/source/) | 0.5.6 | 间接 | MIT OR Apache-2.0 OR Zlib |
| [zune-jpeg](https://docs.rs/crate/zune-jpeg/0.5.19/source/) | 0.5.19 | 间接 | MIT OR Apache-2.0 OR Zlib |
| [zvariant](https://docs.rs/crate/zvariant/5.15.2/source/) | 5.15.2 | 间接 | MIT |
| [zvariant_derive](https://docs.rs/crate/zvariant_derive/5.15.1/source/) | 5.15.1 | 间接 | MIT |
| [zvariant_utils](https://docs.rs/crate/zvariant_utils/4.2.1/source/) | 4.2.1 | 间接 | MIT |
