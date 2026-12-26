# iroh 连接

iroh 用加密直连（打不通时走中继）代替公网域名和隧道账号：手机先找到电脑的加密身份，再把流量送回本机网关。你不需要准备域名、端口映射或另一套 HTTPS 隧道。

> 插件 0.7.0 和 App 0.7.0 完整版整合电脑端通道、固定 TLS、配对界面和 Android 原生传输；功能默认关闭。iroh 自 0.7.0 起可用；插件固定 sidecar 0.1.0-alpha.3（插件 0.9.0 起支持 macOS，从更早版本升级后需重新安装组件）；能否直连、是否经过中继及连接速度取决于两端网络，不保证在所有校园网、企业网或运营商环境下可用。
> 相关设计见独立仓的[集成接缝](https://github.com/saya-ch/dsh-mobile-iroh/blob/main/docs/INTEGRATION_SEAM.md)。

## 前提

- **电脑端（Host）**：支持 Windows x64（`win32-x64`）、Linux x64（`linux-x64`）、macOS x64（`darwin-x64`）与 macOS arm64（`darwin-arm64`）。**不支持** `linux-arm64` 与 `win32-arm64`。（注：目前本仓库 `iroh-host` CI 矩阵构建 `linux-x64`、`win32-x64` 与 `darwin-arm64`；`darwin-x64` 仍不在 CI 矩阵中。）
- **客户端（支持）**：
  - Android 10+，安装含 iroh 的完整版 `-iroh.apk`（仅支持 `arm64-v8a` 与 `x86_64`）。两个 APK 使用相同包名和正式签名，只需安装一个。
  - Windows 便携版/安装版客户端（Alpha 预览，`win-x64`）：详见 [Windows 客户端说明](https://github.com/saya-ch/dsh-mobile/blob/main/apps/windows/README.md)。当前 Windows 端通过 `phone-sim` 运行 sidecar，尚不支持 `PeerPath` 路径显示与中继故障探测。
- **客户端（不支持）**：iOS / iPadOS（含 Safari PWA 与 [iPhone 源码预览](https://github.com/saya-ch/dsh-mobile/blob/main/docs/IOS_SHELL.md)）、HarmonyOS（含 `apps/harmony`）、全部手机与桌面浏览器、32 位 Android 以及普通兼容版 `.apk`（无原生库，仅保留原有 HTTPS 连接并供旧版自动更新使用）。
- 点 **安装官方组件** 一次下好 sidecar：插件从固定的 `dsh-mobile-iroh 0.1.0-alpha.3` 发行版按平台下载（按 MiB 计：Windows x64 约 14.4 MiB、Linux x64 约 23.6 MiB、macOS x64 约 17.6 MiB、macOS arm64 约 17.1 MiB；安装或更新按钮按当前平台以一位小数显示约 14.4 / 23.6 / 17.6 / 17.1 MB，数值按 MiB 换算），校验 SHA-256 后放进插件私有目录；已装配套插件且副本校验通过时会直接复用，不再下载。Rust 源码随主仓在 `native/iroh-host`（公共 core 在 `native/iroh-core`）维护，`iroh-host` CI 目前覆盖 `win32-x64`、`linux-x64` 与 `darwin-arm64`。
- DSH Mobile 保持启用；iroh 默认关闭。局域网独立运行，远程通道为单选，切换到 iroh 会停止之前的远程通道。

Android App 上 **iroh 暂不包含以下特性**：后台任务提醒、任务岛实时进度、桌面任务小组件、同电脑局域网↔远程自动切换，以及设备列表后台可达性检测（未连接时没有隧道可探测）。

## 使用

1. 在 **移动访问** 选择 `iroh`。
2. 点 **安装官方组件**（带下载大小）：首次下载并校验 sidecar，通过才算就绪；再次点击会复用已校验的副本。若本机已安装低于 `0.1.0-alpha.3` 的旧组件，主按钮会切换为 **更新官方组件**，中继提示下方也会提供同款内联更新按钮，就地更新后保留身份与配对。哈希不对、平台不支持都会直接给出原因，不会启动半截通道。注意只是点开通道开关不会触发下载。
3. 打开远程开关：插件依次解析端点身份、签发端点专属网关证书（自有 CA，90 天叶子证书，剩余 30 天内自动续签且不轮换 CA）、起专用网关、拉起 sidecar 进程并等待 `ready`。`ready` 表示 sidecar 已连接且网关在回环监听。若 sidecar 在进入 `ready` 后意外崩溃，插件会按有界退避策略自动重启（重启过程中连续遭遇退出或启动超时仍会在退避预算内继续重试，清理失败或非瞬时错误则立即停止）；检测到电脑休眠唤醒或调用 `notifyNetworkChange()` 时，当前固定的 `0.1.0-alpha.3` sidecar 会触发一次干净重启，未来 `0.1.0-alpha.4` 及以上版本则会改走原地 `network-change` 命令通知端点重新绑定。
4. 点 **生成 iroh 配对二维码**，用完整版 Android App 扫描，或复制配对信息粘贴到完整版 Android App 或 Windows 客户端（Alpha 预览）的 iroh 配对页。描述符绑定 sidecar 的 6 位码、网关的一次性 token 和固定 CA；再次生成会替换旧配对窗口，客户端通过 iroh 上的普通 pair 接口核销网关 token。sidecar 最多保存 32 个传输层已授权对端，超出上限时返回 `device-limit`。
5. 关闭或切换通道会停止自有进程与网关，不删除已保存的配对。独立 App 的包名不同，其 Keystore 凭据不会自动迁移到本 App。

未安装组件时不显示主操作按钮，通道卡片角标显示 **点对点**；安装后变为 **已安装**，通道就绪后变为 **已就绪**。安装后，开关、生成二维码和复制配对信息三个按钮保持同排。复制按钮在没有有效配对内容时置灰；从插件 0.8.3 起，已有有效配对内容但二维码图片未生成时，也可复制并粘贴到 App 的 iroh 配对页。重复复制不会重新生成配对码。

需要回收组件占用空间时，先关闭 iroh 远程访问，再展开组件详情，选择 **移除已下载的 iroh 组件**。它只删除本插件下载的固定版本程序，不删除身份、配对或外部伴随包；再次使用时可重新安装或复用已校验的外部副本。运行中不允许清理，直接调用管理 API 也会被拒绝。

## 中继选择与隐私边界

「移动访问 → iroh → 中继」提供三种选择，默认选中 **默认（iroh / n0）**（沿用 iroh 自带 n0 中继，保持原有行为）：

- **默认（iroh / n0）**：不传自定义中继参数，行为与旧版本一致。
- **DSH Mobile 中继（香港）**：固定为 `https://relay.saya.work/`（可选开关，默认不启用）。该节点为维护者自建的单区域公益服务，**尽力而为、无可用性 SLA**，不替代直连，默认仍为 n0；对稳定性或地域有要求时请使用默认（iroh / n0）或自建自定义中继。
- **自定义 URL**：只接受一个或多个 `https://` 域名地址（只允许域名，不接受 IP 字面量；不含路径、凭据、查询或片段，最多 8 个，自动去重；去重后总字节不超过 512 个 UTF-8 字节）。

**该功能需要 0.1.0-alpha.3 及以上的 sidecar。** 自定义/DSH Mobile 中继通过 `--relay-url` 传给 sidecar；插件现已固定 `dsh-mobile-iroh 0.1.0-alpha.3`。若本机仍装着低于 0.1.0-alpha.3 的旧组件（例如未升级的伴随包），面板会禁用「DSH Mobile 中继（香港）」与「自定义 URL」并提供一键 **更新官方组件** 按钮（主区块与中继提示下方均提供），管理 API 也会以 `iroh_relay_sidecar_required` 拒绝该选择。配置了中继时，插件还会向 0.1.0-alpha.3 及以上的 sidecar 传 `--relay-recovery` 以开启中继恢复事件；旧插件不传这个参数，所以旧插件配新 sidecar 不会收到新事件。默认（iroh / n0）路径完全不受影响。

配置了非空中继列表时，所选中继会**加入候选池**，与 n0 中继一起按延迟（RTT）择优，没有「优先」「回退」之分：iroh 仍以 `presets::N0` 启动（保留 `dns.iroh.link` / pkarr 发现，以便按节点 ID 找到对端），再把合并后的候选中继池（所选中继与 n0 中继）作为候选集合。DSH Mobile 中继需要开放 **UDP 7842（QAD）**；如果只提供 443 HTTPS，n0 中继的 QAD 探测会更早成功，所选中继在竞速中几乎不会被选中。Android 与 Windows 客户端还会把描述符里的中继地址直接加入拨号地址，因此即使发现受阻也能拨到已知中继。

配置了中继列表后，主机侧会在后台探测这些中继的可达性，只连接你自己配置的域名：iroh 当前使用的 home relay 用 iroh 自己的连接状态判断，其余中继用一次 TCP 连接（443，或 URL 里写明的端口）判断。探测采用**自适应间隔**（稳态每 60 秒一次；检测到不可达/故障期间加密为每 5 秒一次），并能识别 Fake-IP 代理响应以免误报。**全部**已配置中继持续不可达约 10 秒后，面板才会收到一条 `iroh_relay_unreachable` 提示（同一次故障只提示一次）。中继恢复后 sidecar 会发一次 `relay-recovered` 恢复事件，面板上的提示随之消失；通道重连或重启同样会清除它，之后再故障还能再提示。恢复事件是可选能力：插件只在配置了中继且 sidecar 为 0.1.0-alpha.3 及以上时才传 `--relay-recovery`，因此旧插件不会收到它不认识的事件，提示保持到重连。因为这些中继与 n0 中继同池竞速，这条提示是**降级提示而不是通道失败**：通道通常仍然可用，sidecar 也不会因此停止。默认（iroh / n0）路径没有配置任何中继，因此完全不会产生这条提示。

面板会显示当前通道是「直连」还是「经中继」以及中继域名。配对二维码/描述符新增可选 `relay` 字段（主机当前中继 URL 列表）：新客户端会保存该列表并与自己的候选池合并（去重，仍与 n0 同池）。默认（iroh / n0）下描述符仍只有原有 10 个字段，旧客户端照常可用；选择 DSH Mobile 或自定义中继时描述符会携带 `relay`，需要 0.8.15 及以上的 App（更早版本会拒收带 `relay` 字段的描述符），此时请改用「默认（iroh / n0）」配对；不带 `relay` 的旧描述符始终可用。

### 已配对设备的中继同步、断线恢复与仅打洞回退（n0）

- **已配对客户端自动同步中继列表（当前 `0.1.0-alpha.3` 即可生效）**：新版 Android App 与 Windows 客户端在调用 `native-pair`、`native-renew`、`native-probe` 时会额外携带 `X-DSH-Mobile-Iroh-Relay: 1` 请求头（原有 `X-DSH-Mobile-Capabilities: installation-id` 保持不变）。仅 iroh 网关会在认证通过后返回可选 `irohRelay` 数组（经规范化校验，空数组表示默认 n0），客户端据此自动更新本地保存的 `relayUrls`（包括切回默认 n0），无需重新配对；旧网关或未带该请求头的旧客户端均不受影响。
- **Windows 客户端断线自愈与唤醒探测（当前 `0.1.0-alpha.3` 即可生效）**：Windows 客户端在会话期间遇到非撤权、非用户取消的 iroh 断开时，会按 `2s / 5s / 10s` 有界自动重连，并在系统休眠唤醒或网络地址变化（2 秒防抖）时触发恢复或对存活连接做 15 秒 `native-probe` 探活；遇到撤权或凭据过期等终态错误立即停止并提示重连。
- **Rust sidecar 跨平台唤醒检测、原地 `network-change` 与撤权识别（源码已就绪，需后续 `0.1.0-alpha.4` sidecar）**：`native/iroh-host` 新增基于 `SystemTime` / `Instant` 跳变对比的 `sleep_watch`（覆盖 Linux/macOS 挂起期间单调时钟冻结场景）、`host` 的 `{"version":1,"type":"network-change"}` stdin 命令，以及 `phone-sim` 对宿主撤权关闭码（`1`, `revoked`）的显式报错。
- **DSH Mobile 中继（香港）仅打洞、超时无缝回退 n0（源码已就绪，需后续 `0.1.0-alpha.4` sidecar 与新版 Android 原生库）**：在 `mode: 'official'` 且 sidecar 版本 `>= 0.1.0-alpha.4` 时，插件会额外传 `--relay-fallback-n0`。新版宿主与客户端在首轮 TLS 握手通过 `ConnectOptions::with_additional_alpns` 零额外 RTT 协商 `dsh-mobile-iroh/1`（旧客户端/旧宿主自动回落 `dsh-mobile-iroh/0` 且永不收到迁移消息）。若经香港中继连接超过 10 秒仍未升级为直连，宿主会按需懒启动纯 n0 端点（同 `SecretKey`、不发布 Pkarr 记录）并通过控制流发送 `Wire::RelayMigrate`；客户端原地新建纯 n0 连接并切换活跃会话，保持本机回环监听不断开。若 n0 不可达则保留原连接，不影响可用性；**`custom` 自定义中继模式保持原有同池竞速行为，不会自动回退 n0。** 对仍使用 `0.1.0-alpha.3` 或更早客户端的流量，仍建议在香港中继服务端配置 `client_rx` 带宽限速。

隐私边界：**中继（含可选的 DSH Mobile 中继（香港）`https://relay.saya.work/`、n0 中继及自定义中继）只转发端到端加密流量，能看到 IP、节点 ID 与流量大小，看不到内容**；TLS 仍在手机/客户端与电脑网关之间端到端终止。n0 发现服务同样会看到你的节点 ID 与 IP。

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
| `iroh_relay_unreachable` | 运行期的**降级提示，不是通道失败**：主机侧探测到**全部**已配置中继持续不可达（约 10 秒的持续窗口；同一次故障只提示一次）。中继恢复后 sidecar 会发一次 `relay-recovered` 恢复事件，面板上的提示随之消失；通道重连或重启同样会清除它，之后再故障还能再提示。已配置中继与 n0 中继同池竞速，所以通道通常仍然可用，sidecar 也不会因此停止。提示里只有中继域名与失败原因（DNS 失败 / 连接被拒 / 超时 / 认证被拒），没有凭据或完整 URL；按提示修复中继或改回「默认（iroh / n0）」后重连 |
| `iroh_relay_sidecar_required` | 选择了 DSH Mobile 或自定义中继，但当前已安装的 sidecar 版本不支持 `--relay-url`；点击面板上的 **更新官方组件**（主区块或中继提示下方内联按钮，需 0.1.0-alpha.3 及以上），或改回「默认（iroh / n0）」 |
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

英文版见 [IROH.en.md](IROH.en.md)。
