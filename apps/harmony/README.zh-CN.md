# 鸿蒙 HTTPS 外壳（实验工程）

[English](README.md)

这是一个**尚未发布的社区贡献工程**，不是已上线的 DSH Mobile 正式 App。它通过 ArkTS / ArkWeb 连接电脑上现有的 `dsh-mobile` 网关，不内置另一份 DSH 前端，不在手机上运行模型，也不替代电脑上的工具和工作区。

## 首版范围

- 使用系统扫码界面或粘贴完整 `dsh1.` / `dsh2.` 配对链接。
- 在发送凭据之前，校验私有 CA 是否匹配配对密钥里的实例指纹。
- 复用现有原生配对、续期和探测接口；用 HUKS AES-256-GCM 密钥加密设备令牌及 CA 记录。
- 安装四个仅限主机的安全 Session/CSRF Cookie 别名，再打开其他客户端也在使用的同一套 DSH 移动网页。
- 顶层导航限制在精确 HTTPS Origin；对私有 CA 的 HTTPS/WSS 证书错误做链式验证并清理旧 SSL 决策；只有用户明确点击的外部 HTTPS 链接才交给系统浏览器。
- 使用 ArkWeb 默认的文件选择和拍照界面。首版不包含全局 JavaScript Bridge、后台任务服务、iroh 传输、语音权限或持续原生通知。
- 首版不支持应用内下载：WebDownloadDelegate 会取消下载任务，不留下未开始的任务或临时文件。

最低要求为 **HarmonyOS 6.0.0（API 20）**。更早版本的 ArkWeb 回调无法同时为主资源和 WSS 提供证书链，因此本工程不会声称在那些系统上安全支持私有 CA 配对；公共 CA 在旧系统上也没有经过验收，不能视为回退方案。

## 隐私与安全边界

- 仅申请 `ohos.permission.INTERNET`。系统扫码不会授予 App 自己的相机权限；首版拒绝网页权限请求。
- 完整配对链接和设备令牌都是秘密，不得写入日志、issue、截图或测试夹具。
- 只有 `/mobile-access/ca.cer` 可以使用 API 18 起提供的 `remoteValidation: 'skip'` 引导模式。响应大小受限，必须先通过自签名 CA、有效期和 SHA-256 实例指纹校验，才允许发出认证请求。认证请求和 WebView 不存在全局“信任所有证书”的模式。
- RCP 直接使用内存中的固定 CA，所有原生请求都禁用重定向，并通过 `ValidationCallback` 针对该 CA 校验证书链、hostname 和有效期，不假设网关轮换叶密钥时仍能使用叶公钥 pin。重定向不能把配对令牌转发到另一个入口。
- 设备记录经过加密，不是直接放在普通 preferences 里。解密失败属于存储故障，不等于设备列表为空，更不能因此覆盖原数据。
- SSL 例外必须同时满足 `Untrusted`、配对的 HTTPS/WSS authority、基于已保存 CA 的链／主机名／有效期校验。其他 SSL 错误一律取消。
- Cookie 主机作用域不区分端口，因此别名批次按主机串行执行；已经开始的批次必须写完，不能留下新 Session 搭配旧 CSRF 的状态。
- Cookie 不提供端口隔离：连接同一主机的另一个网关会替换该主机的会话别名。若需要同时保留两个独立网页会话，请使用不同主机名；重新连接时会安装所选网关的新别名。
- 清理旧 SSL 决策失败会关闭页面，不能将缓存视为已经清理。RCP 回调的证书链形式和私有 CA 的 WSS 行为仍需原生／真机验证。
- 删除本机记录只会删除本地加密凭据。如需撤销访问，请在电脑端 Mobile Access 页面撤销设备。
- Cookie 过期失败与记录删除分开报告。失败的 Origin 会写入加密待清理列表（`pending_cookie_origins_v1`），在同主机重新安装新别名时清理，并在重试时保留并发新增项。
- 工程不得包含签名私钥、真实 CA、真实设备令牌或私人对话。默认关闭 Web 调试。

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

Linux 下可用 `scripts/build-harmony-linux.sh` 完成带校验的下载和上述构建。将 `HARMONY_CLI_URL` 设为官方 Linux 工具地址；`HARMONY_CLI_DIR` 可指定私有本地工具缓存目录（默认为 `${XDG_CACHE_HOME:-$HOME/.cache}/dsh-mobile-harmony-cli`，模式 `0700`，执行符号链接／属主／可写权限检查，写入 `.verified-sha256` 标记，并提供 `--prepare-only` 供缓存预热使用）。脚本固定工具包 SHA-256。生成的 `oh_modules`、依赖解析锁文件和 HAP 产物不是签名材料。

未签名开发 HAP 只是构建产物，真机安装需要开发者自己的鸿蒙签名配置。未签名 HAP、浏览器测试或 Node 测试都不能称为真机验收。

## 验证

在仓库根目录：

```sh
npx vitest run tests/harmony-gateway-policy.test.ts tests/harmony-project.test.ts tests/harmony-async-policy.test.ts
```

这些测试通过仓库的 TypeScript 工具链运行实际的可移植 ArkTS 策略，覆盖 URL／会话拒绝路径、资源一致性、权限限制和安全接线，**不执行鸿蒙上的 ArkUI、HUKS、X.509、ArkWeb Cookie 或 TLS**。以下 API 20 运行时行为仍需官方原生编译器和真机验证：

- 配对 → 网页 → 续期 → 撤销、私有 CA 的 WSS、换证书、取消、键盘与草稿保持、选择器取消；
- 302 跳转到 `/mobile-access/login` 在 `onLoadIntercept`、`onOverrideUrlLoading` 和 `onPageBegin` 下的拦截表现；
- RCP `httpEventsHandler`（`onHeaderReceive` / `onDataReceive`）对超限响应的取消与响应体收集行为；
- 并发 `onSslErrorEvent` 回调与单次结算取消语义；
- HUKS `abortSession` 在失败或中断会话上的清理行为；
- `setKeyboardAvoidMode(KeyboardAvoidMode.RESIZE)` 在 `loadContent` 回调内设置后的实际表现。

`.github/workflows/harmony.yml` 仅负责鸿蒙构建与可移植测试，不再重复执行 `ci.yml` 中已有的完整 `npm run verify` 任务。

## 贡献边界

此实验不推进 Android、插件或 Windows 的版本，也没有已发布的鸿蒙下载或发布轨道。工程与仓库一样采用 Apache-2.0，需保留许可证和第三方声明。
