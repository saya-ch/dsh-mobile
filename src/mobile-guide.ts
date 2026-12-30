/**
 * Instructions handed to the DSH agent when the user runs `/mobile <task>`.
 * The agent edits files under the DSH home; this text is what tells it the
 * layout of the mobile-access customization surface so it does not guess.
 *
 * A snapshot of the current customization state (whether mobile.css /
 * mobile.js exist and which extensions are installed) is injected at the
 * top of the guide so the agent does not overwrite earlier work blindly.
 */

/** One installed extension as seen by the agent. */
export interface MobileGuideExtensionState {
  readonly id: string
  readonly name: string
  readonly version: string
  /** Current local Host execution, omitted for ordinary Cordis-provided extensions. */
  readonly executionMode?: 'in-process' | 'worker'
  /** A stopped Worker needs explicit recovery; editing files is not a recovery action. */
  readonly executionState?: 'ready' | 'unavailable'
}

/** Customization facts collected before steering the agent. */
export interface MobileGuideState {
  /** Absolute path of the mobile-access directory the agent edits. */
  readonly directory: string
  /** True when the user's mobile.css exists (a custom style override). */
  readonly hasCustomCss: boolean
  /** True when the user's mobile.js exists (a custom script override). */
  readonly hasCustomJs: boolean
  /** Extensions currently installed under extensions/. */
  readonly extensions: readonly MobileGuideExtensionState[]
  /** Extensions whose host failed to activate. */
  readonly failedExtensionCount: number
}

/** Compose the guide with the current customization state injected. */
export function buildMobileGuide(state: MobileGuideState): string {
  const styleLine = state.hasCustomCss ? '存在（已检测到文件，需在已配对页面验证加载）' : '不存在（使用内置默认样式）'
  const scriptLine = state.hasCustomJs ? '存在（已检测到文件，需在已配对页面验证加载）' : '不存在（无自定义脚本）'
  const extensionLines = state.extensions.length === 0
    ? '（无）'
    : state.extensions.map(entry => `- ${entry.id}（${entry.name} v${entry.version}）${entry.executionMode === undefined ? '' : ` · ${entry.executionMode}${entry.executionState === 'unavailable' ? ' · 当前不可用，需要显式重启扩展' : ''}`}`).join('\n')
  const failureLine = state.failedExtensionCount > 0
    ? `注意：${state.failedExtensionCount} 个扩展的电脑端 host 激活失败，如改动相关扩展请先检查其 host.mjs 与 extension.json。`
    : ''
  const currentState = `## 本机定制文件与扩展状态（改动前必读，避免覆盖已有定制）

- 定制目录：${state.directory}（所有改动只允许在这里进行）
- mobile.css：${styleLine}
- mobile.js：${scriptLine}
- 已安装扩展：
${extensionLines}
${failureLine}

“恢复默认”操作说明：当用户要求恢复默认 / 还原初始外观时，删除 mobile.css 与 mobile.js 两个文件（删除后手机端自动回到内置默认外观，无需创建占位文件），并按需删除 extensions/ 下的扩展目录。\n\n`

  return `${currentState}${MOBILE_CUSTOMIZATION_GUIDE_BODY}`
}

/**
 * Static body of the customization guide. Kept separate from the injected
 * state snapshot so the two concerns stay easy to edit independently.
 */
const MOBILE_CUSTOMIZATION_GUIDE_BODY = `你在为用户定制 DSH Mobile 的手机端。DSH Mobile 是一个把电脑上的 DeepSeek Harness 带到手机浏览器、Android App（WebView）与 Windows 客户端（WebView2）的插件；同一套已认证页面与自定义资源在已配对客户端共用，界面和能力都来自本机文件。

## 1. 工作目录、生效机制与认证边界

- **唯一允许写入的目录**：上方「定制目录」（即当前配置的 mobile-access 目录）。绝不修改 DeepSeek Harness 的源码或其他目录。
- **热生效与刷新**：
  - \`mobile.css\` / \`mobile.js\`：保存后已配对的 DSH Mobile 页面约 2 秒内经变更流推送刷新，并有兜底轮询（前台约 45 秒、后台约 5 分钟），无需重启；文件存在不代表某个页面已成功加载。
  - \`extensions/<id>/\`：本地监听会自动轮询刷新（存在扩展时约 2 秒、空闲时约 10 秒），按代际原子切换；若新改动校验或激活失败，电脑端 Host 会保留上一代可用版本并记录激活失败，但手机端若代际已变化且新 \`mobile.js\` 加载／激活失败，会直接卸载旧前端 UI 与样式（fail-closed）。
- **认证与验证边界**：
  - 定制资源通过 DSH Mobile Gateway 的移动配对会话认证。普通 DSH 网页的登录凭据不等于移动配对凭据；直接打开普通 DSH 地址或仅用手机视口预览，不能据此验证 \`mobile.css\` / \`mobile.js\`。
  - 若扩展 manifest 返回 401/403，页面不会继续加载定制样式与脚本（仅 404 会回退传统 \`mobile.css\` / \`mobile.js\`）；先确认是通过「移动访问」配对入口进入，并检查实际请求与页面中的定制样式，不要盲改 CSS 或放松认证。
  - 核对 Cookie 时只确认是否存在，不读取或公开其值。
- **参考现有 DSH 界面（只读）**：
  - 动手前先读已有的定制文件。若要调整 DSH 自带的输入框、侧栏或设置等现有界面，先确认当前 DSH 版本与手机页面模式（专用移动页面或 ?frontend=stock），只读核对运行页面的 DOM、属性和样式；本机有同版本前端源码时可参考相应组件，没有源码时可查看已安装的客户端产物，不必下载源码。优先使用扩展 API、插槽和稳定的 \`data-*\` 标记，不凭猜测依赖构建类名。只读查看不改变前述写入范围。

## 2. 方式一：只改界面与交互（mobile.css / mobile.js）

适用于只改外观、配色、字号和前端交互，不需要读电脑文件、执行本机命令或访问电脑硬件。两个文件直接放在上方「定制目录」下：

- \`mobile.css\`：手机端样式（单文件上限 256 KiB）
- \`mobile.js\`：手机端脚本（单文件上限 256 KiB）

### mobile.js 注册契约与最小模板

使用 \`window.dshMobile?.register?.(({ root, document, window, request }) => { ... })\`：
- \`root\`：插件创建的挂载容器（\`<div data-dsh-mobile-extension="true">\`，位于 \`document.body\` 下）。
- \`document\`、\`window\`：当前页面对象。
- \`request(path, init)\`：同源 \`fetch\` 封装，自动附带 \`credentials: 'same-origin'\`、\`cache: 'no-store'\`、\`redirect: 'error'\`，并在非 \`GET\`/\`HEAD\` 请求自动携带 \`x-dsh-mobile-csrf\` 头（访问同源网关写接口时优先使用 \`request\`，不要裸调 \`fetch\`）。
- 返回值：可选的**同步**清理函数，热重载或卸载前会先调用它再替换旧 \`root\`。

\`\`\`js
window.dshMobile?.register?.(({ root, document, window }) => {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.textContent = '切换主题'
  const onClick = () => {
    document.documentElement.classList.toggle('my-custom-theme')
  }
  btn.addEventListener('click', onClick)
  root.append(btn)
  return () => {
    btn.removeEventListener('click', onClick)
    btn.remove()
  }
})
\`\`\`

### 常用 DSH 主题 CSS 变量

优先覆盖真实主题变量（作用于 \`html.dsh-native-mobile-active\` 下），而不是暴力覆写大量构建类名：
- 背景：\`--dsw-alias-bg-base\`（页面主底色与返回栏）、\`--dsw-alias-bg-layer-1\`（抽屉、右侧栏与扩展全屏面板底色）、\`--dsw-alias-bg-module-platform\`（按钮／卡片控件底色）、\`--dsw-alias-interactive-bg-hover\`、\`--dsw-alias-interactive-bg-active\`
- 文字与强调：\`--dsw-alias-label-primary\`、\`--dsw-alias-label-secondary\`、\`--dsw-alias-label-tertiary\`、\`--dsw-alias-label-primary-bluish\`、\`--dsw-alias-state-business-primary\`
- 边框与字号：\`--dsw-alias-border-l2\`、\`--dsw-alias-border-l4\`、\`--dsh-content-font-size\`（正文跟随；侧栏回退 \`14px\`，输入框已强制 \`max(16px, 1em, var(--dsh-content-font-size, 1em))\`）
- 外壳抽屉、右侧栏和返回栏底板已叠在不透明 \`Canvas\` 系统色上，避免半透明主题透底。若提供深浅色切换开关，请把 \`color-scheme: dark\` 等规则限定在启用类下，不要无条件锁死。

### 公开布局标记、作用域与所有权

- \`html.dsh-native-mobile-active\`：移动适配挂载期间（含专用移动页与 ?frontend=stock／预览页）添加到 \`<html>\`，卸载时移除。
- 仅专用移动布局输出（\`?frontend=stock\` 下不存在）：\`.dshm-shell[data-dshm-wide="0"|"1"]\`（窄／宽分档）、\`data-rightbar-docked="true"|"false"\`、\`data-rightbar-fullscreen\`（存在性标记：启用时为 \`"true"\`，未启用时省略）、\`[data-pane="conversation"]\`、\`[data-pane="sidebar"]\`。
- 页头作用域区分：\`[data-dsh-mobile-header]\` 标记的是「中央列当前显示的那个页面的 header」，插件管理等全局面板页共用它——只对会话成立的规则必须限定到 \`[data-dsh-mobile-session-header]\`（例如 \`[data-dsh-mobile-session-header] [class*="_titleRow"]\`），不要裸匹配整页，否则会波及原生页面。
- 伪元素与折叠所有权：\`[data-composer-card]::before\` 归专用布局的「阅读收起」模式（\`[data-dsh-mobile-composer-collapsed="true"]\`，开启阅读收起设置且有活动会话时生效）所有，自定义 CSS 不要占用同一个伪元素（需要类似效果可用 \`::after\` 或子元素）；统计信息折叠开关仅在专用布局且开启对应可选功能时安装，\`[data-dsh-mobile-stats-collapsed="true"]\` 的 CSS 隐藏规则仅在 \`@media (max-width:768px)\` 且存在 \`html.dsh-native-mobile-active\` 时生效。

### 移动端基线、旧样式排查与模块屏蔽

- 主要触控目标 ≥44×44 CSS px、输入／可编辑区域字号 ≥16px、正文跟随 \`--dsh-content-font-size\`。
- 旧 CSS 可能覆盖新版内置修复。先备份并在同一会话、方向和字号下对比有无该样式，不要无症状叠加旧补丁。\`display: none\` 会让其中的操作不可用，不得把隐藏功能描述成折叠。
- 若只需在当前设备不加载第三方皮肤的可选客户端模块，可引导用户在手机「设置 → 通用设置 → 移动页面模块 → 管理」调整（但服务端注入的整页样式仍需在插件层禁用）。

## 3. 方式二：新增电脑端能力（extensions/<id>/）

适用于手机需要读电脑文件、查看系统状态、执行本机操作或访问电脑硬件，或需要独立扩展 UI／静态资源。

### 目录结构、manifest 与资源上限

- 目录：上方「定制目录」下的 \`extensions/<id>/\`
- \`id\` 规则：匹配 \`^[a-z][a-z0-9-]{0,63}$\`（小写字母开头，仅含小写字母、数字和连字符，最长 64 字符，如 \`media-remote\`），必须与目录名一致。
- \`extension.json\`：{"schemaVersion":1,"id":"<id>","name":"显示名","version":"0.1.0","description":"说明"}（上限 64 KiB；\`schemaVersion\` 必须为 \`1\`，拒绝未知字段，\`name\` ≤120、\`version\` ≤64、可选 \`description\` ≤500，禁止控制字符；不要在 \`extension.json\` 中添加执行模式等自定义字段）。
- 可选文件与资源上限：
  - \`host.mjs\`（上限 1 MiB）：电脑端 ESM Node.js 代码（可信本地代码）。
  - \`mobile.js\`（上限 1 MiB）：手机端扩展脚本。
  - \`mobile.css\`：手机端样式（可选，上限 512 KiB；无需在 \`extension.json\` 声明，插件自动以 \`<style data-dsh-mobile-extension-style="<id>">\` 注入全局 \`<head>\` 并在卸载时移除；请为自定义选择器加扩展专属前缀避免污染全局页面）。
  - \`assets/\`：手机端静态资源（可选；单文件 8 MiB，最多 256 个文件，总计 32 MiB，最大目录深度 8，禁止符号链接与路径穿越；内置 MIME 覆盖 \`.css\` \`.csv\` \`.gif\` \`.html\` \`.jpeg\` \`.jpg\` \`.js\` \`.json\` \`.png\` \`.svg\` \`.webp\`，其余默认 \`application/octet-stream\`）。
  - 运行时数据文件：直接写在 \`extensions/<id>/\` 根目录（\`assets/\` 之外）的自定义数据文件（如 \`notes.json\`）不参与扩展代际哈希，因此不会触发 \`host.mjs\` 重载；但频繁新建、删除或原子重命名会刷新根目录 \`mtime\` 并使缓存签名失效，每 2 秒触发一次全量哈希重读，高频写入状态建议放在扩展目录外或节流写入。不要写进 \`assets/\`（会改变哈希并触发重载）。

### host.mjs 契约与最小模板

导出默认函数 \`export default async function (api) { ... }\`（激活超时 5 秒，卸载清理宽限 2 秒；Worker 模式下可通过 \`hostExecution.activationTimeoutMs\` / \`disposeGraceMs\` 配置）。

\`api\` 成员：
- \`api.manifest\`：已校验的 manifest 对象。
- \`api.schema\`：\`@deepseek-ai/schemastery\` 实例（如 \`api.schema.object({ lines: api.schema.number() })\`）。
- \`api.signal\`：当前扩展代际的 \`AbortSignal\`（卸载／重载时 abort）。
- \`api.context\`：\`in-process\` 下为 Cordis Context（含 \`logger\`）；Worker 中 api.context 只有 logger，不能调用 Cordis 服务，\`api.manifest\`、\`schema\`、\`signal\`、\`action\`、\`route\`、\`effect\` 仍可用。
- \`api.action(name, { input?, timeoutMs?, run })\`：
  - \`name\` 匹配 \`^[a-z][a-z0-9-]{0,63}$\`。
  - \`input\` 可选，可直接传入 \`api.schema.*\` 或带 \`parse(value)\` 的适配器；校验失败返回 \`400 invalid_action_input\`。
  - \`run({ signal, deviceId }, input)\` 返回可 JSON 序列化的值（支持 \`async\`）；**不要返回 \`undefined\`**（否则 JSON 序列化失败会报 \`500 extension_failed\`，无返回数据时请返回 \`{ ok: true }\`）。请求体为 POST JSON 对象（≤ 1 MiB），响应序列化 ≤ 4 MiB（超出报 \`500 extension_result_too_large\`）。
- \`api.route({ method, path, kind?, timeoutMs?, handle })\`：
  - \`method\` 限 GET/HEAD/POST/PUT/PATCH/DELETE；\`path\` 以 \`/\` 开头、≤256 字符、禁 \`?\` \`#\` \`\\\\\` 控制字符与 \`.\`/\`..\` 段；kind 可为 'exact' 或 'prefix'（默认 \`'exact'\`）。
  - \`handle({ method, pathname, query, headers, body, signal, deviceId })\`：\`query\` 为 \`URLSearchParams\`，\`body\` 为 \`Uint8Array\`，\`headers\` 仅透传请求头白名单：\`accept\`、\`content-type\`、\`content-length\`、\`content-range\`、\`range\`、\`if-none-match\`、\`if-modified-since\`。
  - 必须返回 \`{ status?, contentType?, headers?, body }\`：\`status\` 为 200–599 整数（默认 200）；\`contentType\` 为合法 MIME（默认 \`application/octet-stream\`）；\`headers\` 仅透传响应头白名单：\`Content-Disposition\`、\`Cache-Control\`、\`ETag\`；\`body\` 为 \`string | Uint8Array | Readable\`（包括流式响应在内，响应体均上限 4 MiB；流式响应发出响应头后若超限会直接断开连接而非返回 HTTP 413）。
- \`api.effect(setup)\`：激活时执行 \`setup()\`；若返回同步或异步清理函数，将在卸载时逆序执行。

错误、超时与执行模式：
- \`in-process\` 下 \`run\` / \`handle\` 抛出的普通 \`Error\` 会被网关收敛为 \`500 { error: "extension_failed" }\`（不会向手机端泄露原始错误文本）；Worker 下带合法 \`code\`/\`message\`/\`status\` 的对象会透传错误码与状态。跨模式统一返回可预期业务提示时，请在 action 中返回结构化 JSON（如 \`{ ok: false, message: "..." }\`）或在 route 中返回非 5xx 状态码与正文。
- 动作与路由执行时间预算：默认 30 秒（Worker 可通过 \`hostExecution.operationTimeoutMs\` 配置，输入校验也计入），可用 \`timeoutMs\` 按操作覆盖（1–300000 的整数毫秒）。超时或调用方取消后，调用方收到 \`500 extension_action_timeout\` / \`extension_route_timeout\`（或取消原因）；这只表示调用方不再等待，底层代码可能仍在运行并已产生副作用，请在 \`run\` / \`handle\` 中响应 \`signal\` 实现协作式取消（Worker 宽限期默认 250ms 内未结束会被终止）。路由预算到 \`handle()\` 返回响应为止（返回流后继续跟随请求与代际取消信号）。若某扩展存在调用方已离开但仍未结束的操作，后续新调用会收到 \`503 extension_busy\`，直到该操作真正结束。
- 执行方式见上方实际状态。默认 \`in-process\`；插件配置可按扩展选择 \`worker\`。不要把需要 Cordis 的扩展偷偷改成 Worker，也不要在 \`extension.json\` 中添加执行模式字段。

\`\`\`js
// host.mjs 示例
import os from 'node:os'

export default async function (api) {
  api.action('status', {
    input: api.schema.object({ detail: api.schema.boolean().default(false) }),
    async run({ signal }, input) {
      if (signal.aborted) return { ok: false, aborted: true }
      return {
        ok: true,
        hostname: os.hostname(),
        uptimeSec: Math.floor(os.uptime()),
        freeMem: os.freemem(),
        totalMem: os.totalmem(),
        detail: Boolean(input.detail),
      }
    },
  })

  api.route({
    method: 'GET',
    path: '/log.txt',
    kind: 'exact',
    async handle({ signal }) {
      // 把 signal 传给 fetch / 子进程 / 文件读取等昂贵 I/O 实现协作式取消
      void signal
      const text = \`host=\${os.hostname()}\\nuptime=\${Math.floor(os.uptime())}s\\n\`
      return {
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        headers: { 'Content-Disposition': 'attachment; filename="diag.log"', 'Cache-Control': 'no-store' },
        body: text,
      }
    },
  })

  api.effect(() => () => { /* 释放定时器／句柄等资源 */ })
}
\`\`\`

### mobile.js 契约与最小模板

使用 \`window.dshMobile?.define?.({ apiVersion: 1, id: '<id>', activate(api) { ... } })\`（\`activate\` 可为 \`async\` 并返回清理函数）。

\`api\` 成员：
- \`api.host\`：
  - \`api.host.invoke(action, input)\`：POST JSON 对象（仅省略/\`null\`/\`undefined\` 时发送 \`{}\`；传入 \`false\`/\`0\`/\`""\`/\`[]\` 等非对象值会返回 \`400 bad_request\`）调用 \`host.mjs\` 的 action，自动附带代际头、CSRF 头（存在 \`dsh_ma_csrf\` Cookie 时）与 \`api.signal\`；非 2xx 会抛 \`Error('error' in data ? String(data.error) : "HTTP <status>")\`。
  - \`api.host.fetch(path, init)\`：\`path\` 必须以 \`/\` 开头（禁止 \`//\`、\`\\\\\`、\`\\0\`、\`.\`/\`..\`、\`%2f\`/\`%5c\` 与 \`#hash\`，允许 query），映射到扩展路由并自动附带代际头、非 \`GET\`/\`HEAD\` 的 CSRF 头（存在 \`dsh_ma_csrf\` Cookie 时）与 \`api.signal\`；语义同原生 \`fetch\`，非 2xx 仍返回 \`Response\`（不自动抛错，请检查 \`res.ok\`）。
  - \`api.host.assetUrl(relPath)\`：\`relPath\` 相对 \`assets/\`（不能以 \`/\` 开头或含 \`.\`/\`..\`），本地扩展会生成带 \`?generation=<sha256>\` 的资源地址。
- \`api.ui\`：
  - \`api.ui.registerSurface({ id, placement, label, mount })\`：**必须在 \`activate()\` 返回／resolve 前完成调用**（之后再调用不会挂载到 DOM）；返回注销函数；\`id\` 匹配 \`^[a-z][a-z0-9-]{0,63}$\`（同一扩展内唯一）；\`label\` ≤120 字符（**当前不自动渲染为按钮或标题**，需在 \`mount(container)\` 中自行渲染文案）；\`mount(container)\` 在激活时调用**一次**（不是每次 \`open\` 重挂），接收 \`<section>\` 容器并返回**同步**可选清理函数（写成 \`async mount\` 返回 Promise 时清理函数会被静默忽略）。
  - placement 支持 page、sidebar-action、header-action、composer-dock、settings-section、overlay：
    - \`page\`、\`overlay\`：挂在全屏固定父层（\`z-index: 1200; pointer-events: none; overflow: hidden\`），容器自身为 \`position: absolute; inset: 0; overflow: auto; background: var(--dsw-alias-bg-layer-1,#fff); padding: 16px; pointer-events: auto\`，**初始 \`hidden = true\` 不可见**，\`open\`/\`close\` 仅切换 \`hidden\` 并置顶。Android 原生返回键会直接设 \`hidden = true\` 而**不触发 JS 回调**（如需重置临时状态，可在打开入口回调或 \`MutationObserver\` 监听 \`hidden\` 中处理）。只注册 \`page\` 或 \`overlay\` 而没有常驻触发入口时，手机页面上看不到任何按钮。
    - 以下 4 种均为**固定坐标浮层外层**（\`z-index: 1100; pointer-events: none\`，**初始可见**，内部容器带 \`pointer-events: auto\`，**并非内联页头插槽**，靠近角落时需在真机核对是否遮挡原生按钮）：\`sidebar-action\`（\`top: calc(env(safe-area-inset-top) + 8px); left: 8px\`）、\`header-action\`（\`top: calc(env(safe-area-inset-top) + 8px); right: 8px\`）、\`composer-dock\`（\`bottom: calc(env(safe-area-inset-bottom) + 8px); left: 50%; transform: translateX(-50%)\`）、\`settings-section\`（\`inset: auto 8px calc(env(safe-area-inset-bottom) + 72px) 8px; max-height: 40vh; overflow: auto\`）。
  - \`api.ui.open(surfaceId)\`、\`api.ui.close(surfaceId)\`、\`api.ui.toast(message)\`（顶部居中浮动提示，2.6 秒自动消失）。
- \`api.native\`（操作**手机端／客户端**能力；访问电脑端硬件或剪贴板请写在 \`host.mjs\`）：
  - \`api.native.capabilities()\` / \`api.native.invoke(action, input)\`：统一能力为 \`files.pick\`、\`camera.capture\`、\`share\`、\`clipboard.read\`、\`clipboard.write\`。无 App 桥接时 \`capabilities()\` 固定返回全部 5 项而不探测浏览器支持，\`invoke\` 时再回退到浏览器 API（无 \`execCommand\` 等二次回退，不可用时抛错）：\`share\` 调 \`navigator.share(input ?? {})\` 返回 \`{ ok: true }\`；\`clipboard.read\` 返回 \`{ text }\`；\`clipboard.write\` 读取 \`input.text\` 返回 \`{ ok: true }\`（**必须传 \`{ text: '...' }\` 对象，传裸字符串会写入空串**）；\`files.pick\`/\`camera.capture\` 在浏览器回退下忽略 \`input\` 返回单个 \`File | undefined\`。Android App 桥接下 \`capabilities()\` 返回更多原生项，且 \`files.pick\` 会读取 \`input.accept\` 过滤 MIME，另受剪贴板 256 KiB、二进制 8 MiB 与单并发互斥限制。
- \`api.signal\`（卸载／重载时 abort）、\`api.document\`、\`api.window\`。

\`\`\`js
// mobile.js 示例：底部入口按钮 + 全屏面板 + action / route / native clipboard
window.dshMobile?.define?.({
  apiVersion: 1,
  id: 'my-ext',
  activate(api) {
    const cleanups = []
    const panelId = 'my-ext-panel'

    cleanups.push(api.ui.registerSurface({
      id: 'my-ext-trigger',
      placement: 'composer-dock',
      label: '打开面板',
      mount(container) {
        const btn = api.document.createElement('button')
        btn.type = 'button'
        btn.textContent = '打开面板'
        btn.style.cssText = 'min-height:44px;padding:0 16px;border-radius:999px;'
        const onClick = () => api.ui.open(panelId)
        btn.addEventListener('click', onClick)
        container.append(btn)
        return () => btn.removeEventListener('click', onClick)
      },
    }))

    cleanups.push(api.ui.registerSurface({
      id: panelId,
      placement: 'page',
      label: '扩展面板',
      mount(container) {
        const closeBtn = api.document.createElement('button')
        closeBtn.type = 'button'
        closeBtn.textContent = '关闭'
        closeBtn.style.minHeight = '44px'
        const statusEl = api.document.createElement('pre')
        const copyBtn = api.document.createElement('button')
        copyBtn.type = 'button'
        copyBtn.textContent = '复制摘要'
        copyBtn.style.minHeight = '44px'
        const dlBtn = api.document.createElement('button')
        dlBtn.type = 'button'
        dlBtn.textContent = '下载日志'
        dlBtn.style.minHeight = '44px'
        let lastSummary = ''

        const refresh = async () => {
          try {
            const data = await api.host.invoke('status', { detail: true })
            lastSummary = \`主机: \${data.hostname} · 运行 \${data.uptimeSec}s\`
            statusEl.textContent = lastSummary
          } catch (err) {
            if (!api.signal.aborted) api.ui.toast(String(err))
          }
        }
        const onClose = () => api.ui.close(panelId)
        const onCopy = async () => {
          try {
            await api.native.invoke('clipboard.write', { text: lastSummary })
            api.ui.toast('已复制')
          } catch (err) { api.ui.toast(String(err)) }
        }
        const onDownload = async () => {
          try {
            const res = await api.host.fetch('/log.txt')
            if (!res.ok) throw new Error(\`HTTP \${res.status}\`)
            const blob = await res.blob()
            const url = api.window.URL.createObjectURL(blob)
            const a = api.document.createElement('a')
            a.href = url; a.download = 'diag.log'; a.click()
            api.window.setTimeout(() => api.window.URL.revokeObjectURL(url), 1000)
          } catch (err) { api.ui.toast(String(err)) }
        }

        closeBtn.addEventListener('click', onClose)
        copyBtn.addEventListener('click', onCopy)
        dlBtn.addEventListener('click', onDownload)
        container.append(closeBtn, copyBtn, dlBtn, statusEl)
        void refresh()
        return () => {
          closeBtn.removeEventListener('click', onClose)
          copyBtn.removeEventListener('click', onCopy)
          dlBtn.removeEventListener('click', onDownload)
        }
      },
    }))

    return () => { for (const fn of cleanups.reverse()) fn() }
  },
})
\`\`\`

### CLI 模板与 Desktop 说明

- DSH Web 可先用命令生成基于 \`api.ui.registerSurface\` 的模板：\`dsh plugin --profile web exec dsh-mobile extension create <id> --name "<名称>"\`（模板注册的 \`page\` 表面默认隐藏，需自行补一个常驻入口按钮；若 \`<id>\` 长度 60–64，请改短模板里的 \`surface.id\` 以防超过 64 字符），再在模板上修改。
- Desktop 请在上方实际定制目录创建文件，不要误改 Web profile。

## 4. 专项规则：附件与文件拖放

附件功能优先复用 DSH 自带的文件上传。扩展若需向输入框模拟文件拖放，\`dataTransfer\` 除了 \`files\`，还须有可迭代的 items（DataTransferItemList），文件项应提供 \`kind\`、\`type\` 和 \`getAsFile()\`；不能只拼一个 \`files\` 数组。原生 \`DataTransfer\` / \`DragEvent\` 可用时优先使用，并通过 \`items.add(file)\` 填充文件；还要验证 \`effectAllowed / dropEffect\` 能否按投递逻辑读写，不能只检查构造函数是否存在。不完整的 WebView 需要保留这些能力的兼容实现。dragover 接受或事件派发成功不代表附件已加入，须检查 DSH 输入框草稿中的附件与解码后的图片预览；不要用电脑端附件目录的文件数量或修改时间代替这项验证。

## 5. 安全约束与完成前自检

安全约束：
- \`host.mjs\` 拥有电脑用户的完整权限，绝不能放入不可信代码，也不要让手机端无条件执行任意命令。
- \`in-process\` 的同步阻塞会卡住网关事件循环，超时不能打断；Worker 可约束 JavaScript 阻塞，但不是安全沙箱，不约束全部原生内存，也不回滚副作用。两种模式都应响应 \`signal\`，避免编写不可取消的同步循环。
- Worker 终止后其他未完成调用会失败，已开始的操作不会自动重试。相同内容的停止实例需要操作者在电脑端「移动访问 → 扩展需要重启」中确认恢复；不要通过无意义改文件或自动重放原动作实现恢复。
- 所有改动只限上方「定制目录」，不要动 DeepSeek Harness 源码。

完成前请自检：
- 改动涉及 \`mobile.js\` 或扩展的 \`mobile.js\` / \`host.mjs\` 时，先做语法检查再保存（如 \`node --check <file>\`；注意 \`mobile.js\` 在浏览器以普通 \`<script>\` 运行，禁止使用 \`import\`/\`export\`）。
- 改动 DSH 现有界面后尽可能在实际已配对手机页面核对效果；无法观察运行页面时，明确告诉用户尚未实测。
- 创建或修改扩展后，确认 \`extension.json\` 的 \`schemaVersion\` 为 \`1\`、无未知字段、\`id\` 与目录名一致、且 \`id\` 匹配 \`^[a-z][a-z0-9-]{0,63}$\`。
- 若扩展注册了 \`page\` / \`overlay\`，确认同时提供了可见入口（如 \`header-action\` / \`composer-dock\`）来调用 \`api.ui.open(...)\`；\`host.mjs\` 动作不要返回 \`undefined\`。
- 扩展的 \`host.mjs\` 若在完成前无法激活，先修正而不是留下损坏的扩展。
- 完成后检查自己实际写入了哪些文件，向用户简要说明改了什么、手机端会有什么变化。`
