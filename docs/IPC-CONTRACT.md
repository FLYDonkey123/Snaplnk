# SnapInk 1.1.0 IPC

以 [Tauri 注册表](../src-tauri/src/lib.rs) 和 [Rust 命令实现](../src-tauri/src/ipc/) 为准。通过 `@tauri-apps/api/core` 调用 `invoke("capture_get_monitors")` 或 `invoke("capture_start", { input: { mode: "ocr" } })`。表内只列 input 内部字段，— 代表不传参数或返回 null。问号表示可省略，Rust Option 也接受 null。默认枚举和字段使用 camelCase。旧的 scripts/ipc.mjs 未覆盖所有扩展，不能直接用它覆盖现有类型。

业务错误通常以 `{code,message}` 拒绝 Promise，code 可为 invalidInput、notFound、unsupported、conflict、unauthorized、cancelled、internal 或离线识别专用的 MODEL_NOT_DOWNLOADED。`updater_check` 将检查失败放在返回值里。参数缺失或类型错误也可能由 Tauri 直接拒绝。所有 ID 为字符串，图像字节为 number[]。

## 截屏与贴图

- Rect = `{x:i32,y:i32,width:u32,height:u32}`，物理像素，左上含、右下不含。桌面原点允许负数。选区相对帧左上角，尺寸为正且须在帧内。
- Frame = `{frameId,bounds:Rect,format:"png"|"bmp"|"rgba"}`。Monitor = `{id,name,bounds:Rect,scaleFactor,primary:boolean}`。Display 为 Monitor 外加 workArea:Rect。
- CaptureSource = `{frameId,requestId,sequence}`。requestId 是本次原生截屏的 UUID，sequence 是按触发顺序递增的正整数。编辑器调用保存、复制、贴图或 ocr_open_result 时，还必须在 input 顶层传 `capture:CaptureSource`，其他窗口不用传。
- Selection = `{frameId,region:Rect}`。Selected 为 Selection 外加可选 pngBytes，表示尺寸与选区一致的已合成 PNG，原帧仍须存在。保存与贴图还兼容将 pngBytes、文件保存的 path 放在 input 同级，优先使用 input 内字段。
- Target = `{id,bounds:Rect,title,zOrder:number,kind:"window"|"control",isElement:boolean}`。窗口与控件坐标在虚拟桌面上。isElement 为兼容字段，控件取 true。

| 命令 | input | 返回及语义 |
|---|---|---|
| capture_get_monitors | — | Monitor[] |
| capture_start | {mode,monitorId?} | Frame，mode 取 capture、ocr、translate，省略显示器时抓取虚拟桌面，仅同模式全局热键重复触发时保留当前帧与选区。托盘与显式 IPC 均请求新帧，包括未指定 monitorId 的请求 |
| capture_get_session | — | 仅限截屏窗口，返回当前 Frame 加 {requestId,sequence,monitors:Display[],mode}，无会话时返回 null |
| capture_present | CaptureSource | {targets:Target[],selection:Rect或null,timings:boolean}，仅在有效画布完成解码后确认。selection 为冷启动原生拖选结果，相对帧原点 |
| capture_commit | {source:CaptureSource,frameId} | —，只允许已呈现的源帧接纳对应候选帧，成功后保留 requestId 和 sequence，换用新 frameId |
| capture_input_ack | CaptureSource | —，仅在启用性能记录时确认编辑器收到首次键盘事件，不记录按键内容 |
| capture_detect_windows | 可省略 {frameId} | Target[]，给出帧 ID 时返回会话的窗口快照，省略 input 时重新枚举 |
| capture_detect_control_at | {x,y} | Target 或 null，按桌面物理坐标查询 UI Automation 控件。探测繁忙、超时或无结果时降级为 null |
| capture_save_clipboard | Selected | — |
| capture_save_file | {selection:Selection,format,pngBytes?,path?} | 实际文件路径，format 取 png 或 bmp。指定路径须绝对且扩展名匹配，默认使用设置目录或 Pictures/SnapInk |
| capture_close | CaptureSource | —，仅限截屏窗口。拒绝缺失、空白、过期或不匹配的目标 |
| pin_create | Selected | {pinId}，贴图独立持帧，pinId 同时为帧 ID |
| pin_set_opacity | {pinId,opacity} | —，Windows 将有限数值限制到 0.15–1 |
| pin_set_click_through | {pinId,enabled:boolean} | —，通知对应窗口 pin:click-through，载荷 {enabled,exitKey:string或null} |
| pin_close | {pinId} | —，重复关闭安全 |
| pin_toggle_all | — | boolean，切换后的期望可见状态。滚动截屏从遮挡到抓帧结束期间，显示请求延后，最后一次切换生效。无贴图时尝试从剪贴板创建 |

快捷键触发时先分配序号。重截先等待滚动操作恢复旧窗口，再隐藏、刷新合成器、抓取物理像素并校验窗口边界。Windows 冷启动在原生窗口里接受拖选，仅在保持鼠标捕获且收到对应左键抬起时提交。丢失捕获会丢弃临时选区。任一边超过 32,767 像素时直接使用编辑器。编辑器可见前预览持续接受按下，交接期间编辑器中的新拖选优先。编辑器只接收同一 pointerId 的左键按下和左键抬起。pointercancel 或窗口失焦会丢弃未确认选区和迟到的原生结果，不触发识字或翻译。滚动截屏在滚轮等待和抓帧期间不显示新请求的贴图，完成或出错后按最新的 F3 状态恢复。等待期间检查 Esc 键状态，不占用全局快捷键。

前端订阅 `capture:ready` 与 `capture:closed` 后调用 `capture_get_session` 补取快照。只接受更新的序号，异步回调保留发起时的源帧与请求。无活动拖选且 15 秒未收到画布确认时才释放请求，活动拖选期间延后检查。隐藏失败保留原票据，允许再次按 Esc。窗口隐藏约 15 秒后释放，复用会取消旧计时器。无业务窗口时托盘与快捷键保持可用。设置 `SNAPINK_CAPTURE_TIMINGS=1` 可在 stderr 查看原生抓帧、冷建预览显示与鼠标按下、编辑器显示及键盘输入回执的耗时（微秒），不记录画面、坐标或键名。

## 历史与滚动长截屏

HistoryItem = `{id,createdAt,width,height,sizeBytes,source:"capture"|"scroll"|"pin"|"ink"}`，createdAt 为 Unix 毫秒。磁盘上限为 30 条、100 MiB，按创建时间从新到旧返回。历史图像不随列表传输。Loaded = `{frameId,width,height}`，用帧协议读取 PNG。截屏窗内加载历史或完成滚动拼接只生成候选帧。解码后调用 capture_commit 才替换当前帧，若候选已失效或超出缓存上限，原帧仍可操作。

| 命令 | input | 返回及语义 |
|---|---|---|
| history_list | — | HistoryItem[] |
| history_load_frame | {id,source:CaptureSource} | Loaded，按需读取并检查 PNG |
| history_delete | {id} | —，删除指定历史记录及图像 |
| history_clear | — | —，清空截图历史 |
| scroll_capture_start | {rect:Rect,source:CaptureSource} | {sessionId}，桌面物理坐标，立即抓首帧，同时只允许一个滚动会话 |
| scroll_capture_step | {sessionId,wheelDelta?} | {sessionId,framesCount,totalHeight,finished}，滚轮增量默认 −360，拼接时去除重叠部分 |
| scroll_capture_finish | {sessionId} | Loaded，结束滚动，capture_commit 成功后归档长图 |
| scroll_capture_cancel | {sessionId} | —，丢弃会话 |

达到高度 20,000 像素、像素数 30 × 1024² 或检测到内容不再变化时，step 返回 finished=true。仍需调用 finish 取图或 cancel 释放会话。新截屏会丢弃旧会话，空闲五分钟后也可被回收。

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

读取与保存时仅对 api.deepseek.com 将 deepseek-chat、deepseek-reasoner、deepseek-v4-flash 迁移为 deepseek-flash，保留 deepseek-v4-pro。

工具顺序按字段独立规范化，仅保留合法字符串 ID 首次出现的位置，按默认顺序补齐。旧配置缺字段或值不是数组时使用默认顺序。前十位对应 1–9、0。

- `captureToolOrder` 默认依次为 select、rect、ellipse、line、arrow、pen、highlighter、text、mosaic、blur、spotlight、step、eraser、laser。
- `annotationToolOrder` 默认依次为 select、pen、laser、highlighter、rect、ellipse、line、arrow、text、eraser。

Models = `{providers:[{id,baseUrl,model,visionModel?:string|null,disableThinking?:boolean,extraBodyJson?:string}],activeId:string|null,visionId?:string|null,targetLanguage,systemPrompt?,engines?:Engine[],activeTranslator?:Translator|null,ocrProfile?:Profile,bubbleOpacity?:number,captureToolOrder?:string[],annotationToolOrder?:string[]}`。

- Engine = `{id,kind:"bing"|"google"|"tencent"|"baidu"|"youdao"|"deepl",enabled:boolean,appId?,region?,customEndpoint?}`。Translator = `{kind:"traditional"|"llm",id}`。Profile 取 `mobile`（默认）或 `server`。引擎和提供方 ID 须唯一。
- 读取配置会解析有效翻译器，LLM 缺少凭据时优先回退至已启用的 Bing，再选其他可用免密引擎。保存兼容 vlmProviderId、vlmModel。省略引擎、活动翻译器、OCR 档位、视觉字段或提示词时尽量保留旧值，显式 null 清除视觉选择。服务地址须为 HTTPS 或本机 HTTP，不含凭据、查询、片段。LLM 地址自动补齐 /chat/completions。
- 传统引擎的凭据操作用 `providerId:"translator:<id>"`，云端模型直接用提供方 ID。翻译时 engineId 优先于 providerId，都省略时选当前翻译器。传统引擎也可用裸 ID，结果作为单个 delta 后跟终包。

| 命令 | input | 返回及语义 |
|---|---|---|
| config_get | — | Models，不含密钥 |
| config_save | Models 或仅含透明度、工具顺序的非空补丁 | 省略的透明度及两套顺序保留原值。透明度（40–100 整数，默认 100）更改后广播 `bubble-opacity`。顺序更改后广播 `toolbar-order`，载荷为两套完整顺序。 |
| secret_set | {providerId,apiKey} | —，先保存提供方，密钥按 ID 和服务来源存入系统凭据库 |
| secret_has | {providerId} | boolean |
| secret_delete | {providerId} | — |
| llm_list_models | {providerId,baseUrl?,apiKey?} | 模型 ID 数组。按服务前缀 GET models，禁重定向，草稿密钥优先，已存凭据仅同源使用。响应上限 1 MiB |
| llm_test_connection | {engineId?,providerId?,baseUrl?,model?,disableThinking?,extraBodyJson?,apiKey?,appId?,region?,customEndpoint?} | 毫秒数，临时覆盖不写盘 |
| llm_translate_stream | {requestId,engineId?,providerId?,text,targetLanguage,systemPrompt?} | —，启动后返回，同窗口新流取消旧流，同一活动 ID 不可重复 |
| llm_cancel_stream | {requestId} | —，仅影响调用窗口的对应流 |

保存省略 disableThinking 或 extraBodyJson 时保留旧值，空字符串清除附加参数。仅接受 64 KiB 以内的 JSON 对象，禁止 messages、stream、model。支持的模型优先应用关闭思考开关。过滤开头的思考块，无译文时报告错误。

## 划词气泡

划词热键先读取 UIA 选区，必要时备份剪贴板并模拟复制。无法安全备份时 notice 说明原因，text 为空，不发起翻译。Bubble = `{sessionId,text,x,y,notice?:string}`，坐标为屏幕物理像素。会话与窗口实例绑定，关闭时清除预填数据并取消该窗口的翻译流。冷启动时先订阅事件，再读取当前会话，按 sessionId 去重。

| 命令 | input | 返回及语义 |
|---|---|---|
| bubble_get_session | — | Bubble 或 null，仅 bubble 窗口可读 |
| bubble_close | — | —，隐藏气泡并清除会话 |
| bubble_expand_to_translate | {text} | —，关闭气泡，打开输入翻译并预填非空文本 |
| translate_get_prefill | — | {text} 或 null，仅 translate 窗口可读 |

## OCR 和图像翻译

- Status = `{profile:Profile,availableProfiles:Profile[],state:"not_downloaded"|"downloading"|"ready"|"error",version,dir,modelDir,files:string[],downloadedBytes,totalBytes,progress,error:string|null}`。dir 与 modelDir 相同，files 为清单文件名，progress 为 0–1。两档文件和下载任务相互独立。切换推理档位用 config_save。
- Image = `{frameId?,pngBytes?,rect?}`。PNG 优先，rect 裁剪输入图像。也支持 region 和嵌套 selection:Selection，传入预裁剪 PNG 时 region 只用于定位。Tab 为 ocr 或 translate。
- Session = `{frameId,width,height,x?,y?,initialTab:Tab,source}`。x/y 是虚拟桌面物理原点，优先使用显式坐标，否则用源帧原点加选区偏移，未知时省略。尺寸以解码结果为准。
- Block = `{id,text,confidence,box:Rect,bounds:Rect,bgColor,fgColor}`。两个矩形相同，坐标相对裁剪后的图像，颜色为 #rrggbb。VLM 块另有可选 translatedText，缺少有效坐标时省略矩形和颜色，confidence 固定为 1。
- Options = `{targetLanguage,providerId?,systemPrompt?}`。显式 providerId 优先，视觉请求默认 visionId 再回退 activeId，视觉模型名优先 visionModel。两种批量请求都直接返回，不发文本流事件。

| 命令 | input | 返回及语义 |
|---|---|---|
| ocr_model_status | 可省略 {profile?} | Status，默认当前档位 |
| ocr_model_download | 可省略 {profile?} | —，默认当前档位，校验 SHA-256 后逐文件原子替换 |
| ocr_model_cancel_download | 可省略 {profile?} | —，未指定档位则取消两档，清除临时文件，保留已完成文件 |
| ocr_model_delete | 可省略 {profile?} | —，取消下载、卸载推理会话并删除指定档位，默认当前档位 |
| ocr_open_result | Image 加 {width?,height?,x?,y?,initialTab:Tab,source?} | —，source 默认 capture，也可传 pin。替换会话并聚焦 OCR 窗口 |
| ocr_get_session | — | Session 或 null，关闭结果窗时释放其帧 |
| ocr_recognize | Image | {blocks:Block[],paragraphs:Block[],fullText,engine:"offline_onnx",elapsedMs}。blocks 和 fullText 保留原行，paragraphs 另给出聚类段落。兼容顶层 region 且不传 rect 和 pngBytes 时直接返回 Block[] |
| vlm_translate_image | Image 加 Options 和 {mode?:Tab} | {blocks:Block[],fullText,translatedFullText?,engine:"vlm",elapsedMs}，默认 translate，纯文本降级为无坐标单块 |
| llm_translate_blocks | Options 加 {engineId?,blocks:[{id,text}]} | {id,text,translatedText}[]，两文本字段均为译文。按输入 ID 顺序返回，重复或错配时拒绝。可传行或段落，传统引擎逐块处理 |

Windows 离线识字在解码前按提交顺序准入。最多 1 项处理、3 项排队，等待上限 8 秒，等候的内联 PNG 合计上限 32 MiB。进入子进程交换后，移动版限时 30 秒，服务器版限时 180 秒，覆盖启动和管道读写。切档或删除活动模型会取消原代请求，繁忙、取消或超时均返回可重试错误。OCR 结果窗口只有在成功打开后才取消本次隐藏回收，过期截图不会撤销原计时。

## 设置

inputTranslate 打开并聚焦 translate 窗口。pinClickThrough 优先解除所有已穿透贴图并聚焦，否则开启聚焦贴图的穿透，无焦点时选最新贴图。exitKey 仅在开启且注册成功时提供，缺失时可从托盘恢复。

Shortcut = `{action:"capture"|"pin"|"annotation"|"translate"|"ocr"|"selectionTranslate"|"inputTranslate"|"pinClickThrough",accelerator}`。Settings = `{language,saveDirectory:string|null,theme:"system"|"light"|"dark",shortcuts:Shortcut[],autostart:boolean,onboardingCompleted:boolean,autoCheckUpdate:boolean,updateMirrorUrl:string|null}`。旧配置保留既有绑定，按动作保留首项并尾追加所有缺失的默认键，已有绑定优先，缺少引导标记时视为已完成。默认开启启动检查，已配置仓库与签名公钥时才联网。

| 命令 | input | 返回及语义 |
|---|---|---|
| settings_get | — | Settings，包含系统自启状态 |
| settings_update | {language?,saveDirectory?,theme?,onboardingCompleted?,autoCheckUpdate?,updateMirrorUrl?} | Settings，省略字段保留原值。目录或镜像传 null 清除，镜像空字符串也恢复直连。成功后广播完整设置 |
| shortcut_recording | {enabled:boolean} | 串行暂停或恢复应用热键 |
| shortcut_status | — | {action,accelerator,bound,actual:string[],error}[]。error 为 null、invalid、reserved、duplicate、systemOccupied、rollbackFailed 或 paused。冲突事件可能仅针对候选键，展示以快照为准 |
| shortcut_update | Shortcut | —，已配置的重复组合会被拒绝 |
| autostart_set | {enabled:boolean} | —，更改登录自启 |

## 更新与反馈

可信构建以 `SNAPINK_GITHUB_REPO` 或内置的完整 GitHub Releases 清单端点指定 `owner/repo`，Actions 自动注入 `github.repository`。运行时环境、用户设置及 IPC 均不能更换仓库或公钥。基础开发配置不指定仓库。本地发行覆盖配置 `tauri.unsigned.conf.json` 指向 `FLYDonkey123/Snaplnk`，清单为 `https://github.com/FLYDonkey123/Snaplnk/releases/latest/download/latest.json`，未提供公钥时仍禁止在线检查和安装。未配置仓库时，检查与安装均不请求网络，反馈在收集诊断和打开浏览器前以 `invalidInput` 拒绝并说明原因。`diagnostics_collect` 始终可独立调用。

检查和安装都必须传 `{input}`。每次调用都生成独立的 `requestId`（带连字符、非全零的 UUID，可用 `crypto.randomUUID()`）。安装使用新 ID，`expectedVersion` 原样传入用户确认的 `latestVersion`。托盘检查、托盘安装和启动检查也各自生成独立 ID。先订阅 `updater:progress`，只处理与本次调用 ID 相同的事件。缺少必填参数或 UUID 格式无效时，Tauri 会在命令执行前拒绝调用。

省略 mirrorUrl 读取已保存设置，显式 null 或空字符串仅本次直连。HTTPS 前缀不得含凭据、查询或片段。镜像请求格式为 `<prefix>/https://github.com/<owner>/<repo>/...`，同时适用于清单和安装包。

- Check = `{status:"up_to_date"|"available"|"unconfigured"|"error",currentVersion,latestVersion?,notes?,publishedAt?,downloadUrl?,error?}`，可选字段允许 null，日期用 RFC 3339。未配置有效公钥时无网络请求。下载地址只指向当前仓库的 Releases 安装包或其镜像。
- Progress = `{requestId:string,downloadedBytes,totalBytes:number|null,progress:number,stage:"downloading"|"installing"|"done"|"error",error:string|null}`。总长度未知时 progress 为 0。installing 阶段的 1 仅表示下载和校验完成。安装调用实际返回成功时才发送 done。Windows 上插件成功启动 NSIS 后直接退出，正常情况最后一条事件为 installing，前端无需等待 done。启动失败时原窗口和托盘仍可用，发送对应请求的 error 并拒绝 Promise。
- Diagnostics = `{appVersion,os,arch,monitors:[{width,height,scaleFactor}],activeTranslator,ocrProfile:Profile,recentCrashSummary:string|null,markdown}`。引擎为固定类型名或 none。仅依据最近 30 天是否有崩溃记录给出固定摘要，排除日志正文、设备名、密钥、用户路径、剪贴板和翻译内容。

| 命令 | input | 返回及语义 |
|---|---|---|
| updater_check | {requestId:string,mirrorUrl?} | Check，未配置仓库或公钥时为 unconfigured，网络故障为 error。后者同时广播本次检查的错误 |
| updater_install | {requestId:string,expectedVersion:string,mirrorUrl?} | —，先加安装锁并重查清单。版本须与用户确认值完全相同，若变化或已撤回则停止并提示重新确认。安装包限制 10 MiB，签名及签名内版本校验通过后启动安装器 |
| diagnostics_collect | — | Diagnostics，仅在本机生成 |
| feedback_open_issue | 可省略 {kind?,includeDiagnostics?} | {url}，kind 为 bug（默认）或 feature，默认不附诊断。打开 `https://github.com/<owner>/<repo>/issues/new`，template 分别指定 `bug_report.yml` 或 `feature_request.yml`。托盘打开空白 Bug 表单，设置页报告 Bug 时显式预填 `diagnostics` 字段，功能建议不传诊断。由用户确认提交 |

## 事件

先订阅再调用，读取 event.payload，卸载时取消订阅。事件不重放。定向事件用目标 WebviewWindow.listen，广播用全局 listen。

| 名称 | payload | 目标和时机 |
|---|---|---|
| capture:ready | Frame 加 {requestId,sequence,monitors:Display[],mode} | capture，帧已可读 |
| capture:closed | {frameId,requestId,sequence} | 广播，关闭、超时或重截时撤销旧帧，重截失败也会发出 |
| pin:created、pin:closed | {pinId} | 广播，创建或清理贴图 |
| annotation:state | State | 广播，批注状态同步 |
| annotation:mode | {mode} | 广播，开启或模式改变 |
| annotation:action | {type,...} | annotation，状态操作规范化为 setSurface、toggleInkHidden 或 setMode 的绝对值，关闭时重置画板 |
| translation:chunk | {requestId,delta,done:boolean,error:null 或 {code,message}} | 发起窗口，按序追加 delta，终包 done 为 true，取消或失败检查 error |
| bubble:session | Bubble | bubble，划词成功，当前会话可重读 |
| translate:prefill | {text} | translate，气泡展开后预填 |
| ocr:session | Session | ocr，新会话已可查询 |
| ocr:download-progress、ocr:status | Status | 广播，下载过程、结束或删除 |
| settings:changed | Settings | 广播，设置、快捷键或自启保存后 |
| updater:progress | Progress | 广播，每条均含 requestId，包括检查错误、安装冲突、重查失败、下载、开始安装与安装结果 |
| shortcut:conflict | Shortcut | 广播，快捷键冲突 |

## 帧协议

`GET snapink://frame/<frameId>` 不带查询参数。Windows WebView2 地址为 `http://snapink.frame/<frameId>`。响应 200 且 Cache-Control 为 no-store，png/bmp 对应 image/png、image/bmp，rgba 为 application/octet-stream，从上到下逐行 RGBA 四字节无填充。非 GET 返回 405，未知或失效帧返回 404。

缓存最多 16 帧、128 MiB。活动截图、贴图和 OCR 会话显式释放。其余帧按插入顺序优先淘汰，空闲满五分钟后由 5 秒周期任务回收。
