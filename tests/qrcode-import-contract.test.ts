import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The plugin's `qrcode` import must be a default import.
 *
 * DSH loads plugins as `vm.SourceTextModule`. In that environment a CommonJS
 * package is presented as a synthetic module with a single `default` export, so
 * a namespace import sees no named exports. `qrcode` re-exports its
 * implementation (`module.exports = require('./server')`), which means
 * `import * as QRCode` yields an object whose `toString` is `undefined` — the
 * call throws, the pairing code renders empty, and the panel shows no QR code
 * at all. Node's own loader hides this, so the defect only appears inside DSH.
 *
 * Verified with a `vm.SourceTextModule` harness: the namespace form throws
 * `TypeError: QRCode.toString is not a function`, the default form returns the
 * SVG.
 */
const SOURCES = ['src/gateway.ts', 'src/iroh-pairing.ts']

describe('qrcode import contract', () => {
  for (const source of SOURCES) {
    it(`${source} imports qrcode as a default export`, () => {
      const text = readFileSync(join(process.cwd(), source), 'utf8')
      expect(text).toMatch(/^import QRCode from 'qrcode'$/mu)
      // A namespace import compiles and passes every Node-only test, then fails
      // only inside the host, so it is rejected outright.
      expect(text).not.toMatch(/^import \* as QRCode from 'qrcode'$/mu)
    })
  }
})
