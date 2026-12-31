# SnapInk IPC v1

本契约覆盖 Phase 1–4。Phase 0 已注册 `capture_get_monitors`、`autostart_set`、`secret_set`、`secret_has`，已接入帧协议和 `shortcut:conflict`。其余命令、事件是后续实现目标。现阶段托盘和热键打开占位页，尚无真实帧生产者。

## 调用规则

从 `@tauri-apps/api/core` 导入 invoke。命令名使用 snake_case。无参调用 `invoke('capture_get_monitors')`，有参调用 `invoke('autostart_set', { input: { enabled: true } })`。表中参数均指 input 内部，— 表示省略参数或成功时返回 null（TS void）。失败拒绝 Promise，内容为 `IpcError { code, message }`。错误消息不得包含密钥。

[TS 类型及命令表](../src/types/ipc.ts) 与 [Rust 结构体](../src-tauri/src/ipc/types.rs) 来自 [同一生成器](../scripts/ipc.mjs)。修改后在根目录运行 `node scripts/ipc.mjs`。字段及枚举值均为 camelCase，Option 字段固定传 null 或具体值。ID 均为不透明字符串。Rect 为物理像素，左上含、右下不含，宽高为正整数。显示器、Frame、Target 的 bounds 属于虚拟桌面坐标，允许负原点。Selection.region 相对 Frame 左上角，须在帧内。scaleFactor 为物理像素与逻辑像素之比。

## Phase 1 · 截屏与贴图

| 命令 | input | 成功结果 | 行为 |
|---|---|---|---|
| capture_start | CaptureStart | Frame | mode 为 capture、translate 或 ocr，monitorId 为 null 时使用虚拟桌面 |
| capture_get_monitors | — | Monitor[] | id 仅在本次显示器拓扑内有效 |
| capture_detect_windows | FrameRef | Target[] | 按前后顺序返回可见窗口与 UI 元素 |
| capture_save_clipboard | Selection | — | 复制所选图像 |
| capture_save_file | SaveFile | string | format 限 png 或 bmp，返回实际文件路径 |
| capture_close | FrameRef | — | 隐藏截屏层并释放帧 |
| pin_create | Selection | PinRef | 独立持有所选内容，原帧关闭后仍可用 |
| pin_set_opacity | Opacity | — | opacity 范围 0–1 |
| pin_set_click_through | ClickThrough | — | enabled 开启鼠标穿透 |
| pin_close | PinRef | — | 关闭并释放指定贴图 |
| pin_toggle_all | — | boolean | 返回切换后的可见状态 |

## Phase 2 · 批注

| 命令 | input | 成功结果 | 行为 |
|---|---|---|---|
| annotation_toggle | — | boolean | 同步切换批注层和工具栏，返回是否开启 |
| annotation_set_mode | ModeChange | — | draw 拦截绘制，passthrough 穿透 |
| annotation_capture_with_ink | — | Frame | 合成桌面和笔迹，排除工具栏 |

## Phase 3 · 模型与翻译

| 命令 | input | 成功结果 | 行为 |
|---|---|---|---|
| config_get | — | Config | 读取不含密钥的提供方、活动 ID 和目标语言 |
| config_save | Config | — | 全量保存配置 |
| secret_set | Secret | — | 按 providerId 覆盖系统凭据 |
| secret_has | ProviderRef | boolean | 仅返回存在性 |
| llm_test_connection | ProviderRef | number | 返回耗时毫秒 |
| llm_translate_stream | TextTranslation | — | 接受请求后返回，按 requestId 发出增量 |

## Phase 4 · OCR 与图像翻译

| 命令 | input | 成功结果 | 行为 |
|---|---|---|---|
| ocr_model_status | — | OcrStatus | 查询本地模型，progress 范围 0–1 |
| ocr_model_download | — | — | 启动下载，进度由事件通知 |
| ocr_recognize | Selection | TextBlock[] | 按阅读顺序返回选区内相对坐标和 0–1 置信度 |
| vlm_translate_image | ImageTranslation | — | 沿用翻译流，输入为选区 |

## 通用设置

| 命令 | input | 成功结果 | 行为 |
|---|---|---|---|
| settings_get | — | Settings | 读取当前设置和系统自启状态 |
| settings_update | Preferences | Settings | 更新语言与保存目录，null 使用默认目录 |
| shortcut_update | Shortcut | — | 替换单个动作的绑定，冲突时保留旧值 |
| autostart_set | Switch | — | 切换系统登录时静默启动 |

## 事件

通过 `@tauri-apps/api/event` 的 listen 先订阅，再调用命令。消费 event.payload，窗口卸载时取消订阅。事件无重放。

| 名称 | payload | 时机 |
|---|---|---|
| capture:ready | Frame | 帧已可读 |
| capture:closed | FrameRef | 帧已释放 |
| pin:created / pin:closed | PinRef | 贴图建立或关闭 |
| annotation:mode | ModeChange | 批注模式变更 |
| translation:chunk | StreamChunk | 调用方生成唯一 requestId，按序追加 delta，done=true 恰好一次结束，失败时终包携带 error |
| ocr:status | OcrStatus | 状态或下载进度变化 |
| settings:changed | Settings | 设置成功持久化 |
| shortcut:conflict | Shortcut | 热键注册失败，继续注册其余动作 |

## 帧协议

`GET snapink://frame/<id>` 的 id 是 Frame.frameId（UUID v4），不接受查询参数。Windows WebView2 使用 `http://snapink.frame/<id>`，由 Wry 拦截并还原。使用 [frameUrl / readRgba](../src/frame.ts)。200 返回原始二进制且 Cache-Control 为 no-store。rgba 为 application/octet-stream，按行从上到下、每像素 RGBA 四字节、无填充，尺寸见 Frame.bounds。png 和 bmp 分别为 image/png 和 image/bmp，生产者负责编码。无 Base64 和磁盘中转。非 GET 返回 405，未知或已释放 ID 返回 404。缓存按插入顺序淘汰，最多 16 帧且总有效载荷不超过 128 MiB。
