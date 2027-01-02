# DSH Mobile Windows 客户端

[English](README.en.md) · [返回项目首页](../../README.md) · [架构与安全模型](ARCHITECTURE.md)

在 Windows 电脑上使用 DSH Mobile 的 Windows 客户端。它通过电脑端 DSH Mobile 插件提供的认证 HTTPS 页面连接，本体是一个带配对与证书校验的 WebView2 外壳——不打包另一套前端，也不修改页面 DOM。

- 显示名称与 Android 版一致：**DeepSeek Harness**
- 与手机共用同一套启动图标（4 种吉祥物姿态 + 6 种鲸鱼配色，可在设置里切换）
- 组件职责、三通道数据流与信任模型见 [ARCHITECTURE.md](ARCHITECTURE.md)

## 下载

**[下载安装包](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.12/dsh-mobile-windows-v0.1.12-win-x64-setup.exe)** · [SHA-256 校验文件](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.12/dsh-mobile-windows-v0.1.12-win-x64-setup.exe.sha256) · [所有版本](https://github.com/saya-ch/dsh-mobile/releases)

双击运行，按向导**选择安装位置**（默认 `%LocalAppData%\Programs\DshMobile`，不需要管理员权限），完成后从开始菜单启动，也可以勾选创建桌面快捷方式。

- 从「设置 > 应用」卸载。
- **卸载默认保留程序目录下的 `data\`**：已配对电脑、设置和日志都不会丢；只有卸载向导里明确选择删除才会清除。
- 安装包是**自包含**的，不需要另外安装 .NET。

`data\` 里的 `devices.json` 用当前 Windows 账户加密保存设备令牌，换机或换用户需要重新配对。

<details>
<summary>需要便携版（不写注册表、整个文件夹可拷走）</summary>

[下载便携 zip](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.12/dsh-mobile-windows-v0.1.12-win-x64.zip) · [校验文件](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.12/dsh-mobile-windows-v0.1.12-win-x64.zip.sha256)

解压到任意可写目录，运行 `DshMobile.Win.exe`。不安装任何东西，也不写注册表；整个文件夹可以拷走，`data\` 就在程序旁边。

与安装包内容完全相同，只是少了开始菜单快捷方式和卸载项。

</details>

下载后可以用 `Get-FileHash <文件> -Algorithm SHA256` 与校验文件比对。

> **独立发布**：当前版本 `0.1.12`，在独立的 `windows-v*` 通道发布，不随插件发布，也不在 npm 包里。遇到问题反馈时请附 `data\client.log`。

## 系统要求

| 项 | 要求 |
| --- | --- |
| 系统 | Windows 10 1809+ / Windows 11 |
| 架构 | **x64**（不支持 ARM64；也不能在 Linux/macOS 上运行或编译） |
| 运行时 | 不需要安装 .NET（自包含发布） |
| WebView2 | Evergreen Runtime。Windows 11 自带；Windows 10 需装一次，见 https://developer.microsoft.com/microsoft-edge/webview2 |
| 首次 iroh 连接 | 需联网下载并校验官方组件（约 15.3 MiB / 16,056,320 字节；若本地插件已安装同版本组件则优先复用） |

## 功能

### 连接

- **三种通道**：`局域网`、`远程`（都粘贴 `https://…/mobile-access/pair#…` 配对链接）、`iroh`（粘贴 iroh 配对内容，由官方组件建立加密隧道）。配对描述符里的可选 `relay` 列表与 `relayPolicy`（`custom-only` / `relay-only`）会存入设备记录并经 `--relay-url` / `--relay-policy` 传给 `phone-sim` sidecar；自定义/官方中继参数需要 sidecar **0.1.0-alpha.3 及以上**，严格中继策略与 `network-change` 需要固定组件 **0.1.0-alpha.5 及以上**，版本过旧时会明确提示需要更新组件（默认 n0 不受影响）。此外，当前 Windows 端通过 `phone-sim` 运行 sidecar，尚不支持 `PeerPath` 路径显示与中继故障探测。
- **局域网发现**：扫描局域网或手动输入地址查找电脑，找到后再粘贴该电脑的配对链接；链接地址与发现结果不一致会提醒确认。
- **免扫码重连**：配对一次后，以后直接点「连接」即可。
- **地址跟随**：远程地址变化或凭据过期时，可粘贴同一台电脑的当前链接更新地址并保留名称。已固定证书的电脑只接受同样要求固定证书的链接，不会被降级。
- **启动行为**：可选择每次打开客户端时显示设备列表，或直接连接上次使用的电脑。

### 设备列表

- **状态可见**：每台电脑显示可达状态（可达 / 检测中 / 暂不可达 / 当前连接 / 配对已过期 / 电脑端已移除 / 地址可能已变化 / 连接后可检测），后台定期检测，连接期间暂停；「连接后可检测」指 iroh——iroh 电脑要连上后才有隧道可探测。检测用设备凭据直接询问电脑，所以经 cpolar、cloudflared、FRP 等隧道连接的电脑也能正确显示为可达；电脑端拒绝了本机凭据时显示为「电脑端已移除」而不是「暂不可达」。
- **最近连接**：显示上次使用时间（「19 分钟前」「2 天前」）。
- **重命名与排序**：可重命名、上移、移到最前，顺序重启后保持。
- **删除可撤销**：删除后 5 秒内可撤销（只删本机记录，不影响电脑端授权）。

### 提醒与外观

- **任务完成提醒**：连接期间任务完成会弹出桌面通知；可在设置里关闭。电脑端撤销设备会提示并停止提醒。
- **应用图标**：4 种吉祥物姿态 + 6 种鲸鱼配色，与手机 App 相同。低于 32px 的尺寸使用简化鲸鱼标，托盘里也看得清。
- **深浅色**：跟随 Windows，也可在设置里固定浅色或深色。
- **界面语言**：默认跟随 Windows 的显示语言，也可在设置里选定意大利语、英语、简体中文、日语、韩语、西班牙语、法语或德语；切换后窗口重新打开，位置和大小不变。
- **页面缩放、字号、阅读模式**等仍然在 DSH 页面自己的设置里，与手机一致。

### 更新

- **应用内更新**：启动后会静默检查 `windows-v*` 新版本，设置页底部也可手动检查。手动检查优先。只有同时提供安装包和 `.sha256` 校验文件时，按钮才会变成「更新到 x.y.z」。点击后下载安装包（显示进度、可取消），校验通过后启动安装程序并退出。校验失败或中断时会清理下载文件。安装程序固定装到当前目录，`data\` 里的配对、设置与日志都会保留。若缺少安装包或校验文件，可打开该版本的发布页手动下载。

### 安全

- **证书固定**：配对时自动固定这台电脑的证书，对不上就拒绝连接，不会让你往系统里装证书。连接前会用原生 TLS 亲手验证一次，不只是依赖浏览器的判定。
- **凭据加密**：设备令牌用 Windows 账户加密保存在本目录，换台电脑或换个用户就要重新配对。
- **下载与权限**：与网关同源的下载（含同源 `blob:https://` 链接，保留 WebView2 建议文件名）经保存对话框落盘，非网关地址与跨源/多段 `blob:` 阻止；页面可用麦克风（走电脑端语音），摄像头与其他权限一律拒绝。
- **页面零注入**：顶栏是窗口级原生控件，不注入也不改动页面 DOM。
- **崩溃上报**：客户端会把错误堆栈匿名上报到 Sentry，只包含堆栈和少量诊断字段（版本、平台、错误类型）。发送前移除请求体、Cookie、请求头、机器名、账户标识、设备信息与堆栈里的本机路径；不采集屏幕内容，也不记录你的操作。可在本目录 `data/settings.json` 中设置 `"CrashReportingEnabled": false` 关闭，或用环境变量 `DSH_MOBILE_SENTRY_DISABLE=1` 临时关闭，改动在下次启动生效。第三方组件及其许可证列于 `THIRD_PARTY_NOTICES.md`（发布包内与本 README 同级，仓库内位于根目录）。

## 使用

1. 便携版解压后运行 `DshMobile.Win.exe`；安装包从开始菜单或安装目录运行 `DshMobile.Win.exe`；
2. 在电脑端 DSH 的「移动访问」面板里生成配对，把配对链接粘贴到客户端，点「配对并连接」；
3. 之后每次打开点「连接」即可。

运行时数据默认在程序目录的 `data\` 内；若该目录不可写，会自动回退到 `%LOCALAPPDATA%\DshMobile\data` 并迁移旧数据，界面页脚显示实际使用的目录：

| 路径 | 内容 |
| --- | --- |
| `data\devices.json` | 已配对电脑（令牌经 Windows 账户加密） |
| `data\settings.json` | 图标、主题、界面语言（`Language`）、启动方式、通知开关与崩溃上报开关（`CrashReportingEnabled`） |
| `data\client.log` | 日志（超过 2 MB 自动轮转，保留上一份） |
| `data\components\iroh\` | 已校验的 iroh 组件缓存 |
| `data\webview2\` | WebView2 用户目录（缓存、Cookie） |

iroh 客户端身份由组件强制存放于 `%USERPROFILE%\.dsh-mobile-win\iroh`，换机需重新配对。复用本机插件已安装的 iroh 组件副本时，会按 `DSH_HOME`（未设置时回退到 `%USERPROFILE%\.dsh`）下的 `mobile-access\components\iroh\` 路径查找。

## 从源码构建

前置条件：.NET 8 SDK（x64）。仅支持在 Windows x64 上构建与运行。

```bash
cd apps/windows/DshMobile.Win

dotnet restore
dotnet build -c Release
dotnet test ../DshMobile.Win.Tests/DshMobile.Win.Tests.csproj -c Release

# 便携版（自包含 .NET，输出为独立目录，拷走即用）
dotnet publish -c Release -r win-x64 --self-contained true -o <目标目录>

# 安装包（需要 Inno Setup 6；版本自动从 DshMobile.Win.csproj 读取）
pwsh ../installer/build-installer.ps1 -PublishDir <目标目录>
```

无需 Rust / Android 工具链：iroh 传输复用官方发布的组件，组件本身不进仓库，首次使用时按固定地址下载并校验大小与 SHA-256，每次启动前重新校验。

安装包脚本在 `installer/DshMobile.Win.iss`。Inno Setup 6 可通过 `winget install --id JRSoftware.InnoSetup` 安装；`build-installer.ps1` 会自动查找 ISCC.exe，也可以用 `-IsccPath` 指定。

## 目录结构

```
apps/windows/
├── ARCHITECTURE.md / .en.md   # 架构与安全模型
├── README.md / .en.md         # 本文
├── installer/                 # Inno Setup 安装包脚本 + 简体中文语言文件
├── DshMobile.Win/             # 客户端源码（WPF + WebView2）
│   ├── *.cs / *.xaml
│   ├── icons/                 # 10 种可选图标（多尺寸 ICO + 品牌图）
│   ├── Resources/             # 八种语言的界面文本与资源访问代码
│   ├── sidecar/               # 固定版本 / 下载地址 / SHA-256 pin + 许可文本
│   └── DshMobile.Win.csproj
└── DshMobile.Win.Tests/       # 纯逻辑单测（xunit）
```

## 给维护者

**版本与发布**：版本号写在 `DshMobile.Win.csproj` 的 `<Version>` 里，与插件版本、iroh 组件 pin 相互独立。发版时打 `windows-v<版本>` 标签，`.github/workflows/windows-release.yml` 会校验标签与项目版本一致，构建、跑单测、打包便携 zip 并用 Inno Setup 编译安装包，两者各附 SHA-256 后上传到 GitHub Release（仅带 `-` 预发布后缀的标签标记为预发布，正式版标记为正式发布且不覆盖插件 `latest`）。

**iroh 组件 pin 有三处**，`scripts/check-windows-sidecar-pin.mjs` 会断言一致：`src/iroh-component.ts` 里的 `IROH_COMPONENT_RELEASES['win32-x64']` 是权威值，`SidecarProvisioner.cs` 硬编码同值，`sidecar/manifest.json` 只是镜像。升级 pin 时三处必须一起改。

**CI**：`.github/workflows/windows-client.yml` 在 `windows-latest` 上构建并跑纯逻辑单测，不产出发布包；发布包只由 `windows-release.yml` 在打标签时产出。

本目录是新增端，不修改插件与 Android 既有代码；仓库约定见根目录 `AGENTS.md`。
