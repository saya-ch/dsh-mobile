/**
 * Verify the model-picker IME policy on a real mounted shell.
 *
 * DSH's model picker focuses its own search field on purpose
 * (`searchRef.current?.focus()`) so the arrow keys can cycle results once a
 * catalog holds more than four entries. On a phone that focus summons the IME
 * and covers the list the user just opened. The mobile adapter withholds the IME
 * instead of moving focus, so the picker's own keyboard navigation keeps working.
 *
 * Why the search field is injected rather than opened through the real picker:
 * the policy lives in a React effect on the mounted shell, so it needs a real DSH
 * runtime — but a runtime without a configured model catalog renders the menu
 * without the search row (`showSearch` is `choices.length > 4`), so the real
 * picker cannot produce it here. What is verified is the adapter's own contract
 * on a genuinely mounted shell: an element shaped exactly like the upstream
 * search field receives focus, and the mounted policy withholds the IME while
 * keeping the focus.
 *
 * Not covered: whether a specific Android WebView actually hides its keyboard,
 * and upstream's own decision to render the search row. The latter is upstream
 * source (`searchRow` guarded by `showSearch`, focused via `searchRef`), not
 * something this repository controls.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { packBundle } from './packed-profile.mjs'
import { createMobileProfile, launchDsh, removeTemporaryRoot, openPairing, pairMobilePage, dismissOnboarding, CLIENT_TIMEOUT_MS, sanitized } from './mobile-boot-fixture.mjs'

const dshBin = process.env.DSH_BOOT_SMOKE_BIN ?? fileURLToPath(new URL('../node_modules/@deepseek-ai/dsh/lib/bin.js', import.meta.url))
const source = fileURLToPath(new URL('..', import.meta.url))
const root = await mkdtemp(join(tmpdir(), 'dsh-mobile-model-ime-'))
let dsh
let browser

let sequence = 0
/** Call one real DSH RPC the way the stock client does. */
async function rpc(page, method, request) {
  const response = await page.evaluate(async ({ method, request, rpcId }) => {
    const result = await fetch(`/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: { request } } }),
      signal: AbortSignal.timeout(60000),
    })
    return { status: result.status, body: await result.json() }
  }, { method, request, rpcId: `model-ime-smoke-${++sequence}` })
  assert.equal(response.status, 200, sanitized(JSON.stringify(response)))
  assert.equal(response.body.result?.ok, true, sanitized(JSON.stringify(response)))
  return response.body.result.value
}

/**
 * Insert a search field shaped like upstream's and focus it, then report what the
 * mounted policy did. Runs inside the page.
 */
const PROBE = () => {
  const menu = document.createElement('div')
  menu.id = 'owned-model-menu'
  menu.setAttribute('role', 'menu')
  const field = document.createElement('input')
  field.id = 'owned-model-search'
  field.type = 'text'
  field.setAttribute('role', 'searchbox')
  field.setAttribute('aria-controls', 'owned-models')
  field.setAttribute('aria-label', 'Search models')
  field.setAttribute('placeholder', 'Search models')
  menu.append(field)
  const list = document.createElement('div')
  list.id = 'owned-models'
  list.setAttribute('role', 'group')
  menu.append(list)
  document.body.append(menu)
  field.focus()
  return {
    focused: document.activeElement === field,
    inputmode: field.getAttribute('inputmode'),
  }
}

try {
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  const home = await createMobileProfile(root, { tarball: await packBundle(source, root), dshBin })
  dsh = launchDsh(root, home, dshBin)
  browser = await chromium.launch({ headless: true })
  const desktop = await browser.newPage({ locale: 'en-US' })
  const pairUrl = await openPairing(desktop, await dsh.ready(), dsh.logs)
  const createdWorkspace = await rpc(desktop, 'workspace/create', { path: workspace })

  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'en-US', isMobile: true, hasTouch: true, reducedMotion: 'reduce' })
  const errors = []
  phone.on('pageerror', error => errors.push(String(error)))
  await pairMobilePage(phone, pairUrl, dsh.logs)
  await dismissOnboarding(phone)

  // A Session in the owned workspace is what mounts the composer and the shell.
  const drawer = phone.locator('.dshm-drawer')
  if (await drawer.getAttribute('data-open') !== 'true') await drawer.locator('button[data-dsh-mobile-toggle]').click()
  const created = phone.waitForResponse(response => new URL(response.url()).pathname === '/api/session/create')
  await drawer.locator(`[role="treeitem"][data-row-key="workspace:${createdWorkspace.workspace.workspaceId}"]`).getByRole('button').last().click()
  await created
  await phone.locator('[data-composer-input][contenteditable="true"]').first().waitFor({ state: 'visible', timeout: CLIENT_TIMEOUT_MS })
  if (await drawer.getAttribute('data-open') === 'true') await drawer.locator('button[data-dsh-mobile-toggle]').click()
  await phone.waitForFunction(() => document.querySelector('.dshm-drawer')?.getAttribute('data-open') === 'false')

  // The mounted shell must be present; that is what owns the policy listener.
  assert.equal(await phone.locator('.dshm-shell').count(), 1, 'the mobile shell did not mount')

  const touch = await phone.evaluate(PROBE)
  assert.equal(touch.focused, true,
    'the search field must keep focus so the picker arrow keys keep working')
  assert.equal(touch.inputmode, 'none',
    `a touch device must withhold the IME on the picker search field, got inputmode=${touch.inputmode}`)
  console.log('Touch-primary: picker search field focused with inputmode=none (IME withheld).')

  // Typing must still reach the field: withholding the IME is not read-only.
  await phone.locator('#owned-model-search').type('model')
  assert.equal(await phone.locator('#owned-model-search').inputValue(), 'model',
    'the withheld field must still accept typed input')

  // A deliberate tap is a request to type, so the keyboard comes back.
  await phone.locator('#owned-model-search').dispatchEvent('pointerdown')
  const afterTap = await phone.evaluate(() => document.getElementById('owned-model-search')?.getAttribute('inputmode') ?? null)
  assert.equal(afterTap, null,
    `a deliberate tap must restore the IME, got inputmode=${afterTap}`)
  console.log('Touch-primary: a deliberate tap restores the IME, and typing still works.')

  // A searchbox controlling something else must not be claimed. Wait out the
  // shell's own suppression window first so this measures the policy, not a race.
  await phone.waitForTimeout(1200)
  const other = await phone.evaluate(() => {
    const field = document.createElement('input')
    field.id = 'owned-other-search'
    field.type = 'search'
    field.setAttribute('role', 'searchbox')
    field.setAttribute('aria-controls', 'owned-other-list')
    document.body.append(field)
    field.focus()
    return { focused: document.activeElement === field, inputmode: field.getAttribute('inputmode') }
  })
  assert.equal(other.focused, true, 'an unrelated searchbox keeps its focus')
  assert.equal(other.inputmode, null,
    `an unrelated searchbox must not be withheld, got inputmode=${other.inputmode}`)
  console.log('Touch-primary: an unrelated searchbox is left untouched.')

  // A desktop-keyboard device must be left exactly as upstream left it. The
  // pairing window is single-use, so rather than pairing a second page, override
  // the touch query on the paired page: the policy reads it at focus time.
  await phone.emulateMedia({ media: 'screen' })
  const keyboard = await phone.evaluate(() => {
    // Force the no-hover/coarse-pointer query to stop matching for this probe.
    const original = window.matchMedia
    window.matchMedia = query => query === '(hover: none), (pointer: coarse)'
      ? { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }
      : original.call(window, query)
    try {
      const field = document.createElement('input')
      field.id = 'owned-keyboard-search'
      field.type = 'text'
      field.setAttribute('role', 'searchbox')
      field.setAttribute('aria-controls', 'owned-keyboard-models')
      document.body.append(field)
      field.focus()
      return { focused: document.activeElement === field, inputmode: field.getAttribute('inputmode') }
    } finally { window.matchMedia = original }
  })
  assert.equal(keyboard.focused, true, 'a desktop device still focuses the field')
  assert.equal(keyboard.inputmode, null,
    `a desktop-keyboard device must not be withheld, got inputmode=${keyboard.inputmode}`)
  console.log('Desktop-keyboard: the search field is left as upstream left it.')

  assert.deepEqual(errors, [], `page errors: ${sanitized(JSON.stringify(errors))}`)
  console.log('Model picker IME policy passed on a real mounted shell: touch withholds the IME while keeping focus and typing, a deliberate tap restores it, an unrelated searchbox is untouched, and a desktop-keyboard device is unchanged. Real soft-keyboard visibility still needs a physical device.')
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  if (dsh?.logs) console.error(sanitized(dsh.logs()))
  process.exitCode = 1
} finally {
  if (browser) await browser.close().catch(() => {})
  if (dsh) await dsh.close().catch(() => {})
  await removeTemporaryRoot(root).catch(() => rm(root, { recursive: true, force: true }).catch(() => {}))
}
