# SnapInk（瞬墨）

Windows x64 上的托盘截屏、批注和翻译工具。**v0.3.3** 首次运行显示三步引导，之后从托盘或快捷键进入各项功能。

从可信发布方的 GitHub Releases 选择 `SnapInk_0.3.3_x64-setup.exe` 按当前用户安装，或**完整解压** `SnapInk_0.3.3_x64-portable.zip` 后运行 `snapink.exe`。请保留同目录下的 `onnxruntime.dll` 和许可文件。便携版免安装，仍会使用系统应用数据目录和凭据管理器。要保持免安装方式，请下载新版 ZIP 替换程序，内置更新会启动 NSIS 安装器。

## 系统要求与启动检查

- 支持 Windows 10 22H2（19045）或 Windows 11 的 x64 环境。界面需要 [Microsoft Edge WebView2 Evergreen](https://developer.microsoft.com/microsoft-edge/webview2/)，缺失时请安装 Evergreen x64 再启动。
- 本地 OCR 使用 [微软 ONNX Runtime 1.24.2 CPU 版](https://github.com/microsoft/onnxruntime/releases/tag/v1.24.2)，无需 DirectML。若出现加载失败，请从微软[下载并安装或修复 Visual C++ v14 x64](https://aka.ms/vc14/vc_redist.x64.exe)，参见[官方运行库说明](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist?view=msvc-170)。程序包不捆绑 VC++、DirectML 或 WebView2 运行库。请勿从第三方 DLL 站点补文件。
- NSIS 安装完成后和两种版本的主程序启动前都会检查环境。仅 OCR 组件不可用时，截图等功能仍可使用。可在程序目录的 PowerShell 执行 `(Start-Process .\snapink.exe -ArgumentList '--check-runtime' -Wait -PassThru).ExitCode` 静默检查。返回 `0` 表示通过，`10` 表示缺少 WebView2，`11` 表示 OCR 组件缺失或摘要不匹配，需完整解压或重装，`12` 表示组件无法加载，需检查系统与微软运行库。

## v0.3.3 更新

- 划词时可备份和还原 Chromium 来源信息、HTML 与 RTF。「快捷键与通用」可调整划词窗口透明度（40%–100%）。
- api.deepseek.com 的旧模型名自动迁移为 `deepseek-flash`，保留 `deepseek-v4-pro` 和第三方端点配置。
- 截屏翻译和识字支持 Esc 收起。对比模式上图下文，可划选编辑。原图覆写自适应换行与框高。
- 修复截图与屏幕批注文字工具点击后失焦的问题。

## v0.3.2 更新

- 划词优先使用 Windows UI Automation。需要模拟复制时，先在内存备份常见图片与文本格式，合计上限 32 MiB。文件列表和不支持的格式会提示用户并保留原内容。
- 设置和引导录入时暂停全局热键，退出录入后恢复。冲突状态来自实际绑定，Ctrl+C 保留给划词。
- 模型槽与编辑区联动，可获取模型列表或手填接入点。支持按模型关闭思考并添加 JSON 参数。附加参数明文保存，不应包含凭据。

## v0.3.1 更新

- 在「关于与更新」点击 MIT 开源许可，离线阅读主许可、第三方许可和声明。按 Esc 返回。
- 重复按 F1 保留冻结画面和选区。点击复制或按 Enter、Ctrl+C 成功后自动退出，失败时保留选区。
- 划词气泡可从顶栏、底栏和上下边框拖动，正文可选中复制。

## v0.3.0 新功能

- 截图选区按 Ctrl+T 贴图置顶。工具栏可按屏幕空间排列为两行或两列。
- 激光笔显示当前颜色的光点，按住拖动画出渐隐的同色轨迹。

## v0.2.0 新功能

- **翻译与启动**。加入六种传统翻译引擎和首次使用引导。完成引导后，托盘启动无需加载 WebView2 页面。按下截屏快捷键时先由原生层抓取画面。Windows 冷启动时可以在冻结画面上先拖选，松开鼠标后由编辑器接手，Esc 可取消。截屏、设置、翻译、识字、批注和划词气泡在隐藏约 15 秒后释放。使用中的窗口和贴图会保留。
- **截屏与批注**。支持 Windows UI Automation 控件吸附、滚动长截图、磁盘截图历史、可再次选择和编辑的矢量图元、激光笔以及截图美化。
- **识字与划词**。本地 OCR 可切换移动版和服务器版模型，在保留原行的同时自动合并段落。选中文字后按 Alt+Q，在光标附近读译文或展开到输入翻译。
- **更新与反馈**。在「设置 → 关于与更新」中检查签名更新、配置下载镜像、预览脱敏诊断或打开 GitHub 问题表单。

## 快速使用

| 默认快捷键 | 操作 |
|---|---|
| F1 | 截取多屏桌面，吸附窗口或控件，框选后可滚动截屏、标注、复制、保存或贴图 |
| F3 | 隐藏或恢复全部贴图。没有贴图时尝试贴出剪贴板图片 |
| Alt+D | 开关实时屏幕批注。通过工具条在绘制和鼠标穿透之间切换 |
| Alt+T | 框选后进入截屏翻译，支持原图覆盖、对照阅读和译文贴图 |
| Alt+O | 框选后识别文字 |
| Alt+Q | 翻译当前应用中选中的文字，弹出划词气泡 |
| Ctrl+Alt+I | 打开并聚焦输入翻译窗口 |
| Ctrl+Alt+P | 有穿透贴图时全部恢复并聚焦，否则为当前聚焦的贴图开启穿透，无焦点时选最新一张 |

贴图支持独立移动、调节透明度和鼠标穿透。批注支持透明背景、白板、黑板和带笔迹截屏。热键冲突时可通过托盘进入设置并更换组合键。登录时静默自启可在设置中开启。

| 场景 | 窗口内操作 |
|---|---|
| 截屏 | 1–9 依次选择编辑、矩形、圆形、直线、箭头、画笔、荧光笔、文字、马赛克。C 复制取色值，Enter 或 Ctrl+C 复制选区，Ctrl+S 保存，Esc 取消或退出 |
| 批注绘制 | 1–8 依次选择编辑、画笔、激光笔、荧光笔、矩形、圆形、直线、箭头。Esc 清屏，穿透模式下键鼠直接交给桌面 |
| 截屏与批注 | 滚轮调整线宽，Delete 或 Backspace 删除选中图元，Ctrl+Z 撤销，Ctrl+Y 或 Ctrl+Shift+Z 重做 |

截图历史可从 F1 截屏界面打开，支持恢复、删除和清空。复制、保存、贴图、滚动拼接等操作可能在本地 `history/` 目录留下 PNG，最多保存 30 条、总计 100 MiB。处理敏感截图后请按需清理。滚动截屏会向选区中心发送滚轮输入，检测到画面静止或达到长图上限后停止。

## 识字和翻译的数据流

- **本地识字**。首次在设置中选择 PP-OCRv4 移动版（默认，约 15.6 MB）或服务器版（约 204 MB）并下载。两档均在本机离线推理，可独立下载或删除。Windows 通过同一程序的按需子进程识字，图像和结果仅通过匿名管道传递。模型位于应用数据目录的 `models/ocr/` 与 `models/ocr/server/`，按需加载，模型空闲 15 秒后由每 5 秒一次的检查释放。模型不打入安装包。离线识字最多排队 3 个请求，等待上限 8 秒。单次子进程识别限时为移动版 30 秒、服务器版 180 秒，超时后可重试。切换档位会取消旧任务。
- **离线 OCR 加文本翻译**。本地识别文字与坐标，按行或段落将文字交给所选翻译服务。只使用离线识字无需服务密钥。
- **传统翻译**。Bing（默认）、Google 可免密使用，腾讯、百度、有道、DeepL 按服务要求配置凭据。可用性受服务地区、额度和网络影响。
- **划词翻译**。默认 Alt+Q。没有可复制文字时可能不会打开气泡。首次读取剪贴板遇到占用时，气泡会提示稍后重试。启用在线引擎会将选中文字发给该服务。
- **视觉模型直译**。将选区图片发给配置的视觉服务。包含敏感信息的图片请先确认服务和选区。未设置独立视觉提供方时回退到当前提供方，所选模型必须支持图像输入。
- **输入翻译**。从托盘打开，可选传统引擎或使用 OpenAI 兼容接口流式显示结果。内置 DeepSeek、通义千问、智谱 GLM、Kimi、火山方舟、硅基流动和本地 Ollama 预设。先确认服务地址、模型名与账户权限，再保存密钥并测试连接。预设的模型名可按实际接入点调整。

非敏感配置保存在应用配置目录的 `config.json`。Windows 通过 keyring 使用系统凭据管理器（DPAPI 保护），密钥按提供方和服务来源隔离。请勿把密钥填进提示词或地址。崩溃钩子只将版本号和 panic 源码位置追加到应用日志目录的 `panic.log`。

可用 `SNAPINK_OCR_DET_URL`、`SNAPINK_OCR_REC_URL`、`SNAPINK_OCR_DICT_URL` 指定移动版 HTTPS 镜像。服务器版使用 `SNAPINK_OCR_SERVER_DET_URL`、`SNAPINK_OCR_SERVER_REC_URL`、`SNAPINK_OCR_SERVER_DICT_URL`，相同字典可复用移动版镜像。仅本机 localhost 与 127.0.0.1 可使用 HTTP。镜像文件必须匹配[内置大小与 SHA-256](src-tauri/src/ocr.rs)。

## 更新和问题反馈

默认在启动约十秒后检查一次更新，发现新版本时在托盘菜单提示。可在「关于与更新」关闭自动检查，仍可手动检查。确认安装前请保存工作。签名或版本不匹配会停止安装。没有有效公钥时不访问更新服务器，离线时可稍后重试。

本地发行包将 [问题反馈](https://github.com/FLYDonkey123/Snaplnk/issues) 和 [版本发布](https://github.com/FLYDonkey123/Snaplnk/releases) 指向 `FLYDonkey123/Snaplnk`。仓库名中 `Snap` 后为小写字母 `l`，产品名仍为 SnapInk。更新清单地址为 `https://github.com/FLYDonkey123/Snaplnk/releases/latest/download/latest.json`。未指定仓库的构建不会打开反馈页或请求更新，仍可本地预览和复制诊断信息。可填写可信的 HTTPS 镜像前缀，例如 `https://mirror.example/proxy/`，应用会在其后拼接清单和安装包的完整 GitHub URL。镜像地址不允许包含凭据、查询参数或片段，留空保存即可直连。镜像可看到请求并提供更新说明，安装包仍须通过本地验签。

托盘「问题反馈 (GitHub)」打开[空白 Bug 表单](https://github.com/FLYDonkey123/Snaplnk/issues/new?template=bug_report.yml)。「关于与更新」还可预览、复制脱敏诊断，选择附诊断报告 Bug，或打开[功能建议表单](https://github.com/FLYDonkey123/Snaplnk/issues/new?template=feature_request.yml)。附诊断时，浏览器打开的 URL 会携带应用版本、系统与架构、显示器分辨率与缩放、翻译引擎类型、OCR 档位以及近 30 天有无崩溃记录。诊断不含日志原文、用户名、路径、密钥、剪贴板、图片或翻译文本。请在 GitHub 上复核内容后自行提交。

## 本地开发和构建

需要 Node.js 22.12+、npm、Rust stable MSVC x64、rustfmt、Visual Studio 2022 C++ 桌面生成工具、Windows SDK 和 WebView2。首次构建时 [prepare-runtime.ps1](scripts/prepare-runtime.ps1) 用 Windows PowerShell 和 curl.exe 获取微软 CPU 版 ONNX Runtime，核验 ZIP 与 DLL 的 SHA-256 后仅提取 `onnxruntime.dll`。制作安装包时还会下载 NSIS 工具。核验成品和生成便携包另需 PowerShell 7、完整版 7-Zip 与 LLVM 的 `llvm-readobj.exe`。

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
cargo check --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo metadata --locked --manifest-path src-tauri/Cargo.toml --format-version 1 --filter-platform x86_64-pc-windows-msvc | node scripts/check-release.mjs
npx tauri build --debug --no-bundle
# 在专用 PowerShell 会话中使用本地发行配置，避免继承其他项目的覆写值
$env:SNAPINK_GITHUB_REPO = $null
$env:SNAPINK_UPDATER_PUBKEY = $null
npx tauri build --bundles nsis --config src-tauri/tauri.unsigned.conf.json -- --locked
./scripts/package-windows.ps1 -ExpectedRepository 'FLYDonkey123/Snaplnk'
```

[tauri.unsigned.conf.json](src-tauri/tauri.unsigned.conf.json) 固定本地发行仓库并关闭 OTA 签名产物生成。该配置不提供更新公钥，可打开反馈链接，自动更新检查与安装均保持禁用。基础开发配置不指定仓库。Release 程序和便携 ZIP 位于 `src-tauri/target/release/`，中英文 NSIS 安装程序位于其 `bundle/nsis/` 子目录。打包脚本解开安装器、检查 PE 导入、核对许可与 DLL 摘要，并在临时目录测试两种包及组件缺失、损坏时的退出码。默认 Rust 测试跳过依赖交互桌面、凭据库、真实模型下载或已签名发布包的用例。真实模型测试需要将 `SNAPINK_OCR_FIXTURE` 指向含 `test.png` 的绝对目录，图中需有清晰的数字 123，再运行 `cargo test --manifest-path src-tauri/Cargo.toml real_model_fixture -- --ignored`。

## OTA 签名与 GitHub Actions 发布

1. 维护者在仓库外生成一次 [Tauri 更新签名密钥](https://v2.tauri.app/plugin/updater/)。例如在 PowerShell 运行 `npx tauri signer generate -w "$HOME\.tauri\snapink.key"`，设置密码并离线备份私钥和密码。后续版本沿用同一对密钥，私钥丢失时旧客户端将无法验证新公钥签名的版本。
2. 在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 中配置下表。禁止将私钥、密码或包含它们的配置提交到仓库。

| 类型 | 名称 | 值 |
|---|---|---|
| Variable | `SNAPINK_UPDATER_PUBKEY` | `snapink.key.pub` 的完整文本，保留 Tauri 的 Base64 格式 |
| Secret | `TAURI_SIGNING_PRIVATE_KEY` | `snapink.key` 的完整文本 |
| Secret | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 生成密钥时设置的密码 |

3. 使 `package.json`、`package-lock.json` 的顶层与 `packages[""]`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json` 与 Cargo.lock 根包版本一致。CI 和发布流程均执行 `scripts/check-release.mjs` 核对版本和随包许可。确认仓库已启用 Issues，默认分支包含 [.github/ISSUE_TEMPLATE](.github/ISSUE_TEMPLATE) 的两份表单。提交并推送代码，再推送匹配标签，如 `git tag v0.3.3` 和 `git push origin v0.3.3`。仓库须允许 Actions 写入 Releases。
4. [release.yml](.github/workflows/release.yml) 在 Windows x64 上检查版本、Rust 许可、TypeScript、前端构建、Rust 格式与测试。随后 Tauri CLI 构建 NSIS，Tauri CLI 为安装包签名。流水线限制安装包不超过 10 MiB，生成 ZIP 与 `latest.json`，用所配公钥验证安装包和签名中的版本，再将安装包、`.sig`、便携 ZIP、清单一并发布。预发布标签不会替换稳定版更新源。

Actions 自动注入当前 `github.repository`，不会加载本地无签名发行配置。本地可信构建可在编译前设置 `$env:SNAPINK_GITHUB_REPO = 'owner/repo'`，或在 [tauri.conf.json](src-tauri/tauri.conf.json) 指定完整的 GitHub Releases 更新清单端点。`plugins.updater.pubkey` 默认为空，构建变量 `SNAPINK_UPDATER_PUBKEY` 可覆写该槽位。仓库与公钥均在编译时确定，启动时的环境变量不能改写。`requireSignedVersion` 要求签名绑定发布版本。

本地签名构建时，将公钥填入配置槽位或通过 `--config` 合并配置，设置上表中的签名环境变量，再运行 `npx tauri build --bundles nsis`。OTA 签名用于客户端校验更新，Windows Authenticode 代码签名需另配。签名顺序与审核要求见下文。

## Windows 代码签名政策（Code signing policy）

对经批准并启用该计划的版本，代码签名由 [SignPath.io](https://signpath.io/) 免费提供，证书由 [SignPath Foundation](https://signpath.org/) 颁发。Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/). 仓库支持该流程不代表已获批准。请在 Windows 文件属性的“数字签名”中核验每个版本。

[FLYDonkey123](https://github.com/FLYDonkey123) 作为仓库维护者承担以下三项职责。团队成员须为代码仓库和 SignPath 启用多因素认证。

- **免审提交者（Authors）** 有权直接修改仓库源码，无需额外代码审查。此权限不免除签名审批。
- **审核者（Reviewers）** 在合并前逐项审查其他贡献者的更改，包括依赖与构建工作流。
- **签名审批者（Approvers）** 对每次签名请求人工核对版本标签、源码、构建来源及测试结果，决定批准或拒绝。GitHub Actions 只负责提交请求。

SnapInk 本身零遥测，不收集使用统计或自动上传诊断。截图历史和离线 OCR 推理均在本机处理。以下网络功能由用户选择，另有默认开启、可关闭的启动更新检查。

- 在线翻译会把选定文本或识别结果发送给所选的 Bing、Google、腾讯 TMT、百度、有道或 DeepL。自定义语言模型接收提示词与文本，自定义视觉大模型还会收到所选图片。请求可能包含所配置的认证信息。
- 下载离线 OCR 模型时从 ModelScope 获取模型、从 jsDelivr 获取字典，也可使用自定义镜像。这些下载不发送待识别图片。
- GitHub Releases 提供更新清单和安装包，也可使用用户指定的下载镜像。打开 GitHub Issues 反馈时，请先核对预填内容和可选诊断信息。外部服务可获得 IP 地址和请求信息，具体处理方式见[隐私说明](SECURITY.md#隐私)。

在 SignPath 关联 GitHub 仓库和受信构建，配置 ZIP 根下单个 PE 的签名规则，匹配 `snapink.exe` 或 `SnapInk_*_x64-setup.exe`。强制校验产品名称 SnapInk 和同次发布的产品版本，仅允许签署本项目生成的程序。设置 Actions Secret `SIGNPATH_API_TOKEN` 和 Variables `SIGNPATH_ORGANIZATION_ID`、`SIGNPATH_PROJECT_SLUG`、`SIGNPATH_SIGNING_POLICY_SLUG`。两次请求分别签署主程序和重新封装的安装器。未设令牌时仅生成 OTA 签名，已启用时任何签名失败都会阻止发布。

## 架构与移植

React 19、严格 TypeScript 和 Vite 提供独立窗口视图。Tauri 2 负责按需创建窗口、单实例、全局快捷键和系统托盘。开机自启使用 `--silent` 直接进入托盘，未完成的引导会保留到下次普通启动。[IPC 契约](docs/IPC-CONTRACT.md) 定义命令、事件和二进制帧协议。截屏与批注开启时重新枚举物理显示器，支持负坐标与不同 DPI。帧缓存限制为 16 帧、总计 128 MiB，活动帧由窗口显式释放。

[platform/](src-tauri/src/platform/) 用 ScreenCapturer、WindowDetector、OverlayController、Clipboard 和 SecretStore 隔离系统能力。macOS 目前是占位实现，未完成桌面适配。移植时在 macos.rs 实现显示器与屏幕录制授权、窗口枚举与辅助功能授权、浮层焦点及穿透、剪贴板和 Keychain，再验证 Retina 坐标、快捷键与窗口生命周期，并为 macOS 单独指定打包目标。

## 许可

SnapInk 采用 [MIT](LICENSE) 许可。两种包均包含 [第三方许可清单](THIRD_PARTY_LICENSES.md) 和 `THIRD_PARTY_NOTICES.txt`（[源码中的版权及许可正文](src-tauri/THIRD_PARTY_NOTICES.txt)）。
