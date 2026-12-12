# iPhone 源码预览（iOS 外壳）

[English](<IOS_SHELL.en.md>) · [文档索引](<README.md>)

> **可选的纯源码预览。** `apps/ios` 中包含一个包裹 Safari 所加载的同一 DSH Mobile 页面的轻量 iPhone 原生外壳。安装后的显示名为 **DSH Mobile**，Xcode 工程、target 和 scheme 仍保持为 `DSHMobilePreview`。没有人提供签名构建、TestFlight、App Store 上架、下载或托管的 APNs 中继服务：你需要自己在 Xcode 中构建，将这个启用 APNs 的目标签名安装到物理 iPhone 需要你自己的**付费 Apple 开发者计划**团队（不签名的 iOS 模拟器运行既不需要付费团队，也不需要 `.p8` 密钥）。它不替代[主屏幕 Web App（PWA）](<../README.md#iphone-与-ipad主屏幕-web-apppwa>)，后者仍是在 iPhone 和 iPad 上使用 DSH Mobile 的免安装方式。真机签名安装、真实 Apple APNs 投递、当前启用 APNs 版本的真实路由和 GitHub Actions CI 均**未验证**；依赖它之前请先阅读[验证状态](<#验证状态>)。

## 这个预览是什么

- 插件仍运行在电脑上。外壳是一个 iPhone 应用（仅限 iPhone，iOS 18.4 或更高版本；安装显示名为 **DSH Mobile**，Xcode 工程／target／scheme 为 `DSHMobilePreview`），只有一个网页视图，只打开**一个**网关：你输入的 HTTPS Origin（协议、主机和有效端口）。它不内置页面副本，也不注入通用脚本或 Android 风格的桥接（`window.__DSH_MOBILE_NATIVE__`）。它对页面开放的唯一原生接口是一个窄范围、限定 Origin 的 `WKScriptMessageHandlerWithReply`（`dshMobilePush`），仅暴露给精确已注册网关 Origin 的主框架，用于原生推送设置与令牌状态查询。网关页面上方没有常驻的原生栏，**网关设置**单独打开。
- 它绝不在原生界面中索要配对码、密码或 APNs `.p8` 密钥。登录、配对、会话续期、对话以及 iPhone 推送分类开关全部在网关自己的页面中完成，而 APNs 发送凭据只保存在电脑本机网关上。
- **可选的原生推送通知（APNs）：** `WKWebView` 不暴露浏览器[网页推送](<WEB_PUSH.md#在-iphone-和-ipad-上使用-dsh-mobile>)（该能力仍属于主屏幕 Web App）。作为替代，这个外壳支持直连自托管 APNs，由你自己的电脑网关使用你自己的 `.p8` APNs Auth Key 直接向 Apple 发送，无需外部推送中继。由于设备目标启用了推送通知权限（`aps-environment`），将其签名安装到物理 iPhone 需要**付费 Apple 开发者计划会员**；见[原生推送通知（APNs）](<#原生推送通知apns>)与[不支付 Apple 开发者费用的替代方式](<#不支付-apple-开发者费用的替代方式>)。
- 与主屏幕 Web App 一样，配对、对话与发送通知均要求电脑、DSH 和 Mobile Gateway 保持运行且能被手机访问。即使网关无法连接，也可以打开 App 自己的**网关设置**。

## 构建与前提条件

你需要：

- **仓库源码。** iOS 项目不在 npm 包里。下载或克隆 [`saya-ch/dsh-mobile`](https://github.com/saya-ch/dsh-mobile) 源码，打开 `apps/ios/DSHMobilePreview.xcodeproj`。
- **Xcode 27.2。** 项目文件使用对象版本 110（objectVersion），需要 Xcode 27.2（构建号 27B52）才能打开。更旧的 Xcode 版本无法打开它；更新的版本未验证。
- **模拟器不需要其他条件。** 不签名的 iOS 模拟器构建不需要 Apple 开发者会员，也不需要 `.p8` 密钥。要装到自己的 iPhone 上，需要**付费 Apple 开发者计划会员**来签名这个启用 APNs 的目标，见[下文](<#为自己的-iphone-签名>)。

### 在 iOS 模拟器中运行（无需签名）

打开项目，选择 `DSHMobilePreview` scheme 和一个 iPhone 模拟器作为运行目标，然后运行。仓库不包含团队、证书、描述文件或 `.p8` 密钥，模拟器构建也不需要：Xcode 会对其进行 ad hoc 签名（自动化模拟器测试以 `CODE_SIGNING_ALLOWED=NO` 运行）。已测试的专用模拟器构建不包含付费团队描述文件或内嵌的 APNs entitlement。另有一项纯源码结构检查（`npm run verify` 中的 `npm run check:ios-preview-entitlements`），它只检查 `DSHMobilePreview.entitlements` 与 `project.pbxproj` 配置，不检查构建产物。下面的普通 `xcodebuild … build` 只手动运行过一次，使用 ad hoc “Sign to Run Locally” 签名，不是已提交的检查。

```sh
xcodebuild -project apps/ios/DSHMobilePreview.xcodeproj -scheme DSHMobilePreview \
  -destination "platform=iOS Simulator,id=<模拟器-UDID>" build
```

用 `xcrun simctl list devices` 查看模拟器的 UDID。

### 为自己的 iPhone 签名

**需要付费 Apple 开发者计划会员：** `DSHMobilePreview` 应用目标声明了推送通知 entitlement（`apps/ios/DSHMobilePreview/DSHMobilePreview.entitlements` 中的 `aps-environment = development`，并在 Debug 和 Release 中通过 `CODE_SIGN_ENTITLEMENTS` 绑定）。Apple 将 Push Notifications 能力与 APNs Auth Key（`.p8`）限制在付费 Apple 开发者计划团队内：免费的**个人团队**（Personal Team，即未加入付费开发者计划的 Apple 账户）**无法**签名这个启用 APNs 的目标，也无法签发 APNs `.p8` 密钥。

总体流程来自 Apple，见[在模拟或物理设备上运行你的 App](https://developer.apple.com/documentation/xcode/running-your-app-on-simulated-or-physical-devices)与[在设备上启用开发者模式](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device)：

1. 在 Xcode 中通过 **Xcode > Settings > Apple Accounts** 登录你的付费 Apple 开发者计划账户。
2. 选中 `DSHMobilePreview` target，打开 **Signing & Capabilities**，选择你的付费团队。签名已设为自动。若 Xcode 提示 Bundle Identifier 不可用，请改成你团队独有的标识符，并确认对应 App ID 已启用 **Push Notifications**。
3. 将 iPhone 与 Mac 配对，在手机上打开**开发者模式**（**设置 > 隐私与安全性**），再选择手机作为运行目标。Xcode 会注册设备并创建开发描述文件。
4. 运行。对于签名后的真机产物，可用 `codesign -d --entitlements :- <签名后的-app-路径>` 确认内嵌的 entitlement。

早期未含 APNs 的版本（无 `aps-environment`、图标更新和网关设置改动）曾在一部 iPhone 17 Pro Max 上完成开发签名、安装和启动。更新后的界面以及当前启用 APNs 的版本尚未在真机上签名或安装验证。即便对不含受限能力的 App，据 Apple 说明个人团队的描述文件也会在签发 7 天后过期；不同账户类型的能力与限制请参阅 Apple 的[开发者账户概览](https://developer.apple.com/help/account/basics/about-your-developer-account/)。

**不提供 TestFlight 发布（以及测试者与自建者的区别）：** 本仓库不提供签名二进制、TestFlight 构建、App Store 上架或由维护者托管的 APNs 中继服务。在假设性的 TestFlight 分发场景中，如果分发者用自己的付费 Apple 开发者团队为 App 签名，且推送发送端持有匹配的 APNs 凭据与 topic（例如通过分发者运营的中继服务），**TestFlight 测试者**本人并不需要付费 Apple 开发者账号。但本源码预览不是那种模式：这里由你自己使用付费团队构建并签名，并用同一团队匹配的 `.p8` 密钥在自己的本机网关上运行直连自托管 APNs。

### 让签名改动只留在本地

选择团队或修改 Bundle Identifier 会把两者写入 `apps/ios/DSHMobilePreview.xcodeproj/project.pbxproj`，这是一个受版本控制的文件。不要提交这个改动，也绝不要提交 Team ID、Bundle ID 覆盖、描述文件或 `.p8` 密钥。更新源码或参与贡献之前，先查看该文件的 diff 并只还原其中的签名改动（不要还原整个受控文件，那也会丢弃无关的本地修改），或在单独的本地检出中工作；之后再重新选择团队。`xcodebuild` 也接受在命令行中以构建设置的形式传入 `DEVELOPMENT_TEAM` 和 `PRODUCT_BUNDLE_IDENTIFIER`，这样不会改动项目文件。早期未含 APNs 版本的真机测试使用了仅覆盖团队的方式。`apps/ios/.gitignore` 列出了 `Local.xcconfig`，但项目中没有任何地方读取该文件。

**原位更新时保留原有签名应用标识：** 重新构建以覆盖更新手机上已安装的 App 时，请保持完全一致的签名身份——即原有的**应用标识符（Application Identifier，包含相同的签名团队／App ID 前缀以及相同的 Bundle Identifier）**——这样 iOS 才会原位更新并保留已注册网关与网站数据。除非你有意清除本地数据并重新配对，否则切勿将卸载重装当作签名或 Bundle 不匹配的变通办法。

### 自定义个人构建的 App 图标

预览版默认使用深色鲸鱼图标。要换成自己的图案，请在 Xcode 中打开 **Assets → AppIcon**，将一张不透明的 1024 × 1024 像素正方形 PNG 拖入 iOS 的 **Any** 槽位。让图案背景铺满整个正方形，不要预先裁成圆角；iOS 会处理圆角。使用相同的签名应用标识（相同的签名团队／App ID 前缀与 Bundle Identifier）重新构建并覆盖安装，以保留原有 App 数据；不要先卸载作为变通办法。这是构建时的修改，不能在已安装的 App 内更换。请勿在贡献中提交个人图案的修改。

## 签名、信任与配对

这是三件彼此独立的事：

| | 是什么 | 由谁提供 | 缺少时 |
| --- | --- | --- | --- |
| 签名 | 把你自己构建的 App 装到你的 iPhone 上 | 你的 Apple 团队，在 Xcode 中 | App 无法安装。与网关无关。 |
| 信任 | 手机自己信任网关的 HTTPS 证书 | 证书的签发者，由 iOS 验证 | 什么都不会加载。在证书可信之前，重试不可能成功。 |
| 配对 | 这台设备被允许使用该网关 | 网关自己的配对页面 | 页面要求输入配对码。 |

- **信任从不被绕过。** 外壳使用 WebKit 默认的证书校验。没有跳过错误继续加载的选项，不固定证书，也无法导入 CA 或凭据。不受信任、名称不匹配或过期的证书会显示“无法与网关建立受信任的 HTTPS 连接。”，并且不会加载任何内容。
- **配对在页面中输入，绝不在原生界面中。** App 自己的界面只接受一个值：网关地址。
- **APNs 发送凭据同样独立：** 发送原生推送需要电脑本机网关上配置匹配的 `.p8` APNs Auth Key（与签名 iPhone App 所用的付费团队和 Bundle ID 一致）。电脑未配置 `.p8` 时，签名后的 App 仍可正常配对与对话，原生推送仅保持未配置状态。

## 连接与配对

1. 在电脑上安装并启用插件，按[连接教程](<../README.md#连接教程>)配置通道。使用手机信任其证书的通道；见[路由状态](<#路由状态>)。
2. 在 App 中输入网关的 HTTPS Origin，例如 `https://dsh.example.com` 或 `https://dsh.example.com:8815`，然后点按**连接**。只接受协议、主机和端口；除单独的 `/` 之外的任何路径、查询参数、片段或登录信息都会被拒绝，并提示“请输入不含路径、查询参数或登录信息的 HTTPS 网关地址。”接受 IPv4 和带方括号的 IPv6 地址。Unicode 域名会被拒绝；请使用 ASCII（Punycode）形式。
3. 接下来由网关页面接管。在已登录 DSH 的电脑上打开**移动访问**，选择与手机输入地址相符的通道，然后选择**生成配对二维码**。在打开的配对窗口中选择**复制移动配对码**。在手机的重新连接页面中选择**打开配对页面**，并在窗口关闭前输入 43 位配对码。8 位 DSH Web 登录码和 Android 密钥（`dsh1.` 或 `dsh2.`）都不是移动访问配对码。如果旧版网关仅提供浏览器配对链接，配对码是该链接片段中 `token=` 后面的 43 位字符。不要泄露链接或配对码。
4. 之后每次启动，外壳都会再次加载网关根路径，页面用已有配对完成登录。App 一次只保留一个网关；要更换，请先**忘记网关**。

会变化的临时地址是另一个 Origin：先忘记网关，再输入新地址并重新配对。配对不会自行跨 Origin 迁移。

## 原生推送通知（APNs）

iPhone 原生推送为可选的直连自托管模式：运行 DSH 的电脑用你自己的 `.p8` 密钥签发短期 ES256 Provider JWT，并通过 HTTP/2 直接发往 Apple（`api.sandbox.push.apple.com` 或 `api.push.apple.com`），不经过第三方推送中继服务器，也无需新增公网入站端口。电脑需要能够出站通过 HTTPS／HTTP/2 访问 Apple APNs 端点。既有的浏览器[网页推送](<WEB_PUSH.md>)（`push-state.json`）保持独立且不受影响。

### 电脑端配置（仅限本机）

1. 在 Apple Developer 中，使用**签名你 iPhone App 的同一个付费 Apple 开发者计划团队**创建 **APNs Auth Key（`.p8`）**，记下 10 位 **Key ID** 与 10 位 **Team ID**。
2. 在运行 DSH 的**同一台电脑**本机打开 DSH（本机 DSH Desktop，或本机回环地址 `localhost`、`127.0.0.1`、`[::1]` 上的 DSH Web），进入 **移动访问 → iOS App 推送（APNs）**。
3. 填入匹配的 **Team ID**、**Key ID**、**Bundle ID**（须与签名后的 iPhone App Bundle ID／APNs topic 一致）、**APNs 环境**（**自动（按 App 环境匹配）**、**Sandbox（开发）** 或 **Production（正式）**）以及由管理员本机持有的 **APNs 认证密钥（.p8）**，然后选择**保存 APNs 设置**。若本地 APNs 存储不可用，请修正路径或权限，再选择**刷新 APNs 状态**，重新验证配置和已保存的注册。**移除 APNs 设置**可清除配置。

**严格的仅限本机密钥约束：**

- `.p8` 密钥**只应存放在匹配的本机管理员网关上**（以仅限当前所有者的私有权限——Unix 上 `0600`／Windows 上受限私有 ACL——保存在 `$DSH_HOME/mobile-access/mobile-push/apns-config.json`，读取接口从不回显私钥）。绝不要把 `.p8` 密钥复制到手机、发到聊天记录、提交进 Git 仓库，或在公网／局域网管理页面中输入。
- 在 Unix 上，`mobile-push` 目录必须仅限所有者访问。其各级上级目录必须由网关运行用户或 root 所有；除非设有保护目录条目的黏滞位（sticky bit），否则不允许组用户或其他用户写入。
- APNs 管理接口（`/api/mobile-access/push/apns`）**仅接受同一 DSH 实例上的本机控制**，严格执行回环对端与回环 Host 守卫（本机 DSH Desktop 同样转发至这一回环与 Host 守卫，并非豁免），并拒绝局域网、`adminAllowedCidrs` 和远程管理入口。**不要通过会把远程请求伪装成本机回环来源的反向代理暴露或转发 `/api/mobile-access/push/apns`。**
- 后续更新元数据时将 **APNs 认证密钥（.p8）** 留空会保留磁盘上已保存的私钥。更改 **Team ID** 或 **Bundle ID** 会清空已保存的 APNs 注册（`apns-registrations.json`）并回收既有 APNs 连接，避免旧注册继续触发发送；选择**移除 APNs 设置**会移除 `apns-config.json` 并清空 APNs 注册，不会解除手机配对。

### APNs 密钥作用域与环境

Apple 在[建立基于令牌的 APNs 连接 — 团队作用域密钥](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns#Team-scoped-keys)中说明，**新创建的 APNs 认证密钥可以按环境限定作用域**（仅限 Sandbox 或仅限 Production），而历史双环境密钥仍可能同时适用于两个环境。

- App 会根据内嵌描述文件中的 `aps-environment` 权限识别自身环境（`development` → `sandbox`，`production` → `production`；在模拟器等没有内嵌描述文件的场景下回退到 Debug／Release 构建配置）。
- 电脑网关上的 **自动（按 App 环境匹配）** 会接受 `sandbox` 和 `production` 两种注册，并按每条注册各自上报的环境选择发往 `api.sandbox.push.apple.com` 或 `api.push.apple.com`。
- **重要：** 自动模式**不能**让仅限 Sandbox 的 `.p8` 密钥向 Production 发送（反之亦然）。除非你持有历史双环境密钥，否则不要指望一把新创建的密钥同时发送两个环境。
- 通过 Xcode 用付费开发者团队默认开发签名并安装到自己 iPhone 的构建携带 `aps-environment = development`（即 `Sandbox`）。对于这种默认的 Xcode 开发签名装机配置，应创建支持 Sandbox 的密钥，并通常选择 **Sandbox（开发）**（或在匹配密钥作用域时选择 **自动（按 App 环境匹配）**）。Distribution／TestFlight／App Store 描述文件会将 `aps-environment` 提升为 `production`，此时需要支持 Production 的密钥。
- 在网关上明确选择 **Sandbox（开发）** 或 **Production（正式）** 时，环境不匹配的设备注册会被拒绝（`apns_environment_mismatch`），已有不匹配注册也会被标记为需要**修复**。

### 在 iPhone 上启用、测试、修复与停用

1. 在已配对的 **DSH Mobile** iPhone 应用内，打开 **设置 → 通用设置 → iPhone 推送通知**（在 DSH 页面内，而不是 iOS 系统“设置”）。
2. 如果电脑端尚未配置 APNs，该设置行会提示让电脑管理员在「移动访问」中配置 APNs。
3. 点按**启用**。每次为某个网关注册项首次启用（或修复）推送——包括切换网关、忘记后重新注册同一 Origin，或从早期无原生授权记录的注册项升级——外壳都会先弹出显示精确已注册网关 Origin 的原生确认对话框（**取消**／**继续**），确认后才会在系统权限尚未决定时触发 iOS 通知权限弹窗（`alert`、`sound`、`badge`）并持久化该注册项专属的随机授权 ID。页面加载和状态检查从不弹窗、从不向 APNs 注册，也绝不会向未授权的注册项暴露应用缓存的设备令牌。
4. 开启后可按需调整与网页推送相同的**六类提醒**（**问题**、**计划**、**审批**、**回复**、**目标**、**失败**，启用后默认全开）。默认锁屏文案通用且支持八种语言，不含会话正文；受信电脑端 Host 插件通过 `mobilePush.notify` 提交的自定义文案也会同时分发至网页推送与 APNs（参见 [Host 插件自定义文案](<WEB_PUSH.md#host-插件自定义文案>)）。
5. 点按**发送测试**验证链路（每个安装每分钟限一次，TTL 60 秒）。提示成功只代表 **Apple APNs 端点已接受请求**，不代表手机锁屏一定已送达或显示。
6. **启动静默刷新令牌：** 以后启动或切回已持有持久化原生推送授权的网关注册项时，若 iOS 通知权限已允许且尚未缓存令牌，App 会静默向 iOS 刷新设备令牌，并在令牌变化时就地更新到已配对网关，不会弹窗也不会改动分类开关。
7. **修复、刷新设置与停用：** 若已保存注册出现不匹配（例如环境或配置变更，或升级自早期不含原生推送授权的注册项）或被 APNs 拒绝投递（`BadDeviceToken`、`DeviceTokenNotForTopic`、`InvalidProviderToken`），该行会提供**修复**（显式重新注册并保留原有分类开关）和**停用**（停止向该安装发送，不解除配对）。若通知已在 iOS 系统设置中被阻止，请先在系统设置中允许通知，再返回 App；对已获得原生授权且无缓存令牌的注册项，恢复活跃时会静默重试 iOS 注册。若已授权且已启用、状态正常的注册因瞬时故障未取得令牌，点按**刷新设置**会静默重新尝试 iOS APNs 注册（`retryRegistration`）并轮询等待令牌，无需重新激活或重启 App，也不会授予系统或网关同意；自动状态轮询与普通读取失败刷新仍保持纯只读（`status`）。尚未注册或已停用时请点按**启用**；若该行仍显示**修复**，则须主动点按。推送为尽力而为而非警报服务，遵循与[网页推送](<WEB_PUSH.md#数量时效与失败处理>)相同的时效与重试上限（收到 Apple `410 Unregistered` 会移除失效注册）。

### 通知点击、会话续期与切换网关

- **仅接受绑定到当前注册项授权 ID 的相对路径：** 网关在 `userInfo["recipient"]` 中附带该注册项专属的随机不透明 UUID（即原生授权 ID／APNs `installationId`，不包含网关 Origin、会话 ID、配对 ID 或 WebKit 存储标识）以及 `userInfo["navigate"]`。App 只放行 `/` 或 `/?mobile-push=<不透明引用>`（`[A-Za-z0-9_-]{1,256}`）且 `recipient` 精确匹配**当前**持久化注册项原生推送授权 ID 的通知；外部 URL、非法路径、缺少 `recipient` 的旧版载荷以及来自其他或旧注册项的通知点击都会被直接丢弃，不会跳转也不会把旧不透明引用发往新网关。
- **测试通知与常规提醒：** 点击匹配的**测试**通知会打开 `/`（网关根路径，而非某个会话）。点击匹配的常规通知会在当前已配对网关打开 `/?mobile-push=<ref>`，由网关校验配对设备后将不透明引用解析到目标会话；点击不会绕过登录，也绝不会代为回答或批准提示，过期、已删除或属于其他设备的引用会中性回退。
- **冷点击与热点击：**
  - **冷点击**（App 未运行）：启动已注册 App，仅当 `recipient` 匹配当前持久化注册项授权 ID 时，才在首次 `WKWebView` 加载中请求网关根路径加校验后的相对路径（同时对场景启动参数与 `didReceive` 去重）。
  - **热点击**（App 已运行且处于活跃状态）：仅当 `recipient` 匹配当前持久化注册项授权 ID 时，才在已注册的 `WKWebView` 中加载校验后的路径；若场景非活跃时收到匹配点击，则在恢复活跃后加载；不匹配的点击以及未注册有效网关或正在退役／忘记期间收到的点击都会立即丢弃。
- **基于已有配对的会话续期：** 如果点击前短登录会话已过期，网关既有的配对续期流程（`/mobile-access/login?return=...`）会用已有配对完成续期并跳回 `/?mobile-push=<ref>`，从而无需重新配对即可打开目标会话。
- **切换或忘记网关（`忘记网关` 仍为纯本地操作）：**
  - **忘记网关**只会移除本 App 的本地注册和网站数据，**不会**联系旧网关、撤销配对或关闭旧网关的远程 APNs 发送。
  - **过期点击路由与系统级 APNs 投递分离：** 丢弃不匹配或无 `recipient` 的旧通知可以防止旧通知跳转或把旧不透明引用转发到已切换或重新注册的网关（无论是不同 Origin 还是忘记后重新注册的同一 Origin），但**不会**追溯撤销旧配对、撤回已送达提醒或阻止 Apple APNs 继续显示来自未撤销旧网关的横幅／锁屏通知（前台通知展示行为同样不变，且本外壳不包含 APNs 中继或 Notification Service Extension）。
  - 忘记或切换网关前，请先在 **设置 → 通用设置** 中**停用**原生推送，或在旧电脑的**移动访问**设备列表中**撤销**该手机配对。

### 不支付 Apple 开发者费用的替代方式

如果你不想支付 Apple 开发者计划年费，或不打算在 Xcode 中自行构建与签名：

- **Safari 主屏幕 Web App（PWA）与网页推送（iOS/iPadOS 18.4+）：** 已内置在电脑端 DSH Mobile 插件中，无需原生 iOS App 或 Apple 开发者会员（需要固定、受信任的 HTTPS Origin 并将已配对页面添加到主屏幕）。详见[网页推送指南](<WEB_PUSH.md>)。
- **外部聊天／机器人集成：** 独立的 DSH 插件或机器人，例如 Telegram（`dsh-notifier`）、微信／企业微信、QQ 或钉钉。这些属于**外部集成**，不随 DSH Mobile 或本 iOS 应用捆绑，也**不保证完全免费**（请自行确认各平台的账号、API、托管或套餐条款）。

## 恢复

外壳绝不会自行重新加载页面、重放表单提交或自动重试。每次重试都是一次点按，只加载一个固定地址。

| 情况 | 你看到的 | 怎么做 |
| --- | --- | --- |
| 切换到其他 App 后返回 | 保留已打开的页面，不重新加载 | 无需操作 |
| 网关证书不受信任、已过期或与地址不符 | “无法与网关建立受信任的 HTTPS 连接。” | 修复证书或改用受信任的路由，然后点按**重试**（加载网关根路径一次） |
| 无法连接网关或连接中断 | “无法连接到网关。请检查连接后重试。” | 检查网络和电脑，然后点按**重试** |
| 页面的内容进程被终止 | “网关页面已停止运行。请尝试重新加载。” | 点按**重试**（加载网关根路径一次；页面上的原有内容已丢失） |
| 电脑上的配对窗口已关闭 | “在已登录的电脑上打开‘移动访问’，然后重试。” | 在电脑上的**移动访问**中打开配对窗口，然后点按**重试** |
| 网关返回其他 HTTP 错误，如 403、500 或 503（包括反向代理尚未启动时） | “无法加载此网关页面。” | 点按**重试**（加载网关根路径一次）。网关若要求 HTTP 认证，页面保持空白并显示同样提示与**重试**；失败的表单不会被重放。 |
| 页面因其他原因加载失败 | 同样的提示，带**重试** | 点按**重试**（加载网关根路径一次） |
| 链接、下载或新窗口被拒绝 | “无法在预览版中打开此页面。”或下载提示 | 已加载页面时，点按**关闭**即可隐藏拒绝提示，不会重载。首个页面尚未加载时，改用**网关设置**。存储或重试提示不可关闭。 |
| 点按**连接**后无法保存设置 | “无法保存网关设置。” | 仍停留在地址界面。请重试；若持续出现，请报告问题。 |
| 无法读取已保存的设置 | “无法读取已保存的网关设置。” | 点按**重试**重新读取。在能够读取之前，App 既不连接也不注册任何网关。 |

### 配对窗口已关闭

只有当电脑上的配对窗口处于打开状态时，网关才提供配对页面。当该页面返回 404 时，外壳会在显示之前取消该响应，保留当前页面。在电脑上的**移动访问**中打开配对窗口后，点按**重试**只会加载配对页面一次。外壳不会自动重试或重新打开配对窗口。

### 会话续期

会话过期或配对被撤销后，已打开的页面会保留最后加载的文档，不会自行续期，外壳也不会显示原生提示。网关会拒绝该页面的重新连接请求。重新启动 App 以加载网关根路径：网关的重新连接页面会用已有配对续期；如果设备已被撤销或重置，则会提供**打开配对页面**的入口。此时请在电脑上打开配对窗口，使用新的配对码，无需点按**忘记网关**。你可以在电脑上插件的设备列表中撤销或重置配对。

### 忘记网关

App 至少启动过一次后，长按 iPhone 主屏幕上的 App 本身图标，选择**网关设置**。如果已保存的网关无法加载，也可以在外壳的恢复界面中打开**网关设置**。设置面板显示完整的网关地址。选择**忘记网关…**，再点按**忘记网关**确认。提示会说明此操作只会从此 App 移除网关及其网站数据，不会更改网关账户。

- 它只移除此 App 中该网关的本地网站数据，并让 App 回到地址界面。退役会同步切断页面与外壳功能的联系，并异步用空页面替换文档（拒绝全部的守卫在视图死亡之前只放行固定的 `about:blank`）。
- 它**不会**移除网关上的配对或设备，也**不会**关闭旧网关上的远程 APNs 推送。忘记操作会清除本地该注册项的推送授权 ID，因此点击来自旧网关（或同一 Origin 先前注册项）的残留提醒时会被丢弃，不会把路径或引用发往新注册项；但在未先于**设置 → 通用设置**中停用**iPhone 推送通知**或在电脑端设备列表中撤销旧配对之前，未撤销的旧网关仍可通过 Apple APNs 发送可见系统横幅。
- Safari、主屏幕 Web App 和其他 App 保留各自的数据。新的注册使用全新的空网站数据，因此需要重新配对。
- 如果无法保存移除请求，网关仍处于注册状态。即使首个页面尚未加载，也可重新打开**网关设置**，再次尝试忘记网关。加载失败时显示的**重试**只重试页面加载，不会重试移除。
- 移除数据期间会显示“正在移除此网关的网站数据…”。如果 WebKit 仍保留视图而无法完成移除，会显示“无法移除此网关的网站数据。请重试。”**重试**会再次移除，App 也会在下次启动时继续移除，已在 iOS 26.5 上通过两次启动实测。移除完成前，地址界面一直不可用。

**在 iOS 26.5 上实测的已知限制：** 网关页面请求定位后，WebKit 会保留该页面的视图，**忘记网关**无法在当前进程中完成。外壳会显示移除失败的提示，同步切断旧页面与外壳功能的联系，并异步将其替换为空页面。两次启动的实测表明，移除在下次启动时完成。iOS 18.4 至 26.4 未验证。DSH Mobile 页面本身不使用定位。

## 路由状态

预览只打开一个 HTTPS Origin，并且必须由手机自己信任其证书。Android App 可以固定私有 CA，这个外壳不能。早期未含 APNs 基线的打包网关曾在 iOS 27.2 模拟器中测试：由终止 TLS 的回环反向代理转发给使用明文的回环网关。这项未含 APNs 的测试未验证下表中的路由、原生 APNs 路由，也未验证由网关终止 TLS（使用 `Secure` 和 `__Host-` Cookie 以及 HSTS 的 `provided` 模式）。

| 路由 | 手机看到的证书 | 在本预览中 |
| --- | --- | --- |
| [局域网](<../README.md#局域网访问>) | 插件的私有 CA，浏览器会对其发出警告 | 默认不可用：外壳既不能固定也不能绕过它。尚未验证任何让 iPhone 信任该 CA 的做法。未验证。 |
| Tailscale Funnel、cpolar、cloudflared 快速或命名隧道（[Cloudflare](<CLOUDFLARE_TUNNEL.md>)、[cpolar](<CPOLAR_SUBDOMAIN.md>)） | 公开证书 | 预期受 iOS 信任。在本预览中未验证。 |
| 仅限 tailnet 的 Tailscale Serve（仅 tailnet 成员可访问，没有公开 URL） | 取决于 tailnet 的证书设置 | 早期未含 APNs 的版本已在真机上手测基本配对和对话；更新后的界面与当前启用 APNs 的版本均未在此路由上测试。公开的 Funnel 是另一条路由。 |
| 使用公开证书入口的自建 FRP（[部署](<SELF_HOSTED_FRP.md>)、[接入](<ATTACH_EXISTING_FRPS.md#两档入口证书>)） | 公开证书 | 预期受 iOS 信任。在本预览中未验证。 |
| 接入既有 frps 的自签穿透入口（[接入](<ATTACH_EXISTING_FRPS.md#两档入口证书>)） | 网关自己的 CA | 不可用：它需要 Android App 的 CA 固定，普通 iPhone 浏览器同样不信任它。未验证。 |
| 自有反向代理，包括架在你自己的 cloudflared 前面的（[指南](<SELF_HOSTED_ORIGIN.md>)） | 你的公开证书 | 预期受 iOS 信任。在本预览中未验证。 |
| 托管 Caddy（[指南](<CADDY_MANAGED.md>)） | 公开证书 | 预期受 iOS 信任。在本预览中未验证。 |
| 配合自己的 frp stcp 的回环隧道（[指南](<LOOPBACK_TUNNEL.md>)） | 插件的私有 CA，位于手机自己的 `127.0.0.1` 地址 | 默认不可用，同局域网。未验证。 |
| iroh 实验性连接（[指南](<IROH.md>)） | 不是这个外壳可用的 HTTPS Origin | 不可用：它需要完整版 Android App。 |
| 额外可信网段（[指南](<TRUSTED_NETWORKS.md>)），例如 VPN | 取决于手机打开的地址 | 该设置改变网关接受哪些来源网段，不改变证书信任。未验证。 |

各通道的操作步骤仍在所链接的指南中；除了一点——手机不信任的证书无法点击跳过——它们对本预览没有变化。

## 附件、权限与拒绝

当页面请求文件时，外壳会显示自己的小型选择器：

| 选项 | 会发生什么 |
| --- | --- |
| **选取文件** | 系统“文件”选择器原位打开文件（`asCopy: false`）。外壳检查限额后暂存副本供上传，不修改原文件。页面允许时可多选，不支持文件夹。 |
| **拍照** | 仅当设备有摄像头时显示。只拍一张静态照片，没有视频。只有在你选择此项之后才会请求相机权限。 |
| **取消** | 不附加任何内容。 |

- 拍摄的照片以 JPEG 附加，命名为 `photo-<随机值>.jpg`，方向已归一化，且不含位置元数据。
- 上限为每个文件 **160 MiB**、每批 **32 个文件／200 MiB**、每个网关视图保留 **128 个文件／256 MiB**。静态照片每边不超过 **16,384 像素**，总像素不超过 **6,400 万**，每张 JPEG 不超过 **50 MiB**。批次中断或超限时，外壳会拒绝整批并尝试删除未完成的副本。
- 没有照片图库选择器，没有视频，没有麦克风。
- 结果到得太晚的文件或照片（页面已跳转，或网关已被忘记）会被丢弃，绝不会交付给新页面。

页面能从外壳得到什么、不能得到什么：

- 来自页面脚本的**相机、麦克风和运动**请求：一律拒绝。
- **通知与原生推送桥接**：仅向精确已注册网关 Origin 的主框架暴露 `window.webkit.messageHandlers.dshMobilePush`（拒绝子框架、外部 Origin 和格式错误的消息，且退役时在挂载拒绝全部守卫前同步解除绑定）。为注册项建立推送授权必须经过显示精确网关 Origin 的原生确认对话框（以及系统权限尚未决定时的 iOS 通知授权弹窗）；页面加载和状态检查从不弹窗、从不发起 APNs 注册，也不向未授权注册项暴露缓存设备令牌；显式点击**刷新设置**（`retryRegistration`）仅在已授权后静默重试 APNs 注册，不会授予系统或网关同意。
- **定位**：在 iOS 27 及更高版本上，请求会被拒绝。在 iOS 26.5 上，既未授予也未回应：没有弹窗、没有数据、未发生崩溃，页面仍可使用。见上文“忘记网关”的限制。iOS 18.4 至 26.4 未验证。
- **浏览器对话框**：`window.confirm()` 只为已注册网关的主框架显示，标题为网关地址，带**取消**和**继续**。`window.alert()` 不会显示，也不支持文本输入提示。
- **下载**：不支持。外壳可能显示下载提示；`blob:` 和 `data:` 链接会改为显示通用拒绝提示。
- **其他站点：** 只有已注册网关的顶层页面可以请求外部打开。遇到外部 HTTP(S) 链接或新窗口（`target="_blank"` 或 `window.open`）时，请在**要打开外部链接吗？**中核对完整网址。脚本也能触发此提示。只有点按**打开**才会将网址交给 iOS，由默认浏览器或关联应用处理，原网关页面保持不变。含用户名或密码的网址、跨 Origin 重定向或 `location.href` 跳转、同 Origin 弹窗、表单提交新窗口以及非网页协议均不会交给系统打开。嵌入框架不能触发外部打开，其自身内容遵循 WebKit 的常规规则。
- **链接预览和菜单**：外壳关闭 WebKit 的链接预览（`allowsLinkPreview = false`）并抑制链接上下文菜单，不禁用纯文本的选取或复制。在 iOS 27.2 上长按链接时，未显示预览或链接菜单，而是选中链接文字并显示系统文本菜单。iOS 26.5 上的交互式长按未验证。
- **隐私**：App 不活跃时，不透明的遮罩会隐藏页面、网关设置（包括地址）和外壳自己的对话框。面板和对话框不会被关闭，但会从辅助功能中隐藏；App 恢复活跃时会恢复显示。系统弹出的界面仍在遮罩上方。

## 验证状态

“已在模拟器中验证”表示使用 Xcode 27.2（27B52）在专用本地 iOS 模拟器上执行过自动化测试，具体范围见各行说明。在当前集成后的分支上：专用 **iOS 26.5** 模拟器通过完整受控信任测试通道（**108/108**，零跳过，零 XCResult 运行时警告）；专用 **iOS 27.2** 模拟器通过**纯测试通道（43/43，排除 65 项）**，完整受控信任测试通道结果为 **103/108**（全部 15 项 APNs 桥接测试、全部 10 项通知路由测试以及全部 20 项新增 Task 2/3/4 测试均通过；其余 5 项失败仍为 `GatewayFilePanelTests.activate(_:in:)` 中未改动的既有弹窗辅助功能激活测试——这**不是**完整严格通道或 CI 通过的声明）。下表真机结果仅来自早期未含 APNs 的版本；真机签名 APNs 与 GitHub Actions CI 均**未验证**。

| 领域 | 证据 | 状态 |
| --- | --- | --- |
| 不签名构建与宿主测试 | 集成后使用本地 Xcode 27.2（27B52）运行：专用 iOS 26.5 受控信任通道 **108/108 通过**（零跳过）；专用 iOS 27.2 纯测试通道 **43/43 通过**（排除 65 项，零跳过）；专用 iOS 27.2 完整受控信任通道 **103/108 通过、5 失败**（5 项均为在未含 APNs 基线上同样复现的既有 `GatewayFilePanelTests.activate(_:in:)` 弹窗辅助功能激活失败） | 已在 iOS 26.5 严格与 iOS 27.2 纯模拟器中验证；iOS 27.2 完整严格通道因 5 项基线弹窗测试而失败（非严格／CI 通过声明） |
| 显示名（`DSH Mobile`）与源码 `aps-environment` 配置 | 两项独立检查：（1）纯源码结构检查 `npm run check:ios-preview-entitlements` 验证 `DSHMobilePreview.entitlements`（`aps-environment = development`）及 `project.pbxproj` 中 Debug 与 Release 的 `CODE_SIGN_ENTITLEMENTS`；（2）专用模拟器构建核对与纯 XCTest（`PreviewConfigurationTests`）验证 `CFBundleDisplayName == "DSH Mobile"`、`.entitlements` 未作为资源打入包内，且已测试的模拟器构建不包含付费团队描述文件或内嵌 `aps-environment` entitlement | 已分别验证源码元数据与专用模拟器构建观测；签名产物内嵌 entitlement（`codesign -d --entitlements :-`）未验证 |
| 限定 Origin 的 `dshMobilePush` 桥接、按注册项授权与显式重试（`GatewayPushBridge`） | 15 项 XCTest（8 项纯测试 + 7 项回环 HTTPS 夹具测试）在专用 iOS 26.5 与 iOS 27.2 模拟器通过，使用注入的原生权限／注册闭包与真实 `WKWebView` 文档 | 已在模拟器中验证；真实 UIKit APNs 回调与签名真机未验证 |
| 通知点击路由（`GatewayNotificationRouter`，绑定接收方的冷／热／非活跃点击） | 10 项 XCTest（5 项纯测试 + 5 项回环 HTTPS 夹具测试）在专用 iOS 26.5 与 iOS 27.2 模拟器通过，使用投影点击夹具（路径与 UUID 校验、去重、冷启动、热点击、非活跃转活跃加载、过期／旧版／错误接收方丢弃） | 已在模拟器中验证；真实系统通知点击未验证 |
| 网关 APNs 配置／存储、ES256 HTTP/2 发送器、投递分发与已配对手机路由 | macOS 上的 Node／Vitest 套件使用进程内合成 EC 密钥、合成设备令牌与本地回环 HTTP/2 模拟服务端（`0600` 私有配置读写、严格仅限回环的 `/api/mobile-access/push/apns`、保留 `push-state.json` v1 的 `apns-registrations.json` 旁路存储、JWT 与连接失效、HTTP/2 状态处理、`notifyCustom` 分发、点击 `resolve`、退出／撤销清理、带短会话排序的 `/mobile-access/push/apns/*`），另在隔离的真实 DSH 公共 Host 契约夹具（`0.2.2-rc.2`）上通过 **39/39**（非打包产物或完整运行时声明） | 仅通过 Node／网关与隔离公共 Host 契约夹具验证；真实 Apple APNs 服务端与 Windows 私有文件 ACL 检查未验证 |
| 手机端**设置 → 通用设置 → iPhone 推送通知**界面与静默刷新 | Vitest 套件（八种语言、控制器状态、修复／停用／测试／刷新守卫）与无服务商 Chromium 挂载设置冒烟（`smoke:push-settings`，320px 与 900px，使用模拟桥接与替身 Switch） | 仅通过 Vitest 与无服务商 Chromium 夹具验证；真实网关与物理 iPhone WebView 未验证 |
| 桌面端 **移动访问 → iOS App 推送（APNs）** 管理界面 | 构建后本地 Web 的 Chromium 控制面板冒烟（`smoke:control-state`）通过 **58/58**（含 **6** 项 APNs 用例与 52 项既有检查，`en` 1100 浅色与 `zh` 360 深色，使用合成夹具）；Desktop 的 `dsh-app://app` 传输仅通过模拟覆盖（Vitest） | 仅通过构建后本地 Web Chromium 夹具与模拟 Desktop 传输验证；真实 Electron DSH Desktop、真实 profile 与真实 `.p8` 密钥未验证 |
| 物理签名真机 APNs（付费 Apple 开发者团队、`.p8`、Apple 实发与点击） | 无 | 未验证 |
| 只有已注册的 Origin 能替换顶层页面 | 回环测试覆盖 Origin、端口、协议和新窗口限制 | 已在模拟器中验证；真机未验证 |
| 外部链接确认与拒绝后的恢复 | 策略测试与注入打开回调的 WebKit 回环测试，覆盖拒绝含凭据的网址、重定向与首个页面加载前的拒绝 | 仅模拟器；真实浏览器和通用链接跳转未验证 |
| 受信任的证书可加载；不受信任、名称不匹配和过期的证书被平台信任机制拒绝 | 使用生成证书的自动化测试 | 已在模拟器中验证 |
| 配对窗口关闭时的提示与一次重试；返回 App 时不重新加载 | 自动化测试 | 已在模拟器中验证 |
| 页面停止后的提示与重试 | 注入终止事件的自动化测试 | 注入事件已在模拟器中验证；真实的内容进程终止未验证 |
| 忘记网关移除本地网站数据；新注册获得全新存储 | 使用真实 WebKit 存储移除的自动化测试 | 已在模拟器中验证 |
| iOS 26.5：请求定位后的**忘记网关** | 两次宿主启动：第一次保留了已保存的 `retiring` 状态，视图仍被持有，存储仍处于注册状态；第二次回到设置界面，旧标识符已移除，退役的注册项已无视图，重新注册后使用不同的存储 | 已在 iOS 26.5 模拟器中验证 |
| App 不活跃时的隐私遮罩 | 自动化测试；早期未含 APNs 版本在 iPhone 的 App 切换器中手动检查过 | 更新后的网关设置面板未在真机上检查 |
| iOS 27.2 明确拒绝定位，iOS 26.5 不回应 | 在两个运行时上执行的自动化测试 | 已在模拟器中验证；iOS 18.4 至 26.4 未验证 |
| “文件”原位打开、限额暂存、多选和无位置元数据的照片 JPEG | 模拟器测试使用注入的选择器和文件。早期手测覆盖在模拟器上打开并取消“文件”，以及在早期未含 APNs 的真机版本上选择文件。 | 当前选择器和文件提供方未在真机验证 |
| 真实相机拍摄 | 早期未含 APNs 版本已在真机上将实拍照片交付给编辑器；模拟器没有拍摄设备 | 更新后的版本及真机首次权限、拒绝和取消流程未检查 |
| 在移动端文件预览中复制路径或分享文件 | 无 | 未验证 |
| 八种语言的原生文案 | 字符串目录经自动化测试核对；只渲染过英文 | 其他语言的排版未验证 |
| iOS 18.4 至 26.4 | 无 | 未验证 |
| iPhone 17 Pro Max（iOS 27.2.1）上的早期未含 APNs 版本 | 开发签名和安装、通过私有 Tailscale Serve 使用对话、冷启动、App 切换隐私和草稿保留、相机和文件、本地忘记网关 | 仅限早期未含 APNs 版本的手测；APNs、`DSH Mobile` 显示名、更新后的图标与设置、真机键盘、VoiceOver 和动态字体未验证 |
| 真实的打包网关（`dsh-mobile` 0.9.15，DSH 0.2.3-alpha.4，加入 APNs 前的基线） | iOS 27.2 模拟器经终止 TLS 的回环反向代理：真实网页配对、受保护的页面和资源、活跃的 `/api/remote.mux`、场景失活和 WebSocket 中断时保留草稿、使用仅限夹具的短有效期（会话 30 秒、设备 10 分钟）在下次加载根路径时续期、撤销夹具自己的配对、配对窗口关闭时的 404 后仅重试一次 GET 并在同一视图中重新配对，以及通过辅助功能激活模块设置确认框的取消操作后，已保存的偏好设置逐字节不变 | 仅验证加入 APNs 前的此回环配置。原生 APNs 路由、私有路由与网关终止 TLS（`provided` 模式）未验证 |
| 托管 CI 工作流 | 从未在 GitHub Actions 上运行；其纯测试通道命令在本地专用 iOS 27.2 模拟器通过（**43/43**，排除 65 项），而完整受控信任通道在 iOS 27.2 上遇到 5 项既有弹窗辅助功能激活失败（**103/108**） | 未验证（非 CI 通过声明） |

## 运行测试

宿主测试位于 `apps/ios/DSHMobilePreviewTests`，分两条测试通道（lane）运行；准确的预期测试总数与排除列表由 [ios-preview.yml](../.github/workflows/ios-preview.yml) 和 [`run-preview-trust-tests.mjs`](../apps/ios/scripts/run-preview-trust-tests.mjs) 统一维护并强制校验。

- **纯测试通道（pure lane，无网络）**：地址规则、导航策略、项目配置（`CFBundleDisplayName == "DSH Mobile"`、`.entitlements` 不作为资源打包）、八语言字符串目录、注册状态、恢复状态、使用替身呈现器的文件选择器策略，以及纯通知路由测试和纯推送桥接测试。依赖信任夹具的测试在 [ios-preview.yml](../.github/workflows/ios-preview.yml) 中按名称排除，并且只要有任何测试被跳过，该通道就失败。在没有夹具的情况下直接运行 `xcodebuild` 的 test 操作，会把依赖夹具的测试报告为跳过，而不是通过。
- **受控信任测试通道（controlled trust lane，完整套件）**：运行全部宿主测试，包括所有依赖回环 HTTPS 信任夹具的测试（含通知点击生命周期测试与 `WKWebView` 推送桥接测试），需要 [`run-preview-trust-tests.mjs`](../apps/ios/scripts/run-preview-trust-tests.mjs) 提供的夹具。
- **主机／网关 Node 检查（本地合成夹具）**：`npm run check:ios-preview-entitlements`（包含在 `npm run verify` 中）仅校验源码 entitlement 与 `project.pbxproj` 配置；`npm test` 使用本地合成夹具覆盖 APNs 配置／存储、回环 HTTP/2 发送器、投递分发、已配对手机路由与设置逻辑，不连接 Apple；`npm run smoke:push-settings` 在无服务商 Chromium 夹具中验证挂载后的 APNs 设置界面；`npm run smoke:control-state` 在合成 Chromium 夹具中验证构建后本地 Web 的「移动访问」APNs 管理区。

在低于 iOS 27 的模拟器上，信任测试运行器还需要在 `PATH` 中找到 `idb`，以点按专用模拟器上的真实对话框按钮。在 iOS 27 及更高版本上，这些测试通过 UIKit 辅助功能激活按钮，不需要 `idb`。

```sh
DSH_PREVIEW_LOCAL_OWNED_SIMULATOR=<一次性模拟器的-UDID> \
  node apps/ios/scripts/run-preview-trust-tests.mjs \
  --owned-simulator <一次性模拟器的-UDID> --evidence <新目录>
```

信任测试通道会更改你所指定的模拟器。请使用一个专为此目的创建、且已经启动的 iPhone 模拟器，并用它的确切 UDID 指定它，绝不要用 `booted`，也不要用与其他工作共用的模拟器。运行器会生成一个一次性证书颁发机构，用 `xcrun simctl keychain` 把它安装到该模拟器中，该 CA 会一直留在那里，直到模拟器被删除。它会把日志、构建产物和测试结果包写入这个新目录，其中包含本地路径和模拟器的 UDID：分享前先检查，并且绝不要连同真实网关地址、配对链接或对话内容一起发布。不加筛选时，运行器强制校验其 `EXPECTED_TOTAL` 总数并覆盖全部必需用例：全部通过，零跳过。

该工作流在 GitHub 托管的 macOS 运行器上运行两条通道，每条通道使用作业自己创建并删除的模拟器，并显式选择 Xcode 27.2 与 iOS 27.2。它尚未在 GitHub Actions 上运行过；在本地 iOS 27.2 运行中，纯测试通道通过 **43/43**，完整受控信任通道因 `GatewayFilePanelTests` 中 5 项未改动的既有弹窗辅助功能激活失败而为 **103/108**（专用 iOS 26.5 模拟器通过 **108/108**）。

## 报告问题

请按[报告问题](<../CONTRIBUTING.md#report-a-problem>)操作，并补充 iPhone 型号与 iOS 版本、构建所用的 Xcode 版本、路由类型和确切的提示文字。请对真实网关地址脱敏，绝不要附上配对链接或配对码。如发现疑似安全缺陷，请使用[私密漏洞报告](<../SECURITY.md#reporting-a-vulnerability>)。
