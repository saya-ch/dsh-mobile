/** Exercise the real DSH history pager in a packed Mobile profile without submitting a prompt. */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { installPackedBundle, packBundle } from './packed-profile.mjs'
import { completeSmoke, recordSmokeFailure } from './negative-control.mjs'
import {
  createMobileProfile, launchDsh, removeTemporaryRoot, openPairing,
  pairMobilePage, dismissOnboarding, CLIENT_TIMEOUT_MS, sanitized,
} from './mobile-boot-fixture.mjs'

// DSH 0.3.0-rc.3 deprecated session/page and added session/events; DSH
// 0.4.0-alpha.1 removed session/page and kept only session/events. The
// history page travels on either endpoint, so both spellings are accepted.
const HISTORY_PAGE_PATHS = ['/api/session/page', '/api/session/events']
const repository = fileURLToPath(new URL('..', import.meta.url))
const mobileRoot = process.env.DSH_BOOT_SMOKE_MOBILE_ROOT === undefined ? repository : resolve(process.env.DSH_BOOT_SMOKE_MOBILE_ROOT)
const dshBin = process.env.DSH_BOOT_SMOKE_BIN ?? fileURLToPath(new URL('../node_modules/@deepseek-ai/dsh/lib/bin.js', import.meta.url))
const prefix = 'dsh-mobile-history-smoke-'
const root = await mkdtemp(join(tmpdir(), prefix))
const fixtureName = 'dsh-mobile-history-fixture'
const observePrefetch = process.argv.includes('--observe-prefetch')
const compact = observePrefetch || process.argv.includes('--compact')
const seededTurns = compact ? 40 : 175
let dsh
let browser
let failure
let releaseFirstPage
let markFirstPageRequest

// This Host-only fixture follows the existing sidebar smoke's public Session
// service path. It commits completed Turns; it never invokes an Agent or model.
async function installHistoryFixture(home) {
  const directory = join(root, fixtureName)
  await mkdir(join(directory, 'lib'), { recursive: true })
  await writeFile(join(directory, 'package.json'), JSON.stringify({
    name: fixtureName, version: '1.0.0', type: 'module', main: './lib/index.mjs',
    exports: { '.': './lib/index.mjs', './package.json': './package.json' },
    peerDependencies: { '@deepseek-ai/dsh-llm': '*' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }) + '\n')
  await writeFile(join(directory, 'lib/index.mjs'), `import {createUserMessage,createToolResultMessage} from '@deepseek-ai/dsh-llm';
export const inject=['webServer','sessionController','sessions'];
export function apply(ctx){ctx.effect(()=>ctx.webServer.register({kind:'exact',path:'/api/mobile-history-fixture',handler:async(request,response)=>{
 if(request.method!=='POST'){response.writeHead(405);response.end();return}
 const id=new URL(request.url,'http://fixture.invalid').searchParams.get('id');
 const resolved=await ctx.sessionController.resolveAgent(id);
 if(resolved.agent===undefined){response.writeHead(409,{'Content-Type':'application/json'});response.end(JSON.stringify({error:resolved.error}));return}
 const session=resolved.agent.session;
 for(let turn=1;turn<=${seededTurns};turn++){
  session.append('turn/start',{turn});
  session.append('user/message',createUserMessage({content:[{type:'text',text:'History fixture turn '+String(turn).padStart(3,'0')}],source:{kind:'user'}}),{surfaceOp:'append'});
  const assistant=(step,content)=>session.append('assistant/message',{turn,step,message:{id:crypto.randomUUID(),role:'assistant',source:{kind:'model',provider:'fixture',model:'fixture'},content},stream:[]},{surfaceOp:'append'});
  // Folded tool calls consume the message budget but little screen space.
  const calls=${compact ? 24 : 0};
  for(let step=1;step<=calls;step++){
   const callId=crypto.randomUUID(),name='read';
   session.append('step/start',{turn,step});
   assistant(step,[{type:'tool-call',id:callId,name,arguments:'{}'}]);
   session.append('tool/call',{turn,step,callId,name,arguments:'{}'});
   session.append('tool/result',{turn,step,message:createToolResultMessage({callId,isError:false,content:[{type:'text',text:'ok'}]})},{surfaceOp:'append'});
   session.append('step/end',{turn,step});
  }
  if(calls||turn===${seededTurns}){
   const text=turn===${seededTurns}?Array.from({length:26},(_,i)=>'Reply paragraph '+(i+1)+' with a line of text.').join('\\n\\n'):'Done';
   session.append('step/start',{turn,step:calls+1});
   assistant(calls+1,[{type:'text',text}]);
   session.append('step/end',{turn,step:calls+1});
  }
  session.append('turn/end',{turn,reason:{kind:'completed'}});
 }
 await ctx.sessions.flush(session);
 response.writeHead(200,{'Content-Type':'application/json'});response.end(JSON.stringify({ok:true,turns:${seededTurns}}));
}}))}
`)
  await writeFile(join(directory, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'history-fixture', name: fixtureName }] }]) + '\n')
  await installPackedBundle(await packBundle(directory, root), join(home, 'profiles', 'web'), { dshBin })
}

async function rpc(page, method, request) {
  const response = await page.evaluate(async ({ method, request }) => {
    const result = await fetch(`/api/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'history-smoke', method, payload: { args: { request } } }),
      signal: AbortSignal.timeout(60000),
    })
    return { status: result.status, body: await result.json() }
  }, { method, request })
  assert.equal(response.status, 200, `${method} HTTP failure`)
  assert.equal(response.body.result?.ok, true, `${method} RPC failure`)
  return response.body.result.value
}

const settleFrames = page => page.evaluate(() => new Promise(resolveFrame => requestAnimationFrame(() => requestAnimationFrame(resolveFrame))))
const turnText = turn => `History fixture turn ${String(turn).padStart(3, '0')}`
const scrollMetrics = page => page.locator('[data-conversation-scroll]').evaluate(element => ({
  top: element.scrollTop, height: element.scrollHeight, client: element.clientHeight,
}))
const waitForQuietScroll = page => page.locator('[data-conversation-scroll]').evaluate(element => new Promise((resolveQuiet, rejectQuiet) => {
  let quietTimer
  const clear = () => { clearTimeout(quietTimer); clearTimeout(deadline); element.removeEventListener('scroll', reset); element.removeEventListener('scrollend', onEnd) }
  const reset = () => {
    clearTimeout(quietTimer)
    quietTimer = setTimeout(() => { clear(); resolveQuiet() }, 1800)
  }
  // The gate's lease also restarts at scrollend, which trails the last scroll event.
  const onEnd = event => { if (event.target === element) reset() }
  const deadline = setTimeout(() => { clear(); rejectQuiet(new Error('history scroller did not settle for the quiet window')) }, 6000)
  element.addEventListener('scroll', reset, { passive: true })
  element.addEventListener('scrollend', onEnd, { passive: true })
  reset()
}))

/** Bound a promise that may never settle; the losing timer is cleared. */
async function within(ms, label, promise) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), ms) })])
  } finally { clearTimeout(timer) }
}

/** A labeled page wait whose late rejection cannot surface as unhandled. */
async function waitFor(page, label, fn, arg, ms) {
  try {
    const result = await page.waitForFunction(fn, arg, { timeout: ms })
    try { return await result.jsonValue() } finally { await result.dispose() }
  } catch (error) { throw new Error(`${label}: ${error.message.split('\n')[0]}`) }
}

const historyEdgeQuery = '[data-chat-history]'
/** DSH's native row state; the row exists only while DSH retains more history. */
const historyState = page => page.evaluate(query => document.querySelector(query)?.getAttribute('data-chat-history') ?? null, historyEdgeQuery)
const assertHistoryState = async (page, expected, label) => {
  const actual = await historyState(page)
  assert.equal(actual, expected, `${label}: native history row ${actual === null ? 'disappeared' : `is "${actual}"`}`)
}
/** Wait for a native row state; a vanished row fails at once instead of exhausting the timeout. */
const waitForHistoryState = async (page, state, label) => {
  const observed = await waitFor(page, `${label}: native history row never reached "${state}"`, ([query, state]) => {
    const current = document.querySelector(query)?.getAttribute('data-chat-history') ?? 'missing'
    return current === state || (current === 'missing' ? 'missing' : false)
  }, [historyEdgeQuery, state], CLIENT_TIMEOUT_MS)
  assert.notEqual(observed, 'missing', `${label}: native history row disappeared while waiting for "${state}"`)
}

async function verifyNativePaging(phone, native) {
  const { loaderButton, pageRequests, firstPageRequested, setScrollTop, sessionId } = native
  await phone.addInitScript(() => {
    // Each synthetic click on DSH's control, with the row state at the click.
    window.historyAutoClicks = []
    window.addEventListener('click', event => {
      const button = event.target instanceof Element ? event.target.closest('[data-chat-history] button') : null
      if (!event.isTrusted && button) window.historyAutoClicks.push(button.closest('[data-chat-history]').getAttribute('data-chat-history'))
    }, true)
    // Pointer contacts in order, proving where a held pointer actually landed.
    window.historyPointers = []
    document.addEventListener('pointerdown', event => {
      const target = event.target instanceof Element ? event.target : null
      window.historyPointers.push({
        type: event.pointerType, inside: target?.closest('[data-conversation-scroll]') != null,
        control: target?.closest('button, a, [data-composer-seat]') != null,
      })
    }, true)
  })
  await phone.reload({ waitUntil: 'domcontentloaded' })
  await phone.waitForFunction(id => document.querySelector('[data-conversation-session]')?.dataset.conversationSession === id,
    sessionId, { timeout: CLIENT_TIMEOUT_MS })
  const port = phone.locator('[data-conversation-scroll]')
  const paragraph = n => port.getByText(`Reply paragraph ${n} with a line of text.`, { exact: true })
  const visibleY = (target) => target.evaluate(node => {
    const rect = node.getBoundingClientRect()
    const bounds = node.closest('[data-conversation-scroll]').getBoundingClientRect()
    return rect.bottom > bounds.top && rect.top < bounds.bottom ? rect.top - bounds.top : null
  })
  /** Poll the real viewport: DSH restores the tail across frames, so a fixed frame count can observe it early. */
  const waitVisibleY = (target, label) => within(CLIENT_TIMEOUT_MS, label, (async () => {
    for (;;) { const y = await visibleY(target); if (y !== null) return y; await settleFrames(phone) }
  })())
  await waitVisibleY(paragraph(26), 'reload did not open at the reply tail')
  assert.equal(await visibleY(paragraph(1)), null, 'reload opened inside the last reply instead of at its tail')
  // Touch and pointer coordinates come from the real scrollport, not the viewport.
  const bounds = await port.evaluate(element => {
    const rect = element.getBoundingClientRect()
    return { x: rect.x + rect.width / 2, y: rect.y + Math.min(80, rect.height / 4) }
  })
  const session = await phone.context().newCDPSession(phone)
  const swipe = async (steps = 10) => {
    for (let step = 0; step <= steps; step++) {
      await session.send('Input.dispatchTouchEvent', {
        type: step ? 'touchMove' : 'touchStart', touchPoints: [{ x: bounds.x, y: bounds.y + step * 32, id: 1 }],
      })
      // Back-to-back moves can turn a short reading drag into a fling past the reply head.
      if (!compact && step > 0) await settleFrames(phone)
    }
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  }
  const autoClicks = () => phone.evaluate(() => window.historyAutoClicks)
  const assertNativeRequests = label => assert(pageRequests.length > 0
    && pageRequests.every(request => request.method === 'POST'
      && HISTORY_PAGE_PATHS.includes(request.url) && request.ordinary),
  `${label}: unexpected history transport: ${JSON.stringify(pageRequests)}`)
  if (compact) {
    // Folded tool calls keep each native page short: a short swipe starts a native
    // request while the legacy zone is still offscreen.
    if (observePrefetch) {
      releaseFirstPage()
      const before = await scrollMetrics(phone)
      await swipe(4)
      await within(10_000, 'short swipe did not prefetch a native page', firstPageRequested)
      await waitForQuietScroll(phone)
      console.log('Short swipe:', { before, after: await scrollMetrics(phone), requests: pageRequests.length,
        state: await historyState(phone), clicks: await autoClicks() })
      assertNativeRequests('observe prefetch')
      assert.deepEqual(await autoClicks(), [], 'short swipe triggered a synthetic click')
      return
    }
    await swipe(4)
    await waitForHistoryState(phone, 'loading', 'short swipe')
    await within(10_000, 'short swipe did not request a native page', firstPageRequested)
    assert.equal(pageRequests.length, 1)
    assert((await scrollMetrics(phone)).top > 64, 'short swipe entered the legacy zone')
    // Expire the swipe's momentum and the gate's lease before any scripted scroll,
    // so that scroll cannot inherit this gesture's recovery intent.
    await waitForQuietScroll(phone)
    // Hold a real pointer on conversation content so DSH abandons automatic insertion,
    // just as it does when WebKit lacks native anchoring during momentum.
    const point = await port.evaluate(element => {
      const rect = element.getBoundingClientRect()
      const center = node => { const box = node.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 } }
      const passage = [...element.querySelectorAll('p')].find(node => {
        const box = node.getBoundingClientRect()
        return box.top >= rect.top + 20 && box.bottom <= rect.bottom - 20
      })
      return passage ? center(passage) : { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    })
    const pointersBefore = await phone.evaluate(() => window.historyPointers.length)
    await phone.mouse.move(point.x, point.y)
    await phone.mouse.down()
    try {
      await waitFor(phone, 'held pointer never reached the page', count => window.historyPointers.length > count, pointersBefore, 5_000)
      const blocker = (await phone.evaluate(() => window.historyPointers)).at(-1)
      assert(blocker.type === 'mouse' && blocker.inside && !blocker.control,
        `held pointer missed conversation content: ${JSON.stringify(blocker)}`)
      releaseFirstPage()
      await waitForHistoryState(phone, 'pendingConsumption', 'held pointer')
      // DSH abandons its automatic intent on the frame after the page lands.
      await settleFrames(phone)
    } finally { await phone.mouse.up() }
    await setScrollTop(0)
    await waitForQuietScroll(phone)
    await assertHistoryState(phone, 'pendingConsumption', 'pointer release or scripted move to the top consumed the prepared page')
    assert.deepEqual(await autoClicks(), [], 'synthetic click while the prepared page waited')
    // Check the immediately preceding turn, not a later chained prefetch.
    const turns = await port.getByText(/^History fixture turn \d{3}$/).allTextContents()
    const firstTurn = Math.min(...turns.map(text => Number(text.trim().slice(-3))))
    assert(Number.isFinite(firstTurn) && firstTurn > 1, 'no earlier fixture turn available')
    // An outward pull at the hard top may emit no scroll at all.
    await swipe(5)
    await waitFor(phone, 'stalled page not recovered by a fresh pull', () => window.historyAutoClicks.length > 0, undefined, 10_000)
    await port.getByText(turnText(firstTurn - 1), { exact: true }).waitFor({ timeout: CLIENT_TIMEOUT_MS })
    await settleFrames(phone)
    // Observe a full quiet interval after insertion to catch a delayed second click.
    await waitForQuietScroll(phone)
    assert.deepEqual(await autoClicks(), ['pendingConsumption'], 'recovery was not exactly one click on the prepared page')
    assertNativeRequests('compact')
    console.log(`Compact history: one recovery click consumed the prepared page after a pull; ${pageRequests.length} total native requests`)
    return
  }
  // Short swipes stay inside the last reply; reaching its head must not fetch older turns.
  const readingPositions = [await scrollMetrics(phone)]
  for (let pulls = 0; pulls < 4 && await visibleY(paragraph(1)) === null; pulls++) {
    await swipe()
    await waitForQuietScroll(phone)
    readingPositions.push(await scrollMetrics(phone))
  }
  assert.notEqual(await visibleY(paragraph(1)), null, `four short swipes missed the reply head: ${JSON.stringify(readingPositions)}`)
  assert.equal(pageRequests.length, 0, 'reading the last reply fetched older turns')

  // DSH starts fetching before the top. Hold that page across a settled drag
  // and a second swipe, then compare the same visible passage after insertion.
  await setScrollTop(250)
  await waitForHistoryState(phone, 'loading', 'approach to 250px')
  await within(10_000, 'approach did not request a native page', firstPageRequested)
  await swipe()
  await waitForQuietScroll(phone)
  assert.equal((await scrollMetrics(phone)).top, 0)
  await swipe()
  await waitForQuietScroll(phone)
  const anchor = port.getByText(turnText(128), { exact: true })
  const before = await visibleY(anchor)
  assert.notEqual(before, null)
  assert.equal(pageRequests.length, 1)
  releaseFirstPage()
  await port.getByText(turnText(100), { exact: true }).waitFor({ timeout: CLIENT_TIMEOUT_MS })
  await waitForQuietScroll(phone)
  const after = await visibleY(anchor)
  assert(after !== null && Math.abs(after - before) <= 12, `reading position moved: ${before} → ${after}`)
  assert.equal(pageRequests.length, 1, 'page insertion chained another request')
  assert.deepEqual(await autoClicks(), [], 'Mobile clicked the native history control during automatic paging')

  // The manual fallback must be guarded by the live row, not a locator timeout.
  await assertHistoryState(phone, 'idle', 'before the manual load')
  assert(await loaderButton.isEnabled(), 'native history button was not enabled before the manual load')
  // Focus without scrolling back into DSH’s automatic request zone.
  await loaderButton.evaluate(button => button.focus({ preventScroll: true }))
  await phone.keyboard.press('Enter')
  await port.getByText(turnText(50), { exact: true }).waitFor({ timeout: CLIENT_TIMEOUT_MS })
  await settleFrames(phone)
  assert.equal(pageRequests.length, 2, 'manual load did not fetch exactly one page')
  assert.deepEqual(await autoClicks(), [], 'manual load triggered a synthetic click')
  assertNativeRequests('native paging')
}

async function run() {
  const workspacePath = join(root, 'workspace')
  await mkdir(workspacePath)
  const tarball = process.env.DSH_BOOT_SMOKE_MOBILE_TARBALL === undefined
    ? await packBundle(mobileRoot, root) : resolve(process.env.DSH_BOOT_SMOKE_MOBILE_TARBALL)
  const home = await createMobileProfile(root, { tarball, dshBin })
  await installHistoryFixture(home)
  dsh = launchDsh(root, home, dshBin)
  browser = await chromium.launch({ headless: true })
  const desktop = await browser.newPage({ locale: 'en-US' })
  const pairUrl = await openPairing(desktop, await dsh.ready(), dsh.logs)
  const workspace = await rpc(desktop, 'workspace/create', { path: workspacePath })
  assert.equal(typeof workspace.workspace?.workspaceId, 'string')
  const ownedSession = await rpc(desktop, 'session/create', { workspaceId: workspace.workspace.workspaceId })
  assert.equal(typeof ownedSession.sessionId, 'string')
  const seeded = await desktop.evaluate(async id => {
    const response = await fetch(`/api/mobile-history-fixture?id=${encodeURIComponent(id)}`, {
      method: 'POST', signal: AbortSignal.timeout(60_000),
    })
    return { status: response.status, body: await response.json() }
  }, ownedSession.sessionId)
  assert.deepEqual(seeded, { status: 200, body: { ok: true, turns: seededTurns } }, 'Host fixture did not commit long Session history')

  const phone = await browser.newPage({ viewport: { width: 375, height: 812 }, locale: 'en-US', isMobile: true, hasTouch: true, reducedMotion: 'reduce' })
  let promptRequests = 0
  await phone.route('**/api/session/prompt', async route => { promptRequests++; await route.abort('blockedbyclient') })
  const baseline = await pairMobilePage(phone, pairUrl, dsh.logs)
  assert(baseline.value.items.some(item => item.workspaceId === workspace.workspace.workspaceId
    && item.sessionIds.includes(ownedSession.sessionId)), 'Workspace baseline omitted the seeded Session')
  await dismissOnboarding(phone)
  const drawer = phone.locator('.dshm-drawer')
  await drawer.locator('button[data-dsh-mobile-toggle]').click()
  const sessionRow = drawer.locator(`[role="treeitem"][data-row-key="session:${ownedSession.sessionId}"]`)
  await sessionRow.waitFor({ state: 'visible', timeout: CLIENT_TIMEOUT_MS })
  await sessionRow.click()
  await phone.waitForFunction(id => document.querySelector('[data-conversation-session]')?.dataset.conversationSession === id,
    ownedSession.sessionId, { timeout: CLIENT_TIMEOUT_MS })
  await phone.locator('[data-conversation-scroll]').waitFor({ state: 'visible', timeout: CLIENT_TIMEOUT_MS })
  if (await drawer.getAttribute('data-open') === 'true') await drawer.locator('button[data-dsh-mobile-toggle]').click()
  const loader = phone.locator('[data-dsh-mobile-history-loader]')
  const loaderButton = loader.getByRole('button', { name: 'Load earlier' })
  await loaderButton.waitFor({ state: 'visible', timeout: CLIENT_TIMEOUT_MS })
  assert(await loaderButton.isEnabled(), 'real hasMore loader was not enabled after Session open')
  await phone.waitForFunction(text => document.querySelector('[data-conversation-scroll]')?.textContent?.includes(text),
    turnText(seededTurns), { timeout: CLIENT_TIMEOUT_MS })
  const initial = await scrollMetrics(phone)
  assert(initial.height > initial.client + 500, `real history gave no scroll range: ${JSON.stringify(initial)}`)
  assert.equal(await phone.locator('[data-conversation-scroll]').getByText(turnText(compact ? 37 : 100), { exact: true }).count(), 0,
    'opening tail unexpectedly included the first older page')

  // Hold the actual history page HTTP response. The route never fabricates a
  // page: after the gesture and busy-state observations it forwards to DSH.
  const pageRequests = []
  const firstPageGate = new Promise(resolveGate => { releaseFirstPage = resolveGate })
  const firstPageRequested = new Promise(resolveRequest => { markFirstPageRequest = resolveRequest })
  await phone.route(/\/api\/session\/(?:page|events)$/, async route => {
    const request = route.request()
    const page = request.postDataJSON()?.payload?.args?.request
    const ordinary = page?.address?.sessionId === ownedSession.sessionId && Number.isSafeInteger(page.beforeSeq)
      && page.beforeSeq >= 0 && page.turnWindow?.minMessages === 50
    pageRequests.push({ method: request.method(), url: new URL(request.url()).pathname, ordinary })
    if (pageRequests.length === 1) { markFirstPageRequest(); await firstPageGate }
    await route.continue()
  })
  await settleFrames(phone)
  const setScrollTop = top => phone.locator('[data-conversation-scroll]').evaluate((element, value) => { element.scrollTop = value }, top)

  const nativePaging = await loader.getAttribute('data-chat-history') !== null
  if (compact) assert(nativePaging, '--compact requires DSH native history paging')
  if (nativePaging) {
    await verifyNativePaging(phone, { loaderButton, pageRequests, firstPageRequested, setScrollTop, sessionId: ownedSession.sessionId })
    assert.equal(promptRequests, 0)
    if (!compact) console.log('Native paging passed: cold reopen, reply head, delayed prepend, stable visible turn, no synthetic clicks, manual load.')
    return
  }

  // Scripted position changes alone cannot request an older page.
  await setScrollTop(200)
  await settleFrames(phone)
  await setScrollTop(50)
  await settleFrames(phone)
  const noInputRequests = pageRequests.length
  assert.equal(noInputRequests, 0, 'programmatic scrollTop 200→50 requested an older page')

  const geometry = await phone.evaluate(() => {
    const scroller = document.querySelector('[data-conversation-scroll]')
    const rect = scroller.getBoundingClientRect()
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
  })
  const session = await phone.context().newCDPSession(phone)
  await session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 })
  const touchX = Math.round(geometry.x + geometry.width / 2)
  const touchY = Math.round(geometry.y + Math.min(geometry.height - 80, 160))
  const waitForPageRequests = async (count, label) => {
    const deadline = Date.now() + 10_000
    while (pageRequests.length < count && Date.now() < deadline) await phone.waitForTimeout(100)
    assert.equal(pageRequests.length, count,
      `${label}: expected ${count} older-page request(s): ${JSON.stringify({ geometry, pageRequests, scroll: await scrollMetrics(phone) })}`)
  }
  const dragOlder = async (fingers, previousRequests) => {
    await setScrollTop(320)
    await settleFrames(phone)
    assert.equal(pageRequests.length, previousRequests, 'pre-drag script position requested history')
    const points = step => Array.from({ length: fingers }, (_, index) => ({
      x: touchX + (index === 0 ? -15 : 15), y: touchY + step * 30, id: index + 1,
    }))
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(0) })
    for (let step = 1; step <= 16; step++) {
      await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(step) })
      await settleFrames(phone)
      // The gesture is live: the gate may record intent but never start a load,
      // because DSH's paging anchor would fight the drag still in progress.
      assert.equal(pageRequests.length, previousRequests,
        `touch move ${step} requested an older page mid-gesture`)
    }
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    // The click arrives when the gesture settles: scrollend, or the 1600ms quiet lease.
    await waitForPageRequests(previousRequests + 1, `${fingers}-finger drag settle`)
  }

  const firstResponse = phone.waitForResponse(response => HISTORY_PAGE_PATHS.includes(new URL(response.url()).pathname), { timeout: CLIENT_TIMEOUT_MS })
  void firstResponse.catch(() => {})
  await dragOlder(1, 0)
  await phone.waitForFunction(() => document.querySelector('[data-dsh-mobile-history-loader] button')?.disabled === true,
    undefined, { timeout: CLIENT_TIMEOUT_MS })
  const busyBox = await loader.evaluate(row => ({ height: row.getBoundingClientRect().height,
    text: row.querySelector('button')?.textContent?.trim() }))
  // A second gesture begun while the first page is still pending must not add a
  // request: the gate's settle click is the only loader DSH ever receives.
  const heldPoints = step => [{ x: touchX - 15, y: touchY + step * 30, id: 1 }]
  // Park mid-content first: at the hard top no upward scroll exists, so a drag
  // there could never re-enter the zone while the request is in flight.
  await setScrollTop(150)
  await settleFrames(phone)
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: heldPoints(0) })
  for (let step = 1; step <= 6; step++) {
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: heldPoints(step) })
    await settleFrames(phone)
  }
  assert.equal(pageRequests.length, 1, 'a live drag during a pending page requested more history')
  const beforeCommit = await scrollMetrics(phone)
  releaseFirstPage()
  const firstResult = await (await firstResponse).json()
  assert.equal(firstResult.result?.ok, true, `first real history page rejected: ${sanitized(JSON.stringify(firstResult))}`)
  assert.equal(firstResult.result.value?.hasMore, true, 'first older page unexpectedly exhausted history')
  // The finger stays down while the held page commits under it and the drag
  // resumes after the commit; DSH defers its compensation until the gesture settles.
  await phone.waitForFunction(text => document.querySelector('[data-conversation-scroll]')?.textContent?.includes(text),
    turnText(100), { timeout: CLIENT_TIMEOUT_MS })
  for (let step = 7; step <= 10; step++) {
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: heldPoints(step) })
    await settleFrames(phone)
  }
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  // This 1800ms quiet window intentionally exceeds the gate's 1600ms lease, so
  // any latent intent has fully expired before the no-chain assertion below.
  await waitForQuietScroll(phone)
  assert.equal(pageRequests.length, 1, 'the pending page or its commit chained another request during a live drag')
  const afterCommit = await scrollMetrics(phone)
  const addedHeight = afterCommit.height - beforeCommit.height
  assert(addedHeight > 100, `actual page did not enlarge history: ${JSON.stringify({ beforeCommit, afterCommit })}`)
  assert(await loaderButton.isEnabled(), 'hasMore loader did not re-enable after the real page committed')
  const enabledBox = await loader.evaluate(row => ({ height: row.getBoundingClientRect().height,
    text: row.querySelector('button')?.textContent?.trim() }))
  assert(Math.abs(busyBox.height - enabledBox.height) <= 1,
    `actual loading label shifted the row: ${JSON.stringify({ busyBox, enabledBox })}`)
  // This is an explicit no-chain observation window longer than the 1600ms
  // gesture quiet interval, not a readiness sleep.
  await waitForQuietScroll(phone)
  assert.equal(pageRequests.length, 1, 'real page prepend or scroll compensation chained a second older request')

  // A drag that reaches the zone but reverses out before settling loads nothing.
  await setScrollTop(320)
  await settleFrames(phone)
  const reversalStart = pageRequests.length
  const reversalPoints = step => [{ x: touchX - 15, y: touchY + step * 30, id: 1 }]
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: reversalPoints(0) })
  for (let step = 1; step <= 10; step++) {
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: reversalPoints(step) })
    await settleFrames(phone)
    assert.equal(pageRequests.length, reversalStart, 'reversal drag requested history mid-gesture')
  }
  const zoneEntry = await scrollMetrics(phone)
  assert(zoneEntry.top <= 64, `reversal test never reached the history zone: ${JSON.stringify(zoneEntry)}`)
  for (let step = 1; step <= 4; step++) {
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove',
      touchPoints: [{ x: touchX - 15, y: touchY + 300 - step * 40, id: 1 }] })
    await settleFrames(phone)
  }
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await waitForQuietScroll(phone)
  assert.equal(pageRequests.length, reversalStart, 'a drag that left the zone before settle still requested history')

  // Chromium treats two simultaneous contacts as a pinch rather than the
  // single-finger history pull. Observe actual two-contact events and require
  // that a gesture which did not reach the top cannot request an older page.
  await phone.evaluate(() => {
    const scroller = document.querySelector('[data-conversation-scroll]')
    window.__historyTouchTrace = []
    for (const type of ['touchstart', 'touchmove', 'touchend']) {
      scroller.addEventListener(type, event => {
        window.__historyTouchTrace.push({ type, changed: Array.from(event.changedTouches, touch => touch.identifier) })
      }, { capture: true })
    }
  })
  const beforeMulti = await scrollMetrics(phone)
  assert(beforeMulti.top > 64, `two-contact test did not start away from the history zone: ${JSON.stringify(beforeMulti)}`)
  const twoTouches = step => [
    { x: touchX - 15, y: touchY + step * 20, id: 1 },
    { x: touchX + 15, y: touchY + step * 20, id: 2 },
  ]
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: twoTouches(0) })
  for (let step = 1; step <= 6; step++) {
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: twoTouches(step) })
    await settleFrames(phone)
  }
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await settleFrames(phone)
  const touchTrace = await phone.evaluate(() => window.__historyTouchTrace)
  const startedTouches = [...new Set(touchTrace.filter(event => event.type === 'touchstart').flatMap(event => event.changed))]
  assert.deepEqual(startedTouches.sort(), [1, 2],
    `browser did not deliver both contacts to the real scroller: ${JSON.stringify(touchTrace)}`)
  assert(touchTrace.some(event => event.type === 'touchmove' && event.changed.length > 0),
    `browser did not deliver a two-contact move to the real scroller: ${JSON.stringify(touchTrace)}`)
  const afterMulti = await scrollMetrics(phone)
  assert(afterMulti.top > 64, `two-contact gesture unexpectedly reached the history zone: ${JSON.stringify({ beforeMulti, afterMulti })}`)
  assert.equal(pageRequests.length, 1, 'two-contact gesture made an unintended older-page request')
  // Controlled scroll writes after the 1600ms quiet lease must not borrow an
  // old two-contact arm. This is not claimed to be a natural two-finger drag.
  await waitForQuietScroll(phone)
  await setScrollTop(200)
  await settleFrames(phone)
  await setScrollTop(50)
  await settleFrames(phone)
  assert.equal(pageRequests.length, 1, 'quiet two-contact intent survived and scripted scrolling requested history')

  // The original localized button remains visible, keyboard-reachable and
  // large enough. Busy/enabled height stays stable at each tested font size.
  const loaderBox = await phone.evaluate(() => {
    const row = document.querySelector('[data-dsh-mobile-history-loader]')
    const button = row.querySelector('button')
    const samples = []
    const originalFont = row.style.fontSize
    const originalText = button.textContent
    const measure = label => {
      const box = button.getBoundingClientRect()
      samples.push({ label, rowHeight: row.getBoundingClientRect().height, buttonHeight: box.height,
        buttonWidth: box.width, fontSize: Number.parseFloat(getComputedStyle(button).fontSize),
        visibility: getComputedStyle(button).visibility, tabIndex: button.tabIndex })
    }
    for (const font of ['', '24px']) {
      row.style.fontSize = font
      const scale = font === '' ? 'default' : font
      button.disabled = false
      measure(`enabled@${scale}`)
      button.disabled = true
      button.textContent = 'Loading...'
      measure(`disabled@${scale}`)
      button.disabled = false
      button.textContent = originalText
      measure(`re-enabled@${scale}`)
    }
    row.style.fontSize = originalFont
    button.disabled = false
    button.textContent = originalText
    return samples
  })
  for (const font of ['default', '24px']) {
    const samples = loaderBox.filter(sample => sample.label.endsWith(`@${font}`))
    const heights = samples.map(sample => sample.rowHeight)
    assert(Math.max(...heights) - Math.min(...heights) <= 1,
      `loader row shifts between enabled and busy at ${font}: ${JSON.stringify(samples)}`)
    for (const sample of samples) {
      assert(sample.rowHeight >= 48 && sample.buttonHeight >= 44 && sample.buttonWidth >= 44,
        `loader hit box is too small in ${sample.label}: ${JSON.stringify(sample)}`)
      assert(sample.visibility === 'visible' && sample.tabIndex >= 0,
        `loader button is not visibly keyboard-reachable in ${sample.label}: ${JSON.stringify(sample)}`)
    }
  }
  assert(loaderBox.filter(sample => sample.label.endsWith('@24px')).every(sample => Math.abs(sample.fontSize - 24) <= 0.5),
    `large-text test did not reach the actual button: ${JSON.stringify(loaderBox)}`)

  await loaderButton.focus()
  assert(await loaderButton.evaluate(button => document.activeElement === button), 'real loader did not take keyboard focus')
  // A settled, mid-content reader keeps its screen position across a keyboard load.
  await setScrollTop(400)
  await settleFrames(phone)
  const keyboardBefore = await scrollMetrics(phone)
  const [, secondResponse] = await Promise.all([
    phone.keyboard.press('Enter'),
    phone.waitForResponse(response => HISTORY_PAGE_PATHS.includes(new URL(response.url()).pathname), { timeout: CLIENT_TIMEOUT_MS }),
  ])
  const secondResult = await secondResponse.json()
  assert.equal(secondResult.result?.ok, true, `keyboard history page rejected: ${sanitized(JSON.stringify(secondResult))}`)
  assert.equal(secondResult.result.value?.hasMore, true, 'keyboard page unexpectedly exhausted history')
  await phone.waitForFunction(text => document.querySelector('[data-conversation-scroll]')?.textContent?.includes(text),
    turnText(50), { timeout: CLIENT_TIMEOUT_MS })
  await settleFrames(phone)
  await waitForQuietScroll(phone)
  const keyboardAfter = await scrollMetrics(phone)
  const keyboardAdded = keyboardAfter.height - keyboardBefore.height
  assert(Math.abs((keyboardAfter.top - keyboardBefore.top) - keyboardAdded) <= 12,
    `keyboard page prepend did not preserve viewport position: ${JSON.stringify({ keyboardBefore, keyboardAfter, keyboardAdded })}`)
  assert.equal(pageRequests.length, 2, 'keyboard page compensation chained another request')

  const [, thirdResponse] = await Promise.all([
    loaderButton.click(),
    phone.waitForResponse(response => HISTORY_PAGE_PATHS.includes(new URL(response.url()).pathname), { timeout: CLIENT_TIMEOUT_MS }),
  ])
  const thirdResult = await thirdResponse.json()
  assert.equal(thirdResult.result?.ok, true, `pointer history page rejected: ${sanitized(JSON.stringify(thirdResult))}`)
  assert.equal(thirdResult.result.value?.hasMore, false, 'pointer load did not exhaust the seeded history')
  await phone.waitForFunction(text => document.querySelector('[data-conversation-scroll]')?.textContent?.includes(text),
    turnText(1), { timeout: CLIENT_TIMEOUT_MS })
  await loader.waitFor({ state: 'detached', timeout: CLIENT_TIMEOUT_MS })
  assert.equal(pageRequests.length, 3, 'keyboard and pointer fallback did not make exactly one request each')
  assert(pageRequests.every(request => request.method === 'POST' && HISTORY_PAGE_PATHS.includes(request.url)),
    `unexpected history transport: ${JSON.stringify(pageRequests)}`)
  assert.equal(promptRequests, 0, 'history smoke attempted a model prompt')
  const summary = { seededTurns, noInputRequests, pageRequests: pageRequests.length,
    busyBox, enabledBox, beforeCommit, afterCommit, addedHeight, beforeMulti, afterMulti, loaderBox, touchTrace, promptRequests }
  console.log('Packed DSH history smoke passed: gesture-settled clicks (no mid-drag request), zone-exit cancel, pending-page second gesture, three real older pages, stable viewport, no chained load, two-contact no-spurious-load/quiet expiry, keyboard and pointer loader.')
  console.log(JSON.stringify(summary))
}

try {
  await run()
} catch (error) {
  failure = new Error(`${sanitized(error instanceof Error ? error.stack ?? error.message : String(error))}\n${dsh?.logs() ?? ''}`)
} finally {
  releaseFirstPage?.()
  const failures = failure === undefined ? [] : [failure]
  if (browser !== undefined) await browser.close().catch(error => { recordSmokeFailure(failures, error) })
  if (dsh !== undefined) {
    try {
      const stopped = await dsh.close()
      if (stopped.forced || (stopped.code !== 0 && stopped.signal !== 'SIGTERM')) {
        throw new Error(`History scroll DSH fixture did not stop quiescently: ${sanitized(JSON.stringify(stopped))}`)
      }
    } catch (error) { recordSmokeFailure(failures, error) }
  }
  await removeTemporaryRoot(root, prefix).catch(error => { recordSmokeFailure(failures, error) })
  completeSmoke(failures)
}
