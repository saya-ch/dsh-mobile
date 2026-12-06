import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const mobileRoot = process.env.DSH_BOOT_SMOKE_MOBILE_ROOT === undefined
  ? fileURLToPath(new URL('..', import.meta.url)) : resolve(process.env.DSH_BOOT_SMOKE_MOBILE_ROOT)
const client = await readFile(resolve(mobileRoot, 'lib/client.js'), 'utf8')
const launchOptions = { headless: true }
if (process.env.DSH_SMOKE_BROWSER_EXECUTABLE !== undefined) {
  launchOptions.executablePath = resolve(process.env.DSH_SMOKE_BROWSER_EXECUTABLE)
}
const browser = await chromium.launch(launchOptions)

async function extractNativeStyles() {
  const context = await browser.newContext()
  try {
    const page = await context.newPage()
    await page.route('http://session-tabs.test/**', route => route.fulfill({ status: 200, body: '<!doctype html>' }))
    await page.goto('http://session-tabs.test/')
    await page.evaluate(() => {
      window.__ModuleLoader__ = { load: ({ factory }) => {
        window.mobileClient = factory(name => {
          if (name === 'react') return {}
          throw new Error(`Unexpected client dependency: ${name}`)
        })
      } }
    })
    await page.addScriptTag({ content: client })
    return await page.evaluate(() => {
      const cleanup = []
      try {
        window.mobileClient.apply({
          effect: effect => { const dispose = effect(); if (typeof dispose === 'function') cleanup.push(dispose) },
          get: () => undefined,
          slots: { inject: () => () => {}, register: () => () => {} },
        })
        const style = document.querySelector('style[data-plugin="dsh-mobile"]')
        if (style === null || !style.textContent.includes('data-dsh-mobile-session-header')) {
          throw new Error('Built client did not install its native mobile stylesheet')
        }
        return style.textContent
      } finally { cleanup.reverse().forEach(dispose => dispose()) }
    })
  } finally { await context.close() }
}

const fixtureStyles = `
  * { box-sizing:border-box }
  html, body { margin:0; width:100%; min-height:100%; font:16px/1.5 Arial,sans-serif }
  [data-dsh-mobile-center] { width:100vw }
  [data-dsh-mobile-header] { display:grid; grid-template-columns:auto minmax(0,1fr); width:calc(100% - 16px); margin:0 8px; padding:10px 8px 0 42px }
  .ConversationRoot_tabs_fixture { grid-column:1/-1; display:flex; gap:16px 20px; width:100%; min-width:0; align-items:flex-start; flex-wrap:wrap; margin-top:10px; padding-left:8px }
  .ConversationRoot_viewTabs_fixture { display:flex; flex-wrap:wrap; gap:32px; min-width:0; min-height:25px }
  .ConversationRoot_tab_fixture { --dsh-tab-hit-inline:10px; position:relative; box-sizing:border-box; min-height:35px; margin:-10px calc(-1 * var(--dsh-tab-hit-inline)) 0; padding:10px var(--dsh-tab-hit-inline) 9px; border:0; background:transparent; font:500 13px/16px Arial,sans-serif; white-space:nowrap; cursor:pointer }
  .ConversationRoot_tab_fixture::after { content:''; position:absolute; right:var(--dsh-tab-hit-inline); bottom:-1px; left:var(--dsh-tab-hit-inline); height:2px; background:transparent }
  .ConversationRoot_tab_fixture[aria-selected="true"]::after { background:#3274df }
  .ConversationRoot_tabLabel_fixture { display:block; max-width:54px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
  .Tooltip_anchor_fixture { display:inline-flex; min-width:0 }
  .ConversationRoot_viewsMoreAnchor_fixture { display:flex; flex:none; align-items:center }
  .ConversationRoot_viewsMore_fixture { width:22px; height:22px; margin-top:-3px; padding:0; border:0; background:#eee }
  .ConversationRoot_viewsMore_fixture svg { width:14px; height:14px }
  /* dsh-mobile 0.9.11 applies its bottom padding to both the button and label. */
  @media (max-width:768px) {
    .ConversationRoot_tabs_fixture { min-height:28px; margin-top:0 }
    [data-dsh-mobile-session-header] [class*="_tab"] { padding-bottom:5px !important }
  }
`

const views = [
  { id: 'chat', label: '对话' },
  { id: 'trajectory', label: '轨迹' },
  { id: 'gallery', label: '画廊' },
  { id: 'context', label: '上下文' },
  { id: 'extra', label: '工具' },
]
const longViews = [
  { id: 'chat', label: 'Chat' },
  { id: 'trajectory', label: 'Trajectory' },
  { id: 'gallery', label: 'Gallery' },
  { id: 'context', label: 'Context monitor' },
  { id: 'extra', label: 'Additional tool view' },
]
const markup = `<!doctype html><html class="dsh-native-mobile-active"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${fixtureStyles}</style></head><body><main data-dsh-mobile-center><header id="session-header" data-dsh-mobile-header data-dsh-mobile-session-header><div class="ConversationRoot_tabs_fixture" id="tab-row"><div class="ConversationRoot_viewTabs_fixture" id="view-tabs" role="tablist" data-conversation-tabs></div><div class="ConversationRoot_viewsMoreAnchor_fixture" id="more-anchor"><span class="Tooltip_anchor_fixture"><button class="ConversationRoot_viewsMore_fixture" id="more-button" type="button" aria-haspopup="menu" aria-label="More views"><svg aria-hidden="true" viewBox="0 0 14 14"><circle cx="7" cy="7" r="1"/><circle cx="2" cy="7" r="1"/><circle cx="12" cy="7" r="1"/></svg></button></span></div></div></header></main><script>
  window.__views = ${JSON.stringify(views)}
  window.renderTabs = () => {
    const row = document.querySelector('#tab-row')
    const list = document.querySelector('#view-tabs')
    const limit = Math.max(1, Math.floor((row.clientWidth - 48) / 120))
    const visible = window.__views.slice(0, limit)
    list.replaceChildren(...visible.map((view, index) => {
      const button = document.createElement('button')
      button.type = 'button'; button.setAttribute('role', 'tab')
      button.setAttribute('aria-selected', String(index === 0));
      button.className = 'ConversationRoot_tab_fixture'
      button.addEventListener('click', () => {
        for (const tab of list.querySelectorAll('[role="tab"]')) tab.setAttribute('aria-selected', String(tab === button))
      })
      const label = document.createElement('span')
      label.className = 'ConversationRoot_tabLabel_fixture'
      const tooltip = document.createElement('span')
      tooltip.className = 'Tooltip_anchor_fixture'
      label.textContent = view.label
      tooltip.append(label)
      button.append(tooltip)
      return button
    }))
    return { limit, visible: visible.map(view => view.label) }
  }
  window.selectTab = button => {
    for (const tab of document.querySelectorAll('[role="tab"]')) {
      const selected = tab === button
      tab.setAttribute('aria-selected', String(selected))
      tab.classList.toggle('is-active', selected)
    }
  }
</script></body></html>`

const nativeStyles = await extractNativeStyles()
const customStyles = process.env.DSH_SMOKE_CUSTOM_CSS ? await readFile(process.env.DSH_SMOKE_CUSTOM_CSS, 'utf8') : ''
const candidateStyles = nativeStyles + '\n' + customStyles
let cases = 0
try {
  const measurements = []
  for (const width of [280, 320, 360, 393, 400, 430, 768, 900]) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true })
    try {
      const page = await context.newPage()
      await page.setContent(markup)
      const baseline = await page.evaluate(() => window.renderTabs())
      const before = await page.locator('#tab-row').evaluate(row => ({
        clientWidth: row.clientWidth,
        rectWidth: row.getBoundingClientRect().width,
        labelOffset: row.querySelector('[class*="_tabLabel"]').getBoundingClientRect().top - row.getBoundingClientRect().top,
      }))
      await page.addStyleTag({ content: candidateStyles })
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      const afterRender = await page.evaluate(() => window.renderTabs())
      const geometry = await page.evaluate(() => {
        const row = document.querySelector('#tab-row')
        const list = document.querySelector('#view-tabs')
        const more = document.querySelector('#more-button')
        const box = element => {
          const rect = element.getBoundingClientRect()
          return { left:rect.left, right:rect.right, top:rect.top, bottom:rect.bottom, width:rect.width, height:rect.height }
        }
        const visualFontSize = element => {
          const style = getComputedStyle(element)
          const size = Number.parseFloat(style.fontSize)
          const zoom = Number.parseFloat(getComputedStyle(element.closest('#tab-row')).zoom || '1')
          return Number.isFinite(size) ? size * zoom : size
        }
        return {
          clientWidth:row.clientWidth, scrollWidth:row.scrollWidth, zoom:getComputedStyle(row).zoom,
          tabFontSize:visualFontSize(list.querySelector('[role="tab"] [class*="_tabLabel"]')),
          tabMaxWidth:getComputedStyle(list.querySelector('[role="tab"]')).maxWidth,
          listOverflow:getComputedStyle(list).overflow,
          moreVisualWidth:more.getBoundingClientRect().width,
          moreVisualHeight:more.getBoundingClientRect().height,
          row:box(row), list:box(list), more:box(more), moreCss:{width:getComputedStyle(more).width,minWidth:getComputedStyle(more).minWidth,height:getComputedStyle(more).height,parent:more.parentElement.className,grandparent:more.parentElement.parentElement.className},
          listClientWidth:list.clientWidth, listScrollWidth:list.scrollWidth,
          lastTabRight:list.lastElementChild?.getBoundingClientRect().right ?? list.getBoundingClientRect().right,
          moreGap:more.getBoundingClientRect().left - (list.lastElementChild?.getBoundingClientRect().right ?? list.getBoundingClientRect().right),
          tabs:[...list.querySelectorAll('[role="tab"]')].map(tab => ({
            label:tab.textContent.trim(), box:box(tab), textOverflow:tab.querySelector('[class*="_tabLabel"]').scrollWidth > tab.querySelector('[class*="_tabLabel"]').clientWidth,
          })),
          moreSlack:row.getBoundingClientRect().right - more.getBoundingClientRect().right,
          pageWidth:document.documentElement.scrollWidth,
        }
      })
      const mobile = width <= 768
      assert.equal(geometry.zoom, mobile ? '0.55' : '1', `${width}px: zoom gate`)
      assert(geometry.row.width > 0, `${width}px: row missing`)
      assert(Math.abs(geometry.row.width - before.rectWidth) <= 1, `${width}px: zoom changed visual row width ${JSON.stringify({before,geometry})}`)
      if (mobile) assert(geometry.clientWidth >= before.clientWidth * 1.8, `${width}px: measured width did not expand ${JSON.stringify({before,geometry})}`)
      else assert.equal(geometry.clientWidth, before.clientWidth, `${width}px: desktop row measurement changed`)
      assert.equal(afterRender.limit, Math.max(1, Math.floor((geometry.clientWidth - 48) / 120)), `${width}px: host budget drifted`)
      if (mobile && baseline.visible.length < views.length) assert(afterRender.visible.length > baseline.visible.length, `${width}px: no additional view became visible ${JSON.stringify({baseline,afterRender,geometry})}`)
      else assert.deepEqual(afterRender.visible, baseline.visible, `${width}px: unnecessary tab selection changed`)
      if (mobile) {
        assert(Math.abs(geometry.moreGap - 6) < 1, `${width}px: More did not follow the last tab ${JSON.stringify(geometry)}`)
        // The compensation rules are only visible in what a person sees, not in the declarations: a short
        // Chinese label is held open by min-width, so shrinking the font size leaves the box unchanged and
        // every other assertion still passes.
        assert(Math.abs(geometry.tabFontSize - 13) < 0.6, `${width}px: tab text is ${geometry.tabFontSize}px, not the stock 13px ${JSON.stringify(geometry)}`)
        assert(geometry.moreVisualWidth >= 22, `${width}px: More button is ${geometry.moreVisualWidth}px wide, below the stock 22px ${JSON.stringify(geometry)}`)
        assert(geometry.moreVisualHeight >= 22, `${width}px: More button is ${geometry.moreVisualHeight}px tall, below the stock 22px ${JSON.stringify(geometry)}`)
        assert(geometry.listOverflow === 'visible', `${width}px: the tab list must not clip its own content, got overflow ${geometry.listOverflow}`)
        assert(Math.abs(geometry.row.height - 28) < 1, `${width}px: row height differs from the native mobile 28px ${JSON.stringify(geometry.row)}`)
        const labelOffset = await page.locator('#tab-row').evaluate(row => row.querySelector('[class*="_tabLabel"]').getBoundingClientRect().top - row.getBoundingClientRect().top)
        assert(Math.abs(labelOffset - before.labelOffset) < 0.5, `${width}px: label offset ${labelOffset}px differs from stock ${before.labelOffset}px`)
        assert(geometry.more.right <= geometry.row.right + 1, `${width}px: More falls outside the row`)
        const iconOffset = await page.locator('#tab-row').evaluate(row => {
          const label = row.querySelector('[class*="_tabLabel"]').getBoundingClientRect()
          const icon = row.querySelector('#more-button svg').getBoundingClientRect()
          return (icon.top + icon.height / 2) - (label.top + label.height / 2)
        })
        assert(Math.abs(iconOffset) < 0.5, `${width}px: More icon differs from the label center by ${iconOffset}px`)
      }
      assert(geometry.pageWidth <= width + 1, `${width}px: page gained horizontal overflow`)
      for (const tab of geometry.tabs) {
        if (mobile) assert(tab.box.width >= 43 && tab.box.height >= 27, `${width}px: ${tab.label} target below 44×28px ${JSON.stringify(tab)}`)
        assert(!tab.textOverflow, `${width}px: short Chinese label was clipped ${JSON.stringify(tab)}`)
        if (mobile) assert(tab.box.left >= geometry.row.left - 1 && tab.box.right <= geometry.row.right + 1, `${width}px: tab lies outside the row ${JSON.stringify(tab)}`)
      }
      if (width === 400) {
        assert.equal(baseline.visible.length, 2, '400px baseline should reproduce the two-tab budget')
        assert.equal(afterRender.visible.length, 4, '400px zoomed row should include Gallery and Context')
        const gallery = page.getByRole('tab', { name: '画廊' })
        const box = await gallery.boundingBox()
        assert(box !== null && box.width >= 43 && box.height >= 27, 'gallery tab lost its 44×28px touch box')
        await gallery.click()
        assert.equal(await gallery.getAttribute('aria-selected'), 'true', 'native tab activation changed')
        const activeBar = await gallery.evaluate(tab => {
          const bar = getComputedStyle(tab, '::after')
          const zoom = Number.parseFloat(getComputedStyle(tab.closest('#tab-row')).zoom)
          return { color: bar.backgroundColor, height: parseFloat(bar.height) * zoom, bottom: parseFloat(bar.bottom) * zoom }
        })
        assert.notEqual(activeBar.color, 'rgba(0, 0, 0, 0)', 'active indicator disappeared')
        assert(Math.abs(activeBar.height - 2) < 0.1, 'active indicator thickness differs from the host')
        assert(Math.abs(activeBar.bottom + 1) < 0.1, 'active indicator bottom offset differs from the host')
      }
      measurements.push({ width, baseline:baseline.visible.length, after:afterRender.visible.length, row:Math.round(geometry.row.width), budget:afterRender.limit, listOverflow:geometry.listScrollWidth > geometry.listClientWidth })
      cases++
    } finally { await context.close() }
  }

  // Longer English labels are ellipsized inside a bounded tab box so the full
  // host budget still fits; More remains immediately after the final tab.
  const context = await browser.newContext({ viewport: { width:400, height:844 }, hasTouch:true })
  try {
    const page = await context.newPage()
    await page.setContent(markup.replace(`window.__views = ${JSON.stringify(views)}`, `window.__views = ${JSON.stringify(longViews)}`))
    await page.addStyleTag({ content:candidateStyles })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const render = await page.evaluate(() => window.renderTabs())
    const geometry = await page.evaluate(() => {
      const list = document.querySelector('#view-tabs')
      const lastTab = list.lastElementChild.getBoundingClientRect()
      const more = document.querySelector('#more-button').getBoundingClientRect()
      const row = document.querySelector('#tab-row').getBoundingClientRect()
      return { listClient:list.clientWidth, listScroll:list.scrollWidth, lastTabRight:lastTab.right, moreLeft:more.left, moreRight:more.right, rowRight:row.right, labelOverflow:list.lastElementChild.querySelector('[class*="_tabLabel"]').scrollWidth > list.lastElementChild.querySelector('[class*="_tabLabel"]').clientWidth }
    })
    assert(render.visible.includes('Gallery'), 'plugin view was absent from the English visible prefix')
    assert(geometry.labelOverflow, 'long English label should ellipsize inside its tab')
    assert(Math.abs(geometry.moreLeft - geometry.lastTabRight - 6) < 1, `More did not follow the long labels: ${JSON.stringify(geometry)}`)
    cases++
  } finally { await context.close() }

  // The same hashed class on a stock plugin page must not receive the session
  // zoom workaround (#495 guard).
  const stockContext = await browser.newContext({ viewport:{ width:400, height:844 } })
  try {
    const page = await stockContext.newPage()
    await page.setContent(markup.replace('data-dsh-mobile-header data-dsh-mobile-session-header', 'data-dsh-mobile-header').replace('ConversationRoot_tabs_fixture', 'PluginManager_tabs_fixture'))
    await page.addStyleTag({ content:candidateStyles })
    const zoom = await page.locator('#tab-row').evaluate(row => getComputedStyle(row).zoom)
    assert.equal(zoom, '1', 'session zoom leaked into a stock plugin header')
    cases++
  } finally { await stockContext.close() }

  console.log(`PASS ${cases} session-tab budget/layout cases on ${browser.version()}`)
  for (const row of measurements) console.log(`${row.width}px: ${row.baseline} -> ${row.after} tabs, row ${row.row}px, budget ${row.budget}, inner-scroll=${row.listOverflow}`)
} finally { await browser.close() }
