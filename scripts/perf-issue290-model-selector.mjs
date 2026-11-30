/**
 * #290 evidence: does switching Sessions re-request the model catalog, and can a
 * plugin restore the last-used label without touching DSH core?
 *
 * Runs the real packed Mobile plugin against a real isolated DSH 0.2.1-rc.2
 * profile in real Chromium, then measures the actual `/api/session/modelCatalog`
 * and `/api/llm/listProviders` traffic across Session switches, plus what the
 * composer's model seat renders while that traffic is in flight.
 *
 * The switch itself goes through DSH's own public `ctx.uiWorkspace.openSession`,
 * exposed by a test-only Host+client fixture the way the sidebar smoke does; no
 * stock handler is replaced. It never submits a prompt and never starts a model
 * call.
 *
 * Usage:
 *   node scripts/perf-issue290-model-selector.mjs
 * Environment (all optional, owned temp values otherwise):
 *   DSH_BOOT_SMOKE_BIN                  DSH CLI entry (defaults to the checkout's)
 *   DSH_BOOT_SMOKE_MOBILE_TARBALL       exact packed plugin tarball
 *   DSH_ISSUE290_EVIDENCE_DIRECTORY     where the JSON + screenshots are written
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { installPackedBundle, packBundle } from './packed-profile.mjs'
import {
  createMobileProfile, launchDsh, removeTemporaryRoot, openPairing,
  pairMobilePage, dismissOnboarding, CLIENT_TIMEOUT_MS, sanitized,
} from './mobile-boot-fixture.mjs'

const repository = fileURLToPath(new URL('..', import.meta.url))
const dshBin = process.env.DSH_BOOT_SMOKE_BIN
  ?? fileURLToPath(new URL('../node_modules/@deepseek-ai/dsh/lib/bin.js', import.meta.url))
const evidenceDirectory = process.env.DSH_ISSUE290_EVIDENCE_DIRECTORY
  ?? join(repository, 'local', 'issue290-model-selector-evidence')
const prefix = 'dsh-mobile-issue290-'
const root = await mkdtemp(join(tmpdir(), prefix))
const fixtureName = 'dsh-mobile-issue290-fixture'

let dsh
let browser
let failure
const observations = {
  catalogRequests: [],
  listProviderRequests: [],
  switchTimeline: [],
  seatSamples: [],
}

/**
 * The only capability the fixture adds: open an owned Session through DSH's own
 * `ctx.uiWorkspace.openSession`, commit one completed synthetic Turn so the
 * Session appears in the real Workspace tree (blank Sessions are omitted), and
 * register one adapter that only advertises model metadata.
 *
 * The adapter's `stream` throws, so no model call can succeed even by accident:
 * this fixture is a catalog, not a provider. Nothing stock is replaced.
 */
const fixtureClient = `window.__ModuleLoader__.load({id:${JSON.stringify(fixtureName)},factory:require=>{
 const state={};window.__issue290Fixture=state;
 function apply(ctx){ctx.effect(()=>{
  state.hasSession=id=>ctx.sessions.list.getSnapshot().byId[id]!==undefined;
  state.openSession=id=>ctx.uiWorkspace.openSession(id);
  state.activeSession=()=>ctx.uiWorkspace.getSnapshot()?.activeSessionId ?? null;
  return()=>{delete window.__issue290Fixture}
 })}
 return{inject:['uiWorkspace','sessions'],apply};
}});`

/**
 * Host half: an LLM adapter that advertises models without ever streaming one.
 * `stream` rejects, so this fixture cannot become a real model request.
 */
const fixtureHost = `import {LlmAdapter} from '@deepseek-ai/dsh-llm';
import {createUserMessage} from '@deepseek-ai/dsh-llm';

const MODELS = [
  { id: 'fixture-model-a', name: 'Fixture Model A', description: 'Catalog-only fixture model' },
  { id: 'fixture-model-b', name: 'Fixture Model B', description: 'Catalog-only fixture model' },
];

class CatalogOnlyAdapter extends LlmAdapter {
  providerInfo(provider) { return { id: provider, name: 'Fixture Provider' } }
  listModels(provider) { return Promise.resolve(MODELS.map(model => ({ ...model, provider }))) }
  resolveModel(provider, model) {
    const found = MODELS.find(entry => entry.id === model);
    return Promise.resolve({ provider, id: model, name: found?.name ?? model });
  }
  async *stream() { throw new Error('issue290 fixture adapter never streams a model') }
}

export const inject=['webServer','sessionController','sessions','llm'];
export function apply(ctx){
 ctx.llm.registerAdapter(['fixture-provider'], new CatalogOnlyAdapter());
 ctx.effect(()=>ctx.webServer.register({kind:'exact',path:'/api/issue290-fixture',handler:async(request,response)=>{
 if(request.method!=='POST'){response.writeHead(405);response.end();return}
 const id=new URL(request.url,'http://fixture.invalid').searchParams.get('id');
 const resolved=await ctx.sessionController.resolveAgent(id);
 if(resolved.agent===undefined){response.writeHead(409,{'Content-Type':'application/json'});response.end(JSON.stringify({error:resolved.error}));return}
 const session=resolved.agent.session;
 session.append('turn/start',{turn:1});
 session.append('user/message',createUserMessage({content:[{type:'text',text:'Owned completed issue-290 fixture; no model runs.'}],source:{kind:'user'}}),{surfaceOp:'append'});
 // A real request/header is what makes modelSelection.lastUsed observable; the
 // adapter above never streams, so this records an intent and runs no model.
 session.append('request/header',{reason:'initial',header:{config:{provider:'fixture-provider',model:'fixture-model-a'}}});
 session.append('turn/end',{turn:1,reason:{kind:'completed'}});await ctx.sessions.flush(session);
 response.writeHead(200,{'Content-Type':'application/json'});response.end(JSON.stringify({ok:true}));
}}))}
`

async function addFixture(home) {
  const directory = join(root, fixtureName)
  await mkdir(join(directory, 'lib'), { recursive: true })
  await writeFile(join(directory, 'package.json'), JSON.stringify({
    name: fixtureName, version: '1.0.0', type: 'module', main: './lib/index.mjs',
    exports: { '.': './lib/index.mjs', './package.json': './package.json', './client': './lib/client.js' },
    peerDependencies: { '@deepseek-ai/dsh-llm': '*' },
    dsh: {
      bundle: { patch: './cordis.patch.yml' },
      client: { platform: 'web', inject: ['@deepseek-ai/dsh-client-ui-workspace'], immediately: true },
    },
  }) + '\n')
  await writeFile(join(directory, 'lib/index.mjs'), fixtureHost)
  await writeFile(join(directory, 'lib/client.js'), `${fixtureClient}\n`)
  await writeFile(join(directory, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'issue290-fixture', name: fixtureName }] }]) + '\n')
  await installPackedBundle(await packBundle(directory, root), join(home, 'profiles', 'web'), { dshBin })
}

/**
 * Answer one real RPC through the mounted page, the way the client carrier does.
 * Generated descriptors name their single business parameter, so the caller's
 * value travels under that wire name (`request`, or `_request` for an unused one).
 * @param page - authenticated Mobile page.
 * @param method - Remote endpoint.
 * @param request - the endpoint's request value.
 * @param argumentName - the descriptor's wire name for it.
 */
async function rpc(page, method, request, argumentName = 'request') {
  const response = await page.evaluate(async ({ method, request, argumentName }) => {
    const result = await fetch(`/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args: { [argumentName]: request } },
      }),
      signal: AbortSignal.timeout(60_000),
    })
    return { status: result.status, body: await result.json() }
  }, { method, request, argumentName })
  assert.equal(response.status, 200, `${method} HTTP failure`)
  assert.equal(response.body.result?.ok, true, `${method} RPC failure: ${JSON.stringify(response.body.result?.error)}`)
  return response.body.result.value
}

/** Record every real model-catalog / provider-list POST the page issues. */
function observeModelTraffic(page) {
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (request.method() !== 'POST') return
    if (url.pathname === '/api/session/modelCatalog') {
      observations.catalogRequests.push({ at: Date.now(), body: request.postData() })
    }
    if (url.pathname === '/api/llm/listProviders') {
      observations.listProviderRequests.push({ at: Date.now(), body: request.postData() })
    }
  })
}

/** Read the composer model seat's own rendered state. */
async function sampleSeat(page, label) {
  const sample = await page.evaluate((label) => {
    const seat = document.querySelector('[data-slot="conversation.input.model"]')
    const trigger = seat?.querySelector('button') ?? null
    const labelSpan = trigger?.querySelector('span') ?? null
    return {
      label,
      at: Date.now(),
      seatPresent: seat !== null,
      triggerLabel: labelSpan?.textContent ?? null,
      triggerAria: trigger?.getAttribute('aria-label') ?? null,
      busy: trigger?.getAttribute('aria-busy') ?? null,
      disabled: trigger?.disabled ?? null,
      title: trigger?.getAttribute('title') ?? null,
      statusText: seat?.textContent?.slice(0, 160) ?? null,
    }
  }, label)
  observations.seatSamples.push(sample)
  return sample
}

/** Switch to an owned Session through DSH's own navigation, then sample the seat. */
async function switchTo(page, sessionId, label) {
  await page.waitForFunction(id => window.__issue290Fixture?.hasSession(id) === true, sessionId, { timeout: CLIENT_TIMEOUT_MS })
  const before = observations.catalogRequests.length
  await page.evaluate(id => window.__issue290Fixture.openSession(id), sessionId)
  const early = await sampleSeat(page, `${label}:immediate`)
  await page.waitForTimeout(600)
  const settled = await sampleSeat(page, `${label}:settled`)
  observations.switchTimeline.push({
    label,
    catalogRequestsDuringSwitch: observations.catalogRequests.length - before,
    early,
    settled,
  })
  return settled
}

try {
  await mkdir(evidenceDirectory, { recursive: true })
  const tarball = process.env.DSH_BOOT_SMOKE_MOBILE_TARBALL ?? await packBundle(repository, root)
  const home = await createMobileProfile(root, { tarball, dshBin })
  await addFixture(home)
  dsh = launchDsh(root, home, dshBin)
  const baseUrl = await dsh.ready()
  const origin = new URL(baseUrl).origin

  browser = await chromium.launch()
  const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const desktopPage = await desktopContext.newPage()
  const pairUrl = await openPairing(desktopPage, baseUrl, () => dsh.logs())

  // Owned Workspace and two Sessions, created through the real services.
  const workspacePath = join(root, 'owned-workspace')
  await mkdir(workspacePath, { recursive: true })
  const workspace = await rpc(desktopPage, 'workspace/create', { path: workspacePath })
  const workspaceId = workspace.workspace.workspaceId
  const sessions = []
  for (const title of ['Issue 290 first', 'Issue 290 second']) {
    const created = await rpc(desktopPage, 'session/create', { workspaceId })
    const seeded = await desktopPage.evaluate(async (id) => {
      const response = await fetch(`/api/issue290-fixture?id=${encodeURIComponent(id)}`, { method: 'POST', signal: AbortSignal.timeout(60_000) })
      const text = await response.text()
      let body
      try { body = JSON.parse(text) } catch { body = undefined }
      return { status: response.status, body }
    }, created.sessionId)
    assert.equal(seeded.status, 200, `Owned completed-Turn fixture rejected: ${JSON.stringify(seeded)}`)
    assert.equal(seeded.body?.ok, true, 'Owned completed-Turn fixture was not accepted')
    sessions.push({ sessionId: created.sessionId, title })
  }
  assert.notEqual(sessions[0].sessionId, sessions[1].sessionId, 'two distinct Sessions are required')

  const phoneContext = await browser.newContext({
    viewport: { width: 393, height: 720 },
    locale: 'en-US',
    isMobile: true,
    hasTouch: true,
    reducedMotion: 'reduce',
  })
  const phonePage = await phoneContext.newPage()
  observeModelTraffic(phonePage)
  await pairMobilePage(phonePage, pairUrl, () => dsh.logs())
  await dismissOnboarding(phonePage)
  await phonePage.waitForFunction(() => typeof window.__issue290Fixture?.openSession === 'function', undefined, { timeout: CLIENT_TIMEOUT_MS })

  // Baseline: the catalog the mounted page already loaded for the Host generation.
  const baselineCatalog = observations.catalogRequests.length
  const baselineProviders = observations.listProviderRequests.length

  const firstSettled = await switchTo(phonePage, sessions[0].sessionId, 'first')
  const secondSettled = await switchTo(phonePage, sessions[1].sessionId, 'second')
  const backSettled = await switchTo(phonePage, sessions[0].sessionId, 'back-to-first')

  // Rapid switching: an older catalog response must not overwrite the newer Session.
  const rapidBefore = observations.catalogRequests.length
  await phonePage.evaluate(id => window.__issue290Fixture.openSession(id), sessions[1].sessionId)
  await phonePage.evaluate(id => window.__issue290Fixture.openSession(id), sessions[0].sessionId)
  await phonePage.evaluate(id => window.__issue290Fixture.openSession(id), sessions[1].sessionId)
  await phonePage.waitForTimeout(800)
  const afterRapid = await sampleSeat(phonePage, 'after-rapid')
  const rapidRequests = observations.catalogRequests.length - rapidBefore

  // Open the model menu: the seat's own explicit load trigger.
  const menuOpened = await phonePage.evaluate(() => {
    const seat = document.querySelector('[data-slot="conversation.input.model"]')
    const trigger = seat?.querySelector('button')
    if (trigger === null || trigger === undefined) return false
    trigger.click()
    return true
  })
  await phonePage.waitForTimeout(600)
  const menuOptions = menuOpened
    ? await phonePage.locator('[role="menuitemradio"]').count()
    : 0
  await phonePage.keyboard.press('Escape')

  // What DSH itself renders before the catalog arrives: the projection is already
  // in the Session-open payload, so the label need not wait for the catalog.
  const projectionEvidence = await phonePage.evaluate(async (sessionId) => {
    const response = await fetch('/api/session/projections', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request', rpcId: crypto.randomUUID(), method: 'session/projections',
        payload: { args: { request: { sessionId } } },
      }),
    })
    const body = await response.json()
    return { ok: body.result?.ok === true, value: body.result?.value ?? null }
  }, sessions[0].sessionId)

  // What the Host catalog actually advertises, and what DSH renders from it.
  const catalogValue = await phonePage.evaluate(async () => {
    const response = await fetch('/api/session/modelCatalog', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request', rpcId: crypto.randomUUID(), method: 'session/modelCatalog',
        payload: { args: {} },
      }),
    })
    const body = await response.json()
    return body.result?.ok === true ? body.result.value : { error: body.result?.error }
  })

  const report = {
    issue: 290,
    dsh: { origin, bin: dshBin },
    tarball,
    sessions,
    workspaceId,
    menuOpened,
    menuOptions,
    totals: {
      catalogRequests: observations.catalogRequests.length,
      listProviderRequests: observations.listProviderRequests.length,
      catalogRequestsAtBaseline: baselineCatalog,
      listProviderRequestsAtBaseline: baselineProviders,
      catalogRequestsDuringRapidSwitching: rapidRequests,
    },
    uniqueCatalogRpcIds: new Set(observations.catalogRequests.map(entry => {
      try { return JSON.parse(entry.body ?? '{}').rpcId } catch { return undefined }
    })).size,
    switchTimeline: observations.switchTimeline.map(entry => ({
      label: entry.label,
      catalogRequestsDuringSwitch: entry.catalogRequestsDuringSwitch,
      early: entry.early,
      settled: entry.settled,
    })),
    settledLabels: {
      first: firstSettled.triggerLabel,
      second: secondSettled.triggerLabel,
      backToFirst: backSettled.triggerLabel,
      afterRapid: afterRapid.triggerLabel,
    },
    projectionEvidence,
    catalogValue,
    seatSamples: observations.seatSamples,
  }
  await writeFile(join(evidenceDirectory, 'issue290-report.json'), JSON.stringify(report, null, 2) + '\n')
  assert(catalogValue.groups?.some(group => group.models?.some(model => model.id === 'fixture-model-a')),
    'Fixture provider did not advertise a valid model catalog')
  await phonePage.screenshot({ path: join(evidenceDirectory, 'issue290-phone.png') })
  console.log(JSON.stringify({
    ok: true,
    totals: report.totals,
    settledLabels: report.settledLabels,
    switchTimeline: report.switchTimeline.map(entry => ({
      label: entry.label,
      catalogRequestsDuringSwitch: entry.catalogRequestsDuringSwitch,
      immediateLabel: entry.early.triggerLabel,
      immediateBusy: entry.early.busy,
      settledLabel: entry.settled.triggerLabel,
    })),
    menuOpened,
    menuOptions,
    projectionKind: report.projectionEvidence.value?.kind ?? null,
    evidenceDirectory,
  }, null, 2))
} catch (error) {
  failure = error
  console.error(`ISSUE290 EVIDENCE FAILED: ${error instanceof Error ? error.message : String(error)}`)
  if (dsh !== undefined) console.error(sanitized(dsh.logs()))
  process.exitCode = 1
} finally {
  const cleanupFailures = []
  if (browser !== undefined) await browser.close().catch(error => { cleanupFailures.push(error) })
  if (dsh !== undefined) await dsh.close().catch(error => { cleanupFailures.push(error) })
  if (cleanupFailures.length === 0) await removeTemporaryRoot(root, prefix).catch(error => { cleanupFailures.push(error) })
  if (cleanupFailures.length > 0) { failure = new AggregateError(cleanupFailures, 'issue290 fixture cleanup failed'); process.exitCode = 1; console.error(failure) }
  if (failure === undefined) process.exitCode = 0
}
