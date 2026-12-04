/** Packed Chrome Web Push: real Gateway, settings, and worker, with an isolated FCM boundary. */
import assert from 'node:assert/strict'
import { createECDH, createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { access, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import selfsigned from 'selfsigned'
import { createMobileProfile, dismissOnboarding, launchDsh, openMobileSettings, openPairing,
  pairMobilePage, removeTemporaryRoot, sanitized, within } from './mobile-boot-fixture.mjs'
import { completeSmoke } from './negative-control.mjs'
import { installPackedBundle } from './packed-profile.mjs'
import { createPushIntegrationFixture, packPushIntegrationFixture } from './push-integration-fixture.mjs'
import { readTransportEvidence } from './push-evidence-reader.mjs'

const PREFIX = 'dsh-mobile-chrome-push-'
const HOST = 'chrome-push.dsh-smoke.test'
const SCOPE = '/mobile-access/push/worker/'
const SCRIPT = `${SCOPE}sw.js`
const PUSH = '/mobile-access/push/'
const WAIT = 30_000
const NEGATIVE = 'Scoped Chrome worker negative control detected'
// Same reviewed runtime allowlist as the packed Apple lane and public-contract lane.
const VERSIONS = ['0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.5', '0.2.2-alpha.3', '0.2.2-rc.1', '0.2.2-rc.2']
const repository = fileURLToPath(new URL('../', import.meta.url))
const preloads = ['network-guard', 'transport', 'preflight'].map(name =>
  `--import=${new URL(`./push-integration-${name}.mjs`, import.meta.url).href}`).join(' ')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

async function poll(read, accepts, label, ms = WAIT) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const value = await within(Promise.resolve().then(read), Math.max(1, deadline - Date.now()), () => `Timed out reading ${label}`)
    if (accepts(value)) return value
    await delay(50)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function liveEvidence(file) {
  try { return await readTransportEvidence(file) }
  catch (error) { if (!(error instanceof SyntaxError)) throw error }
}

async function configureHttps(root, home) {
  const leaf = await selfsigned.generate([{ name: 'commonName', value: HOST }], {
    algorithm: 'sha256', keyType: 'ec', curve: 'P-256', days: 1,
    extensions: [{ name: 'basicConstraints', cA: false }, { name: 'subjectAltName', altNames: [{ type: 2, value: HOST }] },
      { name: 'keyUsage', digitalSignature: true }, { name: 'extKeyUsage', serverAuth: true }],
  })
  const cert = new X509Certificate(leaf.cert)
  assert.equal(cert.checkHost(HOST), HOST)
  const certFile = join(root, 'chrome-fixture-cert.pem'), keyFile = join(root, 'chrome-fixture-key.pem')
  await writeFile(certFile, leaf.cert, { mode: 0o600 })
  await writeFile(keyFile, leaf.private, { mode: 0o600 })
  const config = { tls: { mode: 'provided', certFile, keyFile }, publicAuthorities: [HOST] }
  const patchFile = join(home, 'profiles', 'web', 'cordis.patch.yml')
  const patch = JSON.parse(await readFile(patchFile, 'utf8'))
  Object.assign(patch.find(entry => entry.id === 'mobile-access').config, config)
  await writeFile(patchFile, JSON.stringify(patch), { mode: 0o600 })
  const setupFile = join(home, 'mobile-access', 'setup.json')
  await writeFile(setupFile, JSON.stringify({ ...JSON.parse(await readFile(setupFile, 'utf8')), ...config }), { mode: 0o600 })
  return createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64')
}

/** Chromium resolves no Internet names. Its only allowed proxy tunnel is the owned Gateway. */
function createProxy() {
  const server = createServer((_request, response) => response.writeHead(403).end())
  const sockets = new Set()
  let authority, port, connectCount = 0
  const attach = socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  }
  server.on('connection', attach)
  server.on('connect', (request, client, head) => {
    if (authority === undefined || request.url !== authority) { client.destroy(); return }
    connectCount++
    const remote = connect(port, '127.0.0.1')
    attach(remote)
    for (const socket of [client, remote]) {
      socket.on('error', () => { client.destroy(); remote.destroy() })
      socket.once('close', () => { client.destroy(); remote.destroy() })
    }
    remote.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) remote.write(head)
      client.pipe(remote).pipe(client)
    })
  })
  return {
    listen: async () => {
      await new Promise((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes) })
      return `http://127.0.0.1:${server.address().port}`
    },
    allowGateway: url => {
      assert.equal(url.protocol, 'https:'); assert.equal(url.hostname, HOST)
      port = Number(url.port)
      assert(port > 0)
      authority = url.host
    },
    tunnels: () => connectCount,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      if (server.listening) await within(new Promise((yes, no) => server.close(error => error ? no(error) : yes())),
        5_000, () => 'Owned browser proxy did not close')
    },
  }
}

async function setAndroidChrome(session) {
  await session.send('Network.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
    userAgentMetadata: { brands: [{ brand: 'Google Chrome', version: '140' }], platform: 'Android', platformVersion: '15.0.0',
      architecture: '', model: 'Pixel 9', mobile: true, bitness: '' },
  })
}

function stubSubscription(page, subscription) {
  return page.addInitScript(subscription => {
    if (location.protocol !== 'https:') return
    const key = 'dsh-chrome-push-smoke-subscription'
    const countKey = `${key}-calls`
    const read = () => {
      const encoded = localStorage.getItem(key)
      if (!encoded) return null
      return {
        ...subscription,
        expirationTime: null,
        options: { userVisibleOnly: true, applicationServerKey: Uint8Array.from(atob(encoded), c => c.charCodeAt(0)).buffer },
        toJSON: () => ({ ...subscription, expirationTime: null }),
        unsubscribe: async () => { throw new Error('Chrome smoke must not unsubscribe') },
      }
    }
    // Stub only the external subscription boundary. Registration, showNotification and
    // notification records are real. Native permission is granted by Chromium in this context.
    Object.defineProperties(PushManager.prototype, {
      getSubscription: { configurable: true, value: async () => read() },
      subscribe: { configurable: true, value: async options => {
        if (navigator.userActivation?.isActive !== true || options.userVisibleOnly !== true
          || new Uint8Array(options.applicationServerKey).length !== 65) throw new Error('Invalid Chrome enrollment gesture or options')
        localStorage.setItem(countKey, String(Number(localStorage.getItem(countKey)) + 1))
        localStorage.setItem(key, btoa(String.fromCharCode(...new Uint8Array(options.applicationServerKey))))
        return read()
      } },
    })
  }, subscription)
}

function workers(page) {
  return page.evaluate(async () => ({
    registrations: (await navigator.serviceWorker.getRegistrations()).map(registration => ({ scope: registration.scope,
      script: registration.active?.scriptURL ?? null, state: registration.active?.state ?? null })),
    controller: navigator.serviceWorker.controller?.scriptURL ?? null,
    caches: await caches.keys(),
    subscribeCalls: Number(localStorage.getItem('dsh-chrome-push-smoke-subscription-calls')),
  }))
}

function jsonRequest(page, path, input) {
  return page.evaluate(async ({ path, input }) => {
    const response = await fetch(path, { ...(input === undefined ? {} : { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }), signal: AbortSignal.timeout(10_000) })
    return { status: response.status, body: await response.json() }
  }, { path, input })
}

function observeResponse(page, origin, path, method = 'POST') {
  return page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.origin === origin && url.pathname === path && response.request().method() === method
  }, { timeout: WAIT })
}

async function clickAndRead(page, button, origin, path) {
  const [response] = await Promise.all([observeResponse(page, origin, path), button.click()])
  return response
}

async function observeTapHandler(worker, tag) {
  // A synthetic NotificationEvent cannot grant Chromium's native click activation.
  // Observe the real packed handler's openWindow argument, then test navigation separately.
  return worker.evaluate(async tag => {
    const [notification] = await self.registration.getNotifications({ tag })
    if (!notification || typeof NotificationEvent !== 'function') throw new Error('Chromium did not retain the worker notification')
    const original = self.clients.openWindow
    const own = Object.getOwnPropertyDescriptor(self.clients, 'openWindow')
    const targets = []
    try {
      Object.defineProperty(self.clients, 'openWindow', { configurable: true, value: async target => { targets.push(target); return null } })
      const event = new NotificationEvent('notificationclick', { notification })
      const pending = []
      Object.defineProperty(event, 'waitUntil', { value: promise => pending.push(promise) })
      self.dispatchEvent(event)
      await Promise.all(pending)
      return { targets, handled: pending.length, notificationClosed: (await self.registration.getNotifications({ tag })).length === 0 }
    } finally {
      if (own === undefined) delete self.clients.openWindow
      else Object.defineProperty(self.clients, 'openWindow', own)
      if (self.clients.openWindow !== original) throw new Error('Worker click probe did not restore openWindow')
    }
  }, tag)
}

async function deliverInWorker(worker, document) {
  // Chromium's CDP delivery command acknowledges before its notification settles.
  // A script-constructed PushEvent cannot call native waitUntil, so retain the
  // promises on this event alone. The packed listener and showNotification stay real.
  return within(worker.evaluate(async ({ data, tag }) => {
    const pending = []
    const event = new PushEvent('push', { data })
    Object.defineProperty(event, 'waitUntil', { value: promise => pending.push(promise) })
    self.dispatchEvent(event)
    await Promise.all(pending)
    const notifications = (await self.registration.getNotifications({ tag }))
      .map(({ title, body, lang, tag, data }) => ({ title, body, lang, tag, data }))
    return { waitUntilCalls: pending.length, notifications }
  }, { data: JSON.stringify(document), tag: document.notification.tag }), WAIT, () => 'Timed out dispatching push in the packed worker')
}

async function run(negative) {
  assert(process.env.DSH_BOOT_SMOKE_BIN && process.env.DSH_BOOT_SMOKE_MOBILE_TARBALL,
    'Set DSH_BOOT_SMOKE_BIN and DSH_BOOT_SMOKE_MOBILE_TARBALL to owned runtime and exact candidate files')
  const binary = resolve(process.env.DSH_BOOT_SMOKE_BIN), tarball = resolve(process.env.DSH_BOOT_SMOKE_MOBILE_TARBALL)
  for (const path of [binary, tarball]) assert((await lstat(path)).isFile(), 'Expected an explicit regular runtime/tarball file')
  const dshVersion = createRequire(binary)('@deepseek-ai/dsh/package.json').version
  assert(VERSIONS.includes(dshVersion), `Unsupported push contract runtime: ${dshVersion}`)
  // Hash and install one owned copy, so the receipt names exactly what pnpm reads.
  // tmpdir() keeps the path short: pnpm rejects long worktree paths (ERR_PNPM_ENAMETOOLONG).
  const staging = await mkdtemp(join(tmpdir(), PREFIX))
  const candidate = join(staging, 'candidate.tgz')
  await copyFile(tarball, candidate)
  const tarballSha256 = sha256(await readFile(candidate))
  const root = await mkdtemp(join(tmpdir(), PREFIX))
  const failures = []
  let dsh, browserServer, proxy, guardFile, transportFile, expectedSends, guardAttested = false, observed = false, summary
  let stage = 'install'
  const nonce = randomBytes(24).toString('hex'), fixtureNonce = randomBytes(24).toString('hex')
  const endpoint = `https://fcm.googleapis.com/wp/${nonce}`
  const publicReceipt = { dshVersion, tarballSha256 }
  try {
    const home = await createMobileProfile(root, { tarball: candidate, dshBin: binary, packageStoreDirectory: join(root, 'pnpm-store') })
    const fixture = await createPushIntegrationFixture({ root })
    const packed = await packPushIntegrationFixture({ fixture, root, repository })
    const profile = join(home, 'profiles', 'web')
    await installPackedBundle(packed.tarball, profile, { dshBin: binary })
    const installed = join(profile, 'node_modules', 'dsh-mobile')
    const load = createRequire(join(installed, 'package.json'))
    const manifest = load('dsh-mobile/package.json')
    assert.equal(manifest.name, 'dsh-mobile')
    publicReceipt.mobileVersion = manifest.version
    const asset = join(installed, 'assets', 'mobile-push', 'sw.js')
    const packedBytes = await readFile(asset)
    publicReceipt.workerSha256 = sha256(packedBytes)
    // Only vary the installed, copied asset in the deliberately broken profile.
    if (negative) {
      const ownedProfile = await realpath(profile)
      const installedAsset = await realpath(asset)
      assert.equal(installedAsset, join(ownedProfile, 'node_modules', 'dsh-mobile', 'assets', 'mobile-push', 'sw.js'))
      assert((await lstat(asset)).isFile())
      await rename(asset, join(root, 'missing-worker-negative-sw.js'))
      await assert.rejects(access(asset), { code: 'ENOENT' })
    }
    const spki = await configureHttps(root, home)
    const control = join(home, 'push-integration-control.json')
    const result = join(home, 'push-integration-fixture-result.json')
    const state = join(home, 'mobile-access', 'mobile-push', 'push-state.json')
    guardFile = join(root, 'guard.json')
    transportFile = join(root, 'transport.json')
    const preflightFile = join(root, 'preflight.json')
    const temporary = join(root, 'tmp')
    await mkdir(temporary)
    const ownedEnv = { HOME: home, USERPROFILE: home, TMPDIR: temporary, TMP: temporary, TEMP: temporary }
    Object.assign(ownedEnv, process.platform === 'win32' ? { LOCALAPPDATA: home, APPDATA: home } : {})
    stage = 'owned host preflight'
    dsh = launchDsh(root, home, binary, [], { ...ownedEnv,
      NODE_OPTIONS: preloads, DSH_PUSH_TRANSPORT_NONCE: nonce, DSH_PUSH_TRANSPORT_PROVIDER: 'fcm',
      DSH_PUSH_TRANSPORT_EVIDENCE: transportFile, DSH_GUARD_TRIPWIRE_EVIDENCE: guardFile,
      DSH_GUARD_BOOTSTRAP_EVIDENCE: preflightFile, DSH_PUSH_FIXTURE_NONCE: fixtureNonce, DSH_PUSH_FIXTURE_CONTROL: control,
    })
    const desktopUrl = await dsh.ready()
    const preflight = await readTransportEvidence(preflightFile)
    assert.equal(preflight?.processId, dsh.pid)
    assert.equal(preflight.attested, true)
    const baseline = await readTransportEvidence(transportFile)
    assert.deepEqual([baseline.processId, baseline.dnsOwned, baseline.requestsAccepted, baseline.appleRequestsBlocked, baseline.fcmRequestsBlocked],
      [dsh.pid, 1, 0, 2, 2], 'FCM path/TLS and foreign-provider preflight did not complete')
    guardAttested = true
    await poll(() => liveEvidence(result), value => value?.phase === 'fixture-ready' && value.ok === true, 'public Host fixture')

    stage = 'browser launch and pairing'
    proxy = createProxy()
    const proxyServer = await proxy.listen()
    const browserEnv = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'LANG'].filter(key => process.env[key] !== undefined)
      .map(key => [key, process.env[key]]))
    // The headless shell reports Notification.permission=denied even with a CDP grant.
    // Full Playwright Chromium in headless mode retains native notification support.
    browserServer = await chromium.launchServer({ host: '127.0.0.1', channel: 'chromium', headless: true, timeout: WAIT, env: { ...browserEnv, ...ownedEnv },
      args: [`--proxy-server=${proxyServer}`, '--proxy-bypass-list=127.0.0.1',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-quic',
        `--ignore-certificate-errors-spki-list=${spki}`], })
    const browser = await chromium.connect(browserServer.wsEndpoint(), { timeout: WAIT })
    publicReceipt.chromium = browser.version()
    const newContext = async options => {
      const context = await browser.newContext({ locale: 'en-US', ...options })
      context.setDefaultTimeout(WAIT)
      // Best-effort update lookup is not part of this smoke. Never forward a model prompt.
      await context.route('**/api/mobile-access/release', route => route.abort('blockedbyclient'))
      await context.route('**/api/session/prompt', route => { promptAttempts++; return route.abort('blockedbyclient') })
      return context
    }
    let promptAttempts = 0
    const desktop = await (await newContext()).newPage()
    const pairUrl = await openPairing(desktop, desktopUrl, dsh.logs)
    const gateway = new URL(pairUrl)
    proxy.allowGateway(gateway)
    const origin = gateway.origin
    const phoneContext = await newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
    // Grant native permission without changing any page/worker Notification APIs.
    await phoneContext.grantPermissions(['notifications'], { origin })
    const phone = await phoneContext.newPage()
    const receiver = createECDH('prime256v1'); receiver.generateKeys()
    const auth = randomBytes(16).toString('base64url')
    await stubSubscription(phone, { endpoint, keys: { p256dh: receiver.getPublicKey().toString('base64url'), auth } })
    await setAndroidChrome(await phoneContext.newCDPSession(phone))
    let installationId, enrollments = 0
    phone.on('request', request => {
      const url = new URL(request.url())
      if (url.origin !== origin) return
      if (url.pathname === `${PUSH}config`) installationId = url.searchParams.get('installationId')
      if (url.pathname === `${PUSH}subscription` && request.method() === 'POST') enrollments++
    })
    await pairMobilePage(phone, pairUrl, dsh.logs)
    assert(proxy.tunnels() > 0, 'Phone traffic did not use the owned Gateway tunnel')
    await dismissOnboarding(phone)
    const devices = await jsonRequest(desktop, '/api/mobile-access/lan/devices')
    assert.equal(devices.status, 200)
    assert.equal(devices.body.devices.length, 1)
    const deviceId = devices.body.devices[0].id
    assert.match(deviceId, /^[a-f\d]{32}$/u)

    stage = 'scoped worker registration'
    const row = phone.locator('.dsh-mobile-settings_row').filter({ hasText: 'Web push notifications' })
    const button = name => row.getByRole('button', { name, exact: true })
    const openSettings = async () => {
      await openMobileSettings(phone)
      await row.waitFor({ state: 'visible' })
    }
    await openSettings()
    await button('Prepare browser').waitFor({ state: 'visible', timeout: 8_000 }).catch(async error => {
      const facts = await phone.evaluate(() => ({ secure: isSecureContext, ua: navigator.userAgent,
        hints: navigator.userAgentData?.toJSON(), permission: globalThis.Notification?.permission,
        pushManager: typeof globalThis.PushManager, worker: typeof navigator.serviceWorker?.register,
        native: globalThis.__DSH_MOBILE_NATIVE__ !== undefined, pagePush: typeof globalThis.pushManager }))
      throw new Error(`${error.message}\nChrome gate: ${JSON.stringify(facts)}; row=${await row.innerText()}`)
    })
    assert(installationId, 'Real settings did not request authenticated installation config')
    const before = await workers(phone)
    assert.deepEqual(before, { registrations: [], controller: null, caches: [], subscribeCalls: 0 })
    const initialPermission = await phone.evaluate(() => Notification.permission)
    assert.equal(initialPermission, 'granted')
    assert.equal(enrollments, 0)
    // Read the actual HTTP response separately from registration, pinning the fault or its shipped bytes.
    const script = await phone.evaluate(async path => {
      const response = await fetch(path, { cache: 'no-store', signal: AbortSignal.timeout(5_000) })
      return { status: response.status, contentType: response.headers.get('content-type'),
        digest: response.ok ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await response.arrayBuffer())),
          byte => byte.toString(16).padStart(2, '0')).join('') : null }
    }, SCRIPT)
    await button('Prepare browser').click()
    if (negative) {
      assert.equal(script.status, 500, 'Owned asset removal did not break the live worker script response')
      await row.getByText('Could not update push settings. Try again.', { exact: true }).waitFor({ state: 'visible' })
      assert.deepEqual(await workers(phone), before)
      assert.equal(await button('Enable').count(), 0)
      assert.equal(enrollments, 0)
      assert.equal(promptAttempts, 0)
      expectedSends = 0
      observed = true
      throw new Error(NEGATIVE)
    }
    assert.equal(script.status, 200)
    assert.equal(script.contentType, 'text/javascript; charset=utf-8')
    assert.equal(script.digest, publicReceipt.workerSha256)
    await button('Enable').waitFor({ state: 'visible' })
    const prepared = { registrations: [{ scope: origin + SCOPE, script: origin + SCRIPT, state: 'activated' }],
      controller: null, caches: [], subscribeCalls: 0 }
    assert.deepEqual(await workers(phone), prepared)
    assert.equal(enrollments, 0, 'Prepare must not enroll')
    assert.equal(await phone.evaluate(() => Notification.permission), initialPermission, 'Prepare changed browser permission')

    stage = 'authenticated enrollment and refresh'
    assert.equal((await clickAndRead(phone, button('Enable'), origin, `${PUSH}subscription`)).status(), 200)
    await button('Disable').waitFor({ state: 'visible' })
    const configPath = `${PUSH}config?installationId=${encodeURIComponent(installationId)}`
    const readConfig = () => jsonRequest(phone, configPath)
    assert.equal((await readConfig()).body.status, 'enabled')
    const afterEnable = { ...prepared, subscribeCalls: 1 }
    assert.deepEqual(await workers(phone), afterEnable)
    const savedInstallationId = installationId
    await phone.reload({ waitUntil: 'domcontentloaded' })
    await phone.locator('.dshm-shell').waitFor({ state: 'attached' })
    await dismissOnboarding(phone)
    await openSettings()
    await button('Disable').waitFor({ state: 'visible' })
    assert.deepEqual(await workers(phone), afterEnable)
    assert.equal(installationId, savedInstallationId)
    assert.equal(enrollments, 1)

    stage = 'controlled Host source and provider acceptance'
    const workspacePath = join(root, 'workspace')
    await mkdir(workspacePath)
    const workspace = await jsonRequest(desktop, '/api/workspace/create', { type: 'client-request', rpcId: randomUUID(),
      method: 'workspace/create', payload: { args: { request: { path: workspacePath } } } })
    assert.equal(workspace.body.result?.ok, true)
    const command = async (name, sessionId) => {
      const commandId = randomUUID()
      const temp = `${control}.${commandId}.tmp`
      await writeFile(temp, JSON.stringify({ nonce: fixtureNonce, command: name, commandId, sessionId, timeout: 120_000 }), { mode: 0o600 })
      await rename(temp, control)
      const response = await poll(() => liveEvidence(result), value => value?.commandId === commandId && value.phase !== 'starting', name)
      assert(response.ok, `Public Host fixture ${name} failed: ${response.errorCode ?? response.errorName ?? response.phase}`)
      if (name === 'emit-question') {
        assert.equal(response.targetSessionId, sessionId)
        assert.equal(response.questionRequestEvidence?.questionEntryCount, 1)
        assert.equal(response.askSettlementAtCapture?.outcome, 'pending')
      } else assert.equal(response.phase, 'question-closed')
    }
    const sessionId = `chrome-${fixtureNonce.slice(0, 12)}-${randomUUID()}`
    await command('emit-question', sessionId)
    const sent = await poll(() => liveEvidence(transportFile), value => value?.requestsAccepted === 1, 'owned synthetic FCM acceptance')
    assert.deepEqual(sent.acceptedRequest, { host: 'fcm.googleapis.com', path: `/wp/${nonce}`, method: 'POST',
      servername: 'fcm.googleapis.com', rejectUnauthorized: true, agent: false, pinnedLookup: true })
    await poll(() => liveEvidence(state), value => value?.receipts?.length === 1 && value.pending.length === 0, 'durable provider receipt')
    const ece = createRequire(load.resolve('web-push'))('http_ece')
    const payload = JSON.parse(ece.decrypt(Buffer.from(sent.bodyBase64, 'base64'), { privateKey: receiver, authSecret: auth, version: 'aes128gcm' }).toString('utf8'))
    const { title, body, lang, tag, navigate } = payload.notification
    const target = new URL(navigate)
    const reference = target.searchParams.get('mobile-push')
    assert.match(reference ?? '', /^[A-Za-z0-9_-]{1,256}$/u)
    assert.equal(target.href, `${origin}/?mobile-push=${reference}`)
    assert(!reference.includes(sessionId), 'Tap URL exposes the raw Session ID')
    assert.deepEqual({ title, body, lang }, { title: 'Input requested', body: 'A response needs your attention.', lang: 'en' },
      'Owned question must produce generic lock-screen copy, not fixture text')

    stage = 'packed Chromium worker delivery and click-handler observation'
    const worker = await poll(() => phoneContext.serviceWorkers().find(item => item.url() === origin + SCRIPT), Boolean,
      'actual packed Chromium worker target')
    assert.deepEqual(await deliverInWorker(worker, payload), { waitUntilCalls: 1,
      notifications: [{ title, body, lang, tag, data: { navigate } }] })
    assert.deepEqual(await within(observeTapHandler(worker, tag), WAIT, () => 'Timed out observing packed worker click handler'),
      { targets: [navigate], handled: 1, notificationClosed: true })
    const unsafeTag = `unsafe-${nonce}`
    const unsafe = await deliverInWorker(worker, { ...payload, notification: { ...payload.notification, tag: unsafeTag,
      navigate: `${navigate}&redirect=https%3A%2F%2Fforeign.smoke.test%2F` } })
    assert.equal(unsafe.waitUntilCalls, 1)
    assert.deepEqual(unsafe.notifications.map(record => record.data), [{ navigate: `${origin}/` }],
      'Worker retained unrelated data in a tap URL')
    assert.deepEqual(await within(observeTapHandler(worker, unsafeTag), WAIT, () => 'Timed out observing safe fallback click'),
      { targets: [`${origin}/`], handled: 1, notificationClosed: true })

    stage = 'anonymous, authenticated and expired-login navigation'
    const anonymous = await (await newContext()).newPage()
    await anonymous.goto(navigate, { waitUntil: 'domcontentloaded' })
    const loginUrl = new URL(anonymous.url())
    assert.equal(loginUrl.pathname, '/mobile-access/login')
    assert.deepEqual([...loginUrl.searchParams], [['return', target.pathname + target.search]])
    assert.equal((await jsonRequest(anonymous, `${PUSH}resolve`, { reference })).status, 401)
    // A Chrome notification opens a window, not the existing settings tab. Keep
    // settings available independently of the fixture's still-open question UI.
    const tapped = await phoneContext.newPage()
    await setAndroidChrome(await phoneContext.newCDPSession(tapped))
    const navigateAndResolve = async (expired = false) => {
      const watches = [observeResponse(tapped, origin, `${PUSH}resolve`)]
      if (expired) watches.push(observeResponse(tapped, origin, '/mobile-access/login', 'GET'),
        observeResponse(tapped, origin, '/mobile-access/auth/renew'))
      const [resolved, login, renewal] = await Promise.all([...watches, tapped.goto(navigate, { waitUntil: 'domcontentloaded' })])
      assert.equal(resolved.status(), 200)
      assert.equal((await resolved.json()).sessionId, sessionId)
      if (expired) {
        assert.equal(login.status(), 200)
        assert.deepEqual([...new URL(login.url()).searchParams], [['return', target.pathname + target.search]])
        assert.equal(renewal.status(), 200)
      }
      await tapped.waitForFunction(id => document.querySelector('[data-conversation-session]')?.getAttribute('data-conversation-session') === id
        && location.pathname === '/' && location.search === '', sessionId)
    }
    await navigateAndResolve()
    const cookies = await phoneContext.cookies([origin, `${origin}/mobile-access/auth/renew`])
    const sessionCookies = cookies.filter(cookie => cookie.httpOnly && cookie.path === '/' && cookie.value !== deviceId)
    assert(sessionCookies.length > 0)
    assert(cookies.some(cookie => cookie.httpOnly && cookie.path === '/mobile-access/auth/renew'))
    for (const { name, domain, path } of sessionCookies) await phoneContext.clearCookies({ name, domain, path })
    assert.equal((await jsonRequest(phone, `${PUSH}resolve`, { reference })).status, 401)
    await navigateAndResolve(true)
    await command('close-question')

    stage = 'disable and production revoke'
    const requireNoSend = async reason => {
      const newSessionId = `chrome-${fixtureNonce.slice(0, 12)}-${randomUUID()}`
      await command('emit-question', newSessionId)
      // An absence assertion needs a window: keep the public question open beyond the
      // 250ms attention debounce, then also check the drained child during teardown.
      await delay(1_500)
      assert.equal((await liveEvidence(transportFile))?.requestsAccepted, 1, `Host sent a newly triggered question after ${reason}`)
      // An unreadable snapshot must fail, not read as an empty queue.
      const queue = await liveEvidence(state)
      assert(Array.isArray(queue?.pending), `queue evidence must be readable with a pending array after ${reason}`)
      assert(!queue.pending.some(item => item.source?.sessionId === newSessionId), `queue must not contain the question triggered after ${reason}`)
      await command('close-question')
    }
    await openSettings()
    assert.equal((await clickAndRead(phone, button('Disable'), origin, `${PUSH}disable`)).status(), 200)
    await button('Enable').waitFor({ state: 'visible' })
    assert.equal((await readConfig()).body.status, 'disabled')
    assert.deepEqual(await workers(phone), afterEnable, 'Disable must retain the browser worker and subscription')
    await requireNoSend('Disable')
    assert.equal((await clickAndRead(phone, button('Enable'), origin, `${PUSH}subscription`)).status(), 200)
    await button('Disable').waitFor({ state: 'visible' })
    assert.equal((await readConfig()).body.status, 'enabled')
    assert.deepEqual(await workers(phone), afterEnable)
    assert.equal(enrollments, 2, 'Re-enable should reuse the existing browser subscription')
    const revoke = await jsonRequest(desktop, '/api/mobile-access/lan/devices/revoke', { deviceId })
    assert.equal(revoke.status, 200)
    assert.equal(revoke.body.revoked, true)
    assert.deepEqual((await jsonRequest(desktop, '/api/mobile-access/lan/devices')).body.devices, [])
    assert.equal((await readConfig()).status, 401)
    assert.equal((await jsonRequest(phone, `${PUSH}resolve`, { reference })).status, 401)
    await requireNoSend('device revocation')
    assert.equal(promptAttempts, 0)
    expectedSends = 1
    summary = { ...publicReceipt, provider: { synthetic201: 1, durableReceipt: true, nonOwnedFcmPathAndInvalidTlsBlocked: true,
      otherAppleProviderBlocked: true, hostProviderEgress: false },
    worker: { exactScope: SCOPE, pageControlled: false, rendering: 'synthetic PushEvent; Chromium notification record', subscribeCalls: 1 },
    tap: { handler: 'synthetic NotificationEvent; observed openWindow argument and close',
      navigation: 'authenticated and renewed login resolved the Session; anonymous denied', physical: 'untested' },
    refreshReenrollment: false, newSendAfterDisableOrRevoke: false, physicalProviderReceipt: 'untested' }
  } catch (error) {
    if (observed) failures.push(error)
    else failures.push(new Error(`Chrome push failed at ${stage}: ${sanitized(error.message)
      .replace(/([?&#]mobile-push=)[A-Za-z0-9_-]+/gu, '$1<opaque>').replaceAll(nonce, '<nonce>')}`))
  } finally {
    const clean = async task => { try { await task(); return true } catch (error) { failures.push(error); return false } }
    await clean(async () => {
      if (!browserServer) return
      try { await within(browserServer.close(), 10_000, () => 'Owned Chromium close timed out') }
      catch (error) { await within(browserServer.kill(), 5_000, () => 'Owned Chromium could not be killed'); throw error }
      assert(browserServer.process().exitCode !== null || browserServer.process().signalCode !== null, 'Owned Chromium process did not exit')
    })
    const child = browserServer?.process()
    const browserExited = !child || child.exitCode !== null || child.signalCode !== null
    const proxyClosed = await clean(() => proxy?.close())
    let hostExited = !dsh
    await clean(async () => {
      if (!dsh) return
      const exit = await within(dsh.close(), 20_000, () => 'Owned DSH process did not exit')
      hostExited = true
      assert.equal(exit.forced, false, 'Owned DSH required forced cleanup')
      if (expectedSends !== undefined) assert.equal(exit.code, 0, 'Owned DSH did not exit successfully')
    })
    if (hostExited && guardAttested) {
      await clean(async () => {
        const guard = await readTransportEvidence(guardFile)
        assert.equal(guard?.processId, dsh.pid)
        assert.equal(guard.facadeSyncEffective, true)
        assert.equal(guard.cjsPatchVisible, true)
        assert.deepEqual(guard.blocked, [], 'Unexpected network attempt reached the outer Host guard')
        for (const key of ['dnsBlocked', 'resolveBlocked', 'connectBlocked', 'httpBlocked', 'fetchBlocked', 'udpDnsBlocked']) assert.equal(guard[key], 0)
        if (expectedSends !== undefined) {
          const wire = await readTransportEvidence(transportFile)
          assert.deepEqual([wire?.processId, wire?.dnsOwned, wire?.requestsAccepted, wire?.appleRequestsBlocked, wire?.fcmRequestsBlocked],
            [dsh.pid, 1 + expectedSends, expectedSends, 2, 2], 'Unexpected provider attempt during owned Host lifetime')
        }
      })
    }
    if (browserExited && hostExited && proxyClosed) await clean(() => removeTemporaryRoot(root, PREFIX))
    // Nothing reads the staged copy once the profile exists; drop it even if root is retained.
    await clean(() => removeTemporaryRoot(staging, PREFIX))
  }
  if (observed && failures.length === 1) console.log(JSON.stringify({ ...publicReceipt, workerHttpStatus: 500,
    workerRegistered: false, authenticatedEnrollment: false }))
  completeSmoke(failures, negative ? NEGATIVE : undefined, observed)
  return { ...summary, cleanup: 'owned Chromium and DSH exited; proxy closed and profile removed' }
}

const args = process.argv.slice(2)
assert(args.length === 0 || (args.length === 1 && args[0] === '--negative-control-worker'), 'Expected no arguments or --negative-control-worker')
console.log(JSON.stringify(await run(args.length !== 0), null, 2))
