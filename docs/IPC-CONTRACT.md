# SnapInk 0.1.0 IPC

以 [Tauri 注册表](../src-tauri/src/lib.rs) 和 [Rust 命令实现](../src-tauri/src/ipc/) 为准。通过 `@tauri-apps/api/core` 调用 `invoke("capture_get_monitors")` 或 `invoke("capture_start", { input: { mode: "ocr" } })`。表内只列 input 内部字段，— 代表不传参数或返回 null。问号表示可省略，Rust Option 也接受 null。默认枚举和字段使用 camelCase。旧的 scripts/ipc.mjs 未覆盖所有扩展，不能直接用它覆盖现有类型。

错误拒绝 Promise，业务错误为 `{code,message}`，code 可为 invalidInput、notFound、unsupported、conflict、unauthorized、cancelled、internal 或离线识别专用的 MODEL_NOT_DOWNLOADED。参数缺失或类型错误也可能由 Tauri 直接拒绝。所有 ID 为字符串，图像字节为 number[]。

## 截屏与贴图

- Rect = `{x:i32,y:i32,width:u32,height:u32}`，物理像素，左上含、右下不含。桌面原点允许负数。选区相对帧左上角，尺寸为正且须在帧内。
- Frame = `{frameId,bounds:Rect,format:"png"|"bmp"|"rgba"}`。Monitor = `{id,name,bounds:Rect,scaleFactor,primary:boolean}`。Display 为 Monitor 外加 workArea:Rect。
- Selection = `{frameId,region:Rect}`。Selected 为 Selection 外加可选 pngBytes，表示尺寸与选区一致的已合成 PNG，原帧仍须存在。保存与贴图还兼容将 pngBytes、文件保存的 path 放在 input 同级，优先使用 input 内字段。

| 命令 | input | 返回及语义 |
|---|---|---|
| capture_get_monitors | — | Monitor[] |
| capture_start | {mode,monitorId?} | Frame，mode 取 capture、ocr、translate，省略显示器时重抓虚拟桌面 |
| capture_detect_windows | {frameId} | {bounds:Rect,title,isElement:boolean}[]，当前截屏会话的窗口快照，按 Z 序排列 |
| capture_save_clipboard | Selected | — |
| capture_save_file | {selection:Selection,format,pngBytes?,path?} | 实际文件路径，format 取 png 或 bmp。指定路径须绝对且扩展名匹配，默认使用设置目录或 Pictures/SnapInk |
| capture_close | 可省略 {frameId?} | —，空 ID 关闭当前会话，过期的非空 ID 不关闭新会话 |
| pin_create | Selected | {pinId}，贴图独立持帧，pinId 同时为帧 ID |
| pin_set_opacity | {pinId,opacity} | —，Windows 将有限数值限制到 0.15–1 |
| pin_set_click_through | {pinId,enabled:boolean} | — |
| pin_close | {pinId} | —，重复关闭安全 |
| pin_toggle_all | — | boolean，切换后是否可见。无贴图时尝试从剪贴板创建 |

## 屏幕批注

State = `{active:boolean,mode:"draw"|"passthrough",visible:boolean,board:"transparent"|"whiteboard"|"blackboard"}`。visible 表示笔迹可见性。

| 命令 | input | 返回及语义 |
|---|---|---|
| annotation_toggle | — | boolean，开启或隐藏画板与工具条 |
| annotation_get_state | — | State |
| annotation_set_mode | {mode} | —，切换绘制或穿透 |
| annotation_dispatch_action | {type,...} | —，同步状态并定向通知画板 |
| annotation_resize_toolbar | {width,height,x?,y?} | —，宽高为正逻辑像素，位置为物理坐标，限制在工作区 |
| annotation_capture_with_ink | 可省略 {target?} | Frame 外加可选 path。target 默认 frame，也支持 clipboard、file，均排除工具条 |

动作 type 支持 setSurface(surface)、setBoard/board(board)、cycleSurface、setVisible/visible(visible)、toggleVisible、toggleInkHidden(hidden?)、setMode/mode(mode)、exit。括号内为同级 JSON 字段。除 toggleInkHidden 外，设置动作可用 value 代替对应字段。其他非空类型如 undo、redo、clear 和工具设置交给画板处理。

## 模型、密钥和输入翻译

Models = `{providers:[{id,baseUrl,model,visionModel?:string|null}],activeId:string|null,visionId?:string|null,targetLanguage,systemPrompt?}`。配置读取返回完整字段。保存时兼容 vlmProviderId、vlmModel，省略视觉字段和提示词会尽量保留旧值，显式 null 清除视觉选择。服务地址须为 HTTPS 或本机 HTTP，不含凭据、查询、片段。自动补齐 /chat/completions。

| 命令 | input | 返回及语义 |
|---|---|---|
| config_get | — | Models，不含密钥 |
| config_save | Models | —，替换提供方列表 |
| secret_set | {providerId,apiKey} | —，先保存提供方，密钥按 ID 和服务来源存入系统凭据库 |
| secret_has | {providerId} | boolean |
| secret_delete | {providerId} | — |
| llm_test_connection | {providerId,baseUrl?,model?,apiKey?} | 毫秒数，临时覆盖不写盘 |
| llm_translate_stream | {requestId,providerId,text,targetLanguage,systemPrompt?} | —，启动后返回，同窗口新流取消旧流，同一活动 ID 不可重复 |
| llm_cancel_stream | {requestId} | —，仅影响调用窗口的对应流 |

## OCR 和图像翻译

- Status = `{state:"not_downloaded"|"downloading"|"ready"|"error",version,dir,modelDir,files:string[],downloadedBytes,totalBytes,progress,error:string|null}`。dir 与 modelDir 相同，files 为清单文件名，progress 为 0–1。
- Image = `{frameId?,pngBytes?,rect?}`。PNG 优先，rect 裁剪输入图像。也支持 region 和嵌套 selection:Selection，传入预裁剪 PNG 时 region 只用于定位。Tab 为 ocr 或 translate。
- Session = `{frameId,width,height,x?,y?,initialTab:Tab,source}`。x/y 是虚拟桌面物理原点，优先使用显式坐标，否则用源帧原点加选区偏移，未知时省略。尺寸以解码结果为准。
- Block = `{id,text,confidence,box:Rect,bounds:Rect,bgColor,fgColor}`。两个矩形相同，坐标相对裁剪后的图像，颜色为 #rrggbb。VLM 块另有可选 translatedText，缺少有效坐标时省略矩形和颜色，confidence 固定为 1。
- Options = `{targetLanguage,providerId?,systemPrompt?}`。显式 providerId 优先，视觉请求默认 visionId 再回退 activeId，视觉模型名优先 visionModel。两种批量请求都直接返回，不发文本流事件。

| 命令 | input | 返回及语义 |
|---|---|---|
| ocr_model_status | — | Status |
| ocr_model_download | — | —，等待下载结束，校验 SHA-256 后逐文件原子替换 |
| ocr_model_cancel_download | — | —，等待临时文件清理，已完成的文件保留 |
| ocr_model_delete | — | —，取消下载、卸载推理会话并删除模型 |
| ocr_open_result | Image 加 {width?,height?,x?,y?,initialTab:Tab,source?} | —，source 默认 capture，也可传 pin。替换会话并聚焦 OCR 窗口 |
| ocr_get_session | — | Session 或 null，关闭结果窗时释放其帧 |
| ocr_recognize | Image | {blocks:Block[],fullText,engine:"offline_onnx",elapsedMs}。兼容顶层 region 且不传 rect 和 pngBytes 时直接返回 Block[] |
| vlm_translate_image | Image 加 Options 和 {mode?:Tab} | {blocks:Block[],fullText,translatedFullText?,engine:"vlm",elapsedMs}，默认 translate，纯文本降级为无坐标单块 |
| llm_translate_blocks | Options 加 {blocks:[{id,text}]} | {id,text,translatedText}[]，两文本字段均为译文。按输入 ID 顺序返回，重复或错配时拒绝 |

## 设置

Shortcut = `{action:"capture"|"pin"|"annotation"|"translate"|"ocr",accelerator}`。Settings = `{language,saveDirectory:string|null,theme:"system"|"light"|"dark",shortcuts:Shortcut[],autostart:boolean}`。

| 命令 | input | 返回及语义 |
|---|---|---|
| settings_get | — | Settings，包含系统自启状态 |
| settings_update | {language,saveDirectory?,theme?} | Settings，省略或清空目录恢复默认，省略主题保留原值 |
| shortcut_update | Shortcut | —，已配置的重复组合会被拒绝 |
| autostart_set | {enabled:boolean} | —，更改登录自启 |

## 事件

先订阅再调用，读取 event.payload，卸载时取消订阅。事件不重放。定向事件用目标 WebviewWindow.listen，广播用全局 listen。

| 名称 | payload | 目标和时机 |
|---|---|---|
| capture:ready | Frame 加 {monitors:Display[],mode} | capture，帧已可读 |
| capture:closed | {frameId} | 广播，显式关闭当前帧 |
| pin:created、pin:closed | {pinId} | 广播，创建或清理贴图 |
| annotation:state | State | 广播，批注状态同步 |
| annotation:mode | {mode} | 广播，开启或模式改变 |
| annotation:action | {type,...} | annotation，状态操作规范化为 setSurface、toggleInkHidden 或 setMode 的绝对值，关闭时重置画板 |
| translation:chunk | {requestId,delta,done:boolean,error:null 或 {code,message}} | 发起窗口，按序追加 delta，终包 done 为 true，取消或失败检查 error |
| ocr:session | Session | ocr，新会话已可查询 |
| ocr:download-progress、ocr:status | Status | 广播，下载过程、结束或删除 |
| settings:changed | Settings | 广播，设置、快捷键或自启保存后 |
| shortcut:conflict | Shortcut | 广播，快捷键冲突 |

## 帧协议

`GET snapink://frame/<frameId>` 不带查询参数。Windows WebView2 地址为 `http://snapink.frame/<frameId>`。响应 200 且 Cache-Control 为 no-store，png/bmp 对应 image/png、image/bmp，rgba 为 application/octet-stream，从上到下逐行 RGBA 四字节无填充。非 GET 返回 405，未知或失效帧返回 404。

缓存最多 16 帧、128 MiB。活动截图、贴图和 OCR 会话显式释放。其余帧按插入顺序优先淘汰，空闲满五分钟后由 30 秒周期任务回收。
