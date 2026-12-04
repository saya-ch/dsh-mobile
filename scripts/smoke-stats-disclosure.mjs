#!/usr/bin/env node
/** Verify Mobile stats visibility against DSH's packed, real InputBar. */
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, stat, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { installPackedBundle, packBundle } from './packed-profile.mjs'
import { createMobileProfile, launchDsh, removeTemporaryRoot, openPairing, pairMobilePage, dismissOnboarding, observeWorkspaceStream, within, CLIENT_TIMEOUT_MS, sanitized } from './mobile-boot-fixture.mjs'

const repository = fileURLToPath(new URL('..', import.meta.url))
const dshBin = process.env.DSH_BOOT_SMOKE_BIN
assert(dshBin, 'Set DSH_BOOT_SMOKE_BIN to an installed DSH runtime')
const requirePinnedTooltip = process.env.DSH_STATS_SMOKE_REQUIRE_PINNED_TOOLTIP === 'true'
const requireSuppliers = process.env.DSH_STATS_SMOKE_REQUIRE_SUPPLIERS === 'true'
// Passing CI runs stay quiet; the same geometry reaches the failure message when it matters.
const debugDiagnostics = process.env.DSH_STATS_SMOKE_DEBUG === 'true'
const root = await mkdtemp(join(tmpdir(), 'dsh-mobile-stats-smoke-'))
const artifacts = process.env.DSH_STATS_SMOKE_ARTIFACTS === undefined
  ? join(repository, 'local', `stats-disclosure-smoke-${process.pid}-${Date.now()}`)
  : resolve(process.env.DSH_STATS_SMOKE_ARTIFACTS)
const fixtureName = 'dsh-mobile-stats-fixture'
const key = 'dsh-mobile.stats-collapsed'
const attribute = 'data-dsh-mobile-stats-collapsed'
const dockSelector = ':is([data-composer-dock],[class*="_dock"]:has([data-composer-stat]))'
const draft = 'Held composer draft for the statistics visibility check'
let dsh, browser, failure
let requestId = 0

// The sample extension owns only its public dock/right-slot contributions.
// Its identity and mount counters show that hiding the dock preserves the tree.
const fixtureClient = `window.__ModuleLoader__.load({id:${JSON.stringify(fixtureName)},factory:require=>{
 const {createElement:h,Fragment,useEffect}=require('react');
 const fixture={mounts:0,unmounts:0,activations:0};window.__dshStatsFixture=fixture;
 function StatsExtension(){useEffect(()=>{fixture.mounts++;return()=>fixture.unmounts++},[]);return h(Fragment,null,h('button',{id:'stats-fixture-action',type:'button','aria-label':'Fixture statistics action','aria-haspopup':'dialog','aria-expanded':'true',onClick:()=>fixture.activations++},'Fixture statistics'),h('div',{className:'_root_fixture','data-composer-stat':'extension'},h('button',{id:'stats-fixture-lookalike',className:'_trigger_fixture',type:'button','aria-label':'Extension dialog action','aria-haspopup':'dialog','aria-expanded':'true',onClick:()=>fixture.activations++},'Extension')))}
 function Neighbor(){return h('button',{id:'stats-fixture-neighbor',type:'button','aria-label':'Existing toolbar action',onClick:()=>fixture.activations++},'More')}
 function apply(ctx){ctx.effect(()=>{fixture.openSession=id=>ctx.uiWorkspace.openSession(id);fixture.hasSession=id=>ctx.sessions.list.getSnapshot().byId[id]!==undefined;fixture.setStatisticsMode=async mode=>{const form=ctx.get('configForms')?.get('ui-chat');if(form===undefined)return false;return await form.set('performanceUsage',mode)};const off=[ctx.slots.inject('conversation.composer.dock',()=>ctx.slots.register({name:'conversation.composer.dock',id:'stats-fixture-dock'},StatsExtension)),ctx.slots.inject('conversation.input.right',()=>ctx.slots.register({name:'conversation.input.right',id:'stats-fixture-neighbor',order:80},Neighbor))];return()=>{off.reverse().forEach(dispose=>dispose());delete window.__dshStatsFixture}})}
 return {inject:['slots','uiWorkspace','sessions'],apply};}});`

async function addFixture(home) {
  const directory = join(root, fixtureName)
  await mkdir(join(directory, 'lib'), { recursive: true })
  const manifest = {
    name: fixtureName,
    version: '1.0.0',
    type: 'module',
    main: './lib/index.mjs',
    exports: { '.': './lib/index.mjs', './package.json': './package.json', './client': './lib/client.js' },
    peerDependencies: { '@deepseek-ai/dsh-llm': '*' },
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web', inject: ['@deepseek-ai/dsh-client-ui-conversation'], immediately: true } },
  }
  await writeFile(join(directory, 'package.json'), `${JSON.stringify(manifest)}\n`)
  await writeFile(join(directory, 'lib', 'index.mjs'), `import {createUserMessage,createAssistantMessage} from '@deepseek-ai/dsh-llm';
export const inject=['webServer','sessionController','sessions'];
export function apply(ctx){ctx.effect(()=>ctx.webServer.register({kind:'exact',path:'/api/mobile-stats-fixture',handler:async(request,response)=>{
 if(request.method!=='POST'){response.writeHead(405);response.end();return}
 const id=new URL(request.url,'http://fixture.invalid').searchParams.get('id');
 const resolved=await ctx.sessionController.resolveAgent(id);
 if(resolved.agent===undefined){response.writeHead(409,{'Content-Type':'application/json'});response.end(JSON.stringify({error:resolved.error}));return}
 const session=resolved.agent.session;
 session.append('turn/start',{turn:1});
 session.append('user/message',createUserMessage({content:[{type:'text',text:'Owned statistics fixture sample'}],source:{kind:'user'}}),{surfaceOp:'append'});
 session.append('step/start',{turn:1,step:1});
 session.append('request/context',{provider:'deepseek',model:'stats-fixture-model',contextWindow:128000});
 session.append('assistant/message',{turn:1,step:1,message:createAssistantMessage({content:[{type:'text',text:'Owned statistics fixture response'}],source:{provider:'deepseek',model:'stats-fixture-model'}}),stream:[],usage:{inputTokens:32000,outputTokens:100,cacheReadTokens:1000}},{surfaceOp:'append'});
 session.append('step/end',{turn:1,step:1});session.append('turn/end',{turn:1,reason:{kind:'completed'}});
 await ctx.sessions.flush(session);
 response.writeHead(200,{'Content-Type':'application/json'});response.end(JSON.stringify({ok:true}));
}}))}
`)
  await writeFile(join(directory, 'lib', 'client.js'), `${fixtureClient}\n`)
  await writeFile(join(directory, 'cordis.patch.yml'), `${JSON.stringify([{ insert: [{ id: 'stats-disclosure-fixture', name: fixtureName }] }])}\n`)
  await installPackedBundle(await packBundle(directory, root), join(home, 'profiles', 'web'), { dshBin })
}

async function rpc(page, method, request) {
  const response = await page.evaluate(async ({ method, request, rpcId }) => {
    const result = await fetch(`/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: { request } } }),
      signal: AbortSignal.timeout(60000),
    })
    return { status: result.status, body: await result.json() }
  }, { method, request, rpcId: `stats-smoke-${++requestId}` })
  assert.equal(response.status, 200, 'DSH public request failed')
  assert.equal(response.body.result?.ok, true, 'DSH public request was rejected')
  return response.body.result.value
}

const frames = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
const toggle = page => page.locator('.dsh-mobile-stats-toggle')
const dock = page => page.locator(dockSelector).first()

async function state(page, collapsed, label, { persisted = true, hidden = collapsed, preference = collapsed } = {}) {
  await frames(page)
  const observed = await page.evaluate(({ key, attribute, dockSelector }) => {
    const button = document.querySelector('.dsh-mobile-stats-toggle')
    const dock = document.querySelector(dockSelector)
    return {
      marker: document.documentElement.getAttribute(attribute),
      expanded: button?.getAttribute('aria-expanded'),
      label: button?.getAttribute('aria-label'),
      dockDisplay: dock === null ? null : getComputedStyle(dock).display,
      foreignActivations: window.__dshStatsFixture?.activations,
      saved: (() => { try { return localStorage.getItem(key) } catch { return 'denied' } })(),
    }
  }, { key, attribute, dockSelector })
  // Every message carries the whole observation: these four values are read together and a bare
  // "page state marker" does not say which of them disagreed.
  const context = ` [marker=${String(observed.marker)} expanded=${String(observed.expanded)} dockDisplay=${String(observed.dockDisplay)} saved=${String(observed.saved)}]`
  if (observed.marker !== String(collapsed)) {
    // Which panel the control thinks is open, in the terms the product uses to decide it.
    const pending = await page.evaluate(selector => {
      const dock = document.querySelector(selector)
      return {
        dockFound: dock !== null,
        dialogs: [...document.querySelectorAll('[role="dialog"]')].map(node => ({
          connected: node.isConnected,
          positionAnchor: node.style.getPropertyValue('position-anchor').trim(),
        })),
        triggers: dock === null ? [] : [...dock.querySelectorAll('button[aria-haspopup="dialog"]')].map(node => ({
          expanded: node.getAttribute('aria-expanded'),
          anchorName: node.closest('[style*="anchor-name"]')?.style.getPropertyValue('anchor-name').trim() ?? null,
          stat: node.closest('[data-composer-stat],[data-composer-stats]') === null ? null : 'inside-a-stat',
        })),
        described: dock === null ? [] : [...dock.querySelectorAll('span[aria-describedby]')].map(node => ({
          describedBy: node.getAttribute('aria-describedby'),
        })),
      }
    }, dockSelector)
    console.log(`popup snapshot at "${label}": ${JSON.stringify(pending)}`)
  }
  assert.equal(observed.marker, String(collapsed), `${label}: page state marker${context}`)
  assert.equal(observed.expanded, String(!collapsed), `${label}: accessible expanded state${context}`)
  assert(observed.label?.length, `${label}: action label missing${context}`)
  assert.equal(observed.dockDisplay === 'none', hidden, `${label}: statistics dock visibility${context}`)
  assert.equal(observed.foreignActivations, 0, `${label}: hiding statistics invoked a third-party dock callback${context}`)
  if (persisted) assert.equal(observed.saved, String(preference), `${label}: saved preference${context}`)
  return observed
}

async function finishPopupHide(page, trigger, supplier, label) {
  void trigger
  void supplier
  // The control closes the panel it owns whether or not a supplier boundary exists, and no published
  // DSH writes one onto the element a popup hangs from. So this waits for that dismissal to finish
  // rather than repeating the close: a hide that does not complete is the failure being tested.
  await state(page, true, label)
}

async function assertToggleHitTarget(page, label) {
  const observed = await toggle(page).evaluate(node => {
    const rect = node.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
    return { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height, hit: hit === node || node.contains(hit) }
  })
  assert(observed.width >= 43.5 && observed.height >= 43.5, `${label}: toggle target is smaller than 44px`)
  const viewportWidth = await page.evaluate(() => innerWidth)
  assert(observed.x >= -0.5 && observed.right <= viewportWidth + 0.5, `${label}: toggle is outside the viewport`)
  assert(observed.hit, `${label}: toggle is covered at its center`)
}

async function openOwnedSession(page, sessionId) {
  await page.waitForFunction(id => typeof window.__dshStatsFixture?.openSession === 'function'
    && window.__dshStatsFixture.hasSession(id), sessionId, { polling: 100, timeout: CLIENT_TIMEOUT_MS })
  await page.evaluate(id => window.__dshStatsFixture.openSession(id), sessionId)
  await page.waitForFunction(id => document.querySelector('[data-conversation-session]')?.getAttribute('data-conversation-session') === id, sessionId, { polling: 100, timeout: CLIENT_TIMEOUT_MS })
}

try {
  assert((await stat(dshBin)).isFile(), 'DSH runtime entry is not a regular file')
  await access(dshBin, constants.R_OK)
  const configuredTarball = process.env.DSH_BOOT_SMOKE_MOBILE_TARBALL
  const tarball = configuredTarball === undefined ? await packBundle(repository, root) : resolve(configuredTarball)
  if (configuredTarball !== undefined) await access(tarball, constants.R_OK)

  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  const home = await createMobileProfile(root, {
    tarball,
    dshBin,
    extraPatches: [{ id: 'llm-deepseek', config: { models: [{ id: 'stats-fixture-model', name: 'Statistics fixture model', contextWindow: 128000, inputModalities: ['text'] }] } }],
  })
  await addFixture(home)
  dsh = launchDsh(root, home, dshBin)
  browser = await chromium.launch({ headless: true })

  const desktop = await browser.newPage({ locale: 'en-US' })
  const pairUrl = await openPairing(desktop, await dsh.ready(), dsh.logs)
  const createdWorkspace = await rpc(desktop, 'workspace/create', { path: workspace })
  const context = await browser.newContext({ viewport: { width: 393, height: 852 }, locale: 'en-US', isMobile: true, hasTouch: true, reducedMotion: 'reduce' })
  // The toolbar button is opt-in (General settings, off by default), so enable it
  // before the dedicated page loads; the smoke covers the button, not the row.
  await context.addInitScript(key => { try { localStorage.setItem(key, 'true') } catch {} }, 'dsh-mobile.stats-toggle.enabled')
  const browserErrors = []
  const promptRequests = []
  context.on('page', page => page.on('pageerror', error => browserErrors.push(sanitized(String(error)))))
  await context.route('**/api/session/prompt', async route => { promptRequests.push(true); await route.abort('blockedbyclient') })
  const phone = await context.newPage()
  await pairMobilePage(phone, pairUrl, dsh.logs)
  await dismissOnboarding(phone)
  assert.equal(await phone.evaluate(() => window.__DSH_MOBILE_FRONTEND__), 'dedicated', 'the page is not the dedicated Mobile frontend')
  assert.equal(await phone.locator('meta[name="dsh-mobile-gateway"][content="authenticated"]').count(), 1, 'the page is not Gateway-authenticated')

  const createdSession = await rpc(desktop, 'session/create', { workspaceId: createdWorkspace.workspace.workspaceId })
  const sessionId = createdSession.sessionId ?? createdSession.session?.sessionId
  assert(sessionId, 'owned fixture Session identity is missing')
  await openOwnedSession(phone, sessionId)
  const editor = phone.locator('[data-composer-input][contenteditable="true"]').first()
  await editor.waitFor({ state: 'visible', timeout: CLIENT_TIMEOUT_MS })
  await toggle(phone).waitFor({ state: 'visible', timeout: CLIENT_TIMEOUT_MS })
  const drawer = phone.locator('.dshm-drawer')
  if (await drawer.getAttribute('data-open') === 'true') await drawer.locator('button[data-dsh-mobile-toggle]').click()
  await phone.waitForFunction(() => document.querySelector('.dshm-drawer')?.getAttribute('data-open') === 'false')
  const seeded = await desktop.evaluate(async id => {
    const response = await fetch('/api/mobile-stats-fixture?id=' + encodeURIComponent(id), { method: 'POST', signal: AbortSignal.timeout(60000) })
    return { status: response.status, body: await response.json() }
  }, sessionId)
  assert.deepEqual(seeded, { status: 200, body: { ok: true } }, 'synthetic statistics sample could not be created')
  await openOwnedSession(phone, sessionId)
  await phone.locator('#stats-fixture-action').waitFor({ state: 'visible', timeout: CLIENT_TIMEOUT_MS })
  const contextTrigger = phone.locator(`${dockSelector} button[aria-haspopup="dialog"]`).filter({ has: phone.locator('svg circle') }).first()
  await contextTrigger.waitFor({ state: 'visible', timeout: CLIENT_TIMEOUT_MS })
  const contextSupplier = '@deepseek-ai/dsh-client-ui-conversation'
  const statisticsSupplier = '@deepseek-ai/dsh-client-ui-chat'
  const hasSuppliers = await contextTrigger.evaluate((node, supplier) => node.closest('[data-plugin]')?.getAttribute('data-plugin') === supplier, contextSupplier)
  if (requireSuppliers) assert(hasSuppliers, 'This lane requires native supplier metadata; ownership coverage must not silently skip')
  await editor.fill(draft)
  await phone.evaluate(() => { window.__statsOriginalEditor = document.querySelector('[data-composer-input]') })

  assert.equal(await phone.evaluate(storageKey => localStorage.getItem(storageKey), key), null, 'the preference was not initially absent')
  await state(phone, false, 'default visible', { persisted: false })
  await assertToggleHitTarget(phone, '393px viewport')
  await mkdir(dirname(artifacts), { recursive: true })
  await mkdir(artifacts, { recursive: false })
  await phone.screenshot({ path: join(artifacts, 'expanded.png') })
  const defaultDock = await dock(phone).evaluate(node => ({ contextButtons: node.querySelectorAll('button[aria-haspopup="dialog"]').length, extension: node.querySelector('#stats-fixture-action') !== null }))
  assert(defaultDock.contextButtons > 0 && defaultDock.extension, 'the real context control or dock extension did not mount')
  const detailsRule = await phone.addStyleTag({ content: 'html[data-smoke-details-open="true"] [data-dsh-mobile-center] :is([data-composer-dock],[class*="_dock"]:has([data-composer-stat])){display:flex!important}' })
  await phone.evaluate(() => document.documentElement.setAttribute('data-smoke-details-open', 'true'))

  await editor.focus()
  assert.equal(await contextTrigger.getAttribute('aria-expanded'), 'false', 'the Context panel did not start closed')
  await toggle(phone).tap()
  await state(phone, true, 'tap hide')
  assert.equal(await contextTrigger.getAttribute('aria-expanded'), 'false', 'hiding the dock opened its closed Context panel')
  await phone.screenshot({ path: join(artifacts, 'collapsed.png') })
  const previousDockStyle = await dock(phone).getAttribute('style')
  await dock(phone).evaluate(node => node.style.setProperty('display', 'block', 'important'))
  assert.equal(await dock(phone).evaluate(node => getComputedStyle(node).display), 'block', 'dock visibility negative control did not activate')
  await assert.rejects(state(phone, true, 'negative visible dock'), /statistics dock visibility/)
  await dock(phone).evaluate((node, style) => { if (style === null) node.removeAttribute('style'); else node.setAttribute('style', style) }, previousDockStyle)
  await state(phone, true, 'dock visibility rule restored')
  assert(await editor.evaluate(node => node === window.__statsOriginalEditor), 'the real editor remounted')
  assert.equal(await editor.textContent(), draft, 'hiding the dock changed the draft')
  assert.equal(await phone.locator('#stats-fixture-action').count(), 1, 'hiding the dock removed its extension')
  assert.equal(await phone.evaluate(() => window.__dshStatsFixture.unmounts), 0, 'hiding the dock unmounted its extension')
  assert(await editor.evaluate(node => node === document.activeElement), 'hiding the dock stole editor focus')
  assert.equal(await phone.locator('.dshm-drawer').getAttribute('data-open'), 'false', 'the composer operation changed the drawer')
  await toggle(phone).tap()
  await state(phone, false, 'tap show')
  assert.equal(await phone.evaluate(() => window.__dshStatsFixture.mounts), 1, 'showing the dock remounted its extension')
  await phone.evaluate(() => document.documentElement.removeAttribute('data-smoke-details-open'))
  await detailsRule.evaluate(node => node.remove())

  await contextTrigger.click()
  assert.equal(await contextTrigger.getAttribute('aria-expanded'), 'true', 'the DSH context panel did not open')
  const contextPortal = phone.locator('[role="dialog"]').filter({ hasText: /context/i }).last()
  await contextPortal.waitFor({ state: 'visible' })
  assert.equal(await contextPortal.evaluate((node, selector) => node.closest(selector) === null, dockSelector), true, 'the context panel is not a body portal')
  await toggle(phone).focus()
  await phone.keyboard.press('Enter')
  await finishPopupHide(phone, contextTrigger, contextSupplier, 'keyboard hide with context open')
  await state(phone, true, 'keyboard hide with context open')
  assert.equal(await contextTrigger.getAttribute('aria-expanded'), 'false', 'the existing DSH context trigger did not close')
  assert.equal(await contextPortal.count(), 0, 'the context portal remained after its dock was hidden')
  await phone.keyboard.press('Enter')
  await state(phone, false, 'keyboard show')

  const legacy = await phone.evaluate(() => {
    const root = document.querySelector('[data-dsh-mobile-center]')
    if (root === null) return null
    const dock = document.createElement('div')
    dock.className = 'stats_dock_fixture'
    // Deliberately the retired plural attribute: this fixture proves the dual-compatible dock
    // selector still recognises a dock that only carries the old marker. Do not "correct" it.
    dock.innerHTML = '<div data-composer-stats></div>'
    root.append(dock)
    return true
  })
  assert(legacy, 'the legacy selector fixture could not be attached')
  await toggle(phone).click()
  assert.equal(await phone.locator('.stats_dock_fixture').evaluate(node => getComputedStyle(node).display), 'none', 'legacy statistics dock stayed visible')
  await toggle(phone).click()
  assert.notEqual(await phone.locator('.stats_dock_fixture').evaluate(node => getComputedStyle(node).display), 'none', 'legacy statistics dock did not restore')
  await phone.locator('.stats_dock_fixture').evaluate(node => node.remove())

  await phone.evaluate(storageKey => {
    window.__statsStorageGet = Storage.prototype.getItem
    window.__statsStorageSet = Storage.prototype.setItem
    Storage.prototype.getItem = function (name) { if (name === storageKey) throw new DOMException('Fixture read denied', 'SecurityError'); return window.__statsStorageGet.call(this, name) }
    Storage.prototype.setItem = function (name, value) { if (name === storageKey) throw new DOMException('Fixture write denied', 'QuotaExceededError'); return window.__statsStorageSet.call(this, name, value) }
    window.dispatchEvent(new StorageEvent('storage', { key: storageKey }))
  }, key)
  await state(phone, false, 'storage read denied default', { persisted: false })
  await toggle(phone).click()
  await state(phone, true, 'storage write denied hide', { persisted: false })
  await toggle(phone).click()
  await state(phone, false, 'storage write denied show', { persisted: false })
  await phone.evaluate(() => { Storage.prototype.getItem = window.__statsStorageGet; Storage.prototype.setItem = window.__statsStorageSet })
  const resizePortal = phone.locator('[role="dialog"]').filter({ hasText: /context/i }).last()
  await contextTrigger.click()
  await resizePortal.waitFor({ state: 'visible' })
  await phone.setViewportSize({ width: 769, height: 720 })
  await frames(phone)
  assert.equal(await contextTrigger.getAttribute('aria-expanded'), 'true', 'wide resize closed a portal while the dock remained visible')
  await resizePortal.waitFor({ state: 'visible' })
  await phone.setViewportSize({ width: 393, height: 852 })
  await frames(phone)
  assert.equal(await contextTrigger.getAttribute('aria-expanded'), 'true', 'narrow resize closed a portal while statistics remained expanded')
  await contextTrigger.click()

  await phone.setViewportSize({ width: 768, height: 720 })
  await assertToggleHitTarget(phone, '768px boundary')
  await state(phone, false, '768px remains available')
  await toggle(phone).click()
  await state(phone, true, 'collapse at 768px')
  await phone.setViewportSize({ width: 769, height: 720 })
  await frames(phone)
  assert.equal(await toggle(phone).evaluate(node => getComputedStyle(node).display), 'none', 'the toggle remained visible above 768px')
  assert.notEqual(await dock(phone).evaluate(node => getComputedStyle(node).display), 'none', 'the mobile preference hid the wide-screen dock')
  await contextTrigger.click()
  assert.equal(await contextTrigger.getAttribute('aria-expanded'), 'true', 'collapsed wide dock could not open its context panel')
  const widePortal = phone.locator('[role="dialog"]').filter({ hasText: /context/i }).last()
  await widePortal.waitFor({ state: 'visible' })
  await phone.setViewportSize({ width: 768, height: 720 })
  await finishPopupHide(phone, contextTrigger, contextSupplier, 'resize with context open')
  await phone.waitForFunction(selector => {
    const trigger = Array.from(document.querySelectorAll(`${selector} button[aria-haspopup="dialog"]`)).find(node => node.querySelector('svg circle'))
    return trigger?.getAttribute('aria-expanded') === 'false'
  }, dockSelector, { polling: 50, timeout: CLIENT_TIMEOUT_MS })
  assert.equal(await widePortal.count(), 0, 'wide-open portal survived when a collapsed dock entered the mobile breakpoint')
  await state(phone, true, 'resize hides collapsed dock at 768px')
  await phone.setViewportSize({ width: 393, height: 852 })
  await state(phone, true, 'collapsed choice restored below breakpoint')

  const peer = await context.newPage()
  const peerStream = observeWorkspaceStream(peer)
  await peer.goto(phone.url(), { waitUntil: 'domcontentloaded', timeout: CLIENT_TIMEOUT_MS })
  await within(peerStream.baseline, CLIENT_TIMEOUT_MS, () => 'second page Workspace baseline missing')
  await openOwnedSession(peer, sessionId)
  await toggle(peer).waitFor({ state: 'visible', timeout: CLIENT_TIMEOUT_MS })
  await state(peer, true, 'second page reads saved choice')
  await toggle(phone).click()
  await peer.waitForFunction(name => document.documentElement.getAttribute(name) === 'false', attribute, { polling: 100, timeout: CLIENT_TIMEOUT_MS })
  await state(phone, false, 'page A expands before dialog test')
  await state(peer, false, 'page B receives expanded state')
  // Hold the real native close handler. A failed dismissal must retain its
  // anchor and the actual expanded state, and the same hide request can retry.
  await contextTrigger.click()
  await contextPortal.waitFor({ state: 'visible' })
  await contextTrigger.evaluate(node => {
    window.__statsBlockedCloses = 0
    window.__statsBlockClose = event => {
      if (!event.isTrusted && event.target === node) {
        window.__statsBlockedCloses++
        event.preventDefault()
        event.stopImmediatePropagation()
      }
    }
    document.addEventListener('click', window.__statsBlockClose, true)
  })
  await toggle(peer).click()
  await state(phone, false, 'failed close preserves anchor', { preference: true })
  assert.equal(await contextTrigger.getAttribute('aria-expanded'), 'true', 'the held native close unexpectedly completed')
  const firstCloses = await phone.evaluate(() => window.__statsBlockedCloses)
  // Exactly one attempt, with or without a supplier boundary: the control closes its own panel, and
  // the held handler proves it did so once rather than in a loop.
  assert.equal(firstCloses, 1, 'the owned close was not attempted exactly once')
  await toggle(phone).focus()
  await phone.keyboard.press('Enter')
  await state(phone, false, 'same hide request remains retryable', { preference: true })
  assert.equal(await phone.evaluate(() => window.__statsBlockedCloses), firstCloses + 1, 'a repeated hide did not retry the close exactly once')
  await phone.evaluate(() => document.removeEventListener('click', window.__statsBlockClose, true))
  await phone.keyboard.press('Enter')
  await finishPopupHide(phone, contextTrigger, contextSupplier, 'close retry released')
  await state(phone, true, 'successful close retry hides the dock')
  assert.equal(await contextPortal.count(), 0, 'retry hid the anchor before the original portal disappeared')
  await toggle(peer).click()
  await phone.waitForFunction(name => document.documentElement.getAttribute(name) === 'false', attribute, { polling: 100, timeout: CLIENT_TIMEOUT_MS })
  await state(phone, false, 'restore after close retry')
  const supportsNativeStatisticsMode = await phone.evaluate(() => window.__dshStatsFixture.setStatisticsMode('compact'))
  if (requirePinnedTooltip) assert(supportsNativeStatisticsMode, 'This lane requires the native statistics mode and pinned Tooltip coverage')
  // Compact mode does not guarantee a `usage` pill: UsagePill returns null without token usage,
  // and in compact mode also without a cache-hit percentage. Pinning is a property of the
  // Tooltip, not of one statistic, so take whichever pill this session rendered.
  if (supportsNativeStatisticsMode) {
    // Force the Tooltip to open by making its anchor actually overflow: `onlyWhenClipped` opens
    // only when the trigger, or a descendant, has scrollWidth > clientWidth. Both element types
    // are clipped because a PlainPill's Tooltip wraps a span and a DialogPill's wraps a button.
    // The rule is scoped by attributes the renderer writes; a marker set here would be replaced on
    // React's next commit, after which the locator below would match nothing.
    // The `usage` pill specifically: it is the one this fixture renders as a PlainPill whose label
    // overflows once clipped. `activity` is a different pill and does not pin here.
    const plainPill = '[data-composer-stat="usage"]'
    const staticReading = phone.locator(`${plainPill} > span`).first()
    // Wait for the compact-mode commit before touching the pill: the fixture's
    // `setStatisticsMode` returns as soon as the Host accepts the write, so the pill may not be
    // in the document yet. Querying here first would report that race as a false "not found".
    const rendered = await staticReading.waitFor({ state: 'attached', timeout: CLIENT_TIMEOUT_MS })
      .then(() => true, error => {
        if (error?.name === 'TimeoutError') return false
        throw error
      })
    assert(rendered, 'the statistics pill to clip was not found')
    await phone.evaluate(selector => {
      const style = document.createElement('style')
      // A fixed width, not a max-width: a cap only clips when the content happens to exceed it,
      // while a fixed width always makes scrollWidth exceed clientWidth.
      style.textContent = `${selector} > span, ${selector} > button`
        + ' {width:8px!important;min-width:0!important;max-width:8px!important;overflow:hidden!important}'
        + `${selector} > span > span, ${selector} > button > span`
        + ' {width:4px!important;max-width:4px!important;overflow:hidden!important;white-space:nowrap!important}'
      document.head.append(style)
    }, plainPill)
    // Measure before asserting: a dock left at `display:none` by a stale marker reports zero for
    // every width, and that reading is only useful if it was collected before the failing assert.
    const geometry = await staticReading.evaluate(node => {
      const box = node.getBoundingClientRect()
      const dock = node.closest('[data-composer-dock],[class*="_dock"]')
      return {
        width: Math.round(box.width), height: Math.round(box.height), top: Math.round(box.top),
        visibility: getComputedStyle(node).visibility,
        dockDisplay: dock === null ? 'no dock' : getComputedStyle(dock).display,
        marker: document.documentElement.getAttribute('data-dsh-mobile-stats-collapsed'),
      }
    })
    // `onlyWhenClipped` decides from the geometry at click time, so prove the overflow exists then
    // rather than assuming the stylesheet was enough. This separates "not clipped" from "clipped but
    // did not pin", which the pinning message alone cannot distinguish.
    const clipped = await staticReading.evaluate(node => [node, ...node.querySelectorAll('*')]
      .some(element => element instanceof HTMLElement && element.scrollWidth > element.clientWidth))
    assert(clipped, `the statistics pill was not clipped, so onlyWhenClipped cannot open its Tooltip; geometry: ${JSON.stringify(geometry)}`)
    if (debugDiagnostics) console.log(`statistics pill before click: ${JSON.stringify(geometry)}`)
    await staticReading.click()
    // Pinning is newer DSH behaviour: older runtimes still expose the reading
    // and the configuration form but never create a pinned portal. Probe for
    // the witnessed capability instead of assuming it from the form alone.
    const pinsTooltip = await phone.waitForFunction(
      () => document.querySelector('[data-composer-stat="usage"] [aria-describedby]') !== null,
      undefined, { polling: 100, timeout: 5000 },
    ).then(() => true, error => {
      if (error?.name === 'TimeoutError') return false
      throw error
    })
    if (requirePinnedTooltip) assert(pinsTooltip, 'This lane requires a pinned statistics Tooltip; missing pinning must not silently skip coverage')
    if (pinsTooltip) {
      const pinnedId = await staticReading.getAttribute('aria-describedby')
      assert(pinnedId, 'the real static reading did not link its Tooltip')
      assert.equal(await phone.locator(`[id="${pinnedId}"]`).getAttribute('role'), 'tooltip', 'static reading did not open a real Tooltip')
      assert.equal(await phone.locator(`[id="${pinnedId}"]`).getAttribute('data-pinned'), 'true', 'the real static Tooltip was not pinned')
      await toggle(peer).click()
      await finishPopupHide(phone, staticReading, statisticsSupplier, 'cross-page pinned Tooltip hide')
      await phone.waitForFunction(name => document.documentElement.getAttribute(name) === 'true', attribute, { polling: 100, timeout: CLIENT_TIMEOUT_MS })
      assert.equal(await phone.locator(`[id="${pinnedId}"]`).count(), 0, 'the real static Tooltip portal survived the cross-page hide')
      assert.equal(await editor.textContent(), draft, 'static Tooltip dismissal changed the draft')
      assert.equal(await phone.evaluate(() => window.__dshStatsFixture.unmounts), 0, 'static Tooltip dismissal unmounted the dock extension')
      await toggle(peer).click()
      await phone.waitForFunction(name => document.documentElement.getAttribute(name) === 'false', attribute, { polling: 100, timeout: CLIENT_TIMEOUT_MS })
      await staticReading.click()
      await phone.waitForFunction(() => document.querySelector('[data-composer-stat="usage"] [aria-describedby]') !== null)
      assert.equal(await staticReading.getAttribute('aria-describedby'), pinnedId, 'the original static Tooltip could not reopen')
      await staticReading.click()
      await phone.evaluate(() => {
        for (const style of document.querySelectorAll('style')) {
          if (style.textContent?.includes('overflow:hidden!important')) style.remove()
        }
      })
      await phone.evaluate(() => window.__dshStatsFixture.setStatisticsMode('detailed'))
      // Any dialog-style pill will do; which statistics render depends on the session's data.
      await phone.locator('[data-composer-stat] > button').first().waitFor({ state: 'attached', timeout: CLIENT_TIMEOUT_MS })
      console.log('PASS: real static statistics Tooltip closes across pages and reopens through its original anchor.')
    } else {
      // Leave the older runtime as it was, then continue with the dialog,
      // storage, reload and boundary coverage that this lane does support.
      if (await staticReading.getAttribute('aria-describedby') !== null) await staticReading.click()
      await phone.evaluate(() => {
        for (const style of document.querySelectorAll('style')) {
          if (style.textContent?.includes('overflow:hidden!important')) style.remove()
        }
      })
      await phone.mouse.move(1, 1)
      await frames(phone)
      await phone.evaluate(() => window.__dshStatsFixture.setStatisticsMode('detailed'))
      await phone.locator('[data-composer-stat]').first().waitFor({ state: 'attached', timeout: CLIENT_TIMEOUT_MS })
      console.log('This DSH runtime does not pin statistics Tooltips; pinned-portal coverage is skipped and dialog portal coverage still runs.')
    }
  } else {
    // `setStatisticsMode` now reports a rejected write as well as a missing form, so this branch
    // covers both: without the mode's own statistics the pinning probe cannot run either way.
    console.log('The native compact statistics mode is unavailable in this DSH runtime (no form, or the write was rejected); dialog portal coverage still runs.')
  }
  await contextTrigger.click()
  assert.equal(await contextTrigger.getAttribute('aria-expanded'), 'true', 'page A context panel did not open')
  const crossPagePortal = phone.locator('[role="dialog"]').filter({ hasText: /context/i }).last()
  await crossPagePortal.waitFor({ state: 'visible' })
  await toggle(peer).click()
  await finishPopupHide(phone, contextTrigger, contextSupplier, 'cross-page context hide')
  await phone.waitForFunction(name => document.documentElement.getAttribute(name) === 'true', attribute, { polling: 100, timeout: CLIENT_TIMEOUT_MS })
  await state(phone, true, 'page B hides while page A portal is open')
  assert.equal(await contextTrigger.getAttribute('aria-expanded'), 'false', 'page A existing context trigger stayed expanded after page B hid the dock')
  assert.equal(await crossPagePortal.count(), 0, 'page A portal survived the cross-page hide')
  assert(await toggle(phone).evaluate(node => node === document.activeElement), 'page A focus stayed inside the hidden dock')
  assert.equal(await editor.textContent(), draft, 'cross-page hide changed the draft')
  assert(await editor.evaluate(node => node === window.__statsOriginalEditor), 'cross-page hide remounted the editor')
  assert.equal(await phone.evaluate(() => window.__dshStatsFixture.unmounts), 0, 'cross-page hide unmounted the dock extension')
  await peer.evaluate(() => localStorage.setItem('unrelated-fixture-key', 'true'))
  await state(phone, true, 'unrelated storage does not alter preference')
  await toggle(peer).click()
  await phone.waitForFunction(name => document.documentElement.getAttribute(name) === 'false', attribute, { polling: 100, timeout: CLIENT_TIMEOUT_MS })
  await state(phone, false, 'page B restores the dock')
  await contextTrigger.click()
  assert.equal(await contextTrigger.getAttribute('aria-expanded'), 'true', 'page A could not reopen the context panel after restoration')
  await crossPagePortal.waitFor({ state: 'visible' })
  await contextTrigger.click()
  await phone.setViewportSize({ width: 769, height: 720 })
  await frames(phone)
  await contextTrigger.click()
  await crossPagePortal.waitFor({ state: 'visible' })
  await toggle(peer).click()
  await phone.waitForFunction(name => document.documentElement.getAttribute(name) === 'true', attribute, { polling: 100, timeout: CLIENT_TIMEOUT_MS })
  await state(phone, true, 'wide-screen storage change keeps the visible dock', { hidden: false })
  assert.equal(await contextTrigger.getAttribute('aria-expanded'), 'true', 'wide-screen storage change closed the still-visible dock portal')
  await crossPagePortal.waitFor({ state: 'visible' })
  await phone.setViewportSize({ width: 768, height: 720 })
  await finishPopupHide(phone, contextTrigger, contextSupplier, 'cross-page resize hide')
  await phone.waitForFunction(selector => {
    const trigger = Array.from(document.querySelectorAll(`${selector} button[aria-haspopup="dialog"]`)).find(node => node.querySelector('svg circle'))
    return trigger?.getAttribute('aria-expanded') === 'false'
  }, dockSelector, { polling: 50, timeout: CLIENT_TIMEOUT_MS })
  assert.equal(await crossPagePortal.count(), 0, 'wide-open portal survived the collapsed dock entering the mobile breakpoint')
  await state(phone, true, 'narrow-screen breakpoint hides collapsed dock')
  await phone.setViewportSize({ width: 393, height: 852 })
  await toggle(peer).click()
  await phone.waitForFunction(name => document.documentElement.getAttribute(name) === 'false', attribute, { polling: 100, timeout: CLIENT_TIMEOUT_MS })
  await state(phone, false, 'other page restores after breakpoint hide')
  await contextTrigger.click()
  assert.equal(await contextTrigger.getAttribute('aria-expanded'), 'true', 'context portal did not reopen after the breakpoint hide')
  await contextTrigger.click()
  await peer.evaluate(() => localStorage.removeItem('unrelated-fixture-key'))
  await peer.close()

  await state(phone, false, 'before reload')
  await toggle(phone).click()
  await state(phone, true, 'saved before reload')
  const reloadStream = observeWorkspaceStream(phone)
  await phone.reload({ waitUntil: 'domcontentloaded', timeout: CLIENT_TIMEOUT_MS })
  await within(reloadStream.baseline, CLIENT_TIMEOUT_MS, () => 'reloaded Workspace baseline missing')
  await openOwnedSession(phone, sessionId)
  await toggle(phone).waitFor({ state: 'visible', timeout: CLIENT_TIMEOUT_MS })
  await state(phone, true, 'reload restores saved choice')

  await desktop.setViewportSize({ width: 393, height: 852 })
  await openOwnedSession(desktop, sessionId)
  assert.equal(await desktop.evaluate(() => window.__DSH_MOBILE_FRONTEND__), undefined, 'stock DSH page gained the dedicated frontend marker')
  assert.equal(await desktop.locator('meta[name="dsh-mobile-gateway"][content="authenticated"]').count(), 0, 'stock DSH page gained the Gateway marker')
  assert.equal(await desktop.locator('.dsh-mobile-stats-toggle').count(), 0, 'stock DSH page registered the Mobile toggle')
  assert.equal(await desktop.locator('html').getAttribute(attribute), null, 'stock DSH page gained the stats marker')
  assert.equal(await phone.evaluate(() => window.__dshStatsFixture.unmounts), 0, 'the dock extension was unmounted during the checks')
  assert.deepEqual(browserErrors, [], 'the browser reported a page error')
  assert.equal(promptRequests.length, 0, 'the smoke attempted a model request')
  const evidence = 'PASS: packed real InputBar, 44px narrow-screen toggle, retained editor/dock tree, portal dismissal, storage fallback/sync, reload, wide-screen and stock-page boundaries; zero model requests.'
  await writeFile(join(artifacts, 'result.txt'), `${evidence}\nScreenshots: expanded.png, collapsed.png\n`)
  console.log(`${evidence}\nEvidence: ${artifacts}`)
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  failure = new Error(sanitized(message).replaceAll(root, '<owned temporary fixture>').replaceAll(dshBin, '<configured DSH runtime>').replaceAll(artifacts, '<smoke evidence>'), { cause: error })
} finally {
  const cleanupErrors = []
  if (browser !== undefined) await browser.close().catch(error => cleanupErrors.push(error))
  if (dsh !== undefined) {
    try {
      const stopped = await dsh.close()
      if (stopped.forced) cleanupErrors.push(new Error('DSH needed forced termination'))
    } catch (error) { cleanupErrors.push(error) }
  }
  await removeTemporaryRoot(root, 'dsh-mobile-stats-smoke-').catch(error => cleanupErrors.push(error))
  if (cleanupErrors.length > 0) {
    const safeErrors = cleanupErrors.map(error => {
      const message = error instanceof Error ? error.message : String(error)
      return sanitized(message).replaceAll(root, '<owned temporary fixture>').replaceAll(dshBin, '<configured DSH runtime>').replaceAll(artifacts, '<smoke evidence>')
    })
    failure = failure === undefined
      ? new AggregateError(safeErrors.map(message => new Error(message)), 'Statistics smoke cleanup failed')
      : new AggregateError([failure, ...safeErrors.map(message => new Error(message))], 'Statistics smoke and cleanup failed')
  }
}

if (failure !== undefined) throw failure
