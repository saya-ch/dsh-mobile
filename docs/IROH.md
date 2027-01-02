# iroh 连接

iroh 用加密直连（打不通时走中继）代替公网域名和隧道账号：手机先找到电脑的加密身份，再把流量送回本机网关。你不需要准备域名、端口映射或另一套 HTTPS 隧道。

> 插件 0.7.0 和 App 0.7.0 完整版整合电脑端通道、固定 TLS、配对界面和 Android 原生传输；功能默认关闭。iroh 自 0.7.0 起可用；插件固定已发布的 sidecar 0.1.0-alpha.5（插件 0.9.0 起支持 macOS，从更早版本或旧 sidecar 升级后需重新安装或更新组件）；能否直连、是否经过中继及连接速度取决于两端网络，不保证在所有校园网、企业网或运营商环境下可用。
> 相关设计见独立仓的[集成接缝](https://github.com/saya-ch/dsh-mobile-iroh/blob/main/docs/INTEGRATION_SEAM.md)。

## 前提

- **电脑端（Host）**：支持 Windows x64（`win32-x64`）、Linux x64（`linux-x64`）、macOS x64（`darwin-x64`）与 macOS arm64（`darwin-arm64`）。**不支持** `linux-arm64` 与 `win32-arm64`。（注：目前本仓库 `iroh-host` CI 矩阵构建 `linux-x64`、`win32-x64` 与 `darwin-arm64`；`darwin-x64` 仍不在 CI 矩阵中。）
- **客户端（支持）**：
  - Android 10+，安装含 iroh 的完整版 `-iroh.apk`（仅支持 `arm64-v8a` 与 `x86_64`）。两个 APK 使用相同包名和正式签名，只需安装一个。
  - Windows 便携版/安装版客户端（`win-x64`）：详见 [Windows 客户端说明](https://github.com/saya-ch/dsh-mobile/blob/main/apps/windows/README.md)。当前 Windows 端通过 `phone-sim` 运行 sidecar，尚不支持 `PeerPath` 路径显示与中继故障探测。
- **客户端（不支持）**：iOS / iPadOS（含 Safari PWA 与 [iPhone 源码预览](https://github.com/saya-ch/dsh-mobile/blob/main/docs/IOS_SHELL.md)）、HarmonyOS（含 `apps/harmony`）、全部手机与桌面浏览器、32 位 Android 以及普通兼容版 `.apk`（无原生库，仅保留原有 HTTPS 连接并供旧版自动更新使用）。
- 点 **安装官方组件** 一次下好 sidecar：插件从固定的 `dsh-mobile-iroh 0.1.0-alpha.5` 发行版按平台下载（按 MiB 计：Windows x64 约 15.3 MiB、Linux x64 约 24.6 MiB、macOS x64 约 18.4 MiB、macOS arm64 约 18.0 MiB；安装或更新按钮按当前平台以一位小数显示约 15.3 / 24.6 / 18.4 / 18.0 MB，数值按 MiB 换算），校验 SHA-256 后放进插件私有目录；已装配套插件且副本校验通过时会直接复用，不再下载。Rust 源码随主仓在 `native/iroh-host`（公共 core 在 `native/iroh-core`）维护，`iroh-host` CI 目前覆盖 `win32-x64`、`linux-x64` 与 `darwin-arm64`。
- DSH Mobile 保持启用；iroh 默认关闭。局域网独立运行，远程通道为单选，切换到 iroh 会停止之前的远程通道。

Android App 上 **iroh 暂不包含以下特性**：后台任务提醒、任务岛实时进度、主屏幕任务小组件、同电脑局域网↔远程自动切换，以及设备列表后台可达性检测（未连接时没有隧道可探测）。

## 使用

1. 在 **移动访问** 选择 `iroh`。
2. 点 **安装官方组件**（带下载大小）：首次下载并校验 sidecar，通过才算就绪；再次点击会复用已校验的副本。若本机已安装低于 `0.1.0-alpha.5` 的旧组件，主按钮会切换为 **更新官方组件**，中继提示下方也会提供同款内联更新按钮，就地更新后保留身份与配对。哈希不对、平台不支持都会直接给出原因，不会启动半截通道。注意只是点开通道开关不会触发下载。
3. 打开远程开关：插件依次解析端点身份、签发端点专属网关证书（自有 CA，90 天叶子证书，剩余 30 天内自动续签且不轮换 CA）、起专用网关、拉起 sidecar 进程并等待 `ready`。`ready` 表示 sidecar 已连接且网关在回环监听。若 sidecar 在进入 `ready` 后意外崩溃，插件会按有界退避策略自动重启（重启过程中连续遭遇退出或启动超时仍会在退避预算内继续重试，清理失败或非瞬时错误则立即停止）；检测到电脑休眠唤醒或调用 `notifyNetworkChange()` 时，当前固定的 `0.1.0-alpha.5` sidecar（含未单独发布的 `0.1.0-alpha.4` 协议改动）会改走原地 `network-change` 命令通知端点重新绑定，而仍运行 `0.1.0-alpha.3` 的旧组件会触发一次干净重启。
4. 点 **生成 iroh 配对二维码**，用完整版 Android App 扫描，或复制配对信息粘贴到完整版 Android App 或 Windows 客户端的 iroh 配对页。描述符绑定 sidecar 的 6 位码、网关的一次性 token 和固定 CA；再次生成会替换旧配对窗口，客户端通过 iroh 上的普通 pair 接口核销网关 token。sidecar 最多保存 32 个传输层已授权对端，超出上限时返回 `device-limit`。
5. 关闭或切换通道会停止自有进程与网关，不删除已保存的配对。独立 App 的包名不同，其 Keystore 凭据不会自动迁移到本 App。

未安装组件时不显示主操作按钮，通道卡片角标显示 **点对点**；安装后变为 **已安装**，通道就绪后变为 **已就绪**。安装后，开关、生成二维码和复制配对信息三个按钮保持同排。复制按钮在没有有效配对内容时置灰；从插件 0.8.3 起，已有有效配对内容但二维码图片未生成时，也可复制并粘贴到 App 的 iroh 配对页。重复复制不会重新生成配对码。

需要回收组件占用空间时，先关闭 iroh 远程访问，再展开组件详情，选择 **移除已下载的 iroh 组件**。它只删除本插件下载的固定版本程序，不删除身份、配对或外部伴随包；再次使用时可重新安装或复用已校验的外部副本。运行中不允许清理，直接调用管理 API 也会被拒绝。

## 中继选择与隐私边界

「移动访问 → iroh → 中继」提供三种选择，默认选中 **默认（iroh / n0）**（沿用 iroh 自带 n0 中继，保持原有行为）：

- **默认（iroh / n0）**：不传自定义中继参数，行为与旧版本一致。
- **DSH Mobile 中继（香港）**：固定为 `https://relay.saya.work/`（可选开关，默认不启用）。该节点为维护者自建的单区域公益服务，**尽力而为、无可用性 SLA**，不替代直连，默认仍为 n0；对稳定性或地域有要求时请使用默认（iroh / n0）或自建自定义中继。
- **自定义 URL**：只接受一个或多个 `https://` 域名地址（只允许域名，不接受 IP 字面量；不含路径、凭据、查询或片段，最多 8 个，自动去重；去重后总字节不超过 512 个 UTF-8 字节）。

**非默认中继需要 0.1.0-alpha.3 及以上的 sidecar；严格策略、独立探测与 `1-drain` 需要 0.1.0-alpha.5 及以上的 sidecar。** 自定义/DSH Mobile 中继通过 `--relay-url` 传给 sidecar；插件现已发布并固定 `dsh-mobile-iroh 0.1.0-alpha.5`。若本机仍装着低于 `0.1.0-alpha.5` 的旧组件（例如未升级的伴随包或 `0.1.0-alpha.3`），面板会显示一键 **更新官方组件** 按钮（主区块与中继提示下方均提供）；低于 `0.1.0-alpha.3` 时面板会禁用「DSH Mobile 中继（香港）」与「自定义 URL」，管理 API 也会以 `iroh_relay_sidecar_required` 拒绝不支持的中继或严格策略。配置了中继时，插件还会向 0.1.0-alpha.3 及以上的 sidecar 传 `--relay-recovery` 以开启中继恢复事件；旧插件不传这个参数，所以旧插件配新 sidecar 不会收到新事件。默认（iroh / n0）路径完全不受影响。

在默认的混合策略（`mixed`，包括未保存策略的旧配置）下，配置了非空中继列表时，所选中继会**加入候选池**，与 n0 中继一起按延迟（RTT）择优，没有「优先」「回退」之分：iroh 仍以 `presets::N0` 启动（保留 `dns.iroh.link` / pkarr 发现，以便按节点 ID 找到对端），再把合并后的候选中继池（所选中继与 n0 中继）作为候选集合。DSH Mobile 中继需要开放 **UDP 7842（QAD）**；如果只提供 443 HTTPS，n0 中继的 QAD 探测会更早成功，所选中继在竞速中几乎不会被选中。Android 与 Windows 客户端还会把描述符里的中继地址直接加入拨号地址，因此即使发现受阻也能拨到已知中继。

在混合策略下，配置了中继列表后，主机侧会在后台探测这些中继的可达性，只连接你自己配置的域名：iroh 当前使用的 home relay 用 iroh 自己的连接状态判断，其余中继用一次 TCP 连接（443，或 URL 里写明的端口）判断。探测采用**自适应间隔**（稳态每 60 秒一次；检测到不可达/故障期间加密为每 5 秒一次），并能识别 Fake-IP 代理响应以免误报。**全部**已配置中继持续不可达约 10 秒后，面板才会收到一条 `iroh_relay_unreachable` 提示（同一次故障只提示一次）。中继恢复后 sidecar 会发一次 `relay-recovered` 恢复事件，面板上的提示随之消失；通道重连或重启同样会清除它，之后再故障还能再提示。恢复事件是可选能力：插件只在配置了中继且 sidecar 为 0.1.0-alpha.3 及以上时才传 `--relay-recovery`，因此旧插件不会收到它不认识的事件，提示保持到重连。因为这些中继与 n0 中继同池竞速，这条提示是**降级提示而不是通道失败**：通道通常仍然可用，sidecar 也不会因此停止。默认（iroh / n0）路径没有配置任何中继，因此完全不会产生这条提示。

面板会显示当前通道是「直连」还是「经中继」以及中继域名。配对二维码/描述符新增可选 `relay` 字段（主机当前中继 URL 列表）：混合模式的新客户端会保存该列表并与自己的候选池合并（去重，仍与 n0 同池）。默认（iroh / n0）下描述符仍只有原有 10 个字段，旧客户端照常可用；选择 DSH Mobile 或自定义中继时描述符会携带 `relay`，需要 0.8.15 及以上的 App（更早版本会拒收带 `relay` 字段的描述符），此时请改用「默认（iroh / n0）」配对；不带 `relay` 的旧描述符始终可用。

### 自建中继严格策略（组件 0.1.0-alpha.5）

插件现已发布并固定 `dsh-mobile-iroh 0.1.0-alpha.5`；若本机仍为更早版本（`< 0.1.0-alpha.5`），面板会提示 **更新官方组件**。以下策略需要插件 `0.9.25+`、支持 `--relay-policy` 的 `0.1.0-alpha.5+` Host/Windows sidecar，以及支持相同策略的 `Android 0.8.19+` 原生库 / `Windows 0.1.11+` 客户端；**两端必须支持并使用相同策略**。仅升级插件或一端组件不够，旧组件会被拒绝（`iroh_relay_sidecar_required`），不会静默回退混合模式。

策略只用于 **自定义 URL**。**旧配置未保存 `policy` 时仍按 `mixed` 工作**，默认 n0 与香港模式保持原有行为；支持策略选择的面板中，**新切换到自定义 URL 时预选 `custom-only`**，可显式改为 `mixed`，不应把这一预选当作已保存旧配置的迁移：

| 策略 | 允许的路径 | 发现与回退 |
| --- | --- | --- |
| `mixed`（旧配置默认） | 直连、自定义中继与 n0 同池竞速 | 保留 n0 公共发现与原有回退 |
| `custom-only`（`--relay-policy custom-only`） | 允许打洞直连，中继只用配置的自建域名 | 禁用公共 DNS/Pkarr 发现，不加入 n0，不回退到公共中继 |
| `relay-only`（`--relay-policy relay-only`） | 只用配置的自建中继 | 同样禁用公共发现与 n0；禁用直连 IP 传输、QAD 打洞与端口映射 |

严格策略要求非空自建中继列表；拒绝 n0 域名（`iroh.link`、`iroh.network`、`n0.computer` 及其子域）与香港公益中继 `relay.saya.work`。自建域名仍需通过系统 DNS 解析，禁用公共发现并不意味着不使用 DNS。`relay-only` 禁止的是 P2P/直连 IP 传输、外部 QAD 打洞与端口映射，不代表系统零 UDP：系统 DNS 等仍可能使用 UDP。

严格配对描述符除 `relay` 外增加可选 `relayPolicy`，只接受 `custom-only` 或 `relay-only`；缺少 `relay`、空列表、未知策略或 `relayPolicy: 'mixed'` 均拒绝。混合模式不写这个字段，旧描述符继续按混合模式工作。**切入、切出或更换严格策略必须重新生成描述符并重新配对所有要使用新策略的设备**；仅自动同步中继 URL 不会改变已保存的策略。严格 ALPN 不兼容旧端，不允许降级到旧协议；不要删除身份或清空全部配对来绕过策略不匹配。

### 安全更换自建节点

同一严格策略下，先添加新节点并保留全部旧节点，让设备通过旧节点连接并完成认证同步，再明确移除旧节点。离线设备可能尚未收到新列表，移除它依赖的旧节点后可能无法恢复，需重新配对；这不是任意节点或策略切换都能保持连通的保证。

旧配置或目标配置处于严格策略时，改变策略（包括首次进入严格策略，或切回混合、默认或香港模式）或移除任一旧节点，都必须在保存前明确确认“将断开连接，App 需要重新配对”。管理 POST 需带 `confirmRePair: true`，缺少确认返回 `iroh_relay_repair_required`；取消不会提交。相同策略仅增加节点可以认证同步，未变化的配置不会重连。切入或切换严格策略仍需新的配对描述符；保留设备身份、名称和无关配对，不清空存储。

网络恢复仅作限次、有界的重试，不无限循环，也不能修复已失去所有旧节点的离线设备。严格策略不会通过 n0 降级恢复。

### 中继诊断

已发布的 `0.1.0-alpha.5` sidecar 通过 `--relay-probes` 显式开启独立中继探测：只探测已配置域名，在管理状态的 `relayProbes` / sidecar 的 `relay-probes` 事件中分别报告 HTTPS `/ping`、QAD 与当前 home relay 的 `selected` 标记。HTTPS 通过 TLS 校验后要求成功 HTTP 状态，QAD 要收到外部地址发现响应，不只是完成 QUIC 握手。结果包括 `ok`、`dns`、`tls`、`timeout`、`error`、`disabled`；`relay-only` 的 QAD 显示 `disabled` 是预期行为。首轮立即执行，健康时约每 60 秒、异常时约每 10 秒探测；它与上面的旧版降级提示探测不是同一个机制。

探测成功只证明该服务的对应探测可达，`selected` 只表示 home relay，不证明某个设备的流量正经过它；请同时看实际 peer 路径与客户端连接结果。混合模式可在自建 HTTPS 连续两轮恢复后请求 iroh 重新测量候选池，但不强制换中继，也不中断活跃连接。严格模式没有 n0 兜底：全部自建中继不可达可能导致连接失败，不能套用“通道通常仍可用”的混合模式提示。

### 已配对设备的中继同步、断线恢复与仅打洞回退（n0）

- **已配对客户端同步中继列表**。Android 与 Windows 在调用 `native-pair`、`native-renew`、`native-probe` 时发送 `X-DSH-Mobile-Iroh-Relay: 1` 和 `X-DSH-Mobile-Iroh-Relay-Policy: 1`，同时保留 `X-DSH-Mobile-Capabilities: installation-id`。iroh 网关在认证成功后返回 `irohRelay` 与 `irohRelayPolicy`，也接受 `X-DSH-Mobile-Iroh-Relay: 2` 来请求这两个字段。只发送第一个请求头时，仅返回中继列表。空列表表示默认 n0。混合模式客户端接受 `mixed` 或旧网关省略的策略字段。严格模式客户端要求策略完全匹配。混合模式下使用 `0.1.0-alpha.3` 即可同步 URL。切换策略需要重新配对。
- **Windows 断线恢复（Windows 0.1.11+）**。会话中 iroh 暂时断线时，客户端按 `1s / 3s / 6s / 12s / 20s` 的间隔重试。用户取消、撤权或凭据终态错误会终止重试。系统唤醒、网络地址或可用性变化时，客户端检查连接。网络事件防抖为 2 秒，连续事件最多等待 5 秒。`native-probe` 超时为 10 秒。使用 `0.1.0-alpha.5+` sidecar 时，Windows 还可通过 stdin 向 `phone-sim` 发送 `network-change`。
- **Android 断线恢复（Android 0.8.19+）**。QUIC 原地恢复最多在 12 秒内尝试两次。收到终态拒绝时立即停止。
- **Rust sidecar 跨平台唤醒检测、原地 `network-change` 与撤权识别（已包含于已发布的 `0.1.0-alpha.5` sidecar，合并了未单独发布的 `0.1.0-alpha.4`）**：`native/iroh-host` 新增基于 `SystemTime` / `Instant` 跳变对比的 `sleep_watch`（覆盖 Linux/macOS 挂起期间单调时钟冻结场景）、`host` 与 `phone-sim` 的 `{"version":1,"type":"network-change"}` stdin 命令，以及 `phone-sim` 对宿主撤权关闭码（`1`, `revoked`）的显式报错。
- **DSH Mobile 中继（香港）仅打洞、超时回退 n0（已包含于已发布的 `0.1.0-alpha.5`；本地排空正例已验证，公网/真机/企业 VPN 待验证）**：在 `mode: 'official'` 且 sidecar 版本 `>= 0.1.0-alpha.4`（含当前固定 `0.1.0-alpha.5`）时，插件会额外传 `--relay-fallback-n0`。新版宿主与客户端在首轮 TLS 握手通过 `ConnectOptions::with_additional_alpns` 零额外 RTT 协商 `dsh-mobile-iroh/1`（旧客户端/旧宿主自动回落 `dsh-mobile-iroh/0` 且永不收到迁移消息）。若经香港中继连接超过 10 秒仍未升级为直连，宿主会按需懒启动纯 n0 端点（同 `SecretKey`、不发布 Pkarr 记录）并通过控制流发送 `Wire::RelayMigrate`；客户端原地新建纯 n0 连接并切换活跃会话，保持本机回环监听不断开。`0.1.0-alpha.5` 通过专用 `dsh-mobile-iroh/1-drain` ALPN 标记迁移连接：新流转到新连接，旧连接上已开始的流自然排空，而非立即强制关闭；普通重连仍替换旧会话。本地回退正例已验证迁移时旧下载与 WebSocket 不断，支持这一排空行为；公网香港迁移、真机 Wi-Fi↔5G 切换及企业 VPN 抓包仍待验证，不能据此承诺所有实网环境无缝。若 n0 不可达则保留原连接；**`custom` 自定义中继模式保持原有同池竞速行为，不会自动回退 n0。** 对仍使用 `0.1.0-alpha.3` 或更早 sidecar，或 `0.8.15` 或更早 App 的流量，仍建议在香港中继服务端配置 `client_rx` 带宽限速。

隐私边界：**中继（含可选的 DSH Mobile 中继（香港）`https://relay.saya.work/`、n0 中继及自定义中继）只转发端到端加密流量，能看到 IP、节点 ID 与流量大小，看不到内容**；TLS 仍在手机/客户端与电脑网关之间端到端终止。混合模式的 n0 发现服务同样会看到你的节点 ID 与 IP；严格策略禁用该公共发现，但自建中继仍保留上述元数据可见性。

## 安全边界

- 中继 URL 校验、描述符往返与旧格式兼容由 `tests/iroh-relay-config.test.ts`、`tests/iroh-pairing.test.ts` 和 Rust/Android/Windows 单测覆盖。
- sidecar 只允许代理到 `127.0.0.1`/`::1` 的回环网关，TLS 仍端到端；命令与事件都是版本化、有界（命令与事件行 16 KiB、peer 行 64 KiB）、未知字段直接拒绝。
- 换 CA 指纹/换二进制/挪文件都会让校验失败，不会静默跑旧通道：缺少或损坏的组件停在 `unavailable`；CA 证书或指纹不符、或网关启动失败时进入 `error`，面板显示远程网关启动失败（`gateway_start_failed`）；而身份文件损坏或不可读是另一个错误码（`iroh_identity_invalid` / `iroh_identity_failed`），见下面错误码表。换成另一份**有效**身份不会报错，但会变成新身份，旧配对随之失效。
- 传输层授权与设备 Token 授权是两套独立记录。面板与管理 API 已提供传输层已授权对端列表与移除能力（`GET /api/mobile-access/remote/iroh/devices` 与 `POST /api/mobile-access/remote/iroh/devices/forget`），可单独撤销某个已授权 peer；已授权对端上限为 32 个，达到上限时新配对返回 `device-limit`。执行 `POST /api/mobile-access/remote/reset` 会同时清空 `remote/devices.json` 与 sidecar 的 `paired.json`（保留 `identity.key`，以免不必要地轮换端点身份）。

## 排障

iroh 身份和证书必须存放在仅当前用户或受信系统账户可写的目录树。Windows 默认的用户 profile 下 DSH 状态目录通常符合此用途；自定义状态位置时也要检查父目录权限，默认位置也可能因祖先目录允许其他账户写入（部分 AppData、共享或重定向 profile）而被拒绝。遇到权限被拒绝时，先检查目录权限，不要通过放宽 ACL、删除真实身份或移入不可信目录来绕过检查；已有身份应先备份并保留。

> 维护者注：组件发布前必须通过的首次启用验证见 `tests/iroh-pinned-first-use.test.ts`；验证失败时不要通过放松目录 ACL 检查或替换真实身份来让它通过。

| 现象 | 含义 |
| --- | --- |
| `iroh_companion_missing` | 还没点安装（或配套不在常规布局旁）；先点安装官方组件，或用 `DSH_MOBILE_IROH_COMPANION` 指向配套绝对路径复用 |
| `iroh_sidecar_invalid` | 已装文件被改动过；重新点安装即可覆盖修复，配套副本损坏则重装配套 |
| `iroh_platform_unsupported` | 当前系统/架构没有 sidecar 发布 |
| `iroh_data_directory_insecure` | Windows 状态目录的某个上级目录允许其他账户写入或替换。请把 `DSH_HOME` 移到私有目录，或修正上级目录 ACL；插件日志会保留 sidecar 的脱敏 stderr 说明。不要用手动改 `stateFile` 或状态目录来切换位置：该字段决定整个 DSH Mobile 状态目录，改动会让配对记录、设备令牌、TLS 与 iroh 身份在新目录重建，旧目录不会自动迁移，手机需要重新配对；确需换位置请走正常配置入口并在改动前备份。在 profile patch 里改 `config` 时要写全所有字段，因为 DSH 整体替换该条目配置，不逐键合并（参见[可信网络](TRUSTED_NETWORKS.md)的 config 覆盖说明） |
| `iroh_identity_invalid` / `iroh_identity_failed` | 先检查状态目录及父目录是否私有、已有身份是否损坏，保留原文件再排查；`id` 仅检查已有身份，首次创建使用 `tls-prepare`，不是靠复制或删除身份修复 |
| `iroh_start_timeout` | 查看 DSH 日志中的 iroh 错误及网络连接，确认固定组件可运行；不要反复重新配对来替代进程排查 |
| `iroh_relay_invalid` | 中继地址格式不合法（仅允许 https 域名，不接受 IP 字面量、最多 8 个）。这是**启动期**的配置错误：sidecar 不会用这份列表启动，检查 URL 后重连 |
| `iroh_relay_unreachable` | 混合策略下运行期的**降级提示，不是通道失败**（严格模式没有 n0 兜底，须结合实际路径判断连接是否可用）：主机侧探测到**全部**已配置中继持续不可达（约 10 秒的持续窗口；同一次故障只提示一次）。中继恢复后 sidecar 会发一次 `relay-recovered` 恢复事件，面板上的提示随之消失；通道重连或重启同样会清除它，之后再故障还能再提示。已配置中继与 n0 中继同池竞速，所以通道通常仍然可用，sidecar 也不会因此停止。提示里只有中继域名与失败原因（DNS 失败 / 连接被拒 / 超时 / 认证被拒），没有凭据或完整 URL；按提示修复中继或改回「默认（iroh / n0）」后重连 |
| `iroh_relay_repair_required` | 旧配置或目标配置严格且改变策略或移除旧节点时缺少明确重配确认；先保留旧节点添加新节点并让在线设备认证同步，再确认断开与 App 重新配对后保存 |
| `iroh_relay_sidecar_required` | 选择了 DSH Mobile 或自定义中继，但当前已安装的 sidecar 版本不支持 `--relay-url`（需 `0.1.0-alpha.3` 及以上），或选择了严格策略但当前组件低于 `0.1.0-alpha.5`（不支持 `--relay-policy`）；点击面板上的 **更新官方组件**（主区块或中继提示下方内联按钮）更新至已发布的 `0.1.0-alpha.5`，或改回「默认（iroh / n0）」。严格策略还要求 `plugin 0.9.25+`、`sidecar 0.1.0-alpha.5+`、`Android 0.8.19+` / `Windows 0.1.11+` 客户端且两端使用同一策略 |
| 通道 `ready` 但手机连不上 | 检查 App 是否为完整版、设备是否支持打包的 ABI，以及描述符是否有效；电脑就绪不等于手机已连通，连接中继服务也不等于数据一定经过中继 |

## 通道就绪但移动定制加载失败

电脑端 `ready` 只表示本地组件和端点已准备好，不保证手机的清单、CSS、脚本及事件流都已正常加载。会话可用但定制加载失败时，分别查看页面提示与同一时段的脱敏 HTTP 日志；清单不可用与定制资源加载失败需要分开定位。`parser/400/other` 不足以确定请求格式问题，连接重置的 `transport` 记录也不是服务端拒绝请求的证据。采样含义见[慢链路诊断](SLOW_CONNECTIONS.md)。

二维码扫描失败但复制内容可配对时，请分别说明扫描入口、App 版本与生成后经过的时间，不要上传原始描述符、二维码或配对密钥。该现象不能仅凭通道就绪判为已解决，也不应通过关闭证书验证、清除现有配对或修改全局代理来排查。

## VPN/代理与网络环境

iroh 直连优先、中继兜底。直连使用 QUIC/UDP，发现和中继还要求相应网络服务可达。以下环境因素**可能**干扰连接，属于排查方向，并非每一种 VPN 或网络都已确认存在的故障机制：

- **全局 VPN/TUN**（系统级虚拟网卡）可能接管 UDP 与 DNS，使直连和中继握手都无法完成。有用户在 Win11 + WSL2 镜像网络、手机移动数据下反馈：关闭全局 VPN 后约 6 秒可用，把 DSH Mobile 加入 VPN 分应用排除后同样恢复。这是社区实测，不代表所有 VPN/网络组合或两种 ABI。
- **DNS 策略**（fake-IP、过滤规则）：域名发现依赖 DNS 解析，fake-IP 模式可能把发现域名解析到代理虚拟 IP。
- **回环入口**：App 通过 `*.iroh.localhost` 访问本机网关，本机回环地址不应交给远程代理/DNS 处理。

可尝试的排查（自愿进行，以本机安全策略为准）：

1. 在 VPN/代理客户端把 DSH Mobile（包名 `io.github.sayach.dshmobile`）加入分应用绕过/排除列表；调试包与独立 App 的包名不同。这指社区 Android App，不是官方 DSH Desktop，请按实际安装的包配置。
2. 若客户端支持按域名规则，可将发现/中继相关域名设为直连。以 Clash Meta 为例（仅示意，语法以你的客户端为准）：iroh 1.0 使用 `*.relay.n0.iroh.link` 与 `dns.iroh.link`，均在 `iroh.link` 后缀下，可写 `DOMAIN-SUFFIX,iroh.link,DIRECT`；若启用了可选的 DSH Mobile 中继（香港）或自定义中继，再补充 `DOMAIN,relay.saya.work,DIRECT` 或你的自定义中继域名。使用 fake-ip 时可在 `fake-ip-filter` 中加入 `+.iroh.link` 以及 `+.relay.saya.work`（或你的自定义中继域名）。这些域名的 DNS 与 UDP 都要能直连。域名规则只能覆盖客户端解析相关的部分，**不能**保证覆盖全部直连 peer IP、中继服务与回环路径，也不能概括为“必须有 UDP 否则一定不可用”。
3. `*.iroh.localhost` 是 App 的本机入口，不应送往远程代理/DNS。
4. Always-on/锁定类 VPN 策略可能不允许分应用绕过；本插件不会绕过系统安全策略、关闭证书校验或强制切换网络。

原生“检测 VPN 并提示”只是可选后续，当前版本不含该功能；是否开关 VPN 由用户自行决定。

英文版见 [IROH.en.md](/en/docs/iroh/)。
