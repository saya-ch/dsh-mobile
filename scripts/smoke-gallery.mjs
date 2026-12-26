import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'

const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')

async function checkShellSync(page) {
  const { messageCandidates, syncs, markedColumn, expectedColumn, loaders, clicks } = await page.evaluate(async () => {
    const stock = document.querySelector('#stock-frame')
    const sibling = (frame, center) => `<div class="wide App_${frame} active"><aside class="App_sidebarCol"></aside><div class="App_${center}"></div></div>`
    const decoys = document.createElement('div')
    decoys.innerHTML = sibling('frameExtra', 'centerCol') + sibling('frame', 'centerColExtra')
    stock.before(decoys)
    stock.insertAdjacentHTML('afterend', sibling('frame', 'centerCol'))
    const later = stock.nextElementSibling
    const scroller = stock.querySelector('[data-conversation-scroll]')
    scroller.style.cssText = 'height:120px;overflow:auto'
    scroller.innerHTML = '<div class="Chat_scroll"><div class="Chat_columnExtra"></div><div class="text Chat_column live"></div></div>'
    const columns = [...scroller.firstElementChild.children]
    const column = columns[1]
    const message = '<article class="Turn_row"><div class="Turn_body"><span class="Turn_text">message</span><span class="Turn_time"></span></div></article>'
    column.innerHTML = message.repeat(100)
    const loader = document.createElement('div')
    loader.className = 'Chat_older row'
    loader.innerHTML = '<button>Earlier</button>'
    const replacement = loader.cloneNode(true)
    const clicks = []
    loader.firstChild.onclick = () => clicks.push('old')
    replacement.firstChild.onclick = () => clicks.push('new')

    // Count results handed to JS, including candidates beyond an early hit.
    let messageCandidates = 0
    let syncs = 0
    const originals = [Document.prototype, Element.prototype].map(proto => [proto, proto.querySelectorAll])
    for (const [proto, query] of originals) {
      proto.querySelectorAll = function (selector) {
        const nodes = query.call(this, selector)
        if (!selector.includes('[class')) return nodes
        for (const node of nodes) {
          if (node !== column && column.contains(node)) messageCandidates++
        }
        return nodes
      }
    }
    try {
      for (let i = 0; i < 10; i++) {
        if (i === 5) scroller.prepend(loader)
        delete column.dataset.dshMobileMessageColumn
        column.insertAdjacentHTML('beforeend', message)
        await window.frame()
        if (column.dataset.dshMobileMessageColumn === 'true' && document.querySelector('[data-dsh-mobile-frame]') === stock) syncs++
      }
      // Spend an eligible wheel intent before the next observer pass can refresh any stale binding.
      const oldMarker = loader.dataset.dshMobileHistoryLoader
      scroller.scrollTop = 200
      scroller.dispatchEvent(new Event('scroll'))
      loader.replaceWith(replacement)
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -200 }))
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll'))
      await window.frame()
      return {
        messageCandidates, syncs, clicks,
        markedColumn: columns.indexOf(document.querySelector('[data-dsh-mobile-message-column]')),
        expectedColumn: columns.indexOf(column),
        loaders: [oldMarker, replacement.dataset.dshMobileHistoryLoader],
      }
    } finally {
      for (const [proto, query] of originals) proto.querySelectorAll = query
      decoys.remove()
      later.remove()
      scroller.replaceChildren()
      scroller.removeAttribute('style')
    }
  })
  assert.equal(syncs, 10)
  assert.equal(markedColumn, expectedColumn)
  assert.deepEqual(loaders, ['true', 'true'])
  assert.deepEqual(clicks, ['new'])
  assert.equal(messageCandidates, 0)
  console.log('Passed: ignores unrelated transcript classes on shell sync')
}

const browser = await chromium.launch({ headless: true })
let cases = 0
try {
  for (const [lang, add, camera, gallery] of [['en', 'Add', 'Take photo', 'Gallery'], ['zh', '添加', '拍照', '相册'], ['it', 'Aggiungi', 'Scatta foto', 'Galleria']]) {
    const context = await browser.newContext({ viewport: { width: 393, height: 844 } })
    try {
      const page = await context.newPage()
      await page.route('https://gallery.test/**', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><style>button{min-height:40px}svg{width:16px;height:16px}</style></head><body><main class="dshm-main"><section data-conversation-session="one"><div data-conversation-scroll></div><div data-composer-card><div data-input-scroll><div contenteditable="true" data-composer-input>draft</div></div><div><div><button id="add" aria-haspopup="listbox" aria-expanded="true">+</button><div data-trigger-menu><div role="listbox"><div role="presentation">${add}</div><button role="option" class="Menu_item"><span class="Menu_itemIcon">F</span><span class="Menu_itemName">File</span></button><button role="option">Goal</button><button role="option">Plan</button><button role="option">Feedback</button><div role="presentation">Other</div><button role="option">Compact</button><button role="option">Model</button></div></div></div><div></div></div></div></section></main></body></html>` }))
      await page.goto('https://gallery.test/')
      await page.evaluate(() => {
        window.drops = []
        window.dragovers = 0
        window.imageDropOwner = event => { window.dragovers++; event.preventDefault(); event.dataTransfer.dropEffect = 'copy' }
        window.frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        window.menu = document.querySelector('[data-trigger-menu]')
        window.closeMenu = () => { document.querySelector('#add').ariaExpanded = 'false'; window.menu.remove() }
        window.openMenu = () => { document.querySelector('#add').ariaExpanded = 'true'; document.querySelector('#add').after(window.menu) }
        document.addEventListener('dragover', window.imageDropOwner)
        document.addEventListener('drop', event => { window.drops.push({ files: [...event.dataTransfer.files].map(file => file.name), items: [...event.dataTransfer.items].map(item => item.getAsFile().name) }) })
        window.__ModuleLoader__ = { load: ({ factory }) => { window.mobile = factory(name => { if (name === 'react') return {}; throw new Error(name) }) } }
      })
      await page.addScriptTag({ content: client })
      await page.evaluate(() => {
        const cleanup = []
        window.mobile.apply({ effect: effect => { const dispose = effect(); if (typeof dispose === 'function') cleanup.push(dispose) }, get: () => undefined, slots: { inject: () => () => {}, register: () => () => {} } })
        window.disposeMobile = () => cleanup.reverse().forEach(dispose => dispose())
      })
      const button = page.locator('[data-dsh-mobile-media-action="gallery"]')
      await button.waitFor({ timeout: 5000 }).catch(async error => { throw new Error(`${lang}: ${await page.locator('body').innerHTML()}`, { cause: error }) })
      assert.equal(await button.getAttribute('aria-label'), gallery)
      assert.equal(await page.locator('[data-dsh-mobile-media-action="camera"]').getAttribute('aria-label'), camera)
      assert.deepEqual(await page.locator('[role="listbox"]').evaluate(list => [...list.children].map(child => child.textContent)), [add, gallery, camera, 'FFile', 'Goal', 'Plan', 'Feedback', 'Other', 'Compact', 'Model'])
      assert.equal(await button.getAttribute('class'), 'Menu_item')
      assert.ok(await button.evaluate(element => { const rect = element.getBoundingClientRect(); return rect.height >= 40 && element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)) }))
      // Observer passes retain the same nodes and do not repeatedly mutate their placement/classes.
      await page.evaluate(() => { window.galleryNode = document.querySelector('[data-dsh-mobile-media-action="gallery"]'); window.menuMutations = 0; window.menuObserver = new MutationObserver(records => { window.menuMutations += records.length }); window.menuObserver.observe(document.querySelector('[role="listbox"]'), { childList: true, subtree: true, attributes: true }); document.body.classList.add('gallery-observer-wake') })
      await page.evaluate(() => window.frame())
      assert.equal(await page.evaluate(() => window.menuMutations), 0)
      await page.evaluate(() => { window.menuObserver.disconnect(); const menu = document.querySelector('[data-trigger-menu]'); menu.innerHTML = menu.innerHTML.replace(/<button[^>]*data-dsh-mobile-media-action[\s\S]*?<\/button>/g, ''); })
      await button.waitFor()
      assert.equal(await button.count(), 1)
      assert.equal(await button.evaluate(element => element === window.galleryNode), true)
      assert.deepEqual(await page.locator('[role="listbox"]').evaluate(list => [...list.children].map(child => child.textContent)), [add, gallery, camera, 'FFile', 'Goal', 'Plan', 'Feedback', 'Other', 'Compact', 'Model'])
      // Keep a valid stock frame/composer mounted: absence of .dshm-main must
      // suppress Gallery without merely losing all composer/menu detection.
      await page.evaluate(() => {
        const main = document.querySelector('main')
        const frame = document.createElement('div')
        frame.id = 'stock-frame'
        frame.className = 'wide App_fixture_frame active'
        const sidebar = document.createElement('aside')
        sidebar.className = 'App_fixture_sidebarCol'
        main.before(frame)
        main.className = 'panel App_fixture_centerCol active'
        frame.append(sidebar, main)
      })
      await page.waitForFunction(() => document.querySelector('[data-dsh-mobile-frame]') !== null
        && document.querySelector('[data-dsh-mobile-media-action="gallery"]') === null)
      assert.equal(await page.locator('.dshm-main').count(), 0)
      assert.equal(await page.locator('[data-dsh-mobile-media-action="camera"]').count(), 1)
      assert.equal(await page.locator('[data-composer-card] [data-trigger-menu] [role="listbox"]').count(), 1)
      assert.deepEqual(await page.locator('[role="listbox"]').evaluate(list => [...list.children].map(child => child.textContent)), [add, 'FFile', 'Goal', 'Plan', 'Feedback', camera, 'Other', 'Compact', 'Model'])
      if (lang === 'en') await checkShellSync(page)
      await page.evaluate(() => {
        const frame = document.querySelector('#stock-frame')
        const main = document.querySelector('main')
        frame.before(main)
        frame.remove()
        main.className = 'dshm-main'
      })
      await button.waitFor()
      // A closed menu must detach both actions without probing the drop owner on every sync.
      assert.equal(await page.evaluate(async () => {
        window.dragovers = 0
        window.closeMenu()
        await window.frame()
        for (let i = 0; i < 3; i++) { document.body.classList.toggle('wake'); await window.frame() }
        return window.dragovers
      }), 0)
      assert.equal(await page.evaluate(() => window.menu.querySelectorAll('[data-dsh-mobile-media-action]').length), 0)
      for (const busy of [true, false]) {
        await page.evaluate(async value => {
          window.closeMenu()
          document.querySelector('[data-composer-card]').ariaBusy = String(value)
          await window.frame()
          window.openMenu()
        }, busy)
        await button.waitFor()
        assert.deepEqual(await page.locator('[data-dsh-mobile-media-action]').evaluateAll(actions => actions.map(action => action.disabled)), [busy, busy])
      }
      // Without a document dragover owner, image preflight cannot authorize
      // intake. A synthetic click must not bypass the disabled control guard.
      await page.evaluate(() => {
        document.removeEventListener('dragover', window.imageDropOwner)
        window.blockedPickerOpens = 0
        window.normalInputClick = HTMLInputElement.prototype.click
        HTMLInputElement.prototype.click = function () { window.blockedPickerOpens++ }
        document.querySelector('[data-composer-card]').classList.add('wake-no-drop-owner')
      })
      await page.waitForFunction(() => document.querySelector('[data-dsh-mobile-media-action="gallery"]').disabled)
      await button.evaluate(element => element.dispatchEvent(new MouseEvent('click', { bubbles: true })))
      assert.equal(await page.evaluate(() => window.blockedPickerOpens), 0)
      assert.equal(await page.locator('input[type="file"]').count(), 0)
      assert.deepEqual(await page.evaluate(() => window.drops), [])
      await page.evaluate(() => {
        document.addEventListener('dragover', window.imageDropOwner)
        document.querySelector('[data-composer-card]').classList.remove('wake-no-drop-owner')
      })
      await page.waitForFunction(() => !document.querySelector('[data-dsh-mobile-media-action="gallery"]').disabled)
      // The drop owner can disappear between the last render and the click.
      await button.evaluate(element => {
        document.removeEventListener('dragover', window.imageDropOwner)
        element.click()
        document.addEventListener('dragover', window.imageDropOwner)
        HTMLInputElement.prototype.click = window.normalInputClick
      })
      assert.equal(await page.evaluate(() => window.blockedPickerOpens), 0)
      const choose = async () => {
        const pending = page.waitForEvent('filechooser')
        await button.click()
        const chooser = await pending
        const input = chooser.element()
        assert.equal(await input.getAttribute('accept'), 'image/*')
        assert.equal(await input.getAttribute('capture'), null)
        assert.equal(await chooser.isMultiple(), true)
        return { chooser, input }
      }
      let selection = await choose()
      await selection.chooser.setFiles([{ name: 'first.png', mimeType: 'image/png', buffer: Buffer.from('image') }, { name: 'second.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('image') }])
      await page.waitForFunction(() => window.drops.length === 1)
      assert.deepEqual(await page.evaluate(() => window.drops), [{ files: ['first.png', 'second.jpg'], items: ['first.png', 'second.jpg'] }])
      await page.waitForFunction(() => !document.querySelector('[data-dsh-mobile-media-action="gallery"]').disabled)
      selection = await choose()
      await selection.input.evaluate(input => input.dispatchEvent(new Event('cancel')))
      await page.waitForFunction(() => document.querySelectorAll('input[type="file"]').length === 0)
      assert.equal(await page.evaluate(() => window.drops.length), 1)
      await page.waitForFunction(() => !document.querySelector('[data-dsh-mobile-media-action="gallery"]').disabled)
      selection = await choose()
      await page.evaluate(() => { document.querySelector('[data-conversation-session]').setAttribute('data-conversation-session', 'two') })
      await selection.chooser.setFiles({ name: 'stale.png', mimeType: 'image/png', buffer: Buffer.from('image') })
      await page.waitForFunction(() => document.querySelectorAll('input[type="file"]').length === 0)
      assert.equal(await page.evaluate(() => window.drops.length), 1)
      await page.waitForFunction(() => !document.querySelector('[data-dsh-mobile-media-action="gallery"]').disabled)
      // Settle the menu removal first: the session marker alone must invalidate
      // the pending picker, even when both writes precede the next frame.
      for (const timing of ['separate', 'synchronous']) {
        selection = await choose()
        await page.evaluate(async timing => {
          window.closeMenu()
          await window.frame()
          const session = document.querySelector('[data-conversation-session]')
          session.dataset.conversationSession = 'three'
          if (timing === 'separate') await window.frame()
          session.dataset.conversationSession = 'two'
        }, timing)
        await selection.chooser.setFiles({ name: `stale-${timing}.png`, mimeType: 'image/png', buffer: Buffer.from('image') })
        await page.waitForFunction(() => document.querySelectorAll('input[type="file"]').length === 0)
        await page.evaluate(() => window.openMenu())
        await button.waitFor()
        await page.waitForFunction(() => !document.querySelector('[data-dsh-mobile-media-action="gallery"]').disabled)
      }
      assert.deepEqual(await page.evaluate(() => window.drops.slice(1)), [])
      // With the menu open, changing only the marker must refresh availability.
      for (const id of ['', 'two']) {
        await page.evaluate(async id => {
          document.querySelector('[data-conversation-session]').dataset.conversationSession = id
          await window.frame()
        }, id)
        assert.equal(await button.isDisabled(), id === '')
      }
      // A picker-open rejection cleans up and unlocks a later explicit retry.
      await page.evaluate(() => { window.realInputClick = HTMLInputElement.prototype.click; HTMLInputElement.prototype.click = function () { throw new Error('owned picker rejection') } })
      await button.click()
      await page.waitForFunction(() => document.querySelector('.dsh-mobile-media-toast').dataset.visible === 'true')
      assert.equal(await page.locator('input[type="file"]').count(), 0)
      await page.evaluate(() => { HTMLInputElement.prototype.click = window.realInputClick })
      await page.waitForFunction(() => !document.querySelector('[data-dsh-mobile-media-action="gallery"]').disabled)
      selection = await choose()
      await page.evaluate(() => { history.pushState({}, '', '/other') })
      await selection.chooser.setFiles({ name: 'old-route.png', mimeType: 'image/png', buffer: Buffer.from('image') })
      await page.waitForFunction(() => document.querySelectorAll('input[type="file"]').length === 0)
      assert.equal(await page.evaluate(() => window.drops.length), 1)
      await page.waitForFunction(() => !document.querySelector('[data-dsh-mobile-media-action="gallery"]').disabled)
      // Intake must still have a drop owner at delivery, not just at click.
      selection = await choose()
      await page.evaluate(() => { document.removeEventListener('dragover', window.imageDropOwner) })
      await selection.chooser.setFiles({ name: 'owner-gone.png', mimeType: 'image/png', buffer: Buffer.from('image') })
      await page.waitForFunction(() => !document.querySelector('[data-dsh-mobile-media-action="gallery"]').hasAttribute('aria-busy'))
      assert.equal(await page.evaluate(() => window.drops.length), 1)
      await page.evaluate(() => {
        document.addEventListener('dragover', window.imageDropOwner)
        window.closeMenu()
        window.openMenu()
      })
      await page.waitForFunction(() => !document.querySelector('[data-dsh-mobile-media-action="gallery"]').disabled)
      // A fresh request survives same-value, shadowed and unrelated marker writes.
      selection = await choose()
      await page.evaluate(async () => {
        window.closeMenu()
        await window.frame()
        const session = document.querySelector('[data-conversation-session]')
        session.dataset.conversationSession = 'two'
        session.dataset.dshMobileSession = 'shadowed'
        document.querySelector('[data-conversation-scroll]').dataset.conversationSession = 'unrelated'
        await window.frame()
      })
      await selection.chooser.setFiles({ name: 'retry.png', mimeType: 'image/png', buffer: Buffer.from('image') })
      await page.evaluate(() => window.openMenu())
      await button.waitFor()
      await page.waitForFunction(() => !document.querySelector('[data-dsh-mobile-media-action="gallery"]').disabled)
      assert.deepEqual(await page.evaluate(() => window.drops.slice(1)), [{ files: ['retry.png'], items: ['retry.png'] }])
      // The empty inner marker masks the outer conversation, so the dedicated
      // marker wins even when the two outer attributes contain the same id.
      await page.evaluate(() => {
        document.querySelector('section').dataset.dshMobileSession = 'two'
        const mask = document.createElement('div')
        mask.dataset.conversationSession = ''
        const card = document.querySelector('[data-composer-card]')
        card.before(mask)
        mask.append(card)
      })
      const cameraPicker = page.waitForEvent('filechooser')
      await page.locator('[data-dsh-mobile-media-action="camera"]').click()
      const oldCamera = (await cameraPicker).element()
      for (const [change, selector, marker] of [
        ['dedicated', 'section', 'data-dsh-mobile-session'],
        ['inner', '[data-conversation-session=""]', 'data-conversation-session'],
        ['inserted', '[data-composer-card]', 'data-conversation-session'],
        ['shadowed', 'section', 'data-conversation-session'],
      ]) {
        selection = await choose()
        // A late cancellation must not tear down the newer Gallery guard.
        if (change === 'dedicated') await oldCamera.evaluate(input => input.dispatchEvent(new Event('cancel')))
        await page.evaluate(async ({ change, selector, marker, input }) => {
          window.closeMenu()
          // Settle input removal too, so chooser cleanup cannot queue a DOM
          // observer microtask ahead of the result in the inserted-marker case.
          if (change === 'inserted') input.remove()
          await window.frame()
          const target = document.querySelector(selector)
          const previous = target.getAttribute(marker)
          const files = [new File(['image'], `${change}.png`, { type: 'image/png' })]
          Object.defineProperty(input, 'files', { value: files })
          // Queue the result before mutating, without yielding to observers.
          input.dispatchEvent(new Event('change'))
          target.setAttribute(marker, 'three')
          if (previous === null) target.removeAttribute(marker)
          else target.setAttribute(marker, previous)
        }, { change, selector, marker, input: selection.input })
        await page.evaluate(() => window.openMenu())
        await button.waitFor()
        await page.waitForFunction(() => !document.querySelector('[data-dsh-mobile-media-action="gallery"]').disabled)
      }
      assert.deepEqual(await page.evaluate(() => window.drops.slice(2)), [{ files: ['shadowed.png'], items: ['shadowed.png'] }])
      selection = await choose()
      // Double taps while busy cannot create another hidden input.
      await button.evaluate(element => element.dispatchEvent(new MouseEvent('click', { bubbles: true })))
      assert.equal(await page.locator('input[type="file"]').count(), 1)
      await page.evaluate(() => { window.lateInput = document.querySelector('input[type="file"]'); Object.defineProperty(window.lateInput, 'files', { value: [new File(['image'], 'after-dispose.png', { type: 'image/png' })] }); window.disposeMobile() })
      await page.waitForFunction(() => document.querySelectorAll('input[type="file"]').length === 0)
      await page.evaluate(() => { window.lateInput.dispatchEvent(new Event('change')) })
      assert.equal(await page.evaluate(() => window.drops.length), 3)
      assert.equal(await button.count(), 0)
      cases++
    } finally { await context.close() }
  }
  console.log(`Gallery mounted-browser smoke passed (${cases} locales; stock Gallery absence, drop owner at render/click/delivery, chooser MIME/capture, multiple file+item handoff, idempotence, rerender, cancellation, session round trips, retry, disposal). Controlled DSH-markup fixture; not physical Android or actual DSH draft persistence.`)
} finally { await browser.close() }
