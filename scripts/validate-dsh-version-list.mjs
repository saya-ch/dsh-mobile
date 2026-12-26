import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/**
 * The shape of a DSH version: a release number with an optional prerelease
 * tag. The shape carries no shell metacharacter, so a version that passed
 * this check reaches a shell as nothing but its own characters.
 */
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u

/**
 * Validate the DSH version list a dispatched sweep asks for.
 *
 * An empty request asks for nothing: the sweep covers every version then.
 * Every other request has to be a JSON array of version numbers. A request
 * that is not is refused, and the sweep stops: a list that cannot be
 * established must not become a matrix, and it must not fall back to the
 * default list either.
 * @param {string} input The requested list, as it was typed.
 * @returns {{ok: true, versions: string[]} | {ok: false, message: string}} The versions of the request, or the reason it is refused.
 */
export function validateVersionList(input) {
  if (input === '') return { ok: true, versions: [] }
  let requested
  try {
    requested = JSON.parse(input)
  } catch {
    return { ok: false, message: 'The requested DSH version list is not JSON.' }
  }
  if (!Array.isArray(requested)) return { ok: false, message: 'The requested DSH version list is not a JSON array.' }
  if (requested.length === 0) return { ok: false, message: 'The requested DSH version list is empty.' }
  if (requested.length > 256) return { ok: false, message: 'The matrix cannot exceed 256 versions.' }
  const seen = new Set()
  for (const entry of requested) {
    if (typeof entry !== 'string' || entry.length > 256 || !VERSION.test(entry)) {
      return { ok: false, message: `The requested DSH version ${JSON.stringify(entry)} is not a version number.` }
    }
    const key = entry.toLowerCase()
    if (seen.has(key)) return { ok: false, message: `Duplicate DSH version: ${entry}` }
    seen.add(key)
  }
  return { ok: true, versions: requested }
}

/**
 * Validate the requested list and hand the accepted versions to the sweep.
 * @returns {void}
 */
function main() {
  const result = validateVersionList(process.env.DSH_VERSION_LIST ?? '')
  if (!result.ok) {
    console.error(result.message)
    process.exitCode = 1
    return
  }
  if (result.versions.length === 0) {
    console.log('No version list was requested: the sweep covers every version.')
    return
  }
  const list = JSON.stringify(result.versions)
  console.log(`The requested DSH versions are ${list}.`)
  if (process.env.GITHUB_OUTPUT !== undefined) appendFileSync(process.env.GITHUB_OUTPUT, `versions=${list}\n`)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main()
