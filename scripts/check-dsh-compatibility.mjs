import { spawnSync } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { resolve } from 'node:path'

const arguments_ = process.argv.slice(2)
const unknownOptions = arguments_.filter(value => value.startsWith('--'))
if (unknownOptions.length > 0) throw new Error(`unknown option: ${unknownOptions[0]}`)
const sourceArguments = arguments_
if (sourceArguments.length > 1) throw new Error('pass exactly one DeepSeek Harness source directory')
const sourceRoot = resolve(sourceArguments[0] ?? process.env.DSH_SOURCE_ROOT ?? '')
if (sourceRoot === resolve('')) throw new Error('pass a DeepSeek Harness source directory')

async function json(path) {
  return JSON.parse(await readFile(resolve(sourceRoot, path), 'utf8'))
}

async function text(path) {
  return readFile(resolve(sourceRoot, path), 'utf8')
}

async function optionalText(path) {
  try {
    return await text(path)
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return undefined
    throw error
  }
}

async function optionalJson(path) {
  const source = await optionalText(path)
  return source === undefined ? undefined : JSON.parse(source)
}

async function sourceFilesUnder(relativeDirectory) {
  const pending = [resolve(sourceRoot, relativeDirectory)]
  const files = []
  while (pending.length > 0) {
    const directory = pending.pop()
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = resolve(directory, entry.name)
      if (entry.isDirectory()) pending.push(target)
      else if (entry.isFile() && /\.(?:ts|tsx)$/u.test(entry.name)) files.push(target)
    }
  }
  return files
}

function endsSettingsInject(source, offset) {
  // Consume trivia one piece at a time, so a terminator cannot backtrack into
  // a line comment or skip past the first closing delimiter of a block comment.
  const whitespaceOrLineComment = /(?:\s+|\/\/[^\r\n\u2028\u2029]*)/uy
  for (;;) {
    whitespaceOrLineComment.lastIndex = offset
    if (whitespaceOrLineComment.test(source)) {
      offset = whitespaceOrLineComment.lastIndex
    } else if (source.startsWith('/*', offset)) {
      const end = source.indexOf('*/', offset + 2)
      if (end === -1) return false
      offset = end + 2
    } else {
      // The supported literal ends here, not at the end of a larger expression.
      return /^(?:;|\b(?:export|import|const|let|function|class)\b|$)/u.test(source.slice(offset))
    }
  }
}

function hasSettingsRemoteInject(source) {
  const declaration = /(\bexport\s+const\s+)inject(\s*=\s*\[\s*'remote'\s*,\s*'remote[.:]settings'\s*\])/gu
  let binding = '__dshMobileSettingsInject'
  while (source.includes(binding)) binding += '_'
  const renamed = source.replace(declaration, (match, prefix, initializer, offset) =>
    endsSettingsInject(source, offset + match.length) ? `${prefix}${binding}${initializer}` : match)
  if (renamed === source) return false

  // Only a real top-level declaration creates the renamed binding. V8 resolves
  // this alias at syntax-check time, without loading imports or executing code.
  const input = stripTypeScriptTypes(`${renamed}\nexport { ${binding} as ${binding}Probe }\n`)
  const check = spawnSync(process.execPath, ['--check', '--input-type=module'], {
    input, stdio: ['pipe', 'ignore', 'ignore'], timeout: 2_000,
  })
  if (check.error) throw check.error
  return check.status === 0
}

const root = await json('package.json')

const runtimeManifest = await optionalJson('packages/client/runtime/package.json')
const webManifest = await optionalJson('packages/client/web/package.json')
const clientArchitecture = runtimeManifest !== undefined ? 'runtime-v1' : webManifest !== undefined ? 'renderer-v2' : undefined
if (clientArchitecture === undefined) {
  throw new Error('DSH exposes neither the supported runtime-v1 nor renderer-v2 client architecture')
}

const packages = [
  'packages/host/webserver/package.json',
  'packages/client/connection/package.json',
  'packages/client/ui-theme/package.json',
  'packages/client/ui-layout/package.json',
  'packages/client/ui-sidebar/package.json',
  'packages/client/ui-conversation/package.json',
  'packages/client/ui-input-trigger/package.json',
  'packages/client/ui-settings/package.json',
  'packages/client/ui-user-questions/package.json',
  ...(clientArchitecture === 'runtime-v1'
    ? ['packages/client/runtime/package.json']
    : [
        'packages/client/web/package.json',
        'packages/client/locale/package.json',
        'packages/client/ui-renderer/package.json',
        'packages/client/ui-session/package.json',
      ]),
]
for (const path of packages) {
  const manifest = await json(path)
  if (manifest.version !== root.version) throw new Error(`${path} version ${manifest.version} does not match DSH ${root.version}`)
}

const layout = await json('packages/client/ui-layout/package.json')
const layoutInject = layout.dsh?.client?.inject
const layoutProfiles = [
  ['@deepseek-ai/dsh-client-runtime', '@deepseek-ai/dsh-client-ui-theme'],
  [
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-renderer',
    '@deepseek-ai/dsh-client-ui-session',
    '@deepseek-ai/dsh-client-ui-theme',
  ],
]
if (!Array.isArray(layoutInject)
  || !layoutProfiles.some(profile => profile.every(dependency => layoutInject.includes(dependency)))) {
  throw new Error(`DSH layout exposes an unsupported dependency profile: ${JSON.stringify(layoutInject)}`)
}

const layoutSource = await text('packages/client/ui-layout/src/client/index.ts')
// The conversation panel lives in this keyed root slot since DSH 0.1.5 (it was
// its own root slot named 'conversation' before), and the dedicated mobile
// layout has to declare and dispatch the same slot. The root 'panelInfo'
// standard hook below is the other half of that contract: the mobile layout
// replaces this module, so it must publish the hook too or every usePanelInfo
// registration fails assembly.
for (const declaration of [
  "'sidebar': { kind: 'single', scope: 'root' }",
  "'main': { kind: 'keyed', scope: 'root' }",
  "'rightbar': { kind: 'single', scope: 'root' }",
  "'shell.overlay': { kind: 'list', scope: 'root' }",
  "ctx.reflect.provide('layout'",
]) {
  if (!layoutSource.includes(declaration)) throw new Error(`DSH layout contract changed: missing ${declaration}`)
}
// DSH rc.2 passes the layout service member; older releases use the shorthand.
const panelInfoHook = layoutSource.includes('ctx.slots.provideRoot({ hooks: { panelInfo } })')
  || layoutSource.includes('ctx.slots.provideRoot({ hooks: { panelInfo: layout.panelInfo } })')
if (!panelInfoHook) {
  throw new Error('DSH layout contract changed: missing panelInfo root hook')
}

const conversationSources = await Promise.all((await sourceFilesUnder('packages/client/ui-conversation/src/client/skeleton'))
  .map(path => readFile(path, 'utf8')))
if (!conversationSources.some(source => source.includes('data-conversation-scroll'))) {
  throw new Error('DSH conversation no longer exposes data-conversation-scroll')
}

// The Mobile shell decides whether a header belongs to a conversation from these two
// markers, and keys its session-only header rules on that decision. A rename upstream
// would not fail anything here otherwise: those rules would just stop matching, which
// is the silent kind of breakage #496 tracks.
for (const marker of ['data-conversation-header-leading', 'data-conversation-tabs']) {
  if (!conversationSources.some(source => source.includes(marker))) {
    throw new Error(`DSH conversation no longer exposes ${marker}`)
  }
}

const composerSources = await Promise.all((await sourceFilesUnder('packages/client/ui-conversation/src/client'))
  .map(path => readFile(path, 'utf8')))
for (const marker of ['data-composer-card', 'data-input-scroll', 'aria-haspopup="listbox"']) {
  if (!composerSources.some(source => source.includes(marker))) throw new Error(`DSH composer command contract changed: missing ${marker}`)
}
const triggerMenu = await text('packages/client/ui-input-trigger/src/client/MenuView.tsx')
if (!triggerMenu.includes('data-trigger-menu=""')) {
  throw new Error('DSH command menu no longer exposes data-trigger-menu')
}

// The preview-path copy affordance resolves the tapped node with closest(), so the
// marker has to stay on the PathLabel element that renders the path as its title.
// Both bindings are therefore asserted on one element, not as separate file strings.
// The whole block only applies to a source tree that has the preview header: older
// checkouts predate it, and the mobile bundle has no path-copy surface there.
const previewFrameSource = await optionalText('packages/client/ui-sidebar-documentpreview/src/client/PreviewFrame.tsx')
if (previewFrameSource !== undefined) {
  if (!/<PathLabel\b(?=[^>]*\bdata-textpreview-path\b)[^>]*>/u.test(previewFrameSource)) {
    throw new Error('DSH preview header no longer passes data-textpreview-path to PathLabel')
  }
  const deliverablesSources = await Promise.all((await sourceFilesUnder('packages/client/ui-deliverables/src/client'))
    .map(path => readFile(path, 'utf8')))
  if (!deliverablesSources.some(source => source.includes('data-changes-review'))) {
    throw new Error('DSH deliverables contract changed: missing data-changes-review')
  }
  // The rc.1 client entry moved PathLabel under src/client. Check the
  // implementation used by PreviewFrame, not a stale copy at the old path.
  const pathLabelSource = await text(previewFrameSource.includes('@deepseek-ai/dsh-client-ui-primitives/client')
    ? 'packages/client/ui-primitives/src/client/PathLabel.tsx'
    : 'packages/client/ui-primitives/src/PathLabel.tsx')
  if (!/<span\b(?=[^>]*\btitle=\{path\})(?=[^>]*\bdata-path-label\b)[^>]*>/u.test(pathLabelSource)) {
    throw new Error('DSH PathLabel no longer binds its title to the displayed path')
  }
  // The preview body reads through the workspace-files Remote, so a rename on
  // either side silently breaks every preview without touching the header. The
  // mobile smoke proves the runtime half; these strings keep the contract visible
  // before a real device run.
  const previewManifest = await json('packages/client/ui-sidebar-documentpreview/package.json')
  const previewInject = previewManifest.dsh?.client?.inject
  if (!Array.isArray(previewInject) || !previewInject.includes('@deepseek-ai/dsh-api-workspace-files')) {
    throw new Error('DSH document preview no longer depends on the workspace-files Remote')
  }
  const workspaceFilesSource = await text('packages/api/workspace-files/src/index.ts')
  for (const declaration of ["super(ctx, 'workspaceFiles')", 'async read(', 'async readBytes(', 'async stat(']) {
    if (!workspaceFilesSource.includes(declaration)) {
      throw new Error(`DSH workspace-files Remote contract changed: missing ${declaration}`)
    }
  }
  const gatewayClientSource = await text('packages/api/gateway/src/client/index.ts')
  if (!gatewayClientSource.includes("connection.rpc.call('/api', endpoint, { args: prepared.args }, prepared.signal)")) {
    throw new Error('DSH Gateway client no longer posts unary Remote calls as { args } over /api')
  }
}

const connectionSource = await text('packages/client/connection/src/client/index.ts')
if (!connectionSource.includes('readonly isLoopback: boolean')) {
  throw new Error('DSH connection trust contract changed: missing readonly isLoopback')
}
const locationTrust = 'pageLocation === undefined || isLoopbackHostname(pageLocation.hostname)'
if (!connectionSource.includes(locationTrust)) {
  throw new Error(`DSH connection trust contract changed: missing ${locationTrust}`)
}
if (clientArchitecture === 'renderer-v2') {
  if (!connectionSource.includes('transport?.ownsHost === true')) {
    throw new Error('DSH renderer-v2 Connection transport contract changed: missing transport Host ownership check')
  }
  const transportGlobal = connectionSource.includes('const transport = (globalThis as ClientTransportGlobal).__DSH_TRANSPORT__')
    || connectionSource.includes('const transport = globals.__DSH_TRANSPORT__')
  if (!transportGlobal) {
    throw new Error('DSH renderer-v2 Connection transport contract changed: missing global transport hook')
  }
  if (!connectionSource.includes('createWebConnectionRpc(transport?.fetch, transport?.openStream)')) {
    throw new Error('DSH renderer-v2 Connection transport contract changed: missing HTTP/WebSocket RPC carrier')
  }
}

const settingsSource = await text('packages/client/ui-settings/src/client/index.ts')
const settingsManifest = await json('packages/client/ui-settings/package.json')
const settingsInject = settingsManifest.dsh?.client?.inject
const directSettingsTrust = settingsSource.includes("connection.isLoopback ? 'host' : 'memory'")
const remoteSettingsTrust = settingsSource.includes("ctx.remote.$host.isLoopback ? 'host' : 'memory'")
const hostSettingsMirror = settingsSource.includes('const mirror = new SettingsDescribeMirror(ctx)')
  && settingsSource.includes('new ConfigForms(ctx, { mirror, schema })')
if (directSettingsTrust && !remoteSettingsTrust && !hostSettingsMirror) {
  if (!Array.isArray(settingsInject) || !settingsInject.includes('@deepseek-ai/dsh-client-connection')) {
    throw new Error('DSH settings trust contract changed: direct trust requires the Connection module')
  }
} else if (!directSettingsTrust && (remoteSettingsTrust !== hostSettingsMirror)) {
  if (clientArchitecture !== 'renderer-v2'
    || !Array.isArray(settingsInject)
    || !settingsInject.includes('@deepseek-ai/dsh-api-remotes')
    || settingsInject.includes('@deepseek-ai/dsh-client-connection')) {
    throw new Error('DSH settings trust contract changed: Remote Host facts require the renderer-v2 Remote dependency profile')
  }
  const remotesManifest = await json('packages/api/remotes/package.json')
  const gatewayManifest = await json('packages/api/gateway/package.json')
  for (const [manifest, label, required] of [
    [remotesManifest, 'Remote assembly', '@deepseek-ai/dsh-api-gateway'],
    [gatewayManifest, 'API Gateway', '@deepseek-ai/dsh-client-connection'],
  ]) {
    if (manifest.version !== root.version) throw new Error(`DSH ${label} version does not match DSH ${root.version}`)
    if (!Array.isArray(manifest.dsh?.client?.inject) || !manifest.dsh.client.inject.includes(required)) {
      throw new Error(`DSH ${label} trust dependency changed: missing ${required}`)
    }
  }
  const rendererManifest = await json('packages/client/ui-renderer/package.json')
  const rendererInject = rendererManifest.dsh?.client?.inject
  // The renderer now gets document styles from ctx.modules. That service can
  // precede Connection and Remote only when it comes from the boot Loader.
  const usesModules = Array.isArray(rendererInject) && rendererInject.length === 1
    && rendererInject[0] === '@deepseek-ai/dsh-client-modules'
  if (usesModules) {
    const modules = await optionalJson('packages/client/modules/package.json')
    const client = modules?.dsh?.client
    if (modules?.name !== rendererInject[0] || modules.version !== root.version
      || client?.platform !== 'web' || client.immediately !== true
      || !Array.isArray(client.inject) || client.inject.length !== 0) {
      throw new Error('DSH client modules bootstrap dependency changed')
    }
    const source = await optionalText('packages/client/modules/src/client/index.ts')
    if (!source?.includes("export const inject = ['loader']")
      || !source.includes('const modules = loader.internal')
      || !source.includes("ctx.reflect.provide('modules', modules)")) {
      throw new Error('DSH client modules bootstrap service changed')
    }
  } else if (rendererInject !== undefined && (!Array.isArray(rendererInject) || rendererInject.length !== 0)) {
    throw new Error('DSH UI renderer gained dependencies; authenticated trust ordering must be reviewed')
  }
  const rendererSource = await text('packages/client/ui-renderer/src/client/index.ts')
  const remotesSource = await text('packages/api/remotes/src/client/index.ts')
  const gatewaySource = await text('packages/api/gateway/src/client/index.ts')
  if (!hasSettingsRemoteInject(settingsSource)) {
    throw new Error('DSH settings Remote trust contract changed: missing remote.settings or remote:settings injection')
  }
  for (const [source, label, declarations] of [
    [rendererSource, 'UI renderer trust ordering', [
      usesModules ? "export const inject: string[] = ['modules']" : 'export const inject: string[] = []',
      'new SlotRegistry(ctx)',
    ]],
    [remotesSource, 'Remote assembly', ["export const inject = ['remote']", 'ctx.remote.$mount(contribution)']],
    [gatewaySource, 'API Gateway Host facts', [
      "export const inject = ['typert', 'connection']",
      "const connection = ctx.get('connection') as ConnectionHandle",
      'this.connection = connection',
      'get $host(): RemoteHostFacts',
      'this.hostFacts === undefined || this.hostFacts.home !== home',
      'this.hostFacts = { home, isLoopback: this.connection.isLoopback }',
    ]],
  ]) {
    for (const declaration of declarations) {
      if (!source.includes(declaration)) throw new Error(`DSH ${label} contract changed: missing ${declaration}`)
    }
  }
  if (hostSettingsMirror) {
    const mirrorSource = await text('packages/client/ui-settings/src/client/settings-mirror.ts')
    const formsSource = await text('packages/client/ui-settings/src/client/config-form.ts')
    if (mirrorSource.includes('this.persistence') || formsSource.includes('this.persistence')) {
      throw new Error('DSH settings Host-only persistence policy changed')
    }
    for (const [source, label, declarations] of [
      [mirrorSource, 'settings Host read', [
        'export class SettingsDescribeMirror',
        'constructor(private readonly ctx: ClientContext)',
        "status: 'idle'",
        'const response = await this.ctx.remote.settings.describe()',
      ]],
      [formsSource, 'settings Host write', [
        'export class ConfigFormController',
        'this.owner = ctx',
        'this.owner, { namespace: entryId }, this.mirror, this.schema,',
        'const response = await this.ctx.remote.settings.mutate(this.spec.namespace, ownedOps, revision)',
        'this.mirror.acceptView(response.value)',
        'await this.mirror.load()',
      ]],
    ]) {
      for (const declaration of declarations) {
        if (!source.includes(declaration)) throw new Error(`DSH ${label} contract changed: missing ${declaration}`)
      }
    }
  }
} else {
  throw new Error('DSH settings trust contract changed')
}

const sidebarSource = await text('packages/client/ui-sidebar/src/client/SidebarRoot.tsx')
if (!sidebarSource.includes('css.fallbackBrandName')) {
  throw new Error('DSH sidebar fallback brand changed: missing css.fallbackBrandName')
}
const localeEnglish = await optionalText('packages/client/locale/src/locales/en.ts')
if (!sidebarSource.includes('DSH Local Build') && !localeEnglish?.includes("'brand.localBuild': 'DSH Local Build'")) {
  throw new Error('DSH sidebar fallback brand changed: missing DSH Local Build')
}

const questions = await text('packages/client/ui-user-questions/src/client/QuestionComposer.tsx')
const planReview = await text('packages/client/ui-user-questions/src/client/PlanReviewPanel.tsx')
for (const marker of ['data-question-key', 'data-question-scroll']) {
  if (!questions.includes(marker)) throw new Error(`DSH question UI contract changed: missing ${marker}`)
}
for (const marker of ['data-plan-review-key']) {
  if (!planReview.includes(marker)) throw new Error(`DSH plan-review UI contract changed: missing ${marker}`)
}
// The scrollable plan-review body existed up to DSH 0.1.6-alpha.1; 0.1.6-alpha.2
// narrowed the panel to a short summary card without a scroll region. The mobile
// layout keeps its [data-plan-review-scroll] rule for older releases, so the
// marker is accepted when present but no longer required.

const hostInjections = await optionalText('packages/host/webserver/src/injections.ts')
const legacyModules = await optionalText('packages/client/modules/src/index.ts')
if (!hostInjections?.includes('globalThis[${name}] = ${value}')
  && !legacyModules?.includes('window.__DSH_BOOT__ = ${json}')) {
  throw new Error('DSH boot manifest uses an unsupported global injection syntax')
}

process.stdout.write(`DSH compatibility ok: ${root.version} (${clientArchitecture})\n`)
