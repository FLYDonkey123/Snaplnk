# 安全与代码签名政策

请通过 [GitHub 私密漏洞报告](https://github.com/FLYDonkey123/Snaplnk/security/advisories/new) 联系维护者。如该入口不可用，请先在 Issues 索取私密联系渠道。请勿公开个人截图、凭据或敏感复现数据。安全修复面向最新稳定版。

## Code signing policy

适用于经批准且启用 SignPath 的 Windows 版本。Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/). 未配置该服务的构建可能没有 Windows 签名。OTA 使用单独的 Tauri 更新密钥。

[FLYDonkey123](https://github.com/FLYDonkey123) 作为仓库维护者承担以下三项职责。团队成员须为代码仓库和 SignPath 启用多因素认证。

- **免审提交者（Authors）** 有权直接修改仓库源码，无需额外代码审查。此权限不免除签名审批。
- **审核者（Reviewers）** 在合并前逐项审查其他贡献者的更改，包括依赖与构建工作流。
- **签名审批者（Approvers）** 对每次签名请求人工核对版本标签、源码、构建来源及测试结果，决定批准或拒绝。GitHub Actions 只负责提交请求。

- 仅允许[发布工作流](.github/workflows/release.yml)从审核后的版本标签提交签名请求。审批人应核对提交、标签、测试结果、构建来源和待签文件后在 SignPath 中批准。先签主程序，再将其封装进 NSIS 并签安装器。拒绝或超时须停止发布。
- 工作流验证 Windows 签名、安装包与 ZIP 内容、版本和 OTA 签名后发布。发现异常时停止分发，撤销受影响的访问令牌并联系签名服务调查。

## 隐私

SnapInk 本身零遥测，不收集使用统计或自动上传诊断。截图历史和离线 OCR 推理均在本机处理。以下网络功能由用户选择，另有默认开启、可关闭的启动更新检查。

- 在线翻译会把选定文本或识别结果发送给所选的 Bing、Google、腾讯 TMT、百度、有道或 DeepL。自定义语言模型接收提示词与文本，自定义视觉大模型还会收到所选图片。请求可能包含所配置的认证信息。
- 下载离线 OCR 模型时从 ModelScope 获取模型、从 jsDelivr 获取字典，也可使用自定义镜像。这些下载不发送待识别图片。
- GitHub Releases 提供更新清单和安装包，也可使用用户指定的下载镜像。打开 GitHub Issues 反馈时，请先核对预填内容和可选诊断信息。外部服务可获得 IP 地址和请求信息。

使用前请查看相应隐私政策，包括 [Microsoft / Bing](https://privacy.microsoft.com/privacystatement)、[Google](https://policies.google.com/privacy)、[腾讯云](https://cloud.tencent.com/document/product/301/11470)、[百度](https://privacy.baidu.com/)、[有道](https://ai.youdao.com/DOCSIRMA/html/agreement/privacy/ydyszc/index.html)、[DeepL](https://www.deepl.com/privacy)、[GitHub](https://docs.github.com/site-policy/privacy-policies/github-general-privacy-statement)、[ModelScope](https://www.modelscope.cn/protocol/privacy)、[jsDelivr](https://www.jsdelivr.com/terms/privacy-policy) 和自选端点的隐私政策。可在截图历史中清空本地记录。签名服务仅接收构建产物及来源信息。
