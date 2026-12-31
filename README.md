# SnapInk（瞬墨）

Windows x64 上的托盘截屏、批注和翻译工具，版本 0.1.0。启动后不弹主窗口。右击托盘图标可进入设置、输入翻译、贴图历史或退出。

## 快速使用

| 默认快捷键 | 操作 |
|---|---|
| F1 | 截取多屏桌面，吸附窗口边界，标注后复制、保存或贴图 |
| F3 | 隐藏或恢复全部贴图。没有贴图时尝试贴出剪贴板图片 |
| Alt+D | 开关 Epic Pen 风格的实时屏幕批注。通过工具条在绘制和鼠标穿透之间切换 |
| Alt+T | 框选后进入有道式截屏翻译，支持原图覆盖、对照阅读和译文贴图 |
| Alt+O | 框选后识别文字 |

贴图支持独立移动、调节透明度和鼠标穿透。批注支持透明背景、白板、黑板和带笔迹截屏。热键冲突时可通过托盘进入设置并更换组合键。登录时静默自启可在设置中开启。

## 识字和翻译的数据流

- **本地识字**。首次在设置中下载约 15.6 MB 的 PP-OCRv4 检测模型、识别模型和字典，之后可离线识字。模型位于应用数据目录的 `models/ocr/`，按需加载，空闲五分钟后由每 30 秒一次的检查释放。模型不打入安装包。
- **离线 OCR 加文本翻译**。本地识别文字与坐标，按文本块 ID 向所选文本模型请求翻译。发送的是识别出的文字。只使用离线识字时无需模型服务密钥。
- **视觉模型直译**。将选区图片发给配置的视觉服务。包含敏感信息的图片请先确认服务和选区。未设置独立视觉提供方时回退到当前提供方，所选模型必须支持图像输入。
- **输入翻译**。从托盘打开，使用 OpenAI 兼容接口流式显示结果。内置 DeepSeek、通义千问、智谱 GLM、Kimi、火山方舟、硅基流动和本地 Ollama 预设。先确认服务地址、模型名与账户权限，再保存密钥并测试连接。预设的模型名可按实际接入点调整。

非敏感配置保存在应用配置目录的 `config.json`。Windows 通过 keyring 使用系统凭据管理器（DPAPI 保护），密钥按提供方和服务来源隔离。请勿把密钥填进提示词或地址。崩溃钩子只将版本号和 panic 源码位置追加到应用日志目录的 `panic.log`。

可用 `SNAPINK_OCR_DET_URL`、`SNAPINK_OCR_REC_URL`、`SNAPINK_OCR_DICT_URL` 指定 HTTPS 镜像。仅本机 localhost 与 127.0.0.1 可使用 HTTP。镜像文件必须匹配[内置大小与 SHA-256](src-tauri/src/ocr.rs)。

## 本地开发和构建

需要 Node.js 22.12+、npm、Rust stable MSVC x64、rustfmt、Visual Studio 2022 C++ 桌面生成工具、Windows SDK 和 WebView2。首次构建需要联网获取依赖及 ONNX Runtime，制作安装包时还会下载 NSIS 工具。

在仓库根目录使用 PowerShell。标准 MSVC 开发环境直接运行下列命令。若使用本项目验证机上的便携工具链，先在当前会话执行 `. ./scripts/msvc.ps1`，脚本依赖该机器特定的 SDK 和工具链路径。

```powershell
npm ci
npm run tauri -- dev
```

退出托盘程序后再构建，避免正在运行的进程占用文件。只预览前端可运行 `npm run dev` 后打开 http://127.0.0.1:1420/#settings ，浏览器预览无法验证系统热键和真实桌面操作。

```powershell
npx tsc --noEmit
npm run build
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo test --locked --manifest-path src-tauri/Cargo.toml
npx tauri build --debug --no-bundle
npx tauri build
```

Release 程序为 `src-tauri/target/release/snapink.exe`。中英文 NSIS 安装程序位于 `src-tauri/target/release/bundle/nsis/`，按当前用户安装。默认测试跳过依赖交互桌面、凭据库和真实模型下载的用例。真实模型测试需要将 `SNAPINK_OCR_FIXTURE` 指向含 `test.png` 的绝对目录，图中需有清晰的数字 123，再运行 `cargo test --manifest-path src-tauri/Cargo.toml real_model_fixture -- --ignored`。

## 架构与移植

React 19、严格 TypeScript 和 Vite 提供独立窗口视图。Tauri 2 负责预热窗口、单实例、全局快捷键和系统托盘。[IPC 契约](docs/IPC-CONTRACT.md) 定义命令、事件和二进制帧协议。截屏与批注开启时重新枚举物理显示器，支持负坐标与不同 DPI。帧缓存限制为 16 帧、总计 128 MiB，活动帧由窗口显式释放。

[platform/](src-tauri/src/platform/) 用 ScreenCapturer、WindowDetector、OverlayController、Clipboard 和 SecretStore 隔离系统能力。macOS 目前是占位实现，未完成桌面适配。移植时在 macos.rs 实现显示器与屏幕录制授权、窗口枚举与辅助功能授权、浮层焦点及穿透、剪贴板和 Keychain，再验证 Retina 坐标、快捷键与窗口生命周期，并为 macOS 单独指定打包目标。

## 许可

SnapInk 采用 [MIT](LICENSE) 许可。依赖和模型受各自许可约束，见[第三方许可清单](THIRD_PARTY_LICENSES.md)。
