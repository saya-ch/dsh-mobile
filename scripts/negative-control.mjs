/** Completion receipts are emitted only after the expected failure and every owned cleanup settle. */
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { finishNegativeControl } from './mobile-boot-diagnostics.mjs'

const receiptPrefix = 'DSH_MOBILE_EXPECTED_FAILURE: '
const ownershipStagePrefix = 'DSH_MOBILE_OWNERSHIP_STAGE: '
const ownershipPhases = new Set(['inputs', 'diagnostic-setup', 'packed-profile', 'runtime-startup', 'browser-boot',
  'push-flow', 'ownership-check', 'post-ownership', 'receipt-ready'])
const errorClasses = new Set(['Error', 'AssertionError', 'TimeoutError', 'TypeError', 'SyntaxError', 'RangeError', 'AggregateError', 'AbortError'])
const ownershipGuardStates = new Set(['not-observed', 'observed'])
const cleanupStates = new Set(['not-started', 'in-progress', 'passed', 'failed'])

/** Emit progress into the private log without changing when the fixture grants a receipt. */
export function createWebPushOwnershipReporter(emit = console.log) {
  let phase = 'inputs', errorClass = 'none', guard = 'not-observed', cleanup = 'not-started'
  return (updates = {}, ...errors) => {
    // The fixture deliberately throws after its receipt. That throw is not a new failure stage.
    if (phase === 'receipt-ready') return
    if (ownershipPhases.has(updates.phase)) phase = updates.phase
    if (ownershipGuardStates.has(updates.guard)) guard = updates.guard
    if (cleanupStates.has(updates.cleanup)) cleanup = updates.cleanup
    if (errors.length > 0 && errorClass === 'none') {
      const name = errors[0]?.name
      errorClass = errorClasses.has(name) ? name : 'OtherError'
    }
    emit(`${ownershipStagePrefix}${phase} ${errorClass} ${guard} ${cleanup}`)
  }
}

/** Project only fixed stage fields out of potentially sensitive fixture output. */
function summarizeOwnershipLog(lines) {
  let phase = 'unreported', errorClass = 'none', guard = 'not-observed', cleanup = 'not-started'
  let lastStage = -1
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith(ownershipStagePrefix) || line.length > 128) continue
    const fields = line.slice(ownershipStagePrefix.length).split(' ')
    const [step, kind, observed, teardown] = fields
    if (fields.length !== 4 || !ownershipPhases.has(step) || !(kind === 'none' || kind === 'OtherError' || errorClasses.has(kind))
      || !ownershipGuardStates.has(observed) || !cleanupStates.has(teardown)) continue
    ;[phase, errorClass, guard, cleanup] = fields
    lastStage = index
  }
  const readyIndex = phase === 'receipt-ready' && errorClass === 'none' && guard === 'observed' && cleanup === 'passed' ? lastStage : -1
  return { summary: `phase=${phase} error=${errorClass} guard=${guard} cleanup=${cleanup}`, readyIndex }
}

function countReceipts(lines, marker) {
  return lines.filter(line => line === receiptPrefix + marker).length
}

/**
 * Keep acceptance and cleanup failures distinct when a nested fixture aggregates them.
 * @param failures - failure collection owned by the calling fixture.
 * @param error - failure or nested AggregateError.
 * @returns nothing.
 */
export function recordSmokeFailure(failures, error) {
  if (error instanceof AggregateError && error.errors.length > 0) {
    for (const nested of error.errors) recordSmokeFailure(failures, nested)
  } else failures.push(error instanceof Error ? error : new Error(String(error)))
}

/**
 * End a smoke fixture after cleanup and emit a receipt only for its observed negative case.
 * @param failures - acceptance and cleanup failures.
 * @param marker - negative case name, or undefined for ordinary acceptance.
 * @param observed - whether the deliberate condition was independently observed.
 * @param emit - output callback for the final completion receipt.
 * @returns nothing; throws when acceptance fails.
 */
export function completeSmoke(failures, marker, observed, emit = console.log) {
  const expected = marker === undefined ? undefined : finishNegativeControl(failures, marker, observed)
  if (expected !== undefined) {
    emit(receiptPrefix + marker)
    throw expected
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'Smoke acceptance and cleanup failed')
  if (marker !== undefined) throw new Error('Negative control did not observe its deliberate failure')
}

/**
 * Require the exact final receipt rather than an early marker embedded in an error stack.
 * @param log - completed fixture output.
 * @param marker - expected negative case name.
 * @returns nothing; throws if the completion receipt is absent or duplicated.
 */
export function verifyNegativeControlLog(log, marker) {
  if (countReceipts(log.split(/\r?\n/u), marker) !== 1) {
    throw new Error('Negative control did not finish with confirmed cleanup')
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, marker, ...extra] = process.argv.slice(2)
  if (file === undefined || marker === undefined) throw new Error('Expected negative-control log and marker')
  if (extra.length === 0) {
    verifyNegativeControlLog(await readFile(file, 'utf8'), marker)
  } else if (extra.length === 2 && extra[0] === '--web-push-ownership' && /^(0|[1-9][0-9]{0,2})$/u.test(extra[1]) && Number(extra[1]) <= 255) {
    const status = Number(extra[1])
    const log = await readFile(file, 'utf8').catch(() => undefined)
    const lines = log?.split(/\r?\n/u) ?? []
    const receipts = countReceipts(lines, marker)
    const { summary, readyIndex } = summarizeOwnershipLog(lines)
    console.log(`Web Push ownership negative: ${summary} exit=${status} receipts=${log === undefined ? 'unavailable' : receipts}`)
    if (status === 0 || receipts !== 1) process.exitCode = 1
    else if (readyIndex < 0 || readyIndex >= lines.indexOf(receiptPrefix + marker)) {
      console.error('Web Push ownership negative did not report terminal cleanup before the exact receipt')
      process.exitCode = 1
    }
  } else {
    throw new Error('Expected negative-control log and marker, optionally followed by --web-push-ownership and an exit status')
  }
}
