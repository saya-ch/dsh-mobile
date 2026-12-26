# 架构与安全模型

[English](ARCHITECTURE.en.md) · [返回 README](README.zh-CN.md)

本文说明 HarmonyOS 客户端的内部结构与安全边界，便于维护者审阅与真机验收。功能范围、构建命令与验收清单见 [README.zh-CN.md](README.zh-CN.md)。

> 状态：本客户端为**尚未发布的社区预览**（`0.1.0-alpha.1`，最低 HarmonyOS 6.0.0 / API 20），没有已发布的下载链接、没有 release tag、也没有独立发布轨道，**尚未在物理鸿蒙硬件上完成验收**。它不推进插件（`v*`）、Android（`android-v*`）或 Windows（`windows-v*`）轨道的版本。

## 分层结构

```mermaid
flowchart TB
  subgraph UI["UI 视图层 (ArkUI)"]
    Entry["EntryAbility"] --> Index["Index (薄协调器)"]
    Index --> Home["HomeView"]
    Index --> Pair["PairView"]
    Index --> Settings["SettingsView"]
    Index --> WebPage["GatewayWebPage"]
    WebPage --> Bridge["WebBridgeController"]
  end

  subgraph Services["原生服务层 (API 20)"]
    DevStore["DeviceStore (HUKS AES-256-GCM)"]
    SetStore["SettingsStore"]
    Log["ClientLog"]
    GwClient["GatewayClient (RCP)"]
    Cookies["SessionCookies"]
    Lan["LanDiscovery (UDP / HTTPS)"]
    Downloads["DownloadManager"]
  end

  subgraph Policy["可移植策略与模型层 (零 @kit.* 依赖)"]
    AppVer["AppVersion"]
    GwPol["GatewayPolicy"]
    BrPol["BridgePolicy"]
    LogPol["ClientLogPolicy"]
    Trust["CertificateTrust / SslRequestTracker"]
    Async["BoundedBodyCollector / OperationGate / RequestOwner / SerialQueue"]
    Models["PairingModels / SettingsModels"]
  end

  subgraph Platform["系统能力与远端网关"]
    Sys["HUKS / RCP / ArkWeb / UDP / DocumentViewPicker"]
    Gateway["DSH Mobile Gateway (HTTPS / WSS)"]
  end

  Bridge <-->|"精确 origin WebMessagePort"| WebPage
  UI --> Services
  Services --> Policy
  Bridge --> BrPol
  Services --> Sys
  GwClient --> Gateway
  WebPage --> Gateway
  Lan --> Gateway
```

可移植策略与模型层不包含任何 `@kit.*` 导入，可在 Node 环境下由 Vitest 通过 `tests/harmony-arkts-loader.ts` 直接加载执行，因此仓库单测运行的是真实生产逻辑而非副本。

## 模块职责

### 版本单一事实源

`0.1.0-alpha.1`（`versionCode: 1000000`，`USER_AGENT = 'DSHMobileHarmonyOS/0.1.0-alpha.1'`）在以下四处保持一致，并由 `scripts/check-harmony-project.mjs` 校验：

- `apps/harmony/AppScope/app.json5`
- `apps/harmony/oh-package.json5`
- `apps/harmony/entry/oh-package.json5`
- `apps/harmony/entry/src/main/ets/security/AppVersion.ets`

### 可移植策略与模型（`entry/src/main/ets/`，零 `@kit.*`）

| 文件 | 职责 |
| --- | --- |
| `security/AppVersion.ets` | 版本号、平台标签与 `USER_AGENT` 常量 |
| `security/GatewayPolicy.ets` | Origin 归一化、导航与下载策略、含全部 18 个非可路由 IPv4 网段的 `RemoteHostPolicy`、`parseConnectionInput`、`parseManualOriginInput`、`parseDiscoveryAnnouncement`、下载文件名与 MIME 解析 |
| `security/BridgePolicy.ets` | 精确 origin `WebMessagePort` 协议校验、UTF-8 字节上限、`HARMONY_CAPABILITIES`、带单次使用 `initToken` 与精确 origin 握手的 `buildPageAdapterScript` |
| `security/ClientLogPolicy.ets` | 120 条有界内存日志环形缓冲区，脱敏配对 key、token、Cookie、认证头、fragment 与 43 位不透明令牌 |
| `security/CertificateTrust.ets` | CA 校验、自签名/有效期/SHA-256 指纹决策辅助逻辑 |
| `security/BoundedBodyCollector.ets` | 有界响应体收集与超限拒绝 |
| `security/OperationGate.ets` | 并发操作互斥与生命周期门控 |
| `security/RequestOwner.ets` | 请求归属与过期结果隔离 |
| `security/SerialQueue.ets` | 主机级或存储级串行队列 |
| `security/SslRequestTracker.ets` | 并发 SSL 错误回调追踪与单次结算取消语义 |
| `model/PairingModels.ets` | `mode`、`requiresCa`、`lastConnectedAt`、`deviceKey = mode + ':' + instanceId`、向后兼容解码，以及排序/重命名/启动选择/相对时间辅助函数 |
| `model/SettingsModels.ets` | 主题（`system\|light\|dark`）、语言（`system` + 8 种语言）、显示缩放（`80–125`）、`autoConnectLast`、`lastDeviceKey` |

### 原生服务（API 20，零第三方 OHPM 依赖）

| 文件 | 职责 |
| --- | --- |
| `entryability/EntryAbility.ets` | 加载设置并应用 `setColorMode` 与 `setAppPreferredLanguage`；全屏安全区边距与 `avoidAreaChange`；关闭 `setWebDebuggingAccess(false)`；在 `loadContent` 回调内设置 `KeyboardAvoidMode.RESIZE` |
| `model/DeviceStore.ets` | HUKS AES-256-GCM 加密 preferences；解密失败抛出 fail-closed 的 `DeviceStorageUnavailable`；失败或中断会话调用 `abortSession`；维护 `pending_cookie_origins_v1`；按 `deviceKey` 执行 upsert/remove/`saveOrdered` |
| `model/SettingsStore.ets` | 非敏感应用偏好持久化 |
| `model/ClientLog.ets` | 内存态脱敏诊断日志容器 |
| `model/GatewayClient.ets` | 禁用重定向的 RCP 客户端；仅 `/mobile-access/ca.cer` 允许 `remoteValidation: 'skip'` 引导；无凭据 `GET /mobile-access/discovery` 探测；私有 CA 通过 `ValidationCallback` 固定校验 |
| `model/SessionCookies.ets` | 按主机串行安装或过期四个 Session/CSRF Cookie 别名 |
| `model/LanDiscovery.ets` | `PairView` 局域网扫描当前执行有界 UDP 广播 `DSH_MOBILE_DISCOVER_V1`；另有仅走系统信任链的 `probeOrigin` 辅助方法供 HTTPS `/mobile-access/discovery` 探测使用，不申请额外权限 |
| `model/DownloadManager.ets` | ArkWeb `WebDownloadDelegate` 接管下载、短路径暂存（`<= 255` 字节）、调用 `DocumentViewPicker.save()` 与暂存清理 |

### 视图与桥接

| 文件 | 职责 |
| --- | --- |
| `pages/Index.ets` | 薄协调器：管理 `HOME` / `PAIR` / `SETTINGS` / `WEB` 视图切换、启动自动连接、`HOME` 上 15 秒状态轮询、重命名弹窗、5 秒撤销删除（同时立即移除凭据并尝试过期 Cookie）、`auth.renew` 与 `mobile.switch-computer` |
| `view/HomeView.ets` | 已配对电脑列表、可达状态展示、排序/重命名/删除入口 |
| `view/PairView.ets` | 配对链接与手动 Origin 输入、零权限 `PasteButton` 粘贴、系统扫码、局域网发现、Tailscale/cpolar 提示 |
| `view/SettingsView.ets` | 主题、8 种语言 + 跟随系统、显示缩放（80–125%）、自动连接开关、脱敏客户端日志查看/复制/清空、关于与内置 `THIRD_PARTY_NOTICES.txt` |
| `view/GatewayWebPage.ets` | 安全区沉浸、2vp 进度条、主题感知错误遮罩（重试与切换电脑）、`.darkMode`、`.textZoomRatio`、`WebBridgeController`、`DownloadManager`、`lastDocumentPath` 持久化、保留 `accessStep(-1)`/`backward()` 的返回键处理 |
| `view/WebBridgeController.ets` | 精确 origin `WebMessagePort` 控制器，处理桥接动作、事件转发与能力暴露 |

### 资源、宿主机识别与检查

- 资源：9 个字符串词典（`base`、`en`、`zh_CN`、`ja`、`ko`、`es`、`fr`、`de`、`it`），各 130 个键；浅色（`base/element/color.json`）与深色（`dark/element/color.json`）各 13 个语义色 token；内置 `resources/rawfile/THIRD_PARTY_NOTICES.txt`。
- 宿主机识别：`src/client-platform.ts` 在 `Android`/`Linux` 之前识别 `DSHMobileHarmonyOS/`、`HarmonyOS`、`OpenHarmony`。
- 检查与 CI：`scripts/check-harmony-project.mjs`（`npm run check:harmony-project`，已接入 `npm run verify`）、`tests/harmony-{gateway-policy,async-policy,product-policy,project}.test.ts`（含 `apps/mobile/contract/url-policy-cases.json` 对齐校验）、`scripts/build-harmony-linux.sh --build-mode debug|release|both`（默认 `debug`）、`.github/workflows/harmony.yml`。

## 安全不变量

- **最小权限**：仅申请 `ohos.permission.INTERNET`。系统扫码与 `PasteButton` 不赋予 App 常驻相机或剪贴板读取权限。
- **私有 CA 引导与固定**：只有 `/mobile-access/ca.cer` 允许 API 18 起提供的 `remoteValidation: 'skip'` 引导模式，且响应体受限，必须先通过自签名 CA、有效期和 SHA-256 实例指纹校验，才允许发出任何认证请求。
- **原生请求禁用重定向与内存 CA 校验**：所有原生 RCP 请求禁用重定向（防止配对令牌被转发到其他入口），在内存中加载固定 CA 并通过 `ValidationCallback` 校验证书链、主机名与有效期。
- **发现不是信任**：无凭据 `/mobile-access/discovery` 仅返回发现元数据，不作为信任锚，也不用于判定已配对电脑的可达状态。
- **加密存储 fail-closed**：`DeviceStore` 使用 HUKS AES-256-GCM 加密 preferences。解密失败抛出 `DeviceStorageUnavailable`，不得将其视为空列表或覆盖原数据；失败或中断的 HUKS 会话调用 `abortSession` 清理。
- **WebView 边界**：顶层导航限于精确 HTTPS Origin；`onSslErrorEvent` 仅在同时满足 `Untrusted`、匹配配对 HTTPS/WSS authority、以及基于已保存 CA 的链/主机名/有效期校验通过时放行；清除旧 SSL 决策失败会关闭页面；默认 `setWebDebuggingAccess(false)`。
- **日志脱敏与零遥测**：`ClientLogPolicy` 仅在内存中保留最多 120 条记录，写入前脱敏配对 key、token、Cookie、认证头、fragment 与 43 位不透明令牌。客户端**没有**崩溃上报或 Sentry 集成，不发送任何遥测数据。

## WebMessagePort 与 javaScriptProxy 决策

本客户端刻意**不使用** `javaScriptProxy` 或 `registerJavaScriptProxy` 向网页注入全局原生对象，而是通过精确 origin 的 `WebMessagePort` 建立通道：

- `BridgePolicy.buildPageAdapterScript` 生成的适配脚本使用单次使用 `initToken` 与精确 origin 校验完成握手，防止非配对 origin 或重复注入劫持通道。
- 所有入站消息经过 UTF-8 字节上限（`MAX_BRIDGE_MESSAGE_BYTES`）与协议结构校验。
- 已开放能力与动作仅限：
  - `clipboard.write`
  - `auth.renew` / `auth.renew.cancel`
  - `mobile.switch-computer`
  - `mobile.display-scale.get` / `mobile.display-scale.set`
  - `files.save.begin` / `files.save.append` / `files.save.finish` / `files.save.cancel`
  - `device.revoked`
  - `keyboard.subscribe` / `keyboard.state`
  - `page.background` / `page.scroll`
- 刻意**不提供**以下能力：`clipboard.read`、`camera.capture`、`files.pick`、`notification.*`、`share`、`files.share`。

## 设备键与 Cookie 主机作用域

- **`deviceKey`（`mode:instanceId`）**：设备记录使用 `mode + ':' + instanceId` 作为唯一键，区分同一 `instanceId` 下的 `LAN` 与远程条目，避免互相覆盖。解码逻辑向后兼容旧记录，并统一用于排序、重命名、启动选择与 `lastDeviceKey`。
- **Cookie 主机作用域**：ArkWeb Cookie 的主机作用域不区分端口，因此四个仅限主机的安全 Session/CSRF Cookie 别名按主机串行写入；一旦批次开始必须写完，避免新 Session 搭配旧 CSRF。连接同一主机的另一个网关会替换该主机的会话别名；需要同时保留两个独立网页会话时，请使用不同主机名。过期失败的 Origin 会写入加密重试列表 `pending_cookie_origins_v1`，并在同主机重新安装新别名时清理。

## 应用内下载暂存限制

- `DownloadManager` 通过 ArkWeb `WebDownloadDelegate` 接管下载，先写入短路径暂存文件 `${cacheDir}/dsh-downloads/dsh-dl-<seq>.tmp`（路径长度限制 `<= 255` 字节，避免长文件名或 UTF-8 字节膨胀触发文件系统失败），随后调用 `DocumentViewPicker.save()` 由用户选择目标位置，并在完成或取消后清理暂存文件。
- 桥接路径的 `files.save.{begin,append,finish,cancel}` 同样受 `MAX_SAVE_BYTES`（8 MiB）约束；下载文件名与 MIME 解析由 `GatewayPolicy.ets` 统一负责。

## 未发布与未验证边界

- 当前无已发布下载、无 release tag、无独立发布轨道。
- `.github/workflows/harmony.yml` 在 API 20 Linux CLI `6.0.0.878` 上编译 debug 与 release 两个**未签名** HAP，运行 `npm run check:harmony-project` 与 `tests/harmony-*.test.ts`，仅保留 `harmony-development-hap` 构建产物。
- Node 测试覆盖可移植 ArkTS 策略、资源一致性、清单约束与静态接线，**不执行**真实鸿蒙上的 ArkUI、HUKS、X.509、ArkWeb Cookie、TLS 或 `DocumentViewPicker`。
- 真机或 AGC 云调试验收尚未执行；具体核验项见 [README.zh-CN.md](README.zh-CN.md#api-20-真机与云调试验收清单)。
