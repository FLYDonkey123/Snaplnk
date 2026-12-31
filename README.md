# 瞬墨 · SnapInk

自托盘启动的 Tauri 2 桌面工具。Phase 0 提供 React 19、严格 TypeScript、Vite 和 Rust 骨架。当前以 Windows x64 为验证目标。macOS 仅有平台占位实现。

## 开发

需要 Node、npm、Rust stable（含 rustfmt）。Windows 需要 MSVC x64、Windows SDK 和 WebView2。标准 Visual Studio 开发环境可直接执行以下命令。本次验证机器使用用户目录下的便携工具链，在仓库根目录的 PowerShell 会话先运行 `. ./scripts/msvc.ps1`。脚本仅设置当前会话的 PATH、LIB、INCLUDE。

```powershell
npm ci
npm run tauri -- dev
```

默认不显示主窗口。右击托盘图标进入设置或退出。F1 截屏、F3 贴图、Alt+D 屏幕批注、Alt+T 截屏翻译、Alt+O 截屏识字。冲突时跳过该热键，托盘仍可使用。开机自启由 autostart_set 显式控制。当前各业务窗口为占位视图，输入翻译和截屏翻译共用翻译窗口。热键冲突事件不重放，启动阶段可从控制台查看。

仅检查前端时运行 `npm run dev`，访问 `http://127.0.0.1:1420/#settings`。可将 hash 改为 capture、pin、annotation、annotation-toolbar、translate 或 ocr。浏览器预览无 Tauri IPC。

## 验证

```powershell
node scripts/ipc.mjs
npm run build
Set-Location src-tauri
cargo fmt --check
cargo check
cargo test
Set-Location ..
npm run tauri -- build --debug --no-bundle
```

## 代码导航

- `src/` 包含 hash 路由、帧读取工具和生成的 TS 类型。
- `src-tauri/src/lib.rs` 负责插件、托盘、默认热键和协议注册，`windows.rs` 管理隐藏预热和按需窗口。
- `src-tauri/src/platform/` 隔离显示器、抓屏、窗口检测、覆盖层和凭据库。Windows 已支持显示器、覆盖层及系统凭据，抓帧和目标检测暂时明确返回不支持。
- `src-tauri/src/frames.rs` 管理内存帧。协议层传输已编码数据，未实现截图或图像编解码。
- `src-tauri/src/ipc/` 包含命令和数据结构。详见 [IPC 契约](docs/IPC-CONTRACT.md)。更新 `scripts/ipc.mjs` 后重新生成并同时提交两端类型。

## 许可

本项目原创代码使用 [MIT](LICENSE)。第三方组件保留各自许可证。Windows 构建的间接依赖包括 MPL-2.0 的 cssparser、cssparser-macros、dtoa-short、option-ext 和 selectors，以及 BSD、Unicode 和 Zlib 组件。分发前应按锁文件核对所含组件并附上相应许可与源码获取说明。
