# 安卓焦点通知与小米超级岛开发文档

本文整理 DSH Mobile 在 Android 上展示「任务岛」所用的两套机制：Android 官方的 Live Updates（提升型常驻通知）和小米的焦点通知 / 超级岛（Focus Notification）。内容按「平台契约 → 数据结构 → 本仓库实现 → 调试与验证 → 限制」组织，供后续维护者对照源码阅读。

> 平台行为由 Android 和小米拥有，本文只记录当前可观察到的契约。上游文档更新后应以官方文档为准，并重新核对这里的结论。

## 1. 名词与两套机制

| 名称 | 归属 | 说明 |
| --- | --- | --- |
| Live Update（实时更新） | Android 16+（API 36） | 常驻通知被系统提升（promoted）后在状态栏、锁屏、通知栏显示的进度胶囊 |
| 焦点通知（Focus Notification） | 小米 HyperOS | 通知 extras 中携带 `miui.focus.param`，由 HyperOS 的 SystemUI 渲染 |
| 超级岛（Super Island） | 小米 HyperOS 3+ | 焦点通知的「岛」形态：摘要态（大岛/小岛）与展开态（长按/点击后的面板） |
| 任务岛 | DSH Mobile | 本插件对上述两种形态的统一称呼，内容是一条常驻任务通知 |

两套机制相互独立：Android 的 Live Update 不依赖小米的焦点协议，小米的焦点通知也不要求 Android 的 promotion。一个通知可以同时具备两者，最终显示哪一个由系统决定。

## 2. Android Live Updates（AOSP）

### 2.1 成为可提升通知的条件

系统只提升满足条件的常驻通知，插件侧需要：

- 常驻（ongoing），且带标题；
- 使用受支持的标准样式（如 `BigTextStyle`），不能自定义视图；
- 通知渠道具备足够的重要性（`IMPORTANCE_LOW` 及以上，`IMPORTANCE_MIN` 不行）；
- 在 Manifest 声明 `android.permission.POST_PROMOTED_NOTIFICATIONS`（Android 16 QPR / API 36.1 引入），并在通知上请求提升；
- 应用和渠道本身的权限、用户开关都已打开。

`Notification.hasPromotableCharacteristics()` 反映的是结构条件，`NotificationManager.canPostPromotedNotifications()` 反映的是应用级权限，两者都不等于系统一定显示胶囊。Android 17（API 37）起会拒绝 `setColorized(true)`，更早的 Android 16 版本反而要求彩色化，所以本仓库按运行时的框架实际返回结果二选一：

```
platform.setColorized(false).build()  // 先问框架这个形状是否 promotable
platform.setColorized(true).build()   // 不满足时再试旧版要求的彩色形状
```

见 `TaskProgressLiveUpdate.decorate()`。

### 2.2 系统拥有渲染

胶囊的位置、宽度、动画、图标与文字的排版都由 SystemUI 决定。应用只能提供：

- 标题与正文；
- `setShortCriticalText()`（API 36+）：胶囊里的一行短文本；
- 图标与强调色（`setColor` 只影响小图标/应用名一类的强调区域）。

我们无法承诺胶囊宽度，也不能阻止系统的对称扩张。

## 3. 小米焦点通知 / 超级岛

### 3.1 接入条件

- 通过小米开发者平台为对应包名与签名证书申请焦点通知场景；
- HyperOS 上 `Settings.System.getInt(..., "notification_focus_protocol")` 返回的协议版本 ≥ 3；
- 通过内容提供者 `content://miui.statusbar.notification.public` 的 `canShowFocus` 查询确认应用可显示。

本仓库在 `XiaomiFocusNotification` 中缓存权限决定 60 秒：主线程只复用未过期的结果，绝不阻塞等待提供者；过期或未知时按「不可用」处理，由后台线程重新查询。

### 3.2 通知 extras

| Key | 类型 | 内容 |
| --- | --- | --- |
| `miui.focus.param` | String | `param_v2` JSON |
| `miui.focus.pics` | Bundle | 命名图片（`Icon`），由 JSON 中的图片 key 引用 |

图片命名没有强制格式，惯例是 `miui.focus.pic_<用途>`。本仓库使用 `miui.focus.pic_imageText`。

### 3.3 param_v2 结构

```json
{
  "param_v2": {
    "protocol": 1,
    "business": "dsh-mobile",
    "enableFloat": false,
    "updatable": true,
    "ticker": "▶1   ✓0",
    "tickerPic": "miui.focus.pic_imageText",
    "aodTitle": "▶1   ✓0",
    "aodPic": "miui.focus.pic_imageText",
    "islandFirstFloat": false,
    "param_island": {
      "islandProperty": 1,
      "islandOrder": true,
      "islandTimeout": 3600,
      "bigIslandArea": { },
      "smallIslandArea": { }
    }
  }
}
```

- `ticker` / `aodTitle`：状态栏滚动文本与息屏显示文字；
- `tickerPic` / `aodPic`：对应位置的图片 key；
- `updatable`：允许后续更新同一岛的字段；
- `islandTimeout`：单位是秒；
- `islandProperty`、`islandOrder`、`islandFirstFloat`：模板字段，语义以官方模板库为准。

### 3.4 大岛：A 区与 B 区

大岛容器以摄像头为中心分为 A（左）和 B（右）两个区域。系统会把较短的一侧拉伸到对称，应用无法控制最终宽度。

**A 区（`bigIslandArea.imageTextInfoLeft`）只有图文组件：**

| type | 能力 |
| --- | --- |
| 1 | 图标 + 前置小字 + 大字 + 后置小字 |
| 5 | 仅图标 + 数字/小字（最紧凑） |

也就是说 A 区不能只放文字，必须有图标（`picInfo`）。这是「纯文字岛」不可行的原因。

**B 区（`bigIslandArea` 的兄弟字段）可用：**

- `textInfo`：前置小字 + 大字 + 后置小字；
- `imageTextInfoRight`：type 2（文字 + 最右图标）、3（大图标 + 大字）、4（充电）、6（状态大图 + 悬浮数字）；
- `sameWidthDigitInfo`：等宽数字；
- `fixedWidthDigitInfo`：定宽数字；
- `progressTextInfo`：文字 + 环形/线性进度；
- `picInfo`：纯大图。

### 3.5 小岛

小岛空间极小，取值优先级为：

1. 开发者上传的图标组件（`picInfo` / `combinePicInfo`）；
2. 大岛 A 区左侧的图标；
3. 兜底：应用桌面图标。

这解释了「明明没传鲸鱼，胶囊里还是鲸鱼」：没有可用的上传图标时，系统回退到桌面图标。图标建议至少 88×88 px。

### 3.6 展开态（焦点通知本体）

展开态由组件拼装，常见模板包括文本组件、IM 图文、强调图文、识别图形、进度组件和按钮组件。文本组件支持 `title`、`subTitle`、`extraTitle`、`specialTitle`、`content`、`subContent` 等字段，并可为每个文本配置 `colorXXX` 与深色模式的 `colorXXXDark`；按钮通过 `actionInfo` 指定 Intent。这一层不是本仓库当前使用的形态。

### 3.7 颜色与深色模式

- 岛的背景、文字颜色由 HyperOS 渲染，应用不可设置；
- 应用能控制的只有自己上传的图片（图标/图案）的颜色，以及展开态组件中 `colorXXX` 一类字段；
- 图片字段普遍支持 `pic` 与 `picDark` 成对配置。

## 4. 本仓库的实现

### 4.1 文件

| 文件 | 职责 |
| --- | --- |
| `apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/XiaomiFocusNotification.kt` | 焦点权限缓存、`param_v2` 构造、图片 bundle |
| `.../TaskProgressLiveUpdate.kt` | 常驻岛通知、完成通知、AOSP 装饰、摘要文案 |
| `.../TaskNotificationPublisher.kt` | 网页桥接与后台服务共用的任务通知发布与渠道管理 |
| `.../BackgroundTaskNotification.kt` | 设备作用域 tag、通用提醒文案、历史回放与完成去重判定 |
| `.../TaskProgressForegroundSync.kt` | App 会话期间的原生事件流与快照轮询（15 秒兜底） |
| `.../BackgroundNotificationService.kt` | 可选的常驻服务记录 7100 |
| `.../TaskCompletionReadStore.kt` | 已读回执，决定「未读完成数」 |
| `.../TaskProgressWidgetRenderer.kt`、`TaskProgressWidgetModel.kt` | 桌面小组件 |
| `.../TaskIslandDismissReceiver.kt`、`TaskIslandPolicy.kt` | 划掉抑制与活动任务策略 |

### 4.2 通知记录

- 7101：没有常驻服务时的独立任务岛记录；
- 7100：后台提醒服务运行时的服务通知（岛被提升到这条记录上，避免重复）；
- 完成通知：按 `device + Session + turn` 的设备作用域 tag（`BackgroundTaskNotification.scopedTag`）与统一通知 ID，由 `TaskProgressLiveUpdate` 与后台提醒（`BackgroundNotificationService` / `TaskNotificationPublisher`）共用去重与发布协调；设置 `setOnlyAlertOnce(true)` 与 `VISIBILITY_PRIVATE`，支持 **通用任务提醒（Generic task reminders / `generic_text`）** 隐私选项；通过逐设备/逐轮次完成记录与 `replay_history`（Android `0.8.20` 起在后台/前台 SSE `task-progress-snapshot` 与 HTTP 轮询 `GET /mobile-access/tasks` 中写入；仅标记符合条件的成功根任务 `state == DONE && parentSessionId == null`，首次快照中的失败或取消任务不在此去重保证内）避免历史回放重复提醒。

### 4.3 岛策略

App 会话存活、任务岛开关已启用、当前内容未被划掉且所选设备不是 **iroh** 时，就会显示任务岛（**iroh** 设备同时排除出后台提醒服务、前台同步与小组件轮询）；根任务状态只决定计数和摘要文字，没有快照时也会显示 `▶0   ✓0`。仅子代理运行、已结束的任务或只有连接状态都不单独创建会话。用户划掉后，相同内容不会因重复快照或重连再次出现，真实内容变化或重新开启开关才会恢复。

### 4.4 摘要文案

- 左侧 A：`type=5`，图标 + 进行中数字；
- 右侧 B：`?提问`、`✕失败`（有才显示）+ `✓完成`；
- AOSP 短文本：`▶进行   ?提问 ✕失败   ✓完成`。

失败/提问使用几何符号而不是 emoji，避免 HyperOS 字体把 `⚠` 渲染成彩色 emoji 或豆腐块。

### 4.5 已读回执

进入 App（或点击通知）时把当前快照中已完成的成功主任务标为已读；回执按电脑、主任务、轮次与本轮启动时间持久保存。失败、取消和子任务不计入完成。

## 5. 调试与验证

### 5.1 查看真实通知

```powershell
adb shell dumpsys notification --noredact
```

关注 `flags` 中的 `PROMOTED_ONGOING`、`channel`、`contentIntent`、`actions`、`color` 和 `publicVersion`。`hasPromotableCharacteristics()` 只是结构判断，系统的 `FLAG_PROMOTED_ONGOING` 才是实际提升。

### 5.2 查看界面

```powershell
adb shell cmd statusbar expand-notifications
adb shell uiautomator dump /sdcard/ui.xml
adb exec-out cat /sdcard/ui.xml
adb exec-out screencap -p > screen.png
```

### 5.3 日志

- `DshMobileBg`：后台流、焦点权限、渲染诊断；
- `DshMobilePoll`：15 秒快照轮询；
- `DshMobile-TLS`：HTTPS 证书决策。

### 5.4 设备与环境的区别

| 环境 | 能证明 | 不能证明 |
| --- | --- | --- |
| Android Studio AOSP 镜像 | 通知结构、权限、服务持有、AOSP 胶囊/实时更新 | HyperOS 的焦点岛外观、尺寸、动画 |
| HyperOS 真机 | 焦点岛的最终渲染 | 所有机型/版本 |
| JVM 单测 | 纯逻辑、JSON 结构、样式文本 | 实际渲染 |
| Instrumentation（androidTest） | 真实通知管理器、RemoteViews 加载、服务生命周期 | 物理设备行为 |
| WebView CDP | App 内网页的 DOM/布局/触摸 | 原生岛 |

AOSP 镜像上也能看到 Live Update 胶囊（回到桌面/状态栏），但那是 Android 的胶囊，不是小米超级岛。

### 5.5 调试探针

Debug 构建中的 `TaskProgressLiveUpdate.probe()` 会打印框架对每种通知形状的 promotable 判断，以及 `isRequestPromotedOngoing`、`hasPromotableStyle`、`containsCustomViews` 等逐项条件。仅安装 Debug 包不会自动输出：需要在 API 36 及以上通过调试器或临时调用点执行该函数，并在 `DshMobileBg` 日志中查看结果。

## 6. 已知限制与坑

- **A 区必须有图标**：只给 `textInfo` 时 A 区不显示，内容会看起来都跑到右侧。
- **小岛回退**：不提供上传图标时，胶囊显示 A 区图标，最后回退到桌面图标。
- **对称拉伸**：系统会把短的一侧拉长，不能靠留空制造不对称。
- **颜色不可控**：岛的文字颜色由系统决定；只能改自己上传的图片。
- **字段更新语义未完全确认**：`updatable=true` 时系统是否保留上一版未提供的字段，目前没有官方说明；「删掉图片字段」是否立即清除旧图需要实测。
- **模态归属**：焦点岛的展开、返回、焦点陷阱由 HyperOS 拥有，插件不要接管。
- **前台服务限制**：Android 的前台服务时限、厂商冻结和网络故障都可能中断事件流；15 秒轮询只在 App 会话存活期间有效。
- **WorkManager**：会话结束后小组件退回系统 15 分钟周期，实际执行可能延后。

## 7. 提交与审核

签名、包名、协议版本和小米控制台的场景申请见 `docs/XIAOMI_SUBMISSION.md`；这里不重复。

## 8. 参考资料

- Android Live Updates：<https://developer.android.google.cn/develop/ui/views/notifications/live-update>
- 小米超级岛开发指南：<https://dev.mi.com/xiaomihyperos/documentation/detail?pId=2131>
- 小米焦点通知接入指南：<https://dev.mi.com/xiaomihyperos/documentation/detail?pId=2132>
- 小米常见问题：<https://dev.mi.com/xiaomihyperos/documentation/detail?pId=2146>
- 社区整理的模板库（非官方）：<https://github.com/1812z/HyperIsland>
- 仓库内相关文档：`docs/XIAOMI_SUBMISSION.md`
