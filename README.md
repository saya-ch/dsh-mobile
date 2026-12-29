<p align="center">
  <img src="https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/assets/brand/repository-hero.png?v=0bfc8f909993" alt="用手机使用电脑中的 DeepSeek Harness" width="100%">
</p>

<h1 align="center">DSH Mobile</h1>

<p align="center">在手机上安全、实时地使用电脑中的 DeepSeek Harness。</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-mobile"><img src="https://img.shields.io/npm/v/dsh-mobile?label=npm&color=CB3837" alt="npm 版本"></a>
  <a href="https://www.npmjs.com/package/dsh-mobile"><img src="https://img.shields.io/npm/dt/dsh-mobile?label=downloads&color=2563EB" alt="npm 总下载量"></a>
  <a href="https://github.com/saya-ch/dsh-mobile/actions/workflows/ci.yml"><img src="https://github.com/saya-ch/dsh-mobile/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/saya-ch/dsh-mobile/releases"><img src="https://img.shields.io/badge/Android-10%2B-3DDC84?logo=android&logoColor=white" alt="Android 10+"></a>
  <a href="#iphone-与-ipad主屏幕-web-apppwa"><img src="https://img.shields.io/badge/iOS%20%2F%20iPadOS-PWA-111111?logo=apple&amp;logoColor=white" alt="iOS / iPadOS 主屏幕 Web App（PWA）"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-0F172A" alt="Apache-2.0"></a>
  <a href="https://github.com/awesome-dsh-plugin/awesome-dsh-plugin"><img src="https://awesome-dsh-plugin.com/badge.svg" alt="Awesome DSH Plugin"></a>
</p>

<p align="center">
  <a href="#能做什么">能做什么</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#iphone-与-ipad主屏幕-web-apppwa">iPhone / iPad</a> ·
  <a href="#连接教程">连接教程</a> ·
  <a href="#扩展与自定义">扩展与自定义</a> ·
  <a href="#设备管理">设备管理</a> ·
  <a href="#第三方插件适配">第三方插件适配</a> ·
  <a href="#安全">安全</a> ·
  <a href="#兼容性">兼容性</a> ·
  <a href="docs/README.md">文档</a> ·
  <a href="#贡献者">贡献者</a> ·
  <a href="https://github.com/saya-ch/dsh-mobile/releases/tag/v0.9.22">更新记录</a> ·
  <a href="README.en.md">English</a>
</p>

> DSH Mobile 是 DeepSeek Harness 社区插件，原生 App 目前正式支持 Android；另有 **Windows 客户端（alpha 预览）**，支持 Windows 10 1809+ / 11 x64：[下载安装包](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.8-alpha/dsh-mobile-windows-v0.1.8-alpha-win-x64-setup.exe) · [使用说明](https://github.com/saya-ch/dsh-mobile/blob/main/apps/windows/README.md)。**使用 iPhone 或 iPad？** 可以用 Safari 访问，或[添加到主屏幕作为 Web App（PWA）使用](<#iphone-与-ipad主屏幕-web-apppwa>)，无需下载原生 iOS App。另有可选的 [iPhone 外壳](https://github.com/saya-ch/dsh-mobile/blob/main/docs/IOS_SHELL.md) 与 [HarmonyOS 客户端](https://github.com/saya-ch/dsh-mobile/blob/main/apps/harmony/README.zh-CN.md)（API 20+），仅提供源码预览，不提供安装包。
>
> **当前正式版本：0.9.22**。适配 DSH 0.4 的文件预览、分享和历史滚动，补齐移动端工作区目录选择入口。Android App 可在通用设置中开启「返回键呼出会话列表」，默认关闭。完整更新记录见 [CHANGELOG.md](CHANGELOG.md)。
>
> **不知道选哪个远程通道？** 看[按场景的通道选择指南](https://github.com/saya-ch/dsh-mobile/discussions/479)——从「什么都不想配」到「有域名和反向代理」，各档的推荐、代价和平台限制都在里面。

<p align="center">
  <a href="https://github.com/saya-ch/dsh-mobile/releases/download/android-v0.8.16/dsh-mobile-android-v0.8.16.apk"><img src="https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/assets/brand/app-icon-rounded.svg?v=ecdd13c4e227" alt="DSH Mobile 安卓应用图标" width="64" height="64"></a>
  <br>
  <b>Android App 0.8.16</b>
  &nbsp;<a href="https://github.com/saya-ch/dsh-mobile/releases/download/android-v0.8.16/dsh-mobile-android-v0.8.16.apk">兼容版</a>
  · <a href="https://github.com/saya-ch/dsh-mobile/releases/download/android-v0.8.16/dsh-mobile-android-v0.8.16-iroh.apk">64 位完整版</a>
  · <a href="https://github.com/saya-ch/dsh-mobile/releases/tag/android-v0.8.16">版本说明</a>
  <br>
  <b>Windows 客户端 0.1.8-alpha</b>
  &nbsp;<a href="https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.8-alpha/dsh-mobile-windows-v0.1.8-alpha-win-x64-setup.exe">下载安装包</a>
  · <a href="https://github.com/saya-ch/dsh-mobile/blob/main/apps/windows/README.md">使用说明</a>
  · <a href="https://github.com/saya-ch/dsh-mobile/releases/tag/windows-v0.1.8-alpha">版本说明</a>
</p>

DSH Mobile 是一个 DeepSeek Harness 插件，让手机浏览器或 Android App 通过局域网，或可选的 Tailscale Funnel、cpolar、cloudflared、自建 FRP、自有反向代理远程通道连接电脑；Android 完整版还支持 iroh 加密直连与中继。手机可以继续使用电脑上的会话、工作区、消息和工具。电脑端分别启停局域网与远程访问、分别管理配对授权；Android App 统一显示已配对电脑。插件不修改 DeepSeek Harness 源码。

移动访问使用独立 HTTPS 与设备配对；Android App 固定局域网私有 CA，公开远程通道使用系统信任的证书；自签 FRP 入口还需由 0.4.6 App 在配对时固定远程 CA。

它还能在 DSH 对话里用 `/mobile <需求>` 定制手机端。

### 赞助商 Sponsors

<table>
  <tr>
    <td width="640">
      <a href="https://www.ipfoxy.com/invite/QhQ7Z8">
        <img src="assets/sponsors/ipfoxy-banner-zh.jpg" alt="IPFoxy" width="100%">
      </a>
    </td>
    <td align="center" width="200">
      <a href="https://www.ipfoxy.com/invite/QhQ7Z8"><b>IPFoxy</b></a>
      <br>
      <sub>全球纯净住宅IP，原生家宽 / 动态住宅 / 移动代理，新用户免费试用 200MB</sub>
      <br>
      <sub><a href="https://github.com/saya-ch/dsh-mobile/discussions/510">使用指南 →</a></sub>
    </td>
  </tr>
  <tr>
    <td width="640">
      <a href="https://www.lcayun.com/cart?utm_source=dsh_mobile&utm_medium=sponsor&utm_campaign=cloud_server&utm_content=readme_zh">
        <img src="assets/sponsors/lcayun-banner-zh.png" alt="莱卡云 · 国内及境外多地区云服务器，BGP 多线与 CN2 优化线路可选" width="100%">
      </a>
    </td>
    <td align="center" width="200">
      <a href="https://www.lcayun.com/cart?utm_source=dsh_mobile&utm_medium=sponsor&utm_campaign=cloud_server&utm_content=readme_zh"><b>莱卡云</b></a>
      <br>
      <sub>国内及境外多地区云服务器，BGP 多线与 CN2 优化线路可选</sub>
      <br>
      <sub><a href="https://github.com/saya-ch/dsh-mobile/discussions/618">选购指南 →</a></sub>
    </td>
  </tr>
  <tr>
    <td width="640">
      <a href="https://www.infistar.cc/register?aff=BU7LK7UG&ref_source=link">
        <img src="assets/sponsors/infistar-banner-zh.jpg" alt="Infistar 无限星河AI" width="100%">
      </a>
    </td>
    <td align="center" width="200">
      <a href="https://www.infistar.cc/register?aff=BU7LK7UG&ref_source=link"><b>Infistar 无限星河AI</b></a>
      <br>
      <sub>一个 Key 调用 Claude、GPT、Gemini、DeepSeek 等 200+ 模型，官方价零头，dsh-mobile 用户注册送 ¥5</sub>
      <br>
      <sub><a href="https://github.com/saya-ch/dsh-mobile/discussions/559">使用指南 →</a></sub>
    </td>
  </tr>
</table>

## 能做什么

- **在手机上继续电脑端的工作**：同一份会话、工作区、消息和工具，实时同步。
- **用对话定制手机端**：在 DSH 对话里提出布局、交互或功能需求；文件修改完成后，自定义资源通常会自动更新。
- **专属触屏布局**：会话抽屉、工具详情、设置、提问卡片和输入栏都按手机重新组织；侧栏列表在本页内记住位置，切换会话再打开不会总跳回顶部。App 默认跟随系统语言，也可在 App 设置里自行选定（简/英/意/日/韩/西/法/德），插件界面跟随 DSH 语言。平板等宽屏上侧栏作为常驻栏、可左右拖拽调宽，会话列始终占满剩余空间并保持整宽；右侧栏展开时独占一列，分隔线与会话列对齐。
- **[点按文件名复制或分享](#在移动端文件预览中复制路径或分享文件)**：从文件预览复制路径，或在支持文件分享的客户端上分享原文件。
- **多种远程通道**：Tailscale、cpolar、cloudflared 快速/命名隧道、自建 FRP、自有反向代理，以及无需域名和公网端口的 iroh；Windows/Linux x64 还可由插件托管 Caddy HTTPS 与证书。
- **配对与多设备**：扫码、链接或密钥配对一次；同一 Origin 下自动续期，地址、证书或监听变化后需按「更换网络」重新配对（局域网运行时）或下次开启生效；App 在一个列表中显示局域网和远程配对的电脑，定期检测可达状态，并支持切换、重新配对或删除本地记录。
- **一键诊断与放行**：检查版本、网关、网卡、防火墙和远程通道，生成脱敏报告；被拦截的第三方插件连接按确切路径一键放行。
- **移动访问 skill**：可选文档组件向 agent 提供六种远程通道与局域网各自的配置字段、状态位置、错误码含义和管理接口，使配置和排障可在对话中完成。[说明](#移动访问-skill)。
- **iPhone / iPad 网页推送**：将页面添加到主屏幕后，在 DSH“通用设置”中主动开启；支持六类提醒和分类开关，页面关闭或锁屏后也可接收；默认文案不含会话正文，0.8.6 起受信 Host 插件通过 `mobilePush.notify` 投递的自定义文案由该插件提供。[使用条件与设置](docs/WEB_PUSH.md)。
- **Android Chrome 网页推送（候选功能）**：使用固定、受信任的 HTTPS Origin，在 Google Chrome 普通标签页配对后，于 DSH 通用设置选择**准备浏览器 → 启用**。无需安装主屏幕 App 或更新 Android App。Android Chrome 的真机送达与点击仍[待验证](docs/WEB_PUSH.md#验证状态)。
- **Android 任务通知**：在 App 内 DSH“通用设置”中开启任务完成与待输入提醒，使用独立的原生通知通道，锁屏文本脱敏。
- **纵深安全**：局域网固定私有 CA，公开远程入口使用受信任 HTTPS；自签 FRP 入口由 0.4.6 App 固定远程 CA。凭据存 Keystore，设备令牌只发往精确 Origin，第三方 WS 默认拦截。

配对设备可以操作电脑上的 DSH，应视为完全受信任的设备。局域网只在可信网络开启；远程访问应使用可靠的 HTTPS 通道。手机丢失时，请立即从电脑端撤销设备。

## 快速开始

先在电脑安装插件，再用 Android App 或手机浏览器配对。按你使用的 DSH 选择安装方式。

### 官方 DSH Desktop

在应用的 **插件** 页面安装并启用 `dsh-mobile`，再打开 **移动访问** 配置局域网或远程通道。安装请走插件管理器或 `npm install dsh-mobile`，不必指定版本号：仓库顶部写的正式版本可能比 npm 提前几分钟——发布流程会先宣布版本再产出包，`npm view dsh-mobile version` 返回的就是此刻能装到的最新版。Desktop 的 profile 由应用管理，不适用下面的 `--profile web` 命令。

安装或更新后，请从应用菜单正常退出并重新打开 Desktop，无需清除会话或配对数据。若仍提示 `dsh-mobile-question-fixes: failed to import`，请检查安装日志；这也可能是组件解析问题，单纯重启不一定能解决。

### DSH Web

已经安装 `dsh` 命令时，在终端执行：

```powershell
dsh plugin --profile web add dsh-mobile@latest
dsh plugin --profile web exec dsh-mobile setup
dsh --profile web
```

<details>
<summary>使用 DeepSeek Harness 源码或社区插件市场</summary>

在 DeepSeek Harness 源码目录中执行：

```powershell
pnpm install
pnpm dsh plugin --profile web add dsh-mobile@latest
pnpm dsh plugin --profile web exec dsh-mobile setup
pnpm dsh --profile web
```

也可以通过插件市场安装（可选）：

```powershell
dsh plugin --profile web add dshmarket
```

重启 DSH 后，在 **设置 → 插件市场** 里搜索 dsh-mobile 并安装。首次打开“移动访问”时，局域网页会列出电脑当前网络；确认网卡后由插件生成私有证书并配置局域网，按提示重启一次 DSH 即可使用，无需再打开终端运行 `setup`。

</details>

`setup` 会自动选择并记住当前局域网，候选覆盖 RFC1918 与 `100.64.0.0/10`；切换 Wi-Fi、热点或 IP 后通常自动恢复。仅在自动选择失败时使用 `--address 192.168.x.x` 指定实际地址。设置、证书、设备和自定义文件保存在 `$DSH_HOME/mobile-access/`。

### 安装 Android App

从上方链接下载正式 Android APK。随后按[连接教程](#连接教程)选择局域网或远程访问；手机不需要安装额外的隧道客户端。包括 iOS 在内的浏览器访问方式见下文。

通过 npm 安装的插件会在桌面界面加载时检查新版本，有更新时在访问面板标题右侧显示“更新插件”，安装后需重启 DSH。App 下载入口展示最新版本；本地开发包不会被自动覆盖；Android App 不会主动检查或推送版本更新，0.7.5 起在设备列表设置中提供手动「检查更新」，0.8.3 起下载与已安装变体匹配的安装包、校验后交给系统安装器（首次需允许「安装未知应用」），失败时可按原因重试或改用浏览器下载。

### iPhone 与 iPad：主屏幕 Web App（PWA）

插件运行在**电脑**上，Safari 加载其移动界面。这是免安装的方式：不需要下载或安装任何原生 iOS App。

1. 按上文在电脑安装并启用插件，在**移动访问**中配置[连接通道](<#连接教程>)；长期主屏幕安装优先使用固定、受信任的 HTTPS 地址。
2. 留在所选通道的面板：局域网用**复制配对链接**；远程用**生成配对二维码**（与局域网同名，按钮在远程面板内），再**复制远程配对链接**。在 **Safari** 中打开所得浏览器链接并完成配对。须使用专用移动访问链接，而非电脑的普通 DSH 页面；Android 的 `dsh1.`／`dsh2.` 密钥不是浏览器配对码。
3. 在已配对页面打开 Safari 的**分享**菜单 → **添加到主屏幕**。如有以 Web App 打开的选项，请开启，再轻点**添加**。菜单布局随版本变化，参见 [Apple 的 iPhone 添加说明](<https://support.apple.com/guide/iphone/bookmark-a-website-iph42ab2f3a7/ios>)。
4. 从新主屏幕图标启动，继续使用同一份 DSH 会话和工作区。若显示**配对码**表单，请按[新码恢复步骤](<docs/WEB_PUSH.md#主屏幕-app-显示配对表单时>)操作；Safari 首次使用的码只能消费一次。普通重新连接页使用已有配对，不必重新配对。排障时保留已有安装、配对和网站数据。

不添加图标也可以继续使用 Safari。电脑、DSH 与 Mobile Gateway 须保持运行且手机能够连接；添加 Web App **不会**提供离线 DSH。隧道域名改变后，不会自动迁移配对或推送同意。

**在 iPhone 或 iPad 上开启网页推送：**从主屏幕图标进入 DSH，打开 **设置 → 通用设置 → 网页推送通知**，点击**启用**并允许通知，再按需选择六类提醒。目标环境为具备页面级推送能力的 iOS/iPadOS **18.4+** 主屏幕 Web App，需要受信任的 HTTPS。普通 Safari 标签页可能显示安装指引或不可用说明，但不能启用网页推送。原生 Android App 不显示网页推送设置项，使用独立的**任务通知**。通知是可选功能，不影响日常访问。[完整指南与排障](docs/WEB_PUSH.md)。

Android 用户可参考 [Android Chrome 网页推送候选功能设置](docs/WEB_PUSH.md#明确启用)，在已配对的 Chrome 普通标签页使用，无需安装主屏幕 App。Android 真机送达和点击仍待验证。

**可选：[自行构建的 iPhone 外壳](https://github.com/saya-ch/dsh-mobile/blob/main/docs/IOS_SHELL.md)（iOS 18.4+）。** 源码预览通过原生网页视图打开一个受信任的 HTTPS 网关，不绕过证书校验。不提供签名安装包、TestFlight 版本、App Store 下载或托管推送中继；要在自己的 iPhone 上使用，请在 Xcode 中自行构建并签名。模拟器无需付费团队或 `.p8` 密钥。由于项目已声明推送通知权限，即使不开启通知，真机签名也需要**付费 Apple 开发者计划团队**。

**原生推送与网页推送相互独立。** 请使用支持 APNs 的网关版本，在电脑本机的**移动访问 → 顶部「设置」子页 → iOS App 推送（APNs）**中配置匹配的 `.p8` 密钥，再在已配对 App 的 **DSH 设置 → 通用设置**中启用 **iPhone 推送通知**。电脑直接向 Apple 发送通知。已在开发签名构建上验证 Sandbox 投递以及热点击和冷点击；Production、TestFlight 与 App Store 构建仍未验证。如不想支付 Apple 开发者费用，请使用上方的主屏幕 Web App 与网页推送。

### 其他平台：Windows 客户端（alpha 预览）

Windows 上也可以用 DSH Mobile：[Windows 客户端](https://github.com/saya-ch/dsh-mobile/blob/main/apps/windows/README.md)是一个 WebView2 外壳，通过与 Android 相同的插件认证 HTTPS 页面连接电脑。

**[下载安装包](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.8-alpha/dsh-mobile-windows-v0.1.8-alpha-win-x64-setup.exe)**· [SHA-256 校验文件](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.8-alpha/dsh-mobile-windows-v0.1.8-alpha-win-x64-setup.exe.sha256) · [所有版本](https://github.com/saya-ch/dsh-mobile/releases)

双击运行，按向导选择安装位置（默认 `%LocalAppData%\Programs\DshMobile`，**不需要管理员权限**），完成后从开始菜单启动。卸载时默认保留 `data\`，已配对电脑和设置不会丢。不需要另外安装 .NET。仅支持 Windows 10 1809+ / Windows 11 的 x64 电脑。

<sub>需要不写注册表、整个文件夹能拷走的场景，可以改用[便携 zip](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.8-alpha/dsh-mobile-windows-v0.1.8-alpha-win-x64.zip)（[校验文件](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.8-alpha/dsh-mobile-windows-v0.1.8-alpha-win-x64.zip.sha256)）：解压到任意可写目录后运行 `DshMobile.Win.exe`。</sub>

> 该客户端仍是 **alpha 预览**（当前 `0.1.8-alpha`），以预发布形式单独发布，不随插件发布，也不在 npm 包里；插件与 Android App 才是稳定面。它尚未在真实 Windows 机器上完成验收，遇到问题属预期内，反馈时请附 `data\client.log`。

## 连接教程

局域网和远程访问是两套相互独立的连接：在电脑附近优先使用局域网，延迟最低；离开当前网络时再启用远程访问。电脑端分别管理开关与配对授权；Android App 将所有已配对电脑集中显示在设备列表中。

### 局域网访问

适合同一 Wi-Fi、以太网或手机热点，是默认且最简单的连接方式。

<p align="center">
  <img src="https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/assets/screenshots/lan-access.png" width="82%" alt="DSH Mobile 局域网访问、配对二维码与设备管理">
</p>

1. 让手机和电脑连接同一个局域网，在 DeepSeek Harness 左下角打开 **移动访问 → 局域网**。
2. 如果尚未开启，点击 **开启局域网访问**；随后点击 **生成配对二维码**，面板会显示配对二维码。
3. 在 Android App 中进入 **局域网访问**，扫描发现电脑并点击设备，再扫描二维码或粘贴配对密钥。
4. 配对完成后会建立持久设备信任。以后打开 App 会自动发现并连接，并在同一 Origin 下自动续期；地址、证书或监听变化后需按「更换网络」重新配对（局域网运行时）或下次开启生效。

局域网和 HTTPS 远程配对码会显示有效截止时间；超时后重新生成即可。生成新码会使旧码失效，**复制配对链接**复用当前有效码，不会另行作废二维码。电脑端的 **设备** 入口可查看和撤销局域网、远程两组授权；这与 App 中保存的电脑列表是不同的管理对象。

局域网配置完成后，面板会显示 **更换网络**：重新扫描电脑当前网卡并确认后，插件保留私有 CA 与已配对设备，只重签服务器证书、更新监听地址与允许网段。局域网正在运行时切换会短暂断开已连接手机，需要用新的配对二维码重连；未运行时只保存配置，下次开启生效。

侧栏底部有其他插件入口时，**移动访问**不再单独收缩，而是与同排入口按同一条容量规则一起切换：只要能给每个入口留出 112px 的文字宽度（因而最多两个入口），整排保持 42px 文字按钮；留不出时整排一起变成 36px 图标按钮。名称仍在悬停提示与无障碍标签里，点击仍打开原面板。

端口说明：`dsh web --port` 修改 DSH Web 上游端口（默认 3080），插件会自动跟随；`dsh-mobile setup --port` 修改 Mobile HTTPS 监听端口（默认 3443），配对二维码会包含实际端口。若 DSH Desktop 以 `--port 0` 随机端口启动，网关跟随的是**当前实际端口**，`mobile-access/setup.json` 里的 `upstreamOrigin` 只是首次配置的快照，插件启动时会把它更新为当前端口——排查时不要把它当成网关实际使用的上游。

<details>
<summary>无界面主机、内网代理与额外来源网段</summary>

无图形界面的 Linux 主机，或通过局域网 IP / 反向代理打开 DSH Web 时，左下角 **移动访问** 管理口同样可用。管理 API 默认只接受 TCP 对端为本机回环（例如本机 `socat` / 反向代理连到 `127.0.0.1`），不会把插件自己暴露到公网；0.6.18 起可用 `adminAllowedCidrs` 额外放行指定的非回环直连对端，这类请求还须通过 DSH 当前的请求认证（[写法与限制](<docs/TRUSTED_NETWORKS.md#nas-的管理网页访问>)）。浏览器 Host 可以是 `localhost`、RFC1918 或 IPv4 链路本地地址，公网 IP 和任意域名仍会返回 403。反向代理必须只对可信的本机或内网请求开放，不能把 `/api/mobile-access` 管理路径公开转发到互联网。手机走的独立 HTTPS 入口（默认 3443）仍是移动端界面，不会变成桌面管理口。

已有 WireGuard 等受控路由网络时，0.6.0 提供[额外可信网段](docs/TRUSTED_NETWORKS.md)。它只追加明确的来源 CIDR，不建立 VPN 或路由，也不自动改 Windows 防火墙。

</details>

不安装 App 也可以访问：点击 **复制配对链接**，在手机浏览器中打开。局域网使用私有证书，浏览器首次访问可能提示不受信任；只在确认这是自己的 DSH 网关后按浏览器指引继续。公开证书的远程入口不应出现证书警告，若出现请检查通道和证书，不要直接忽略。

手机浏览器中的配对和重新连接页面支持简体中文、英文、意大利文、日文、韩文、西班牙文、法文和德文。插件 0.6.16 起优先使用当前网关主机名下记住的 DSH 显示语言，没有可用偏好时再按浏览器的 `Accept-Language` 选择；清除网站数据或更换主机名可能重置偏好。Android 原生界面跟随系统语言；DSH 内的插件控制面板跟随 DSH 当前语言。

浏览器手动配对时，可在当前局域网或 HTTPS 远程配对窗口中选择**复制移动配对码**（如有此按钮）。只粘贴 43 位配对码，不要填入 DSH Web 登录码或 Android 的 `dsh1.`／`dsh2.` 密钥。打开浏览器配对链接可自动填入配对码；过期或已用过时请重新生成。

**鸿蒙手机／平板**：如果无法安装 Android APK，可先用浏览器打开电脑端复制的网页配对链接，优先使用受信任的 HTTPS 入口。目前没有已发布的原生鸿蒙安装包，也未完成鸿蒙浏览器真机验收。社区正在开发 [API 20+ 的实验性 HTTPS 外壳](https://github.com/saya-ch/dsh-mobile/blob/main/apps/harmony/README.zh-CN.md)，尚不能代替正式 App 或作为已验收功能使用。浏览器若失败，反馈时附机型、系统和浏览器版本，以及失败发生在哪一步，不要附原始配对链接。

### 远程访问

适合手机离开电脑所在网络后使用。远程访问默认关闭，手机不需要另外安装 Tailscale、cpolar、cloudflared 或 FRP。

**没有域名或公网入站，也可以尝试 iroh**：电脑安装固定版本的 iroh 组件，客户端支持 **Android App 0.7.0+ 完整版（`-iroh.apk`，仅 `arm64-v8a` / `x86_64`）** 与 **Windows 客户端（Alpha 预览，`win-x64`）**，即可通过加密直连、必要时中继连接电脑。电脑端支持 Windows x64、Linux x64 与 macOS x64/arm64（不支持 `linux-arm64` / `win32-arm64`）；iPhone/iPad（含 PWA 与 `apps/ios`）、HarmonyOS（含 `apps/harmony`）、所有手机/桌面浏览器、32 位 Android 与兼容版 `.apk` **不支持** iroh。中继默认使用 iroh / n0，也支持可选的 DSH Mobile 中继（香港，`https://relay.saya.work/`，单区域尽力而为、无 SLA）或自定义 `https://` 域名中继（均需 sidecar `0.1.0-alpha.3+`）。它不是保证连通的加速线路，VPN、代理和两端网络仍可能影响连接。详见 [iroh 使用与排障](docs/IROH.md)。

远程服务可能受带宽和连接限额影响：[cpolar 免费方案](https://svip.cpolar.com/pricing) 当前为 1 Mbps，[Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel#requirements-and-limitations) 也存在不可配置的带宽限制，cloudflared 的 quick tunnel 由 Cloudflare 免费提供、地址随机且有限流。DSH Mobile 使用静态资源 gzip、WebSocket 长连接和顶部按需加载改善体验；会话的历史窗口与分页大小由 DSH 决定，插件无法提高服务商限额。

页面能打开但一直“重连中”，应先区分 WebSocket 升级失败、慢速数据同步和心跳超时，操作见[慢链路与反复重连指南](docs/SLOW_CONNECTIONS.md)。0.5.4 起可按确切路径启用 WebSocket 压缩，0.8.0 起默认压缩 `/api/remote.mux`；把 `paths` 设为 `[]` 可关闭。长会话或计量网络可按指南调整，并对比实际传输量。

下表的使用参考来自维护者在中国大陆自用网络的长期体验，不是普适测评；实际表现受运营商、网络和套餐影响，请在自己的手机网络验证。

| 连接方式 | 需要准备 | 地址特点与注意事项 | 维护者使用参考 |
| --- | --- | --- | --- |
| iroh | Windows/Linux/macOS（x64 / macOS arm64）电脑组件，配合 Android 0.7.0+ 完整版（`-iroh.apk`）或 Windows Alpha 客户端 | 无需域名、端口映射或隧道账号；加密直连、中继兜底（默认 iroh / n0，可选 DSH Mobile 香港中继或自定义中继，需 sidecar `0.1.0-alpha.3+`）；[使用与 VPN 排障](docs/IROH.md) | 不支持 iPhone/iPad、HarmonyOS、浏览器及兼容版/32 位 Android；需在两端实际网络验证 |
| cpolar | cpolar 账号与 Authtoken | 免费临时地址可能变化 | 免费方案有带宽与连接数限制，具体以官方套餐为准 |
| cloudflared 快速隧道 | 无需账号或域名 | 临时随机地址；不支持 SSE，[即时通知存在限制](docs/CLOUDFLARE_TUNNEL.md#快速隧道的功能限制)；[官方仅定位为开发测试用途](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) | 长期使用中经常断连，原因尚未确认；只作临时或测试选择 |
| cloudflared 命名隧道 | Cloudflare 账号与域名 | 固定域名；[配置指南](docs/CLOUDFLARE_TUNNEL.md) | 已长期使用的通道中最稳定；有账号和域名可优先尝试 |
| Tailscale Funnel | Tailscale 登录与 Funnel 授权 | 实际可用性取决于网络 | 自用网络常需代理辅助，仍可能连接失败；并非所有用户都需要代理 |
| 自建 FRP | 已有 VPS，域名或真实公网 IPv4 | 需管理服务器；[部署](docs/SELF_HOSTED_FRP.md)或[接入既有 frps](docs/ATTACH_EXISTING_FRPS.md) | 部署与资源更可控，长期稳定性取决于 VPS 线路、配置与运维 |
| 自有反向代理 | 已有公开 HTTPS 代理 | 插件只提供私有认证后端；[配置指南](docs/SELF_HOSTED_ORIGIN.md) | 可沿用自己的代理设施，稳定性取决于代理、线路与运维 |
| 托管 Caddy | 腾讯云 DNSPod 管理的域名与公网入站 | 插件管理 HTTPS 与证书；Windows/Linux x64；[配置指南](docs/CADDY_MANAGED.md) | 不提供内网穿透，需自行确认入站端口和映射；已有 Cloudflared 用户不必迁移 |

如果你已经有自己的 frps，也可以用 frp 的 **stcp** 让手机经本地回环接入、完全不发布公网端口：电脑端跑 `type = stcp` 的 frpc，手机端（Termux）配 stcp visitor，只把网关的 HTTPS 端口经 frps 转到手机自己的 `127.0.0.1`。这需要用插件 **0.8.12 起**的「回环隧道接入」开关；端口默认要与**电脑端网关监听端口**一致（默认 3443），**0.8.13 起**还可以在面板里为隧道单独指定端口。与上表中由插件管理的通道不同，这条链路的 frpc 要你自己运行；配置步骤、必须一致的端口和残余风险见 [回环隧道接入](docs/LOOPBACK_TUNNEL.md)。

<p align="center">
  <img src="https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/assets/screenshots/remote-access.png" width="82%" alt="DSH Mobile 远程访问与通道选择">
</p>

下面的扫码步骤适用于 HTTPS 远程通道；**iroh 使用独立的「生成 iroh 配对二维码」和完整版 App，按下方 iroh 步骤操作**，不要把其描述符当成普通网址在浏览器打开。

1. 在 DeepSeek Harness 左下角打开 **移动访问**，按上表选择 HTTPS 通道，完成登录或配置。
2. 状态变为“远程访问已就绪”后，点击 **生成配对二维码**。自备代理模式的“后端已监听”不等于公网就绪，仍需确认公网 HTTPS 与 WebSocket 可用。
3. 在 Android App 中选择 **远程访问**，扫描当前二维码完成配对；公开证书入口也可用手机浏览器打开配对链接。
4. 以后 App 使用保存的地址与凭据自动重连。临时地址改变时，重新扫描电脑端当前二维码验证新地址，不需要清除 App 数据；旧设备 token 不会发送给新 Origin。

<details>
<summary>各通道的安装与登录步骤</summary>

在面板选择对应通道后：
   - **iroh**：选择 iroh，点击 **安装官方组件**，安装并校验完成后打开远程访问；就绪后点 **生成 iroh 配对二维码**，用 Android 完整版 App 的 iroh 流程扫码，也可以复制配对链接。未安装组件时不显示主操作按钮；安装后三个按钮保持同排，没有有效配对内容时复制按钮置灰。关闭通道后，可从组件详情移除插件下载的程序，不删除配对和身份。完整步骤与限制见 [iroh 指南](docs/IROH.md)。
   - **Tailscale Funnel**：点击 **启用远程访问**，在打开的官方页面完成一次 Tailscale 登录；按面板提示继续允许 Funnel，然后返回 DSH 等待连接就绪。
   - **cpolar**：点击 **安装官方组件**，登录 cpolar 控制台取得 Authtoken，粘贴后点击 **保存并连接**。组件只会在确认后下载到插件私有目录；免费临时地址可能在 DSH 或 cpolar 重启后变化。
   - **自建 FRP（高级）**：已有 VPS 时，在 **移动访问** 中选择 **自建 FRP**，填写 frps 信息和公开 HTTPS 域名或真实公网 IPv4。可以复制受限的 frps + Caddy 模板手动部署，也可以在 Ubuntu/Debian + systemd 上用 SSH 密钥一键部署；不支持密码登录。已有自定义 Caddy 站点时，请按指南手动部署并合并 import。部署或清理前须到 VPS 控制台核对主机指纹。本机 `frpc` 按需下载校验，VPS 需单独清理。需要 Android App 0.3.3 或更新版本；证书、端口和操作步骤见 [自建 FRP 使用指南](docs/SELF_HOSTED_FRP.md)。还没有公网服务器？可考虑 [查看莱卡云服务器配置与价格](https://www.lcayun.com/cart?utm_source=dsh_mobile&utm_medium=sponsor&utm_campaign=cloud_server&utm_content=frp_zh)，或通过 [雨云（注册领首月 5 折券）](https://www.rainyun.com/MTMxNTg1NQ==_?s=dsh-mobile) 、[阿里云轻量应用服务器](https://www.aliyun.com/product/swas?source=5176.29345612&userCode=04bsbci1) 或 [腾讯云轻量应用服务器](https://cloud.tencent.com/act/cps/redirect?redirect=1079&cps_key=01ff1e5cc4165758424229fd214b8291&from=console) 开通入门级 Linux 主机后一键部署。
   - **自有反向代理**：展开 **移动访问 → 自有反向代理**，填写公网 HTTPS 地址（支持自定义端口）、私有监听 IP（IPv4 或 IPv6 回环/ULA）、独立 HTTP 后端端口（默认 3444）和代理直连来源 CIDR，再点击 **保存并启动后端**。适合已有 Lucky/Nginx/Caddy 的用户，无需隧道组件；需要 Android App 0.4.0 或更高版本。详见 [自有反向代理指南](docs/SELF_HOSTED_ORIGIN.md)。
   - **托管 Caddy**：在 **移动访问 → 自有反向代理** 中选择 **托管 Caddy**，点击 **安装托管 Caddy** 并确认下载。填写公网 HTTPS 地址、腾讯云 DNSPod 凭据和本机 HTTPS 监听端口，再点击 **保存并启动 Caddy**。需要域名和可达的公网入站，不会替你穿透 CGNAT；端口映射与完整步骤见 [托管 Caddy 指南](docs/CADDY_MANAGED.md)。
   - **cloudflared 快速隧道**：点击 **安装官方组件**，插件在确认后从官方发布页下载固定版本到插件私有目录，随后自动申请一个临时公网地址（quick tunnel），**无需注册或登录**。适合不想注册账号的用户；quick tunnel 地址每次重连都会变化，官方定位为测试用途、有限流且无可用性保证，请勿用于必须长期可达的生产访问，只适合临时或验证场景。
   - **cloudflared 命名隧道**：已有 Cloudflare 账号和域名时，把隧道类型切到 **命名隧道**，填入连接器令牌、公网域名与本机转发端口，即可获得重启后不变的固定地址（令牌只存私有目录、只经环境变量传给 cloudflared）。步骤见 [Cloudflare 命名隧道](docs/CLOUDFLARE_TUNNEL.md)。

</details>

<details>
<summary>远程通知、服务器运维与安全限制</summary>

> **远程通知说明**：Android App 的任务提醒使用独立的页面／SSE 路径。[浏览器网页推送](docs/WEB_PUSH.md)可在具备能力的 Apple 主屏幕 App 主动启用，也提供 Android Chrome 普通标签页候选功能。可选的自建 [iPhone 外壳](https://github.com/saya-ch/dsh-mobile/blob/main/docs/IOS_SHELL.md)使用可选的直连 APNs 而非网页推送（已在开发签名构建上验证 Sandbox 投递与点击；Production、TestFlight 与 App Store 构建未验证）。电脑端 DSH 须保持运行，通知可能受网络、专注模式和系统调度影响；独立配置的 dsh-ping 或外部聊天／机器人集成不受影响。

Funnel 的运行组件把公开监听生命周期绑定到父进程和受限控制通道；父进程退出、控制通道关闭或显式停止时会结束当前代次并清理资源。中国大陆 VPS 上的未备案域名可能被云厂商拦截，此时可使用公网 IPv4 模式。插件会校验按需下载的固定版本组件；本机托管的配置与程序保存在 `$DSH_HOME/mobile-access/`，可在面板中清理。VPS 侧的文件须按自建连接指南单独清理。

自建 FRP 的托管部署使用指向 DSH 回环网关的 HTTP vhost：VPS 上的明文 vhost 只允许回环访问，由 Caddy 提供公网 HTTPS。0.4.6 新增“接入既有 frps”，不会安装或改动服务器；公开 CA 档仍需受限 HTTP vhost 与 Caddy，自签档则用 frps TCP 透传至电脑端 HTTPS 网关，须由 0.4.6 Android App 在配对时固定 CA。自签档目前面向公网 IPv4，旧版 App 不支持；两档都不开放任意 FRP 配置。frps 的 `proxyBindAddr` 是全局代理监听设置，不能只为新增 TCP 入口调整而忽略已有明文 vhost。[接入指南](docs/ATTACH_EXISTING_FRPS.md)。

自有反向代理的 HTTP 后端只允许留在可信私网；**不要把它映射到公网，也不要绕过它直连 DSH 或现有 LAN 3443**。来源 CIDR 匹配代理的直接 TCP 来源，不信任转发头；反代须保留外部 Host（含端口）、Origin、Cookie 和 WebSocket。清除代理配置不会删除已配对远程设备。

各通道的系统和组件支持范围见[兼容性](#兼容性)。本机托管的程序、凭据与配置可从面板清理；VPS 上的文件必须按对应指南单独清理。

</details>

### iroh 连接

从插件 0.7.0 起，[dsh-mobile-iroh](https://github.com/saya-ch/dsh-mobile-iroh) 的传输已整合进本仓库，电脑端组件、Android 原生传输和完整版 APK 随本项目维护。独立仓库保留方案与原型记录；日常安装使用本仓库的插件和 App 即可，不必再维护两套 App。连接步骤、平台限制与排障以 [iroh 使用说明](docs/IROH.md) 为准。

## 扩展与自定义

在 DSH 对话里输入 `/mobile <需求>`，当前会话的 agent 会处理定制请求；文件修改完成后，自定义资源通常会在几秒内更新。例如：

```text
/mobile 把手机端做成老式终端的样子，让消息像终端输出一样逐行滚动
```

也可以让手机端调用电脑端的能力，比如实时读取电脑状态：

```text
/mobile 为手机端添加赛博朋克风格的电脑监控面板，实时显示电脑的 CPU、内存和磁盘占用
```

`/mobile` 把需求交给 DSH 对话中的 agent，由它直接修改本机 `$DSH_HOME/mobile-access/` 下的文件，已配对的移动页面会自动检查并应用。改动分两类：界面和交互在 `mobile.css`/`mobile.js`；需要电脑能力时用 `extensions/` 下的扩展，其 `host.mjs` 以本机用户权限在电脑上运行。不修改 DeepSeek Harness 源码。

`package.json` 使用第三方 [dsh.dataDirs v2 协议](https://github.com/xiajiajun516/dsh-data-dirs/blob/main/SPECIFICATION.zh-CN.md)声明默认 `$DSH_HOME/mobile-access` 下可迁移的自定义文件。兼容工具仅应收集 `mobile.css`、`mobile.js`，以及 `extensions/<id>/` 下的 `extension.json`、`host.mjs`、`mobile.js`、`mobile.css` 与 `assets/`。使用文件白名单，不收配对、推送、证书、远程配置、日志或运行状态；声明本身不会执行备份。用户仍需在兼容工具中明确选择导出并检查内容：代码与资源可能含硬编码秘密。扩展的其他依赖、任意状态文件、设备级界面偏好和自定义路径不在默认范围内，需另行审核迁移。恢复到受监视目录后，Host 可能在插件启动或下一次扫描时自动执行，请在复制文件前完成审核，仅恢复可信来源。不要用忽略 `include` 或不支持 v2 的工具导出此目录。

定制需要从 **移动访问的配对入口**进入。直接打开普通 DSH 网页或调整浏览器为手机视口，不等于完成移动配对；文件存在也不代表当前页面已加载。若扩展接口返回 `401`，先核对入口与配对状态，不要开放匿名访问或公开 Cookie、Token。

旧的 `mobile.css` 补丁可能覆盖新版内置修复。排查布局时先备份文件，在同一会话、方向和字号下对比有无该样式的效果，不要先叠加更多规则。匹配 CSS Modules 类名时应限定到已核对的区域祖先，例如 `[data-dsh-mobile-session-header] [class*="_titleRow"]`，不要裸用后缀／子串选择器。注意 `[data-dsh-mobile-header]` 标记的是「中央列当前显示的那个页面的 header」，插件管理等全局面板页共用它——只对会话成立的规则要用 `[data-dsh-mobile-session-header]`；用 `display: none` 隐藏操作区会移除其中功能，不等于折叠。感谢 [#219](https://github.com/saya-ch/dsh-mobile/issues/219) 提供的对照记录。

扩展清单及其脚本、样式和资源按版本标识刷新。插件监听到 `/mobile` 或扩展文件变化后，会通过已认证连接通知手机立即更新；页面可见时每 45 秒、隐藏时每 5 分钟的检查只作为断线兜底。Host 暂存失败会继续使用现有版本；若 Host 已更新但新手机界面激活失败，则关闭该扩展并自动重试，避免混用新旧能力。

扩展动作的 `input` 可以直接使用 `api.schema.object(...)` 等 Schemastery schema，也可以使用带 `parse(value)` 的适配器；手机端 `api.host.invoke()` 会按 JSON 请求发送，输入会在电脑端动作执行前完成校验和规范化。

附件功能优先复用 DSH 自带的文件上传。扩展若需模拟拖放，`dataTransfer` 除了 `files`，还须提供可迭代的 `items`（文件项列表），不能只拼一个 `files` 数组。部分 WebView 的原生拖放构造不完整，兼容处理可参考[插件内的文件投递实现](https://github.com/saya-ch/dsh-mobile/blob/main/src/native-mobile.ts)；`dragover` 接受或事件派发成功不代表附件已加入，应检查输入框中的附件与预览。

0.6.3 新增可选的 [Worker 执行模式](docs/EXTENSION_WORKERS.md)，用于约束可信本地扩展的 JavaScript 阻塞；默认关闭，按扩展选择，故障后显式恢复，不自动重放操作。这不是权限沙箱，也不要求 App 同步版本。

> `host.mjs` 与本机程序拥有相同权限；仅创建和运行你理解并信任的电脑端扩展。

示例的实际效果：

<p align="center">
  <img src="https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/assets/screenshots/crt-terminal-2.png" width="22%" alt="/mobile 定制为老式终端界面">
  <img src="https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/assets/screenshots/crt-terminal-1.png" width="22%" alt="/mobile 定制为老式终端界面">
  <img src="https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/assets/screenshots/cyberpunk-monitor-2.png" width="22%" style="margin-left:10px" alt="/mobile 定制为赛博朋克监控面板">
  <img src="https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/assets/screenshots/cyberpunk-monitor-1.png" width="22%" style="margin-left:8px" alt="/mobile 定制为赛博朋克监控面板">
</p>

## 移动访问 skill

0.9.1 起插件包含一个可选文档组件 `dsh-mobile-skill`（组件名 **移动访问 skill**），向 agent 提供本插件的配置接口与排障知识。注册后 `dsh-mobile-access` skill 进入会话的 skill 目录，agent 可自行加载。

**用途**：接手机需要选通道、准备账号或服务器、填参数、处理证书、开配对窗口，每一步失败时面板只给出错误码。skill 让这些步骤可以在对话里完成——agent 知道有哪些字段、值域是什么、状态写在哪里、错误码意味着什么，因此能代写配置、代为解释失败原因，并在配置完成后直接给出可扫描的配对材料，用户不必逐项对照文档手动填写。

可完成的操作：

- **配置并启用通道**：按用户条件（有无 Tailscale 账号、有无公网服务器、是否介意第三方中转）选定通道，经管理接口写入配置并启用，不需要用户逐字段填写。
- **排查连不上**：读 `<state>` 下的日志与状态文件，把 `errorCode` 与诊断结果对应到具体成因，给出下一步动作，而不是只转述错误码。
- **配对手机**：开启配对窗口并交付二维码与完整链接；窗口默认两分钟，因此会先确认手机在手再开启。
- **撤销丢失的设备**：从设备库定位并撤销指定设备的授权，立即断开其在线连接。
- **调整已有配置**：换网络、切换通道、修改端口或域名后重新写入并验证。
- **放行被拦截的第三方 WebSocket 路径**：按诊断给出的精确路径写入放行列表。

它提供的内容：

- **配置字段与校验规则**：六种远程通道（Tailscale、cpolar、cloudflared、frp、origin、iroh）与局域网各自的配置项、类型、默认值、取值范围，以及每个错误码对应的成因和处理方式。
- **状态位置**：`<state>` 下各文件保存什么，哪些是磁盘状态、哪些只存在于插件内存。配置保存在内存中，直接修改 `settings.json` 不会生效，需经管理接口写入。
- **本机管理接口**：`/api/mobile-access/*` 的路由、请求体字段与返回结构。接口默认只接受回环来源，`adminAllowedCidrs` 可额外放行非回环直连对端；POST 需带与 `DSH_WEB_URL` 一致的 `Origin` 头。
- **配对材料**：`pairing/open` 返回的二维码与链接、两分钟有效期，以及 `qrSvg` 与 `pairUrl` 的关系。

凭据处理规则同样写在 skill 内：允许 agent 代为写入 Token 一类字段，但需在同一轮对话中说明用途，且不回显、不落盘、不跨轮沿用。管理接口默认仅本机回环可达。

组件为纯文档：只向 skill 目录注册一条记录，不注册工具、不新增能力、不发起网络请求。界面定制不在此范围，仍由 `/mobile` 与扩展负责。在 DSH 插件详情的组件列表中有独立开关，关闭不影响移动访问；缺少 skill 服务的部署将其保持为未激活。

## 设备管理

Android App 在“已配对设备”中统一显示电脑及其局域网／远程连接记录。两种方式的授权彼此独立，同一台电脑可能有两条记录。升级会迁移旧凭据，无需重新配对；重新验证变化的地址后，相同身份的记录会合并并保留名称。自签 FRP 使用独立 CA 指纹，可能另成一条记录。Token 和固定的 CA 由 Android Keystore 加密；配对二维码含短期配对信息，不含长期设备 Token 或 CA 私钥。

「已配对设备」右上角设置里的**应用图标**可以更换：默认是拿着手机的 DSH 鲸鱼娘，另可选鲸鱼娘 A、B、C、D 四种姿态和六种鲸鱼标志配色。切换只更换桌面入口，不改变包名、配对数据或后台服务。

未手动指定标识时，公开证书远程入口的新配对使用电脑保存的随机标识，避免相同安装路径让两台电脑的记录互相覆盖。已有连接无需为此重新配对，也不需要更新 Android App；局域网和自签 FRP 仍按各自的 CA 区分。更新后正常退出并重启 DSH，降级前请先阅读[状态备份注意事项](SECURITY.md#installation-identity-and-device-state-upgrades)。

每条记录显示自定义名称、连接方式、Origin、定期更新的可达状态和最近连接时间。绿色状态点表示“可达”，灰色状态点表示“检测中”“暂不可达”“配对已过期”或“电脑端已移除”；可达性检查直接验证 DSH Gateway，不依赖 ICMP，也不会把暂时断网误判成电脑端撤销。

- **启动行为 → 直接进入 DSH**（默认）：单设备直接连接；多设备优先连接上次使用的设备，其次按最近连接时间选择仍有效的设备。连接超过有限重试预算后自动回到列表，不会无限转圈。
- **启动行为 → 显示设备列表**：每次启动先选择电脑，适合经常在多台设备之间切换。入口是列表右上角 **设置 → 启动行为**，修改后立即保存。
- 点按设备行可连接；右侧“…”和长按提供相同的操作面板，可编辑名称、立即检测、重新配对或删除本地记录。删除前会二次确认，并提供短暂撤销；撤销只恢复本机记录，不恢复电脑端已经撤销的授权。
- 在 WebView 页面打开 DSH **设置 → 通用设置 → 切换电脑** 可回到已配对设备列表。在线收到电脑端撤销通知后，App 保留条目并显示“电脑端已移除”，停止自动重连，提供重新配对和删除本地记录。
- **0.6.0 新增**：列表保持固定顺序，新配对追加到末尾，升级保留旧版可见顺序；操作面板提供 **上移／置顶**，顺序与启动选择分开。App 内还可长按左上角抽屉开关返回列表，短按仍开关抽屉；手机浏览器没有此原生动作。

App 0.6.7 配合插件 0.6.16，可在列表 **设置 → 同电脑自动连接** 中选择 **手动**（默认）、**自动检测并提示** 或 **自动切换并提醒**。同一电脑的局域网和远程入口须分别配对；自动模式只迁移符合条件的当前会话纯文本草稿，不是完整页面状态迁移。附件、引用或待完成操作等情况需要确认，详见 [App 切换说明](apps/mobile/README.zh-CN.md#同电脑自动连接)。

电脑端撤销会永久删除持久化存储中的设备记录及令牌摘要，而不是保留 `revokedAt` 标记；启动时也会清理旧版留下的已撤销记录。删除后，旧令牌与未知令牌一样返回 `401 authentication_failed`。现有 App 若在离线期间被撤销，再次检测时可能显示“配对已过期”，需要重新配对；在线会话仍会收到撤销通知并立即断开。

<table>
  <tr>
    <td align="center" valign="top" width="50%">
      <img src="https://cdn.jsdelivr.net/gh/saya-ch/dsh-mobile@main/assets/screenshots/device-management.jpg?v=067b814bfc51" width="44%" alt="Android App 已配对设备列表：远程与局域网电脑及其可达状态"><br>
      <sub>已配对设备：每台电脑的名称、连接方式、可达状态与最近连接时间，底部可添加新电脑</sub>
    </td>
    <td align="center" valign="top" width="50%">
      <img src="https://cdn.jsdelivr.net/gh/saya-ch/dsh-mobile@main/assets/screenshots/startup-behavior.jpg?v=b6fe814aa2ed" width="44%" alt="Android App 设置页：启动行为、外观、应用图标、同电脑自动连接与检查更新"><br>
      <sub>设置页：启动行为（直接进入 DSH 或显示设备列表）、外观、应用图标、同电脑自动连接与检查更新</sub>
    </td>
  </tr>
</table>

## 第三方插件适配

0.5.3 包含默认启用、可独立启停的 `dsh-mobile-question-fixes` 提问卡片组件。在 DSH 插件详情的组件列表中关闭它，可立即恢复原卡片样式。长问题、选项和底部按钮在有限高度的卡片内共同滚动，收起时标题最多显示两行；手机浏览器的触屏 Enter 保留换行，Android App 则仅在软键盘已打开且未连接实体键盘时使用该行为。答案草稿仍由 DSH 管理，不另存到浏览器 localStorage。

DSH Mobile 保留工作区、任务管理、终端和文件面板入口，第三方插件仍由 DSH 加载。移动层适配布局与连接，不修改 DeepSeek Harness 源码；具体插件在小屏上是否易用，仍取决于它自身的布局与交互。

第三方插件需要能在 DSH Web 页面中运行，并使用可达的 HTTP／WebSocket 接口。移动层不保证把所有插件的自定义布局自动改成手机布局，也不能替代插件依赖的桌面原生窗口。

皮肤若依赖原生布局容器，背景或装饰可能无法在专用移动布局中挂载。可在手机的“移动页面模块”中只对本设备不加载可选皮肤，无需卸载电脑插件；背景、配色与排查边界见[皮肤与移动布局](docs/SKIN_COMPATIBILITY.md)。

### WebSocket 放行

- 网关默认只允许 DSH 内置的第一方 WebSocket 路径，包括 `/sidebar/ws/terminal`。社区侧边栏插件使用的其他路径默认拦截，通常会在诊断页显示为待处理项目；截图中的 `/sidebar/ws/agent-opens` 和 `/sidebar/ws/agent-terminals` 就属于这类需要按实际插件确认的路径。
- 在 **连接诊断 → 第三方 WebSocket 路径** 中，只对确认过的精确路径点击 **允许**。系统不接受带查询字符串或模糊前缀的路径；不建议使用“全部允许”。已允许的路径可以随时移除，局域网和远程连接使用同一套规则。
- 放行只代表该路径可以通过已认证、同源的 DSH Mobile 网关，不会开放任意 TCP/UDP 端口，也不会绕过设备配对。若社区插件仍然连接失败，先看诊断页的实际拦截路径，再按一条路径放行。

若另一个远程访问插件在 DSH Mobile 页面上显示自己的“未配对”提示，那是两套不同的授权。可先在电脑端暂时关闭另一插件的远程访问，确认 Mobile 链路是否恢复；不要把 DSH Mobile 密钥输入它的配对页。仅用下面的模块排除选项不能保证移除该插件在页面启动前注入的请求改写脚本，参见 [#111](https://github.com/saya-ch/dsh-mobile/issues/111)。

网关允许部分 HTTP iframe 不代表客户端会加载它：内容未加密，Android App 仍阻止 HTTPS 页面中的 HTTP 混合内容，浏览器也可能拦截。请优先配置 HTTPS；通过 HTTPS 管理入口打开远程面板时会显示相同风险提醒。

### 可选模块与高级配置

0.6.0 新增[移动页面模块设置](docs/CLIENT_MODULES.md)，可分别设置电脑默认和当前设备选择，不卸载电脑插件。保存后下次手动打开生效，不自动刷新会话；已保存选择失效时提供恢复入口。

<details>
<summary>通过 profile 配置 excludedClientModules</summary>

若某个不需要的客户端插件显著增加手机首次加载流量，高级用户可在当前 profile 的 `mobile-access` 插件配置中设置 `excludedClientModules`，填入启动清单中的**准确包名**，重启 DSH 后生效。它只改变经网关提供的专用移动页面；电脑端和 `?frontend=stock` 页面不变。例如，若当前启动清单同时包含以下两个包，下面的配置会移除文档预览及依赖它的“在应用中打开”功能：

```yaml
excludedClientModules:
  - '@deepseek-ai/dsh-client-ui-sidebar-documentpreview'
  - '@deepseek-ai/dsh-client-ui-open-in-app'
```

这是按安装环境选择的高级配置，没有默认排除列表。插件会拒绝不存在的包、启动必需模块，以及仍被保留模块通过 `inject` 或 `external` 引用的包；配置不匹配当前 DSH 或社区插件时，设置写入返回 `409 excluded_client_modules_invalid` 和冲突详情，页面加载异常时展示恢复页（HTTP 200）；电脑端也会提示，移除或调整配置即可恢复。模块内容与依赖会随 DSH 版本变化，不能把其他人的节省比例当作自己的预期。

设置优先级为本设备选择 → 电脑默认 → 插件配置。详细生效与恢复规则见[模块指南](docs/CLIENT_MODULES.md)。

</details>

## App 与手机浏览器

| 方式 | 适合场景 | 说明 |
| --- | --- | --- |
| Android App | 日常使用 | 首次配对时分别提供局域网与远程入口；局域网自动发现，公开远程证书由系统验证，自签 FRP 入口由 App 固定 CA |
| iPhone/iPad Safari 或主屏幕 Web App（PWA） | iOS 日常访问与可选推送 | [用 Safari 配对并添加主屏幕图标](<#iphone-与-ipad主屏幕-web-apppwa>)，无需下载或安装原生 iOS App；具备能力的主屏幕 App 可开启[网页推送](docs/WEB_PUSH.md) |
| [iPhone 外壳（源码预览）](https://github.com/saya-ch/dsh-mobile/blob/main/docs/IOS_SHELL.md) | 在 Xcode 中构建 **DSH Mobile**（`apps/ios`，scheme 为 `DSHMobilePreview`） | 不提供安装包，真机签名需付费 Apple 开发者计划团队。原生 APNs 可选：已在开发签名构建上验证 Sandbox 投递与点击；Production、TestFlight 与 App Store 构建未验证。项目与指南不随 npm 包发布 |
| 手机浏览器 | 日常或跨平台访问 | 打开“移动访问”卡片显示的 HTTPS 地址；局域网私有证书可能需要手动确认，公开远程证书不应出现警告。绕过证书警告不等于满足网页推送条件 |
| [Windows 客户端（alpha 预览）](https://github.com/saya-ch/dsh-mobile/blob/main/apps/windows/README.md) | 在 Windows 电脑上访问 | [下载安装包](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.8-alpha/dsh-mobile-windows-v0.1.8-alpha-win-x64-setup.exe)；WebView2 外壳，配对时固定电脑证书。支持局域网、远程与 iroh 三种入口，与手机使用同一套配对链接。仍是预览版 |

Android App 只是 Kotlin WebView 薄壳，不内置另一份网页；手机浏览器访问的是同一页面。开发者可在已认证移动地址后追加 `?frontend=stock` 诊断启动与布局行为；该入口跳过专用移动启动改写和模块选择，但仍可能加载客户端移动适配及已认证定制，并非不含插件的对照页。部分 API 操作可能被拒绝，不能代替正常移动入口。详见[皮肤与移动布局](docs/SKIN_COMPATIBILITY.md)。

专用移动页面会在 DSH 的第一个启动脚本之前，同步加载经网关鉴权的同源兼容脚本（0.8.0 起按内容哈希引用 `/mobile-access/compat-<sha256>.js`，读取兼容包失败时才回退到 `/mobile-access/compat.js`），为缺少 `Iterator` / Iterator helpers、`Promise.withResolvers` 和 `AbortSignal.any` 的 WebView 提供随插件打包的兼容实现，并补回把自定义协议当作 opaque path 解析的 WebView 上丢失的 `dsh-resource:` authority，使文件预览能解析地址。兼容层按能力检测保留或修正原生实现，不依赖 CDN，也不会放宽 CSP；桌面页面与 `?frontend=stock` 页面不会加载这个网关脚本。Android App 还会在支持 document-start 注入的 WebView 中，为配对的精确 Origin 提前补齐 `Promise.withResolvers`。

**旧内核限制**：API 兼容实现不能修复内核无法解析的 JavaScript 语法。DSH **0.2.1-rc.2** 的正式前端包含 class static blocks，Chromium **92** 无法解析；该语法从 Chrome 94 默认可用，但这不代表 94 已通过整个 DSH 的兼容验收。[V8 说明](https://v8.dev/blog/v8-release-94)。App 的“内核低于 100”提醒只是建议，点击继续不代表当前 DSH 可以运行。若系统 WebView 无法更新，可使用已确认正常的手机浏览器访问电脑端提供的移动地址，无需清除原有 App 配对。

当前插件保留 0.6.12 的兼容层和启动反馈，以及 0.6.13 的网关接收超时／请求头过大分类与图文发送失败回归。它不转译 DSH、不修改 DSH 源码，也不自动重发消息；华为 Chromium 92 的实际 App 尚未完成验收。反馈问题时请提供 DSH／插件／App 与 WebView 版本、进入方式和脱敏后的首个控制台错误，不要发送令牌或完整配对地址。

> **社区客户端（非官方）**：[微信小程序客户端](https://github.com/StrawberryAO/dsh-mobile-minapp)
> 原生微信小程序实现，复用「移动访问」的配对与 Remote 流协议（需 dsh-mobile ≥ 0.3.8）。
> 因微信正式版强制「合法域名」（需 ICP 备案的自有 HTTPS 域名），目前需通过微信开发者工具 / 真机调试使用，详见其 README。

### 在移动端文件预览中复制路径或分享文件

在已配对且支持文件分享的触屏客户端中，点按预览顶部的文件名，会在文件名栏下方打开有两个选项的菜单；小屏幕上则改为底部面板：

- **复制路径**：将完整、未截断的路径复制到剪贴板，不读取文件内容。复制会覆盖剪贴板当前内容，并在底部短暂显示所复制的路径（过长时仅在屏幕上省略显示）。
- **分享文件…**：分享的是原文件当前的内容（最大 **8 MiB**），而非渲染后的文本或转换后的 PDF。iPhone Safari 和其他支持的浏览器使用 Web Share（在 iPhone 上打开 iOS 分享面板）。如果读取太慢，超过了 iOS 允许用第一次点按打开分享面板的时限，请在 60 秒内点按 **文件已就绪，轻点分享**。Android App 通过 `files.share` 暂存文件，再打开系统分享选择器，授予接收方只读访问权限。此 Android 功能随 0.8.3 发布，需要 App 0.8.3 及以上。

超过 8 MiB、大小未知或已变化的文件不会被分享，也不会被截断；界面会显示中性提示。取消分享不算错误。

不支持文件分享的客户端仍是点按一次直接复制路径。桌面端不变，鼠标点击不会触发这两个操作。交付文件卡片仍只打开预览，改动审查页的文件切换箭头不受影响。

## 工作原理

```mermaid
flowchart LR
  Phone["Android App / 手机浏览器"] -->|"局域网 HTTPS"| Lan["局域网网关"]
  Phone -->|"远程 HTTPS"| Remote["独立远程网关"]
  Lan --> Gateway["DSH Mobile Gateway Core"]
  Remote --> Gateway
  Gateway -->|"回环代理"| DSH["原生 DSH Web 与 Host"]
  DSH -->|"同一工作区、会话和事件流"| Phone
```

插件包含三层：Host face 负责发现、配对、HTTPS、回环代理和扩展注册表；Client face 提供独立的移动布局与扩展 SDK；Android App 提供受限的原生 Bridge。Bridge 使用 `androidx.webkit` WebMessage，每条消息都校验精确顶层 Origin 和主 Frame，并限制消息大小；不使用 `addJavascriptInterface`。插件不改写 DeepSeek Harness 安装目录中的源码或网页文件；移动网关按请求提供启动兼容层与专用布局，安装和卸载通过插件机制完成。DSH Web 上游端口默认为 3080，可通过 `dsh web --port` 修改。阅读模式（可选，默认关闭）：向上翻看历史消息，净上滑距离达到 160px 且距底部至少 240px 时，输入栏收起为 40px 细条；滚回底部附近（80px 以内）或点按细条、聚焦输入框、打开软键盘即恢复。有草稿（含附件）、提交中或回复生成中时不会收起。可在「设置 → 通用」中开启。

会话切换后会重建客户端 Session 与实时流。插件提供默认关闭的会话预取（对应 [#291](https://github.com/saya-ch/dsh-mobile/issues/291)）：切换稳定后，仅对刚离开的会话发起一次有界、只读的 `session/projections` 预热，让切回命中 DSH session-query 的已准备缓存，避免重新解析整个会话日志。该行为受每会话冷却与超时约束，失败静默，且绝不打扰正常请求或实时流；在「设置 → 通用」中的「预取刚离开的会话」开关显式开启后才生效（默认关闭，选择会持久化）。

## 安全

- 局域网监听只用于可信家庭、办公网络或可信热点；不要自行做端口转发。
- 远程地址可从公网到达，但未配对请求无法进入 DSH；不使用时应关闭远程开关。
- cpolar 仅在用户确认后下载固定官方版本并校验大小和 SHA-256；不会安装系统服务、写入 PATH 或设置开机启动，插件清理会删除其托管文件。
- cloudflared 同样仅在用户确认后从官方 GitHub Release 下载固定版本并校验精确大小和 SHA-256，且启动时关闭自动更新，以保证运行的始终是已校验的那份二进制；快速隧道不需要账号、Token 或 DNS 记录；命名隧道令牌只存插件私有目录、只经环境变量传给 cloudflared，清理时删除插件托管的全部文件。
- 托管 Caddy 从 DSH Mobile 审核发布的固定组件下载，安装前需确认，下载后校验大小、SHA-256、核心与 DNS 模块版本。DNS 凭据和证书保存在私有目录，不安装系统服务、不修改 PATH 或系统证书信任；移除组件不会删除其他通道和设备配对。
- 自建 FRP 仅在用户确认后从官方 Release 下载固定版本 `frpc`，校验来源、精确大小、SHA-256、压缩包路径和可执行文件版本；共享 Token 不会出现在状态、诊断或接入清单响应中。复制服务器模板，或重新输入 Token 后显式复制含 Token 的接入配置时，它会进入系统剪贴板，请粘贴后及时清除。本机清理只删除插件管理的文件；托管部署的 VPS 需用面板卸载脚本或一键清理单独清除，接入既有 frps 则不会改动或清理你的 VPS。自动部署与一键清理前都需核对 SSH 主机指纹。
- 配对设备拥有控制电脑端 DeepSeek Harness 的能力，应视为完全可信设备；丢失手机后应在电脑端撤销设备。
- 移动网关以 DSH 本机操作者身份代理请求，支持普通插件路由的 `GET`、`HEAD`、`POST`、`PUT`、`PATCH`、`DELETE`；写请求仍校验配对 Session、精确 Origin 与 CSRF。第三方插件不能把上游回环 Host 当成请求来自电脑物理本机的证明。
- 移动网关开启时才监听局域网；关闭后 DeepSeek Harness 仍正常在电脑本机运行。
- 本插件使用 Sentry 收集匿名崩溃与错误信息。上报的是错误堆栈及少量诊断字段（版本、平台、错误类型），发送到 Sentry 的境外服务器。因为没有用户标识，Sentry 上每条 issue 的「受影响用户数」恒为 0——那是「未测量」而不是「无人受影响」，判断优先级请看事件条数与版本。插件不主动采集会话内容、凭据或配对令牌；但错误消息本身除了按上述规则缩减路径与 URL 外不改写，若上游错误信息里含有会话标识或局域网地址，它会随该消息一起上报。
  - 插件端：不使用 Sentry 客户端库，直接组装事件并用 `fetch` 发送，因此上报的字段只有 `src/sentry.ts` 里写的那几个——不采集请求、面包屑、span、设备上下文或任何自动埋点，也不采集性能数据。机器名不上报，不采集局部变量；堆栈里本插件自己的文件只保留包内相对路径（如 `lib/index.mjs`，用来把崩溃对应到发布的源码），其余位置按既有的路径规则缩减（规则只覆盖 home、盘符与 UNC 等会带出账户名的根，其他路径原样保留）。每条上报还带一个 `origin` 标记：故障落在本插件（`plugin`，含装在插件目录内的依赖）、插件目录之外的代码（`host`），还是无法归属（`unknown`，例如只有 Node 内部帧、或栈里没有任何一帧指明模块位置；例外是没有堆栈的本插件 logger 记录，记为 `plugin`）。
  - Android 与 Windows 客户端（当前 App 为 0.8.16、客户端为 0.1.8-alpha）关闭了截屏、视图层级、交互记录、请求体与性能采样，发送前清除身份标识（含持久安装 ID）、设备信息、主机名与本机路径（系统库等不含账户信息的路径原样保留，完整规则见 SECURITY.md）。
  - 没有任何客户端上报 `user.ip_address` 字段、用户身份或设备、地理位置数据。局域网地址仍可能作为 URL 的 host 出现在保留下来的端点里——这与上一条说的「错误消息按原样记录」是同一回事。Sentry 服务端会从承载上报的请求地址推导粗略位置——国家，有时到城市——即使项目设置为不存储 IP 地址也会发生；它以 `user.geo` 显示在 issue 页面，不是本仓库任何客户端发送的字段。去掉它只需要一样东西：在 Sentry 项目里配置 Advanced Data Scrubbing 规则（`[Remove] [Anything] from [$user.geo.**]`）。Project Settings → Security & Privacy 里的 “Prevent Storing of IP Addresses” 管的是 `ip_address` 字段本身是否被存储，它并不移除由该地址推导出的地理信息，所以两项互不替代、也不互相需要。该规则无法从本仓库强制，只能在该项目本身维护。
  - 测试运行从不上报。可用 `DSH_MOBILE_SENTRY_DSN=`（空值，设在 DSH 宿主进程环境里）关闭插件端上报；Android 端可用 `CrashReporting.setEnabled(context, false)`（设置页暂无入口），Windows 端可在 `data/settings.json` 中设置 `"CrashReportingEnabled": false`，也可用环境变量 `DSH_MOBILE_SENTRY_DISABLE=1` 临时关闭。客户端侧的开关在下次启动生效。

完整说明见 [SECURITY.md](SECURITY.md)。

## 故障排查

- **Firefox Android 上的软键盘弹出后仍遮住输入框**：更新插件后正常退出并重启 DSH，再用手机浏览器重新打开移动页面。键盘弹出时可能短暂遮挡输入框，完全弹出后应可继续输入。
- **配对第二台电脑后，第一台被覆盖**：见 [#213](https://github.com/saya-ch/dsh-mobile/issues/213)；请升级至插件 0.6.8 或更新版本并正常重启 DSH，再分别扫描受影响电脑当前的二维码。已经被覆盖的 App 本地凭据不能自动找回；仍可连接的旧条目无需重配。若同一地址出现新旧两条记录，确认新条目正常后，只删除 App 中多余的本地条目，不要重置远程访问。升级前请阅读[设备状态备份与降级注意事项](SECURITY.md#installation-identity-and-device-state-upgrades)。
- **配对成功后仍反复提示重新配对或续期 `401`**：同一域名上的其他服务或旧 Cookie 可能干扰认证。更新至最新插件及 App，再从当前移动访问入口重试；浏览器重新扫描当前二维码可更新本插件的认证 Cookie，无需清除所有网站数据。若仍失败，查看失败请求与脱敏日志，其他认证或代理错误也可能返回 `401`。
- **内测声明无法确认或设置无法保存**：先在电脑端直接打开 DSH 的本机地址，查看终端日志或浏览器 Network 中失败的设置请求。连接诊断不检查设置写入；保留现有配置及 `settings.yaml.imported`，按具体错误排查。相同界面提示可能有不同原因，见 [DSH #860](https://github.com/deepseek-ai/deepseek-harness/discussions/860)。
- **设置请求返回 HTTP `403`**：先检查 DSH 的 Host/Origin 信任校验及代理响应。检查 iframe、代理和浏览器扩展是否改变请求来源，使用本机直接访问验证；保持信任检查启用。
- **错误包含 `profile reload requires the root Include entry`**：该错误发生在 DSH 重载 profile 时。[Issue #132](https://github.com/saya-ch/dsh-mobile/issues/132) 报告过加载两份 `dsh-app-boot` 导致此错误，但单凭提示不能确认原因。核对实际运行的 DSH 命令与当前 profile 的版本和安装路径，保留配置并按 [DSH 官方文档](https://deepseek-harness.github.io/deepseek-harness/)修复依赖；仍失败时将版本、模块路径及脱敏后的完整错误提交上游。
- **设置错误包含 `EACCES`、`EPERM` 或锁文件操作失败**：检查报错文件的权限及启动环境注入的文件操作工具。锁清理失败也可能发生在写入之后，先核对实际保存结果。
- **手机出现另一插件的“输入配对码”页面**：`dsh-remote-web-ui` 与 DSH Mobile 各有独立的远程通道和配对码，不能交叉使用。若电脑端连接诊断提示“第三方远程插件”，先关闭该插件的远程访问并刷新，再扫描 DSH Mobile 当前二维码。仅安装该插件而未启用它的远程接管，不会触发这条诊断。
- **Windows 初始化停在权限处理或失败**：日志中的 `sid-query` 表示查询当前账户 SID，`acl-apply` 表示应用私有文件权限，错误同时记录该阶段的完整等待耗时。不要关闭权限检查或把敏感文件改为所有人可读；提供脱敏后的阶段、耗时、错误码和 DSH 版本以继续定位。分阶段诊断不代表 [#128](https://github.com/saya-ch/dsh-mobile/issues/128) 的启动争抢问题已经解决。
- **远程诊断显示“电脑经代理可访问”**：诊断先直连，失败后才尝试 DSH 进程环境变量中的 HTTP 代理；`NO_PROXY` 可排除目标。此结果只说明电脑经代理完成 HTTPS 探测，不代表手机或实际隧道可用。请用手机流量实际连接；若直连和代理都失败，报告仍为不可达，不会把离线误报为就绪。
- **切换网络后局域网访问不可用**：如果日志提示 `saved LAN interface "XXX" is not connected`，表示保存的网卡当前未连接。DSH 会继续运行，移动访问暂时休眠，原网卡恢复后会自动重试；若已改用新网卡，请重新完成局域网配置或重跑 `setup`。暂时不用移动访问时，可以在 `cordis.patch.yml` 中禁用 `mobile-access`。

## 兼容性

自插件 **0.6.2** 起，Android App 与插件改为独立发布，两者版本号无需一致，插件升级不代表 App 需要同步升级；App 图标可在设置中更换，不影响版本与配对。

插件保留 DSH 宿主依赖声明，但不会仅凭 DSH 版本号拦截安装或启动。升级 DSH 后若遇到移动端异常，请先更新插件并核对下方验证范围；版本号可安装不等于所有功能自动兼容。历史更新见 [CHANGELOG.md](CHANGELOG.md)。

### 系统支持矩阵

此表说明**运行插件的电脑系统**，不是手机系统；iPhone/iPad 使用[浏览器／主屏幕入口](<#iphone-与-ipad主屏幕-web-apppwa>)。

| 通道 | Windows x64 | Linux x64 | Linux arm64 | macOS |
| --- | --- | --- | --- | --- |
| 局域网 | 支持（自动配防火墙） | 支持（防火墙自理） | 支持 | 支持 |
| Tailscale Funnel | 支持（随平台安装） | 支持（随平台安装） | 支持（随平台安装） | 支持 x64/arm64（随平台安装） |
| cpolar | 支持（按需下载） | 支持（按需下载） | 支持（按需下载） | 支持 x64/arm64（按需下载） |
| cloudflared 快速/命名隧道 | 支持（按需下载） | 支持（按需下载） | 支持（按需下载） | 支持 x64/arm64（按需下载） |
| 自建 FRP | 支持（按需下载） | 支持（按需下载） | 支持（按需下载） | 支持（按需下载） |
| 自有反向代理 | 支持（纯配置） | 支持（纯配置） | 支持（纯配置） | 支持（纯配置） |
| 托管 Caddy | 支持（按需下载） | 支持（按需下载） | 不支持 | 不支持 |
| iroh | 支持（按需下载） | 支持（按需下载） | 不支持 | 支持 x64/arm64（按需下载） |

macOS 上局域网、Tailscale Funnel、cpolar、cloudflared、自建 FRP、自有反向代理与 iroh 都可用。诊断页的防火墙检查目前仅覆盖 Windows，其他系统显示“不适用”。

这张表说的是**电脑端**。手机/平板用 Android App 或手机浏览器访问；Windows 电脑本身也可以用[便携客户端](https://github.com/saya-ch/dsh-mobile/blob/main/apps/windows/README.md)，它连接的是同一套网关与配对链接，不改变上表的通道支持。

下表列出部分历史验证记录。近期版本的检查结果见 [CI](https://github.com/saya-ch/dsh-mobile/actions/workflows/ci.yml)。

| DSH Mobile 插件 | 已验证的 DeepSeek Harness 版本与范围 |
| --- | --- |
| `0.9.3` | 插件界面与诊断文案扩展到八种语言（在原有中、英、意之外新增日、韩、西、法、德），Web Push 通知与诊断面板的数字和日期格式跟随所选语言；发布门禁补齐占位符与复数校验，并按目录枚举全部 Android 语言。Android App 为 0.8.4 |
| `0.9.2` | 侧边栏「移动访问」图标墨迹与同排入口等宽；窄屏阈值对齐 DSH 的 768px 抽屉断点；随包 skill 与各篇文档按源码逐条核对并修正；国内 AtomGit 镜像同步发布页与安装包。Android App 为 0.8.5 |
| `0.9.1` | 侧边栏跟随移动端字号设置（此前只影响输入框）；新增可选组件「移动访问 skill」，向 agent 提供各通道的配置接口与排障知识；随插件提供的组件在插件列表显示可读名称。 |
| `0.9.0` | macOS 补齐 cpolar、iroh 与 Tailscale Funnel（均为双架构）；Funnel 组件改为按平台安装，插件解包体积 74.6 MB → 9.2 MB；iroh 组件升级到 0.1.0-alpha.2。Android App 为 0.8.3 |
| `0.8.16` | 宽屏下会话列恢复全宽，左右侧栏均可拖拽调宽，侧栏打开不再顿挫（#465）；opaque-path WebView 上文件预览恢复（#415）。Android App 为 0.8.3 |
| `0.8.15` | 火狐 Android 端键盘遮挡输入框已修复（#457）；预览文件名支持复制路径 / 分享文件（#459）；DSH 0.2.3-alpha.2 兼容恢复（#462）。Android App 为 0.8.3 |
| `0.8.14` | Android WebView 低于 Chromium 120 时助手正文整块消失的问题已修复（#450）；侧边栏 footer 入口改用与相邻插件共用的容量契约（#440）；断线时首次续期返回 `transient` 会自动再试一次（#338）。Android App 为 0.8.2 |
| `0.8.13` | **回环隧道接入**可给隧道指定独立端口，不必迁就网关自身的监听端口（#444）；DSH 重连后移动定制会自动恢复，不再需要手动重试（#338）。Android App 为 0.8.2 |
| `0.8.12` | 新增可选的**回环隧道接入**，让自己运行的本地隧道（如 frp stcp）不必暴露公网端口即可访问网关（#444）；与第三方插件同用时，用户消息气泡不再被运行耗时规则挤成竖排（#441）。Android App 为 0.8.0 |
| `0.8.11` | 把 Funnel 取证书的等待预算按实际签发耗时放宽到 180 秒，并可用环境变量覆盖（#348）。Android App 为 0.8.0 |
| `0.8.10` | Tailscale Funnel 不再在证书未签发时谎报就绪；宽屏平板的会话列定宽居中、composer 与列同轴（#347）；文件预览读取链路有端到端证据。Android App 为 0.7.6 |
| `0.8.9` | 移动页点按预览路径条复制完整路径；网关对不受信任的来源网段返回 `source_network_untrusted`；抽屉不再裁剪上游固定定位面板（#413）；仓库加入尚未发布的便携 Windows 客户端源码。Android App 为 0.7.5 |
| `0.8.8` | 在 `0.2.2-rc.2` 上恢复 Web 推送（AgentRegistry ownership 变更），任务完成事件携带会话标题与有界摘要并在 App 报告可投递时让出页面通知，新增默认关闭的阅读模式，推送调度不再在容量满时唤醒定时器。Android App 为 0.7.4 |
| `0.8.7` | 在 `0.2.2-rc.1` 打包目标上加入默认关闭的会话预取、网关到期连接正常关闭与认证失败分类，并为 Android 0.7.4 准备后台提醒真实状态与通知就地打开；同时更新插件图标与 iroh 排障文档。Android App 为 0.7.4，新增设备端页面缓存与后台提醒真实状态 |
| `0.8.6` | 在 `0.2.2-rc.1` 打包目标上透传已配对第三方插件的 `x-dsh-*` 请求头、修正网页推送停用语义、向受信 Host 插件开放推送文案接口，并修复 Windows 防火墙校验、iroh 目录诊断与局域网诊断口径。Android App 为 0.7.3，新增可选后台提醒 |
| `0.8.5` | 插件维护与性能更新，继续使用 `0.2.2-rc.1` 的 DSH 打包验证目标；新增目录缓存、Desktop 更新目标修复、CGNAT 局域网识别、防火墙保护与 macOS 权限提示。Android App 仍为 0.7.2 |
| `0.8.4` | 插件维护更新，继续使用 `0.2.2-rc.1` 的 DSH 打包验证目标，并保留既有版本检查。使用 rc.1 的 npm CLI 时，按上游要求使用 Node.js 24.9 或更新版本 |
| `0.8.3` | 当时适配 DSH 0.2.2-rc.1，修复横屏、插件页和网页推送设置布局，支持共享 FRP 用户名，并改进 iroh 配对 |
| `0.8.2` | 当时的 DSH 0.2.2 预览目标是 `0.2.2-alpha.3`。`0.2.2-alpha.2` 全新安装可能因上游依赖组合不一致而无法保存设置；[独立复现](https://github.com/deepseek-ai/deepseek-harness/discussions/11994#discussioncomment-19373554)。仍在使用 alpha.2 的用户建议升级到 rc.1 |
| `0.8.1` | 新增 `0.2.1-rc.5`、`0.2.2-alpha.2` 的打包启动与设置、目录选择、附件、侧栏、压缩 Workspace 连接检查；完整版本矩阵见 [CI](https://github.com/saya-ch/dsh-mobile/actions/workflows/ci.yml) |
| `0.8.0` | 网页推送的公共接口、设置、加密载荷与点击归属检查固定在 `0.2.1-rc.2 / rc.3`；通用启动与布局矩阵见 [CI](https://github.com/saya-ch/dsh-mobile/actions/workflows/ci.yml)。iOS 真机结果采信贡献者实测；浏览器检查不代表所有手机、第三方插件或公网线路已验收 |

<details>
<summary>较早版本的验证记录</summary>

| DSH Mobile 插件 | 已验证的 DeepSeek Harness 版本与范围 |
| --- | --- |
| `0.7.1` | `0.2.1-rc.3` 的隔离打包安装、手机侧栏与断点命中回归；另验证访问面板、配对有效期和组件清理 |
| `0.6.11` | `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`、`0.2.0-rc.2`、`0.2.1-alpha.2`、`0.2.1-alpha.3` 的隔离打包浏览器 CI；`0.2.0-rc.2` 与 `0.2.1-alpha.3` 另通过真实历史分页、滚动位置保持和手动加载检查。浏览器检查不代表所有手机内核、第三方插件或公网线路已验收 |
| `0.6.12` | `0.2.1-rc.2` 的打包安装、移动启动、缺失 API 模拟、工作区实时读取、保留页面的断线恢复及移动设置；`0.2.0-rc.2` 搭配实际社区认证插件 `dsh-web-startup-auth@0.1.12` 的认证与资源回归。未将 Chromium 92 真机、任意认证插件或公网线路写成已验收 |
| `0.6.13` | `0.2.0-rc.2`、`0.2.1-rc.2` 的打包图文 HTTP 400 恢复、Host 拒绝护栏与错误提示回归；网关 408/431 分类、三类受限诊断及四种 Gateway 工厂接线通过本地测试。DSH 源码、iroh P2P 和 Android 原生代码不在本版范围 |
| `0.6.14` | 8 个 DSH 版本（`0.1.7-alpha.2`–`0.2.1-rc.2`）的发布 CI 打包浏览器作业全绿；本版未记录额外的逐版本人工验收范围 |
| `0.6.15` | `0.2.1-rc.2` 的 Firefox 158 隐私模式真实管理面板配对、HTTPS 移动页面与工作区读取基线，以及静音 Blob 播放；发布 CI 8 版本全绿 |
| `0.6.16` | `0.2.1-rc.2` 的相册选择、纯文本草稿经公开 DSH 输入接口传输、真实 mux 恢复与跨客户端待答问题；CI 另覆盖 `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`、`0.2.0-rc.2`、`0.2.1-alpha.2`、`0.2.1-alpha.3` |
| `0.6.17` | `0.2.0-rc.2`、`0.2.1-rc.2` 的 15 项真实打包 Chromium 目录选择检查、旧 WebView 缺失 API 模拟与工作区 mux 读取；发布后装入官方 Desktop `0.2.1-rc.2` 并核对包内文件一致 |
| `0.6.18` | `0.2.1-rc.2` 上的 18 项真实打包 Chromium 目录选择检查，含紧凑布局、目录创建和取消；本机官方 Desktop `0.2.1-rc.3` 已装入候选并启用局域网与 Cloudflare 网关 |
| `0.7.0` | 8 个 DSH 版本（`0.1.7-alpha.2`–`0.2.1-rc.2`）的打包浏览器 CI；Windows/Linux Gateway 与 iroh Host、Android 双 ABI 和兼容版包检查。设备与网络范围见 [iroh 说明](docs/IROH.md) |
| `0.6.8` | `0.2.1-alpha.3` 的打包移动页面、旧 WebView API 模拟、WebSocket 工作区读取、移动设置、模块管理、侧栏及输入栏回归；身份修复另有真实 HTTP/TLS 与旧凭据升级测试。本机官方 Desktop `0.2.0-rc.2` 已加载该版本插件，原配对保留；不代表手机 5G 或全部第三方插件组合已验收 |
| `0.6.6` | `0.2.0-rc.2`、`0.2.1-alpha.2` 的打包附件接收与图片预览回归，覆盖多图、取消、迟到结果和旧请求；Android 系统选择器改进独立发布，不包含在 npm 更新中 |
| `0.6.5` | `0.2.0-rc.2`、`0.2.1-alpha.2` 的打包模块管理与移动设置回归；另验证 Windows cpolar 解包及正式 `maid-atelier` 0.1.7 下有内容轨迹的布局修复。不代表全部第三方皮肤或报告者设备已验收 |
| `0.6.4` | `0.2.0-rc.2`（打包安装、隔离配对、移动页面与 WebSocket 工作区读取）；另验证 72 组真实公共插槽输入栏布局、Windows Desktop 目录选择器组合及跨平台回归。社区 Desktop 2.0.17 的原报告远程超时仍未宣称验收 |
| `0.6.3` | `0.2.0-rc.2`、`0.2.1-alpha.2`（打包安装、隔离配对、移动页面与 WebSocket 工作区读取）；另验证输入栏、设置与扩展 Worker 的超时、流式传输和显式恢复 |
| `0.6.2` | `0.2.0-rc.2` 的打包旧 WebView 启动、触屏滚动与缺失 API／视口负对照通过；发布 CI 通过。未将 #187 报告者的实际旧设备写成已验收 |
| `0.6.0` | `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`、`0.2.0-rc.2`（打包安装、配对、移动页面启动与 WebSocket 工作区读取）；另验证移动输入栏、模块设置及官方 Desktop 正常重启后的组件加载 |
| `0.5.5` | `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`、`0.2.0-rc.2`（npm 打包安装、隔离配对、移动页面启动及 WebSocket 工作区读取） |
| `0.5.4` | `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`、`0.2.0-rc.2`（npm 打包安装、隔离配对、移动页面启动及 WebSocket 工作区读取） |
| `0.5.3` | `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`、`0.2.0-rc.2`（源码契约、npm 打包安装、隔离配对、移动页面启动及 WebSocket 工作区读取） |
| `0.5.2` | `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`（延续既有验证）；`0.2.0-rc.2`（源码契约、隔离配对、移动页面启动和 WebSocket 工作区读取） |
| `0.5.1` | `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`；官方 Desktop `0.1.7-rc.2`（桌面管理入口） |
| `0.5.0` | `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`；官方 Desktop `0.1.7-rc.2`（桌面管理入口） |
| `0.4.7` | `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`（源码契约、隔离配对及 WebSocket 工作区读取） |
| `0.4.6` | `0.1.7-alpha.2`、`0.1.7-rc.1`（源码契约、隔离配对及 WebSocket 工作区读取） |
| `0.4.5` | `0.1.7-alpha.2`（源码契约检查、本机局域网及远程网关联调） |
| `0.4.4` | `0.1.6-alpha.2`（本机源码与 renderer-v2 契约检查） |
| `0.4.3` | `0.1.6-alpha.2`（本机源码与 renderer-v2 契约检查） |
| `0.4.2` | `0.1.6-alpha.1`（本机源码与 renderer-v2 契约检查） |
| `0.4.1` | `0.1.6-alpha.1`（本机源码与 renderer-v2 契约检查） |
| `0.3.15`、`0.3.16`、`0.4.0` | `0.1.5-rc.2`（契约检查）；`0.1.5-rc.1`（@idoall 局域网实测） |
| `0.3.14`                                | `0.1.3-alpha.2`                                              |
| `0.3.9`-`0.3.12`                        | `0.1.3-alpha.1`                                              |
| `0.3.6`-`0.3.8`                         | `0.1.2-rc.1`                                                 |
| `0.3.4`、`0.3.5`                        | `0.1.2-alpha.2`                                              |
| `0.3.0`-`0.3.3`                         | `0.1.2-alpha.1`                                              |
| `0.1.4`、`0.2.x`                        | `0.1.1-rc.2`                                                 |

</details>

现有 App（0.3.3 及更新）无需重新配对；cpolar 用户应使用 0.3.15 或更新 App，较早版本可能在免费线路的慢速首次加载完成前超时；更早的 App 还使用不同的状态栏策略。App 0.4.0 才支持多设备列表、启动行为设置和电脑端撤销状态同步；旧版 App 仍可连接已保存的单台设备。App 0.1.3 及更早版本需卸载重装并重新配对。

Android App 的版本及原生更新见 [App 使用说明](apps/mobile/README.zh-CN.md)。包名、签名及配对／续期协议保持兼容，已有配对无需重建。插件和 App 的版本号不要求相同；连接按协议及最低版本要求检查，具体原生功能另有要求时会说明所需 App 版本。

GitHub Release 的正式 APK 使用固定签名，可从同一签名的旧正式版原位升级并保留配对。自行构建的 Debug APK 若使用不同签名，不能直接覆盖安装正式版；切换前请准备重新配对。

## 卸载

以下是 Web profile 的两种卸载方式，按需选择其一；官方 DSH Desktop 请在应用的 **插件** 页面卸载。仅卸载插件不会删除 `$DSH_HOME/mobile-access/` 中的证书、配对记录或自定义文件。

仅卸载插件、保留本机数据：

```powershell
dsh plugin --profile web remove dsh-mobile
```

若要连同本机数据一起清理，请先备份需要保留的扩展与自定义文件，**先运行 `purge --yes`，再卸载插件**；不要先执行上面的单独卸载命令。`purge` 会删除整个 `$DSH_HOME/mobile-access/` 目录及插件创建的 Windows 防火墙规则，但不会清理 VPS 上的文件。

```powershell
dsh plugin --profile web exec dsh-mobile purge --yes
dsh plugin --profile web remove dsh-mobile
```

源码模式把上述 `dsh` 换成 `pnpm dsh`。

## 贡献者

感谢提交 PR、复现问题和提出建议的社区成员。[贡献者名单](CONTRIBUTORS.md)按已合并 PR、后来吸收的 PR 工作和 issue 反馈分别致谢；GitHub 右侧的 Contributors 区域由进入默认分支的提交自动生成，不能手动加入仅反馈问题的成员。

[![Contributors](https://contrib.rocks/image?repo=saya-ch/dsh-mobile)](https://github.com/saya-ch/dsh-mobile/graphs/contributors)

## 开发

```powershell
npm ci
npm run verify
```

文档快速检查使用 `npm run check:docs`。按改动选择的浏览器测试、隔离 DSH 打包验收、截图和正式发布流程见 [CONTRIBUTING.md](https://github.com/saya-ch/dsh-mobile/blob/main/CONTRIBUTING.md)；合并权限、版本号、范围判定与三条发布轨道的决策归属见 [GOVERNANCE.md](https://github.com/saya-ch/dsh-mobile/blob/main/GOVERNANCE.md)；Android 构建见 [App 手册](apps/mobile/README.zh-CN.md#构建)。不要用真实用户配置或正式 App 数据替代测试资料。

## 赞助与支持

<table>
  <tr>
    <td width="640">
      <a href="https://mozhenzhen.com/go/dsh-mobile">
        <img src="assets/sponsors/mozhenzhen-banner-zh.jpg" alt="模真真" width="100%">
      </a>
    </td>
    <td align="center" width="200">
      <a href="https://mozhenzhen.com/go/dsh-mobile"><b>模真真</b></a>
      <br>
      <sub>买 AI 别花冤枉钱！比价、验真、查降智，免费查 mozhenzhen.com</sub>
    </td>
  </tr>
</table>

- **打赏支持**：如果这个项目对你有帮助，欢迎通过 [爱发电](https://afdian.com/a/saya-ch) 或 [Buy Me a Tokens](https://buymeatokens.com/saya-ch) 支持维护。
- **商务合作与赞助位**：欢迎云服务、AI API 及开发工具赞助展示，联系邮箱：`2065586050@qq.com`。
- **定制开发与私有部署**：承接个人/团队私有化部署、AI Agent 工作流及多端集成定制，欢迎来信沟通。
- **推荐模型 API**：需要稳定调用 DeepSeek 等大模型 API，可以通过 [硅基流动（注册送体验额度）](https://cloud.siliconflow.cn/i/qHBsrZ2i) 开通使用。
- **国内 AtomGit 镜像托管**：[saya-ch/dsh-mobile](https://atomgit.com/saya-ch/dsh-mobile)。代码、标签与发布页（含 APK 等安装包）由 GitHub 主仓自动同步，下载入口见其 Releases。

[![Tencent EdgeOne](https://img.shields.io/badge/CDN%20%26%20Security-Tencent%20EdgeOne-0052D9?style=flat-square)](https://edgeone.ai/?from=github "Tencent EdgeOne - Free CDN & Security for Open Source") [![Sentry](https://img.shields.io/badge/Error%20Monitoring-Sentry-362D59?style=flat-square&logo=sentry&logoColor=white)](https://sentry.io "Error monitoring sponsored by Sentry") [![CodeRabbit](https://img.shields.io/badge/Code%20Review-CodeRabbit-FF6B35?style=flat-square)](https://coderabbit.ai "Code review provided by CodeRabbit") [![华纳云](https://img.shields.io/badge/Cloud%20Server-HNCloud-1E6FD9?style=flat-square)](https://www.hncloud.com "香港 CN2 服务器由华纳云赞助")

本项目 CDN 加速及安全防护由 [Tencent EdgeOne](https://edgeone.ai/?from=github) 赞助；错误监控由 [Sentry](https://sentry.io) 赞助，代码审查由 [CodeRabbit](https://coderabbit.ai) 提供；远程网关测试服务器（香港 2核4G CN2）由 [华纳云](https://www.hncloud.com) 赞助。

Apache-2.0，详见 [LICENSE](LICENSE)。
