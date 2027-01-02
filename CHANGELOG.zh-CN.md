# 更新记录

本页为近期版本的中文要点；完整历史更新记录请查看[英文版](/en/changelog/)或 [GitHub 原文](https://github.com/saya-ch/dsh-mobile/blob/main/CHANGELOG.md)。GitHub Releases 提供可下载安装包与自动生成的提交说明。

## Unreleased

## Windows 0.1.12 - 2027-01-01

### Windows 客户端（`windows-v*` 通道）

- 在持有 `.update.lock` 且确认目录非重解析点后，安全清理当前版本更新目录中残留的非重解析点 `.part` 文件，避免上次进程崩溃后同版本更新重试一直被阻塞；`DownloadAsync` 仍保持 `FileMode.CreateNew` 且保留无关文件。
- 在 `InstallAsync` 与 `CleanupStaleDownloads` 中拒绝重解析点更新临时根目录（`%TEMP%\dsh-mobile-updates`）。

## Android 0.8.20 - 2027-01-01

### Android 客户端（`android-v*` 通道）

- 前台 SSE 重连快照（`task-progress-snapshot`）与 HTTP 轮询（`GET /mobile-access/tasks`）在保存快照时也标记 `replay = true` 以写入 `replay_history`，与后台 SSE 行为一致，避免冷启动、清空缓存或切换设备后将保留的已完成任务误报为新完成提醒。
- 更正 Android 0.8.19 更新说明：`TaskProgressLiveUpdate` 与后台任务提醒通过共用按设备与轮次隔离的完成记录和通知 tag（配合 `setOnlyAlertOnce(true)` 与 `VISIBILITY_PRIVATE`）协同去重，而非在 `TaskProgressLiveUpdate` 中直接抑制 `DONE`。

## Android 0.8.19 - 2027-01-01

### Android 客户端（`android-v*` 通道）

- 在主线程串行发布完成提醒并记录交付凭证；已有前次尝试快照时，重连仅收到完成快照也能补报。普通关闭后台提醒会保留有界历史。旧 `task-notify` 不含尝试时间，缓存被清后无法区分从未观察到的新重试与重复事件；HyperOS 和手表实测仍待完成。
- 普通任务释放共用执行器时唤醒最新的网络探测，避免最后一次网络变更一直停留在待执行槽中。
- `TaskProgressLiveUpdate` 与后台任务提醒共用按设备与轮次隔离的完成记录和通知 tag（配合 `setOnlyAlertOnce(true)` 与 `VISIBILITY_PRIVATE`），在重连仅收到进度快照而无 `task-notify` 重放时仍可补报 `DONE`，并避免后续轮询或关闭提醒时重复通知。Android 设置新增 **通用任务提醒文本** 隐私选项（[#629](https://github.com/saya-ch/dsh-mobile/issues/629)，由 `@pufpaf415-coder` 报告）。
- 新增有界原地 QUIC 自愈、响应 `home_relay_status` 变化、清理失效传输载体、处理 `onLinkPropertiesChanged`，并修复 `LatestProbeScheduler` 取消与合并逻辑。

## Windows 0.1.11 - 2027-01-01

### Windows 客户端（`windows-v*` 通道）

- 固定 `dsh-mobile-iroh@0.1.0-alpha.5`（`win32-x64`），与 `phone-sim` 同步严格中继策略（`relayPolicy`：`custom-only` / `relay-only`），在 `BackgroundEventWatcher` 中新增 45 秒 `HeartbeatReadTimeout`，启用 TCP keep-alive，支持 `phone-sim` stdin `network-change`，采用非破坏性重连，并响应 `NetworkAvailabilityChanged`、有界恢复预算与直接唤醒探测。
- 启动时静默检查更新，手动检查优先。同时提供安装包和校验文件时才显示应用内更新按钮。下载中断或校验失败时清理本次下载的文件。

## 0.9.25 - 2027-01-01

### 移动访问插件

- **已发布伴随组件固定版本**：`dsh-mobile-iroh@0.1.0-alpha.5` 已发布并在四个平台（`win32-x64`、`linux-x64`、`darwin-x64`、`darwin-arm64`）固定，包含此前未单独发布的 `0.1.0-alpha.4` 中间改动（`--relay-fallback-n0`、原地 `network-change`）。本机已安装的旧组件（`< 0.1.0-alpha.5`）会在面板显示 **更新官方组件**。
- **严格中继策略与迁移**：新增 `custom-only` 与 `relay-only` 策略（`StrictRoutes`、`--relay-policy`，以及不可降级至旧版的 ALPN `dsh-mobile-iroh/1/custom-only`、`dsh-mobile-iroh/1/relay-only`）、官方 n0 迁移时的 `ALPN_DRAIN`（`dsh-mobile-iroh/1-drain`）排水（新流切换，旧流自然结束）、需显式开启的 `--relay-probes` 诊断事件（`relay-probes` / `providers.iroh.relayProbes`）、多中继故障转移与隔离退避，以及损坏 `relay.json` 的 fail-closed 面板修复流程（`invalid: true`）。涉及严格策略的破坏性切换或移除旧节点需显式确认 `confirmRePair: true`（否则返回 `409 iroh_relay_repair_required`）。
- **连接连续性与诊断**：处理 HTTP CONNECT 代理交接隧道后的套接字错误；为压缩和未压缩的 WebSocket 客户端与上游套接字启用 TCP keep-alive（`setKeepAlive(true, 20_000)`），压缩 WebSocket 桥接会定期探测客户端并关闭失去响应的连接；`iroh-host` 支持原地 `network-change`、系统网卡变更监听与唤醒 DNS 重置。
- **桌面设置**：在设置页打开「移动访问」，可选择是否在侧栏底部显示快捷入口。入口默认显示，宿主缺少设置分区时也会保留。偏好按桌面来源在本地保存。感谢 [@leopold7](https://github.com/leopold7) 提出 [#637](https://github.com/saya-ch/dsh-mobile/issues/637)。
- **向后兼容**：`--relay-probes` 与 `--relay-recovery` 保持 opt-in；`mixed` / `default` 配对描述符继续省略 `relayPolicy`；保留 `X-DSH-Mobile-Iroh-Relay: 1` 兼容行为并支持 `X-DSH-Mobile-Iroh-Relay-Policy: 1`（同时兼容 `X-DSH-Mobile-Iroh-Relay: 2`）。
- **GA 前待完成**：真机 Wi-Fi↔5G 切换实测、企业 VPN 抓包验证以及公网香港中继回退实测仍待完成。

## Windows 0.1.10 - 2026-12-30

### Windows 客户端（`windows-v*` 通道）

- 通过 `WatcherSessionBinding` 将后台事件续期与 UI 队列严格绑定到当前 watcher 生命周期与设备，防止会话替换后处理迟到事件或将取消误报为撤销；启动回退改为按最近配对时间选择可用设备，不影响列表显示顺序。
- 完备更新检查流程：按 `per_page=100` 与经校验的 `Link: rel="next"` 分页查询 Releases、正式版默认跳过预发布、强制校验资产与发布页 HTTPS/来源、对 `.sha256` 做 4096 B 有界流式读取、区分 HTTP 429 与异常响应格式、清理过期临时下载目录，并在启动后静默检查一次（发现新版时在设置图标显示提示圆点，补齐 8 语言词条）。

## Android 0.8.18 - 2026-12-30

### Android 客户端（`android-v*` 通道）

- 将已接受的任务完成提醒与实时动态岛视觉渲染队列分离（`TaskProgressLiveUpdateQueue`），避免新任务刷新覆盖上一轮尚未落地的完成提醒；发布前重新校验当前设备凭据、尝试标识、修正后结果与已读回执，并按电脑与轮次去重。
- 新增 `StatusBarBackdrop` 与 `drawerObserver`，在抽屉展开/收起、窗口尺寸变化及主题切换期间准确同步状态栏遮罩背景与图标对比度。

## 0.9.24 - 2026-12-30

### 移动访问插件

- 在不可逆的 iroh 配对启动前，于协调器队列内先结清非活动远程通道的清理状态；将 managed → external 切换的取消意图提前围栏；仅对私有临时文件的 `open` 与 `rename` 重试 Windows 瞬态句柄占用（绝不重放部分写入）。
- 托管 TLS 私钥临时文件在写入密钥前先限制 ACL 并通过 `r+` 写入；持久化 iroh CA 证书/私钥仅存一半时 fail-closed（`iroh_tls_ca_invalid`）；登出时区分推送运行时初始化中与已稳定无 Host（超时以 `push_unavailable` fail-closed）。
- 扩充 `/mobile` 定制指南（`src/mobile-guide.ts`），补齐热更新生效与认证边界、移动 DOM／hook 约定、扩展与 Worker 约束以及附件验收规范，让零源码上下文的 agent 也能安全上手。

## Windows 0.1.9 - 2026-12-30

### Windows 客户端（`windows-v*` 通道）

- 将独立 Windows x64 客户端从 alpha 预览毕业为首个正式非预发布版本（`windows-v0.1.9`），继续提供便携 zip、Inno Setup 安装包及对应 SHA-256 校验文件，并保持 `--latest=false` 不覆盖插件的仓库 `latest` 入口。

## Android 0.8.17 - 2026-12-30

### Android 客户端（`android-v*` 通道）

- 放宽外链跳转与下载限制，同时保持 WebView 自身严格同源。用户主动点击的 `http://`、`https://`、`mailto:` 与 `tel:` 链接直接交给系统浏览器或对应应用打开；非手势触发的跳转、外链重定向以及 iframe 内点击的外链改为弹出带目标地址的确认框，不再直接拦截。
- 支持带 `#fragment` 的同源下载、同源 `blob:` 导出（经原生 `files.save.*` 通道落盘）以及有界 `data:` URL 下载，外链文件下载改为弹窗询问是否交给系统浏览器下载；仍严格拦截受限网关鉴权路径、路径穿越与危险协议。
- 回环隧道地址重连时跳过局域网重发现。

## 0.9.23 - 2026-12-30

### 移动访问插件

- 将 DSH `0.4.0-rc.2` 纳入 10 版本滚动支持窗口（退役 `0.3.0-rc.3`）。避免插件卸载期间将常规设置行回退挂载到旧插槽，仅在回退路径兼容 `INACTIVE_EFFECT` 与 `NOT_LIVE`，并在延迟分组激活失败时安全回滚暂存行（[#620](https://github.com/saya-ch/dsh-mobile/issues/620)、[#621](https://github.com/saya-ch/dsh-mobile/pull/621)）。
- 同时安装文档预览与代码查看器时自动关联代码查看器依赖，避免仅排除代码查看器导致文本预览失败；既有冲突配置通过启动恢复页按设备显式恢复（[#622](https://github.com/saya-ch/dsh-mobile/pull/622)）。
- 通用设置新增默认关闭的「对话标签：按轮次跳转」菜单，支持折叠历史感知以及滚动/编辑安全取消（[#617](https://github.com/saya-ch/dsh-mobile/issues/617)、[#619](https://github.com/saya-ch/dsh-mobile/pull/619)）。
- 修复已回答问题的 Web Push 与 APNs 通知抑制：识别收件箱准入中的答复、隔离失败投影的旧值，并在提交推送前对会话变更与已移除意图做有界预检（[#623](https://github.com/saya-ch/dsh-mobile/pull/623)、[#624](https://github.com/saya-ch/dsh-mobile/pull/624)）。
- 将本地管理路由注册与局域网启动同 APNs 初始化解耦，启动失败时立即关闭已发布网关，保留 Funnel 关闭前排队的终端错误，并串行化远程控制器初始化与关闭（[#616](https://github.com/saya-ch/dsh-mobile/pull/616)）。

## 0.9.22 - 2026-12-28

### 移动访问插件

- 恢复 DSH 0.4 下的文件预览和分享。按宿主声明的格式读取文件，使用会话当前工作目录解析相对路径，拒绝编码错误的远端主机标识。保留兼容旧版的服务键，历史滚动优化同时支持新旧会话历史接口（[#608](https://github.com/saya-ch/dsh-mobile/issues/608)、[#614](https://github.com/saya-ch/dsh-mobile/issues/614)）。
- 宿主使用桌面原生目录选择器时，移动端的工作区选择器和「编辑工作区 → 添加文件夹」也能选择目录。每个入口独立生效，兼容缺少编辑入口的旧版宿主（[#612](https://github.com/saya-ch/dsh-mobile/pull/612)）。
- Android App 的通用设置新增「返回键呼出会话列表」，默认关闭。窄屏下开启后，按返回可打开会话抽屉。按返回关闭抽屉后，1.5 秒内再按一次会交给 Android 处理。开关仅在移动插件控制抽屉的页面显示（[#613](https://github.com/saya-ch/dsh-mobile/pull/613)）。

## Windows 0.1.8-alpha - 2026-12-27

### Windows 客户端（预发布，`windows-v*` 通道）

- iroh 传输启动遇到暂时性错误时按 `1.5s / 3s` 重试。会话中符合条件的断线按 `2s / 5s / 10s` 自动重连。系统唤醒时探测活动会话。唤醒或网络地址变化都可触发已中断会话的重连。用户取消、撤销与终止性凭据错误会停止重试；客户端仍为 Alpha 预览（[#590](https://github.com/saya-ch/dsh-mobile/pull/590)）。
- 从已认证的原生配对、续期与唤醒后的活动会话探测响应同步已保存 iroh 中继列表，支持切回默认（iroh / n0），无需重新配对。上述客户端恢复与中继同步可用于当前固定的 `0.1.0-alpha.3` 伴随组件，不依赖未来 `0.1.0-alpha.4` 的迁移功能（[#590](https://github.com/saya-ch/dsh-mobile/pull/590)）。

## Android 0.8.16 - 2026-12-27

### Android

- 从已认证的原生配对、续期与成功探测响应更新已保存的 iroh 中继列表，包括以空列表切回默认（iroh / n0），无需重新配对（[#590](https://github.com/saya-ch/dsh-mobile/pull/590)）。
- 在后台线程将 WebView Cookie 写入磁盘，减少暂停 Activity、页面加载完毕或安装会话时主线程阻塞的风险。同一主机的会话安装仍按顺序等待写入完成。清理站点数据期间若用户已导航到新页面或按下返回键，旧的恢复回调不会再跳转（[#601](https://github.com/saya-ch/dsh-mobile/pull/601)）。

## 0.9.21 - 2026-12-27

### 插件

- 将电脑端的「移动页面模块 → 管理」移入「移动访问 → 设置」；手机端的设备级覆盖仍位于「设置 → 常规」。将可选中继明确命名为「DSH Mobile 中继（香港）」，该服务尽力提供、无在线率 SLA（[#588](https://github.com/saya-ch/dsh-mobile/pull/588)）。
- 减少不必要的输入栏与拖放检查、空闲推送快照复制、重复网关目录解析和操作结果序列化；活动会话标记变化后丢弃过期的图片选择结果（[#589](https://github.com/saya-ch/dsh-mobile/pull/589)）。
- 缩小实时页面外壳类名搜索范围，避免重复查找已知的主视图归属、等待卡片与侧栏行（[#592](https://github.com/saya-ch/dsh-mobile/pull/592)）。
- 加固 iroh 有界恢复：连续伴随组件退出或启动超时仍在重试预算内恢复，清理失败或非瞬态错误立即停止。宿主睡眠/唤醒或网络变化通知会干净重启当前固定的 `0.1.0-alpha.3` 组件，保留身份与配对（[#590](https://github.com/saya-ch/dsh-mobile/pull/590)）。
- 仅在新版客户端请求且通过认证的 iroh 原生配对、续期与探测响应中返回规范化中继列表，使 Android 与 Windows 客户端无需重新配对即可更新已保存中继；空列表表示默认（iroh / n0），兼容旧客户端与旧网关（[#590](https://github.com/saya-ch/dsh-mobile/pull/590)）。
- 插件与 Windows 客户端继续使用 `0.1.0-alpha.3`。宿主原地处理网络变化、跨平台睡眠检测、传输层撤销报告和从香港中继迁移到 n0 需要后续 `0.1.0-alpha.4` 组件支持。迁移还需要更新原生客户端。
- 为兼容的第三方 `dsh.dataDirs` v2 备份工具声明范围有限、需主动选择的定制文件。默认不选择配对、推送密钥与运行状态，也不涵盖任意扩展依赖或自定义路径。恢复到受监视目录后，扩展 Host 可能在启动或下一次扫描时自动执行，复制文件前须审查导入代码（[#602](https://github.com/saya-ch/dsh-mobile/pull/602)）。
- Windows 上将已校验的 iroh 版本目录移入安装位置遇到瞬态 EPERM 或 EBUSY 时重试；提升失败则恢复原目录，恢复也失败时保留备份。组件日志最多记录五条底层错误消息，每条限 300 个字符（[#599](https://github.com/saya-ch/dsh-mobile/pull/599)）。
- TLS 证书或密钥读取被拒时保留原始权限错误。仅监听端口的 `listen` 调用失败时显示端口指引。FRP 无法启动或版本检查失败时，提示检查执行权限和系统安全日志。配置校验失败后，插件串行复查当前 FRP 状态，`frpc --version` 的超时为 5 秒（[#600](https://github.com/saya-ch/dsh-mobile/pull/600)）。

## Windows 0.1.7-alpha - 2026-12-26

### Windows 客户端（预发布，`windows-v*` 通道）

- 修复 [#575](https://github.com/saya-ch/dsh-mobile/issues/575) 反馈的四处界面问题（[#582](https://github.com/saya-ch/dsh-mobile/pull/582)，感谢 [@bvbhu](https://github.com/bvbhu)）：
  - 在授权中的 `ProgressPanel` 与设备卡片之间增加 10 DIP 底部间距（`Margin="0,16,0,10"`）。
  - 通过 `InputModality` 与 `FocusCues.KeyboardCues`，仅在键盘导航时显示焦点环，覆盖自定义模板（`App.xaml`）、主窗口控件（`MethodChoice`、`MethodTab`、`QuietAction`）与 `RenameDialog`，避免鼠标点击后残留蓝色焦点环。
  - 将 `UpdateResultText` 改为只读且可选中的 `TextBox`（`SelectableMessage`），含 GitHub Releases 链接的失败信息可以选中复制。
  - 引入 `CardSurface`，把 `DropShadowEffect` 分离到无文字的背景层，保持设备卡片、设置分组卡片、`LangPicker` 弹窗、`ToolTip` 与 `RenameDialog` 上 ClearType 文字清晰。
- 后续打磨（[#587](https://github.com/saya-ch/dsh-mobile/pull/587)）：
  - 将 `SelectableMessage` 的 `CaretBrush` 绑定到 `Foreground`、`SelectionBrush` 设为 `AccentBrush`，保证深浅主题下的可读性。
  - 把阴影 `Border` 放在不透明内容面之后，并为 `LangPicker` 的 `PART_Popup`、`ToolTip`、`RenameDialog` 设置 `RenderOptions.ClearTypeHint="Enabled"`。
  - `SetUpdateText` 改用 `SetResourceReference(Control.ForegroundProperty, ...)` 支持实时切换主题；转发 `UpdateResultText` 滚轮事件到父容器；新增绑定 `PlacementTarget` 的主题化 `Copy` 右键菜单。
  - 将 `_showKeyboardCues` 设为 `volatile`，从 `IsNavigationKey` 中排除非导航按键，并挂载触摸/触控笔预览与一次性 `ContextMenu` 类处理器。
  - 保持 `ButtonContrastTests` 测试窗口隐藏，并补充 13 个 `IsNavigationKey` 排除用例。

## 0.9.20 - 2026-12-25

### 插件

- 将 **iOS App 推送（APNs）** 移入移动访问对话框的「设置」子页（与「诊断」「设备」并列），并为 `iroh` 通道卡片增加状态徽章（`P2P` → `Installed` → `Ready`）。
- 在支持 `settings.general.group` 的 DSH 宿主上，将插件新增行归入「设置 → 常规」下独立的「移动访问」分组（旧宿主回退为平铺行），移除重复分隔线。
- 修复**阅读模式**：折叠后的输入栏为精简的 `40px` 条，而非整块多行输入栏；仅在向上滚动离开底部时折叠（向下不折叠），DOM 替换后仍跟踪滚动容器，点击展开时不会误触新露出的按钮。
- 修复移动端**统计栏**：点击时保留固定 `compact` 模式提示，且在 `768px` 以下隐藏桌面宽度手柄，避免把活动状态徽章挤出屏幕。
- 在四个平台目标（`win32-x64`、`linux-x64`、`darwin-x64`、`darwin-arm64`）统一固定 `dsh-mobile-iroh@0.1.0-alpha.3` 伴随组件，默认组件支持 `--relay-url` 与 `--relay-recovery`。
- 检测到旧版伴随组件（含已下载版本目录或旧版已校验副本）时，在组件区与 Relay 要求说明下显示明确的「更新官方组件」按钮，更新成功后自动重连已启用的 iroh 通道。
- 避免 Android、iOS（APNs）与 Web Push 上过早发出 Agent Team 完成提醒；等待队友结束后只播报最新主导回复，Android 实时进度也等真实完成后再标记任务结束。感谢 [@chintoleung](https://github.com/chintoleung) 的 [#581](https://github.com/saya-ch/dsh-mobile/pull/581)。
- 伴随组件下载响应体短于固定长度时自动重试一次，并在错误详情中列出已收与预期大小，以区分传输中断与长度错误。
- 在「移动访问 → iroh → Relay」下新增可选中继选择器：默认（n0）、官方中继（香港 `https://relay.saya.work/`）或经验证的自定义 https 中继列表（最多 8 个、去重、仅域名、体积适配配对描述符）。默认仍为 n0 且未启用；所选中继加入候选池并按延迟与 n0 中继竞争。面板显示直连/中继路径与中继主机名，中继失败使用可区分的错误码；配对描述符携带可选 `relay` 字段，兼容旧描述符与客户端。中继选项需要伴随组件 `0.1.0-alpha.3` 及以上，旧版本会禁用选项并返回 `iroh_relay_sidecar_required`。
- 在面板、文档与测试中移除 iroh 通道的实验标签与徽章。
- 修复环境变量仅暴露大写 `SYSTEMROOT` / `WINDIR`（如工作线程中）时的 Windows PowerShell 路径解析。
- **Windows 私有状态不再每次读取都启动 `icacls`**：每次写入在重命名前先给临时文件设置显式 ACL（不改父目录继承），目标稳定标识（`dev`/`ino`/`birthtimeMs`）匹配时提升校验过的缓存条目；未被替换或符号链接的 `icacls` 后文件标识会被记住，未变化读取跳过 `icacls`，`restrictPrivateDirectory` 仍保留按变更时间校验的缓存并递归检查子项。被拒绝或失败的权限收紧不会缓存，会重试。
- 控制器共享读取设备授权元数据（最多 1 秒）；配对、撤销与重置立即失效共享条目，过期始终按当前时钟判断。
- 本地扩展轮询先比较轻量元数据签名，未变化则不重复读取与哈希；未安装本地扩展时放慢轮询，安装后恢复速度。
- 为网关启动批处理与测量条目大小缓存设置上限：空闲批处理过期、组装正文遵守总字节预算、上游启动版本变更清空两份缓存，常驻仅保留一种表示（不再为每个批处理保留 gzip 副本）。
- 为慢客户端限制网关事件流：排队字节超限或写入来不及排空时断开连接，避免无界缓冲增长。
- 传统资源轮询中跳过未变化自定义资源的重复读取与哈希。
- 运行时日志写入时按 5 MB 轮转，并缓存轮转期间写入的行。
- 降低受管局域网地址轮询频率，连续失败后进一步退避，成功恢复基础速率；陈旧配置与局域网地址警告只在状态变化时发出。
- 保留远程提供方的子进程句柄直到终止真正成功，失败停止会对同一进程重试；重复「禁用」重试保留的子进程，重新启用前先停止它以便失败时可重试。
- 源被解绑时释放推送投递条目，避免失活源持续保活注册。
- 持续排空 iroh 伴随组件 stderr（并防御性排空 stdout）防止管道阻塞，流失败即使仍在启动/配对等待中也按伴随组件异常退出上报。由 [@cuteeeeeeeee](https://github.com/cuteeeeeeeee) 在 [#568](https://github.com/saya-ch/dsh-mobile/issues/568) 反馈。
- 启动或配对等待结束伴随组件时，将拒绝的 iroh 清理失败记为 `iroh_cleanup_failed`；配对等待因伴随组件退出或流错误结束时立即拒绝，不在拆除期间占用提供方协调队列（[#569](https://github.com/saya-ch/dsh-mobile/pull/569)）。
- 新增传输层已授权 iroh 对等端列表与移除路由（`GET /api/mobile-access/remote/iroh/devices`、`POST /api/mobile-access/remote/iroh/devices/forget`）；`POST /api/mobile-access/remote/reset` 同时清理 `remote/devices.json` 与伴随组件 `paired.json`，保留 `identity.key`；显示 32 对等端上限（`device-limit`）。
- 加强 iroh 生命周期与中继监控：`ready` 后意外崩溃时有限次自动重启、90 天叶 TLS 证书自动续期（到期前 30 天内，不轮换 CA）、感知 Fake-IP 的自适应中继探测（稳态 60 秒、故障期间 5 秒）。现已发布并固定支持 `--relay-url` / `--relay-recovery` 的伴随组件 `0.1.0-alpha.3`。
- 允许代理 GUI 文档读取同源 `blob:` URL（`connect-src 'self' blob:`），网关自有文档仍严格 `'self'`；Android App WebView 通过现有 `files.save` 桥接捕获同源 `blob:` `<a download>` 链接。由 [@leonchang35](https://github.com/leonchang35) 在 [#571](https://github.com/saya-ch/dsh-mobile/issues/571) 反馈。
- 复用已有宿主表格滚动容器（如 DSH 的 `.tableScroll` / `.md-table-wide` 或单子元素横向滚动器），不再嵌套 `data-dsh-mobile-table-scroll` 包裹 Markdown 表格，与 Claude Style 等皮肤共存时单元格触摸滑动仍链式传给真实滚动器。由 [@NekogamiJam](https://github.com/NekogamiJam) 在 [#577](https://github.com/saya-ch/dsh-mobile/issues/577) 反馈。
- 新增私有路由访问地址支持（RFC1918/CGNAT/ULA 非回环别名，带精确 Origin 保护）。感谢 [@cui-2017](https://github.com/cui-2017) 的 [#573](https://github.com/saya-ch/dsh-mobile/pull/573)。
- 在 `apps/harmony/` 下新增实验性、仅源码的 HarmonyOS API 20 HTTPS 外壳预览（无发布包）。感谢 [@RuyNol](https://github.com/RuyNol) 的 [#574](https://github.com/saya-ch/dsh-mobile/pull/574)。

### 文档

- 对齐 iroh 平台/客户端支持矩阵（明确列出不支持的客户端与 iroh 排除的 Android 功能），补充香港可选中继的尽力而为/无 SLA 说明，将 Clash/fake-ip 示例从 iroh 0.x 的 `relay.iroh.network` 更新为 iroh 1.0 的 `*.relay.n0.iroh.link`，统一中英文文档中的二进制体积数字，修复 `apps/windows/README.md` 中一处乱码句子，并在 `apps/windows/README.en.md` 中补充 `%LOCALAPPDATA%\DshMobile\data` 回退说明。

## Windows 0.1.6-alpha - 2026-12-25

- 将配对描述符中的可选 iroh 中继 URL 带入已保存设备与 `phone-sim` 伴随组件参数；已保存中继遇到不支持 `--relay-url` 的旧伴随组件时，给出明确的「更新 iroh 组件」错误而非未知参数错误。已保存中继列表与其他端一样设上限；继承的 `DSH_IROH_RELAY_URL` 不再在后台擅自选择中继。（`phone-sim` 不提供 `PeerPath` 上报或中继故障探测；`SidecarProvisioner.cs` 与 `sidecar/manifest.json` 现已固定 `0.1.0-alpha.3`。）
- 复用已安装的 iroh 伴随组件副本时尊重 `DSH_HOME`（回退 `%USERPROFILE%\.dsh`）。
- 允许同源 `blob:https://` 下载并保留 WebView2 建议文件名，不再退回到原始对象 URL 标识。由 [@leonchang35](https://github.com/leonchang35) 在 [#571](https://github.com/saya-ch/dsh-mobile/issues/571) 反馈。
- 显示 iroh 伴随组件下载进度并支持就地重连；清理失效 iroh 会话，重试中断下载，收紧诊断。
- 移除 iroh 的实验性措辞。

## Android 0.8.15 - 2026-12-25

- 将配对描述符与已保存设备绑定中的可选 iroh 中继 URL 传入原生传输层；描述符中继与 n0 中继一同加入候选池。描述符中继列表与其他端一样设上限：最多 8 个 https 域名，体积适配描述符。
- iroh 失败按真实原因上报而非统一错误码，区分中继不可达、中继 URL 无效、配对失败、超时、端口不可用、无地址与不可用。
- 加强 iroh 超时、下载、恢复、错误分类与设备缓存；恢复前台时检查 iroh 状态并汇总粘贴的配对信息；显示 `device-limit`、加固中继探测，并在原生传输层导出 `network_change`。
- Android WebView 通过现有 `files.save` 桥接捕获同源 `blob:` `<a download>` 链接。由 [@leonchang35](https://github.com/leonchang35) 在 [#571](https://github.com/saya-ch/dsh-mobile/issues/571) 反馈。
- Android 各语言移除 iroh 实验性措辞。
- 保持既有 Android 包名、签名者与已保存配对，支持就地升级。

## 0.9.19 - 2026-12-22

### 插件

- 减少在 iPhone 与 iPad 上滑动加载更早消息时的跳转；已在内存中的页面不受影响。
- 当 DSH 自带自动分页器时交由其加载更早消息；若已取回的页面仍停留在“加载更早”，在顶部附近向下轻拉并在滚动停止后可显露该页。旧版 DSH 维持原有手势控制。
- 将无法读取的 Windows 防火墙探测报告为未知而非缺失（[#548](https://github.com/saya-ch/dsh-mobile/pull/548)）。
- 在已保存路径加载完成前禁用诊断 WebSocket 路径编辑，并将远程提供方的保存／连接绑定到操作启动时提交的提供方（[#551](https://github.com/saya-ch/dsh-mobile/pull/551)、[#552](https://github.com/saya-ch/dsh-mobile/pull/552)）。
- 历史挂起后仍保持显式关闭的推送状态可见，并忽略迟到的刷新结果（[#553](https://github.com/saya-ch/dsh-mobile/pull/553)）；在就绪／配对等待结束后释放 iroh 子进程监听器、取消过期的阅读模式滚动帧、在发起预取时即开始会话预取冷却，并在关停排空前中止组件下载（[#554](https://github.com/saya-ch/dsh-mobile/pull/554)–[#557](https://github.com/saya-ch/dsh-mobile/pull/557)）。
- 在 Windows 上遇到托管证书重命名争用时重试，同时保留首个错误并清理临时文件（[#562](https://github.com/saya-ch/dsh-mobile/pull/562)）。
- 原生 App 续期会话并刷新资源期间隐藏自定义认证提示，并保留 70 秒兜底超时（[#564](https://github.com/saya-ch/dsh-mobile/pull/564)）。
- 高负载下按单设备公平配额与最近最少使用顺序淘汰网关会话，减少繁忙设备续期时挤掉其他设备的会话（[#561](https://github.com/saya-ch/dsh-mobile/issues/561)、[#565](https://github.com/saya-ch/dsh-mobile/pull/565)）。

## Android 0.8.14 - 2026-12-22

- 在 15 秒轮询与事件流重连期间复用任务进度会话，不再每次请求都续期。删除配对、清除站点数据，或设备被撤销／过期时清除缓存的会话与锁，并防止进行中的续期重新写回缓存（[#561](https://github.com/saya-ch/dsh-mobile/issues/561)、[#565](https://github.com/saya-ch/dsh-mobile/pull/565)）。由 [@owenzhao](https://github.com/owenzhao) 报告。
- 升级后兼容上一版任务灵动岛的删除指纹，确保首次滑动即可划掉既有通知。断开失败的后台事件流连接，并在服务重新绑定时重置即时 401 重试预算（[#567](https://github.com/saya-ch/dsh-mobile/pull/567)）。
- 保持既有 Android 包名、签名者与已保存配对，支持就地升级。

## Android 0.8.13 - 2026-12-21

- 当仅 `step` 或 `tool` 变化时不再重新发送任务灵动岛通知。这两个字段不会渲染在通知中，但此前参与了内容标识并导致每次事件都轮换删除令牌。现在同一轮次内的步骤／工具进展会保留原记录与删除令牌，避免未变化的常驻内容唤醒锁屏；真实的任务、计数、连接、语言和主题变化仍会更新。由 [@owenzhao](https://github.com/owenzhao) 在 [#558](https://github.com/saya-ch/dsh-mobile/issues/558) 中报告。

## Android 0.8.12 - 2026-12-18

- 修复 Android 0.8.11 的后台 ANR。设备偏好变更回调不再重入任务进度存储锁，存储也会在释放该锁后再发布进度，从而消除主线程与 WorkManager 之间的锁顺序死锁。支持就地升级并保留既有配对。

## Android 0.8.11 - 2026-12-18

- 修复两个 Android 0.8.10 APK 的启动崩溃。保留启动期间 WorkManager 使用的 Room 构造函数，并在两个发布产物中校验它。支持就地升级并保留既有配对。

## Android 0.8.10 - 2026-12-18

- 可以在常驻通知中查看运行中的任务，也可以从手机桌面添加任务小组件；点按任务可打开对应配对电脑上的会话。
- 通知能否以实况形式展示取决于 Android 版本和手机厂商。
- 交互式 HTML 预览现在允许在内嵌框架中打开同源 Blob 文档。

> 更早版本的更新记录请查看[英文完整版](/en/changelog/)或 [GitHub CHANGELOG.md](https://github.com/saya-ch/dsh-mobile/blob/main/CHANGELOG.md)。
