/**
 * Render the two defects #495 reported, with the real class names, in a real browser.
 *
 * Manual check, listed in CONTRIBUTING's browser table: it needs Playwright and the built
 * bundles, and no CI lane runs it. Selector assertions in the test suite cannot see a computed
 * height or whether two buttons share a row, which is the whole reason this exists.
 *
 * The bundles inline the stylesheets as template literals whose `${…}` placeholders are
 * evaluated at runtime, so the extractor substitutes the same constants. Reading the
 * literal text and hoping is what made the first run report a failure that was an
 * artefact of this script, not of the code.
 */
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright'

const SUBSTITUTIONS = {
  NATIVE_MOBILE_OVERLAY_QUERY: '(max-width:768px)',
  WIDE_LAYOUT_ATTRIBUTE: 'data-dshm-wide',
  COMPOSER_CARD_SELECTOR: '[data-composer-card]',
  FOLDED_RAIL_OFFSET_QUERY: '(min-width:769px)',
  STATISTICS_DOCK_SELECTOR: '[data-composer-dock]',
  MOBILE_STATS_COLLAPSED_ATTRIBUTE: 'data-dsh-mobile-stats-collapsed',
}

function extractStylesheet(file, name) {
  const bundle = readFileSync(new URL(file, import.meta.url), 'utf8')
  const marker = `const ${name} = \``
  const start = bundle.indexOf(marker)
  if (start < 0) throw new Error(`${name} not found in ${file}`)
  let index = start + marker.length
  let value = ''
  while (index < bundle.length) {
    const character = bundle[index]
    if (character === '\\') { value += bundle[index + 1] ?? ''; index += 2; continue }
    if (character === '`') break
    value += character
    index += 1
  }
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, key) => {
    const replacement = SUBSTITUTIONS[key]
    if (replacement === undefined) throw new Error(`no substitution for \${${key}}`)
    return replacement
  })
}

const nativeStyles = extractStylesheet('../lib/client.js', 'NATIVE_MOBILE_STYLES')
const layoutStyles = extractStylesheet('../lib/mobile-layout.js', 'MOBILE_LAYOUT_STYLES')

// The real CSS-Modules class names this install produces.
const TABS = '_tabs_1lga9_1'
const TAB = '_tab_1lga9_1'
const TITLE_ROW = '_titleRow_an3wzG_1'

const results = []
const record = (name, pass, detail) => {
  results.push({ name, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}`)
  console.log(`      ${detail}`)
}

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true })
const page = await context.newPage()

/** A header shaped like the session header or like a stock panel's, marked accordingly. */
async function headerTabs({ sessionMarker }) {
  const marker = sessionMarker ? ' data-dsh-mobile-session-header="true"' : ''
  // SegmentedTabs is a grid. ConversationSession puts its tablist inside a
  // flex row. Two unstyled block children instead stack and report two lines.
  const tabs = sessionMarker
    ? `<div class="_tabs_session" id="tabs" style="display:flex">
        <div class="_viewTabs_session" role="tablist" data-conversation-tabs style="display:flex">
          <button role="tab">对话</button><button role="tab">轨迹</button>
        </div>
      </div>`
    : `<div class="${TABS}" id="tabs" role="tablist" style="grid-template-columns:repeat(2,minmax(0,1fr))">
        <button role="tab" class="${TAB}">已安装</button><button role="tab" class="${TAB}">插件市场</button>
      </div>`
  await page.setContent(`<!doctype html><html><head><style>
    * { box-sizing:border-box }
    .${TABS} { display:grid; padding:4px }
    .${TAB} { height:34px; padding:0 12px }
  </style></head><body>
    <div class="dshm-shell" style="width:390px">
      <header data-dsh-mobile-header${marker}>
        <div class="${TITLE_ROW}">Title</div>
        ${tabs}
      </header>
    </div></body></html>`)
  await page.addStyleTag({ content: nativeStyles })
  return page.locator('#tabs').evaluate(row => ({
    height: row.getBoundingClientRect().height,
    padding: getComputedStyle(row).paddingLeft,
  }))
}

// --- Defect 1: a stock page's tab pill must keep its own size ---
const stock = await headerTabs({ sessionMarker: false })
record(
  'a stock page header keeps its own tab size',
  stock.height === 42 && stock.padding === '4px',
  `plugin manager: height=${stock.height}px, padding=${stock.padding}`,
)

const session = await headerTabs({ sessionMarker: true })
record(
  'the session header still gets the compact tab rules',
  Math.abs(session.height - 28) < 0.5,
  `session header: visual height=${session.height}px (expected 28px)`,
)

// --- Defect 2: the two plan-approval buttons share a row ---
// The rules anchor on `[data-plan-review-key]>section`, so the key belongs on the wrapper and
// the section has to be its child. A key on the section itself matches nothing and measured
// nothing.
await page.setContent(`<!doctype html><html><head></head><body>
  <div class="dshm-shell" style="width:390px">
    <div data-plan-review-key="k1">
      <section>
        <div class="strip">Plan</div>
        <div class="summary">Plan text</div>
        <div class="footer">
          <div class="feedback"></div>
          <div class="actions"><button id="a">要求修改</button><button id="b">同意执行</button></div>
        </div>
      </section>
    </div>
  </div></body></html>`)
await page.addStyleTag({ content: layoutStyles })
const buttons = await page.evaluate(() => {
  const read = id => {
    const box = document.querySelector(`#${id}`).getBoundingClientRect()
    return { top: Math.round(box.top), width: Math.round(box.width) }
  }
  const footer = document.querySelector('.footer').getBoundingClientRect()
  return { a: read('a'), b: read('b'), footer: Math.round(footer.width) }
})
record(
  'the two plan-approval buttons share a row',
  buttons.a.top === buttons.b.top,
  `要求修改 top=${buttons.a.top} width=${buttons.a.width}; 同意执行 top=${buttons.b.top} width=${buttons.b.width}`,
)
// Equal halves, without hard-coding the sheet's spacing: a button that spans the row still
// shares a top with its neighbour, so width is what catches the defect this guards.
const widest = Math.max(buttons.a.width, buttons.b.width)
record(
  'each button takes about half the footer and neither owns the row',
  Math.abs(buttons.a.width - buttons.b.width) <= 2 && widest <= buttons.footer * 0.6,
  `widths ${buttons.a.width} / ${buttons.b.width} in a ${buttons.footer}px footer`
    + ` (${Math.round((widest / buttons.footer) * 100)}% each)`,
)

await browser.close()

const failed = results.filter(entry => !entry.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length === 0 ? 0 : 1)
