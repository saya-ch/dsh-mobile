# 鸿蒙 HTTPS 客户端（未发布社区预览）

[English](README.md) · [架构说明](ARCHITECTURE.md)

这是一个**尚未发布的社区预览工程**（`0.1.0-alpha.1`），不是已上线的 DSH Mobile 正式 App，没有已发布的下载链接、没有 release tag、也没有独立发布轨道。它通过 ArkTS / ArkWeb 连接电脑上现有的 `dsh-mobile` 网关，不内置另一份 DSH 前端，不在手机上运行模型，也不替代电脑上的工具和工作区。

> 当前状态：**未在任何物理 HarmonyOS 硬件上完成验收**。最低要求为 **HarmonyOS 6.0.0（API 20）**。更早版本的 ArkWeb 回调无法同时为主资源和 WSS 提供证书链，因此本工程不声称在旧系统上安全支持私有 CA 配对；公共 CA 在旧系统上同样未经验证。

## 功能范围

- **四视图协调架构（`HOME` / `PAIR` / `SETTINGS` / `WEB`）**：`Index.ets` 作为薄协调器，支持启动自动连接、`HOME` 界面 15 秒状态轮询、设备重命名、5 秒撤销删除（期间立即删除本地凭据并尝试过期 Cookie），以及按 `deviceKey`（`mode:instanceId`）区分同 `instanceId` 的局域网与远程记录。
- **配对与局域网发现**：支持粘贴完整 `dsh1.` / `dsh2.` 配对链接、手动输入 Origin、零权限 `PasteButton` 粘贴、系统扫码、有界 UDP 广播 `DSH_MOBILE_DISCOVER_V1` 局域网发现，并附带 Tailscale / cpolar 提示。另有仅使用系统信任链的 HTTPS `/mobile-access/discovery` 探测辅助方法（`GatewayClient.probeDiscovery` / `LanDiscovery.probeOrigin`），不会放宽 `/mobile-access/ca.cer` 的引导模式限制。
- **私有 CA 固定与原生认证**：在发送凭据前校验私有 CA 是否匹配配对密钥中的实例指纹；复用现有原生配对、续期和探测接口；以 HUKS AES-256-GCM 加密设备令牌与 CA 记录。
- **精确 Origin 网页会话**：安装四个仅限主机的安全 Session/CSRF Cookie 别名后打开 DSH 移动网页；顶层导航限定在精确 HTTPS Origin；支持安全区沉浸、2vp 进度条、主题感知错误遮罩（重试与切换电脑）、`lastDocumentPath` 持久化、保留 `accessStep(-1)`/`backward()` 的返回键处理。
- **精确 Origin `WebMessagePort` 桥接**：通过单次使用 `initToken` 与精确 origin 握手通信，不使用 `javaScriptProxy` / `registerJavaScriptProxy`。仅开放 `clipboard.write`、`auth.renew` / `auth.renew.cancel`、`mobile.switch-computer`、`mobile.display-scale.{get,set}`、`files.save.{begin,append,finish,cancel}`、`device.revoked`、`keyboard.subscribe` / `keyboard.state`、`page.background`、`page.scroll`；刻意**不包含** `clipboard.read`、`camera.capture`、`files.pick`、`notification.*`、`share`、`files.share`。
- **应用内下载**：通过 ArkWeb `WebDownloadDelegate` 接管下载，先写入短路径暂存（`<= 255` 字节），再由 `DocumentViewPicker.save()` 保存到用户选定位置，并在结束后清理暂存文件。
- **多语言、深色主题与设置**：内置 8 种语言（`en`、`zh_CN`、`ja`、`ko`、`es`、`fr`、`de`、`it`）及跟随系统选项、浅色/深色/跟随系统主题（13 个语义色 token）、显示缩放（80–125%）、自动连接开关、脱敏内存客户端日志查看/复制/清空，以及关于页与内置 `THIRD_PARTY_NOTICES.txt`。
- **宿主机 UA 识别**：`USER_AGENT` 为 `DSHMobileHarmonyOS/0.1.0-alpha.1`；网关 `src/client-platform.ts` 在 `Android`/`Linux` 之前识别 `DSHMobileHarmonyOS/`、`HarmonyOS`、`OpenHarmony`。

本预览版本不包含 iroh 传输、后台任务服务、语音权限或持续原生通知。内部层次与模块清单见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 隐私与安全边界

- 仅申请 `ohos.permission.INTERNET`。系统扫码与 `PasteButton` 不会授予 App 常驻相机或剪贴板读取权限；拒绝网页权限请求。
- 完整配对链接和设备令牌都是秘密，不得写入日志、issue、截图或测试夹具。
- 只有 `/mobile-access/ca.cer` 可以使用 API 18 起提供的 `remoteValidation: 'skip'` 引导模式。响应大小受限，必须先通过自签名 CA、有效期和 SHA-256 实例指纹校验，才允许发出认证请求。认证请求和 WebView 不存在全局“信任所有证书”的模式。
- RCP 直接使用内存中的固定 CA，所有原生请求都禁用重定向，并通过 `ValidationCallback` 针对该 CA 校验证书链、hostname 和有效期，不假设网关轮换叶密钥时仍能使用叶公钥 pin。无凭据 `/mobile-access/discovery` 仅提供发现元数据，不构成信任依据。
- 设备记录经 HUKS AES-256-GCM 加密。解密失败按 fail-closed 抛出 `DeviceStorageUnavailable`，不等于设备列表为空，也不得覆盖原数据；失败或中断会话调用 `abortSession`。
- SSL 例外必须同时满足 `Untrusted`、配对的 HTTPS/WSS authority、基于已保存 CA 的链／主机名／有效期校验。其他 SSL 错误一律取消；清理旧 SSL 决策失败会关闭页面。
- Cookie 主机作用域不区分端口，别名批次按主机串行执行；连接同一主机的另一个网关会替换该主机的会话别名。如需同时保留两个独立网页会话，请使用不同主机名。过期失败的 Origin 写入加密重试列表（`pending_cookie_origins_v1`），在同主机重新安装新别名时清理。
- 客户端日志仅在内存中保留最多 120 条记录，写入前脱敏配对 key、token、Cookie、认证头、fragment 与 43 位不透明令牌。客户端**没有**崩溃上报或 Sentry 集成，不发送任何遥测数据。
- 删除本机记录只会删除本地加密凭据。如需撤销访问，请在电脑端 Mobile Access 页面撤销设备。
- 工程不得包含签名私钥、真实 CA、真实设备令牌或私人对话。默认关闭 `setWebDebuggingAccess(false)`。

## 构建

使用 JDK 17 和华为官方 **Command Line Tools 6.0.0.878（API 20）**。请从华为[官方工具下载页](https://developer.huawei.com/consumer/cn/download/command-line-tools-for-hmos)取得安装包并校验 SHA-256。工程使用 `modelVersion: 6.0.0`、`compatibleSdkVersion` 和 `targetSdkVersion` 的 `6.0.0(20)`，这些不是 hvigorw 的版本号。

CI 使用 Linux x64 工具包（`2,104,648,065` 字节），SHA-256 为：

```text
e7259a012b0329267af6ac1c6885f3fcd4063c77c84c21999a9bbb5f2ee66e53
```

将官方工具的 `bin` 目录加入 `PATH` 后：

```sh
cd apps/harmony
ohpm install --all
(cd entry && ohpm install --all)
hvigorw clean --no-daemon
hvigorw assembleHap --mode module -p product=default -p buildMode=debug --no-daemon
```

Linux 下可用 `scripts/build-harmony-linux.sh` 完成带校验的下载和构建，支持 `--build-mode debug|release|both`（默认为 `debug`）与 `--prepare-only`（缓存预热）。将 `HARMONY_CLI_URL` 设为官方 Linux 工具地址；`HARMONY_CLI_DIR` 可指定私有本地工具缓存目录（默认为 `${XDG_CACHE_HOME:-$HOME/.cache}/dsh-mobile-harmony-cli`，模式 `0700`，执行符号链接／属主／可写权限检查并写入 `.verified-sha256` 标记）。生成的 `oh_modules`、依赖解析锁文件和 HAP 产物不是源码签名材料。

`.github/workflows/harmony.yml` 在 API 20 Linux CLI `6.0.0.878` 上编译 debug 与 release 两个**未签名** HAP，执行 `npm run check:harmony-project` 与 `tests/harmony-*.test.ts`，仅上传 `harmony-development-hap` 构建产物，不发布任何 Release。真机安装需要开发者自己的鸿蒙签名配置；未签名 HAP、浏览器测试或 Node 测试都不能称为真机验收。

## 验证

在仓库根目录运行静态工程检查（已接入 `npm run verify`）与全部 4 套可移植 ArkTS 测试：

```sh
npm run check:harmony-project
npx vitest run tests/harmony-gateway-policy.test.ts tests/harmony-async-policy.test.ts tests/harmony-product-policy.test.ts tests/harmony-project.test.ts
```

这些测试通过仓库的 TypeScript 工具链（`tests/harmony-arkts-loader.ts`）直接运行实际的可移植 ArkTS 策略，覆盖 URL/会话策略与 `apps/mobile/contract/url-policy-cases.json` 对齐、18 个非可路由 IPv4 网段、桥接协议与日志脱敏、资源/词典/版本对齐、清单约束与静态接线。它们**不执行**鸿蒙上的 ArkUI、HUKS、X.509、ArkWeb Cookie、TLS 或 `DocumentViewPicker`。

## API 20 真机与云调试验收清单

在宣称支持物理设备之前，需在 HarmonyOS 6.0.0（API 20）真机或 AGC 云调试设备上逐项核验：

- [ ] 配对与启动：粘贴完整 `dsh1.` / `dsh2.` 链接、手动 Origin、零权限 `PasteButton`、系统扫码、UDP/HTTPS 局域网发现，以及启动自动连接；
- [ ] 多通道与同 `instanceId`：`LAN` 与远程条目以 `deviceKey`（`mode:instanceId`）并存、互不覆盖，重命名、排序、`HOME` 15 秒状态轮询与 5 秒撤销删除正常；
- [ ] TLS 与会话生命周期：配对 → 网页 → 续期 → 撤销、私有 CA 的 WSS、证书轮换、失败取消、清除旧 SSL 决策失败时关闭页面；
- [ ] 302 与边界拦截：跳转到 `/mobile-access/login` 在 `onLoadIntercept`、`onOverrideUrlLoading` 和 `onPageBegin` 下的表现，以及仅用户明确点击的外部 HTTPS 链接交由系统浏览器打开；
- [ ] 桥接协议：精确 origin `WebMessagePort` 单次 `initToken` 握手（确认真机 ArkWeb 下发的 `MessageEvent.origin` 与 `expectedOrigin` 精确匹配）、`clipboard.write`、`auth.renew` / `auth.renew.cancel`、`mobile.switch-computer`、`mobile.display-scale.{get,set}`、`files.save.*`、`device.revoked`、`keyboard.subscribe`、`page.background`、`page.scroll`；确认未暴露 `javaScriptProxy` 与禁用能力；
- [ ] 应用内下载：`WebDownloadDelegate` 短路径暂存（`<= 255` 字节）、超长或非 ASCII 文件名、取消保存、完成后暂存清理与 `DocumentViewPicker.save()`；
- [ ] 键盘与导航：`loadContent` 回调内 `setKeyboardAvoidMode(KeyboardAvoidMode.RESIZE)` 的实际效果、草稿保持、`accessStep(-1)`/`backward()` 返回键与安全区避让；
- [ ] 主题、语言与日志：浅色/深色/跟随系统、8 种语言切换、显示缩放 80–125%、内存客户端日志查看/复制/清空且确认无敏感值泄漏；
- [ ] 原生容错与清理：RCP `httpEventsHandler` 超限响应取消、并发 `onSslErrorEvent` 单次结算取消、HUKS `abortSession` 清理、`DeviceStorageUnavailable` fail-closed 行为、同主机不同端口 Cookie 替换及 `pending_cookie_origins_v1` 重试清理。

## 贡献边界

此社区预览目前没有发布轨道，也不推进插件（`v*`）、Android（`android-v*`）或 Windows（`windows-v*`）的版本。工程与仓库一样采用 Apache-2.0，需保留许可证和第三方声明。
