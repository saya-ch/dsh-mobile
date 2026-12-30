import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { EXTENSION_LIMITS, LEGACY_CUSTOM_ASSET_LIMIT } from '../src/extension-limits.js'
import { buildMobileGuide, type MobileGuideState } from '../src/mobile-guide.js'
import { WIDE_LAYOUT_ATTRIBUTE } from '../src/mobile-layout-attributes.js'
import { MOBILE_STATS_COLLAPSED_ATTRIBUTE } from '../src/mobile-stats-disclosure.js'

function guide(overrides: Partial<MobileGuideState> = {}): string {
  return buildMobileGuide({
    directory: 'C:/dsh/mobile-access',
    hasCustomCss: false,
    hasCustomJs: false,
    extensions: [],
    failedExtensionCount: 0,
    ...overrides,
  })
}

describe('buildMobileGuide', () => {
  it('injects the customization directory', () => {
    expect(guide()).toContain('C:/dsh/mobile-access')
  })

  it('reports present and absent override files distinctly', () => {
    expect(guide({ hasCustomCss: true, hasCustomJs: true })).toContain('mobile.css：存在')
    expect(guide({ hasCustomCss: true, hasCustomJs: true })).toContain('mobile.js：存在')
    const bare = guide()
    expect(bare).toContain('mobile.css：不存在')
    expect(bare).toContain('mobile.js：不存在')
  })

  it('distinguishes detected files from authenticated page activation', () => {
    const text = guide({ hasCustomCss: true, hasCustomJs: true })
    expect(text).toContain('已检测到文件，需在已配对页面验证加载')
    expect(text).not.toContain('当前生效的自定义')
    expect(text).toContain('普通 DSH 网页的登录凭据不等于移动配对凭据')
    expect(text).toContain('若扩展 manifest 返回 401/403，页面不会继续加载定制样式与脚本')
    expect(text).toContain('核对 Cookie 时只确认是否存在，不读取或公开其值')
  })

  it('lists installed extensions', () => {
    const text = guide({ extensions: [{ id: 'media-remote', name: '媒体遥控', version: '0.1.0' }] })
    expect(text).toContain('media-remote（媒体遥控 v0.1.0）')
  })

  it('notes when no extension is installed', () => {
    expect(guide()).toContain('已安装扩展：\n（无）')
  })

  it('reports actual execution and recovery status without describing every Host as a Worker', () => {
    const text = guide({ extensions: [
      { id: 'plain', name: 'Plain', version: '1', executionMode: 'in-process', executionState: 'ready' },
      { id: 'isolated', name: 'Worker', version: '1', executionMode: 'worker', executionState: 'unavailable' },
      { id: 'plugin-host', name: 'Plugin', version: '1' },
    ] })
    expect(text).toContain('plain（Plain v1） · in-process')
    expect(text).toContain('isolated（Worker v1） · worker · 当前不可用，需要显式重启扩展')
    expect(text).toContain('plugin-host（Plugin v1）\n')
    expect(text).toContain('Worker 中 api.context 只有 logger')
    expect(text).toContain('Desktop 请在上方实际定制目录创建文件')
    expect(text).toContain('不要通过无意义改文件或自动重放原动作实现恢复')
  })

  it('warns about failed hosts only when present', () => {
    const warned = guide({ failedExtensionCount: 1 })
    expect(warned).toContain('host 激活失败')
    expect(guide()).not.toContain('host 激活失败')
  })

  it('teaches how to restore defaults', () => {
    const text = guide()
    expect(text).toContain('恢复默认')
    expect(text).toContain('删除 mobile.css 与 mobile.js')
  })

  it('uses the running DSH frontend as a read-only reference for existing UI changes', () => {
    const text = guide()
    expect(text).toContain('若要调整 DSH 自带的输入框、侧栏或设置等现有界面')
    expect(text).toContain('专用移动页面或 ?frontend=stock')
    expect(text).toContain('只读核对运行页面的 DOM')
    expect(text).toContain('同版本前端源码')
    expect(text).toContain('没有源码时可查看已安装的客户端产物，不必下载源码')
    expect(text).toContain('只读查看不改变前述写入范围')
    expect(text).toContain('无法观察运行页面时，明确告诉用户尚未实测')
  })

  it('retains the static customization body', () => {
    const text = guide()
    expect(text).toContain('window.dshMobile?.register?.')
    expect(text).toContain('extension.json')
    expect(text).toContain('完成前请自检')
  })

  it('checks old overrides before using scoped selectors without hiding required actions implicitly', () => {
    const text = guide({ hasCustomCss: true })
    expect(text).toContain('先备份并在同一会话、方向和字号下对比有无该样式')
    expect(text).toContain('[data-dsh-mobile-session-header] [class*="_titleRow"]')
    expect(text).toContain('不要裸匹配整页')
    expect(text).toContain('不得把隐藏功能描述成折叠')
  })

  it('distinguishes complete file-drop data from confirmed draft attachments', () => {
    const text = guide()
    expect(text).toContain('优先复用 DSH 自带的文件上传')
    expect(text).toContain('可迭代的 items（DataTransferItemList）')
    expect(text).toContain('items.add(file)')
    expect(text).toContain('effectAllowed / dropEffect')
    expect(text).toContain('不能只检查构造函数是否存在')
    expect(text).toContain('dragover 接受或事件派发成功不代表附件已加入')
    expect(text).toContain('DSH 输入框草稿中的附件与解码后的图片预览')
    expect(text).toContain('不要用电脑端附件目录的文件数量或修改时间代替')
  })

  it('stays aligned with asset limits, client extension APIs, and published layout markers', () => {
    const text = guide()
    const kib = (bytes: number) => `${bytes / 1024} KiB`
    const mib = (bytes: number) => `${bytes / (1024 * 1024)} MiB`
    expect(text).not.toContain('$DSH_HOME')
    expect(text).not.toContain('installNativeMobileSurface')
    expect(text).not.toContain('非分层停靠规则依赖 JS resolver')

    expect(text).toContain('Android App（WebView）')
    expect(text).toContain('Windows 客户端（WebView2）')
    expect(text).toContain(`\`mobile.css\`：手机端样式（单文件上限 ${kib(LEGACY_CUSTOM_ASSET_LIMIT)}）`)
    expect(text).toContain(`\`mobile.js\`：手机端脚本（单文件上限 ${kib(LEGACY_CUSTOM_ASSET_LIMIT)}）`)
    expect(text).toContain(`\`extension.json\`：{"schemaVersion":1,"id":"<id>","name":"显示名","version":"0.1.0","description":"说明"}（上限 ${kib(EXTENSION_LIMITS.manifest)}`)
    expect(text).toContain(`\`host.mjs\`（上限 ${mib(EXTENSION_LIMITS.script)}）`)
    expect(text).toContain(`\`mobile.js\`（上限 ${mib(EXTENSION_LIMITS.script)}）`)
    expect(text).toContain(`\`mobile.css\`：手机端样式（可选，上限 ${kib(EXTENSION_LIMITS.css)}；无需在 \`extension.json\` 声明`)
    expect(text).toContain(`单文件 ${mib(EXTENSION_LIMITS.asset)}，最多 ${EXTENSION_LIMITS.assetFiles} 个文件，总计 ${mib(EXTENSION_LIMITS.assetBytes)}，最大目录深度 ${EXTENSION_LIMITS.assetDepth}，禁止符号链接与路径穿越`)

    const clientSource = readFileSync(new URL('../src/client.ts', import.meta.url), 'utf8')
    const placementLine = /type MobileSurfacePlacement = ([^\r\n]+)/u.exec(clientSource)?.[1]
    expect(placementLine).toBeDefined()
    const placements = [...placementLine!.matchAll(/'([^']+)'/gu)].map(match => match[1]!)
    const guidePlacementLine = /placement 支持 ([^：:\r\n]+)/u.exec(text)?.[1]
    expect(guidePlacementLine).toBeDefined()
    const guidePlacements = guidePlacementLine!.split('、').map(item => item.trim()).filter(Boolean)
    expect(new Set(guidePlacements)).toEqual(new Set(placements))

    const nativeFallbackLine = /return bridge === undefined \? \[([^\]]+)\]/u.exec(clientSource)?.[1]
    expect(nativeFallbackLine).toBeDefined()
    const nativeCaps = [...nativeFallbackLine!.matchAll(/'([^']+)'/gu)].map(match => match[1]!)
    for (const cap of nativeCaps) expect(text).toContain(cap)
    expect(text).toContain('`capabilities()` 固定返回全部 5 项')

    const extensionsSource = readFileSync(new URL('../src/extensions.ts', import.meta.url), 'utf8')
    const activationTimeoutMs = Number(/const HOST_ACTIVATION_TIMEOUT_MS = ([\d_]+)/u.exec(extensionsSource)?.[1]?.replaceAll('_', ''))
    const teardownTimeoutMs = Number(/const HOST_TEARDOWN_TIMEOUT_MS = ([\d_]+)/u.exec(extensionsSource)?.[1]?.replaceAll('_', ''))
    const localPollMs = Number(/const LOCAL_POLL_MS = ([\d_]+)/u.exec(extensionsSource)?.[1]?.replaceAll('_', ''))
    const localIdlePollMs = Number(/const LOCAL_IDLE_POLL_MS = ([\d_]+)/u.exec(extensionsSource)?.[1]?.replaceAll('_', ''))
    const defaultTimeoutMs = Number(/export const HOST_OPERATION_TIMEOUT_MS = ([\d_]+)/u.exec(extensionsSource)?.[1]?.replaceAll('_', ''))
    const maxTimeoutMs = Number(/export const HOST_OPERATION_TIMEOUT_MAX_MS = ([\d_]+)/u.exec(extensionsSource)?.[1]?.replaceAll('_', ''))
    expect(text).toContain(`激活超时 ${activationTimeoutMs / 1000} 秒`)
    expect(text).toContain(`卸载清理宽限 ${teardownTimeoutMs / 1000} 秒`)
    expect(text).toContain(`存在扩展时约 ${localPollMs / 1000} 秒、空闲时约 ${localIdlePollMs / 1000} 秒`)
    expect(text).toContain(`默认 ${defaultTimeoutMs / 1000} 秒`)
    expect(text).toContain(`1–${maxTimeoutMs} 的整数毫秒`)

    const visibleIntervalMs = Number(/options\.visibleIntervalMs \?\? ([\d_]+)/u.exec(clientSource)?.[1]?.replaceAll('_', ''))
    const hiddenIntervalMs = Number(/options\.hiddenIntervalMs \?\? ([\d_]+)/u.exec(clientSource)?.[1]?.replaceAll('_', ''))
    expect(text).toContain(`前台约 ${visibleIntervalMs / 1000} 秒、后台约 ${hiddenIntervalMs / 60_000} 分钟`)
    expect(clientSource).toContain('window.setTimeout(() => node.remove(), 2600)')
    expect(text).toContain('2.6 秒自动消失')

    for (const [placement, snippet] of [
      ['sidebar-action', 'top: calc(env(safe-area-inset-top) + 8px); left: 8px'],
      ['header-action', 'top: calc(env(safe-area-inset-top) + 8px); right: 8px'],
      ['composer-dock', 'bottom: calc(env(safe-area-inset-bottom) + 8px); left: 50%; transform: translateX(-50%)'],
      ['settings-section', 'inset: auto 8px calc(env(safe-area-inset-bottom) + 72px) 8px; max-height: 40vh; overflow: auto'],
    ] as const) {
      expect(clientSource).toContain(`'${placement}':`)
      expect(clientSource).toContain(snippet.replaceAll(': ', ':').replaceAll('; ', ';'))
      expect(text).toContain(snippet)
    }

    const gatewaySource = readFileSync(new URL('../src/gateway.ts', import.meta.url), 'utf8')
    const changePollMs = Number(/const EXTENSION_CHANGE_POLL_MS = ([\d_]+)/u.exec(gatewaySource)?.[1]?.replaceAll('_', ''))
    expect(text).toContain(`约 ${changePollMs / 1000} 秒内经变更流推送刷新`)
    const requestHeaderSet = /function extensionRequestHeaders[\s\S]*?new Set\(\[([^\]]+)\]\)/u.exec(gatewaySource)?.[1]
    expect(requestHeaderSet).toBeDefined()
    const requestHeaders = [...requestHeaderSet!.matchAll(/'([^']+)'/gu)].map(match => match[1]!)
    for (const header of requestHeaders) expect(text).toContain(`\`${header}\``)
    const responseHeaderRegex = /if \(!\/\^\(\?:([^)]+)\)\$\/iu\.test\(name\)/u.exec(gatewaySource)?.[1]
    expect(responseHeaderRegex).toBeDefined()
    const responseHeaders = responseHeaderRegex!.split('|')
    for (const header of responseHeaders) expect(text.toLowerCase()).toContain(`\`${header.toLowerCase()}\``)
    const mimeBlock = /function extensionContentType[\s\S]*?\{([\s\S]*?)\}\[extname/u.exec(gatewaySource)?.[1]
    expect(mimeBlock).toBeDefined()
    const mimeExts = [...mimeBlock!.matchAll(/'(\.[a-z0-9]+)':/gu)].map(match => match[1]!)
    for (const ext of mimeExts) expect(text).toContain(`\`${ext}\``)
    expect(gatewaySource).toContain('new ByteLimitTransform(4 * 1024 * 1024)')
    expect(text).toContain('包括流式响应在内，响应体均上限 4 MiB')

    expect(text).toContain('^[a-z][a-z0-9-]{0,63}$')
    expect(text).toContain('GET/HEAD/POST/PUT/PATCH/DELETE')
    expect(text).toContain('401/403')
    expect(text).toContain('x-dsh-mobile-csrf')
    expect(text).toContain('window.dshMobile?.register?.(({ root, document, window, request }) => { ... })')
    expect(text).toContain('--dsw-alias-bg-base')
    expect(text).toContain('--dsw-alias-bg-layer-1')
    expect(text).toContain('--dsw-alias-label-primary')
    expect(text).toContain('--dsh-content-font-size')
    expect(text).toContain('export default async function (api)')
    expect(text).toContain('api.schema')
    expect(text).toContain('api.effect')
    expect(text).toContain('不要返回 `undefined`')
    expect(text).toContain('必须在 `activate()` 返回／resolve 前完成调用')
    expect(text).toContain('初始 `hidden = true` 不可见')
    expect(text).toContain('必须传 `{ text: \'...\' }` 对象')
    expect(text).toContain('api.ui.registerSurface')
    expect(text).toContain('api.native.capabilities()')
    expect(text).toContain('api.native.invoke')
    expect(text).toContain('api.signal')
    expect(text).toContain('api.document')
    expect(text).toContain('api.window')
    expect(text).toContain("kind 可为 'exact' 或 'prefix'")
    expect(text).toContain('dsh-native-mobile-active')
    expect(text).toContain('?frontend=stock／预览页')
    expect(text).toContain(WIDE_LAYOUT_ATTRIBUTE)
    expect(text).toContain('data-rightbar-docked')
    expect(text).toContain('data-rightbar-fullscreen')
    expect(text).toContain('[data-pane="conversation"]')
    expect(text).toContain('[data-pane="sidebar"]')
    expect(text).toContain('[data-composer-card]::before')
    expect(text).toContain('data-dsh-mobile-composer-collapsed')
    expect(text).toContain(MOBILE_STATS_COLLAPSED_ATTRIBUTE)

    // Embedded JS snippets must be syntactically valid (classic script for mobile.js).
    const jsBlocks = [...text.matchAll(/```js\n([\s\S]*?)```/gu)].map(match => match[1]!)
    expect(jsBlocks.length).toBeGreaterThanOrEqual(3)
    for (const block of jsBlocks) {
      if (block.includes('export default')) continue
      expect(() => new Function(block)).not.toThrow()
    }
  })
})
