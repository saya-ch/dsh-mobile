/**
 * Controlled sidecar fixture for src/iroh.ts pipe-drain coverage.
 *
 * Writes a valid ready event synchronously, then floods stderr and stdout with
 * more bytes than each OS pipe can hold before recording a marker. Without a
 * permanent consumer either blocking write stalls this process, so the marker
 * never appears; draining both pipes lets the marker be written and the
 * sidecar stay responsive until the controller stops it. It never touches the
 * network.
 */
import { writeFileSync, writeSync } from 'node:fs'

const marker = process.argv[2]
const endpointId = process.argv[3]
if (marker === undefined || endpointId === undefined) {
  process.stderr.write('usage: iroh-sidecar-pipe.mjs <marker> <endpoint-id>\n')
  process.exit(2)
}

writeSync(1, `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: endpointId, direct_addresses: [], local_only: false })}\n`)
const line = `${'x'.repeat(1023)}\n`
for (let index = 0; index < 1024; index++) writeSync(2, line)
for (let index = 0; index < 1024; index++) writeSync(1, line)
writeFileSync(marker, 'pipes-drained')

process.stdin.on('data', chunk => {
  if (String(chunk).includes('"type":"shutdown"')) process.exit(0)
})
process.stdin.resume()
