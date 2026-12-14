// Run only on an authorized, booted, disposable iPhone Simulator. This guard is not authorization.
// Usage: node apps/ios/scripts/run-preview-trust-tests.mjs --owned-simulator UUID --evidence NEW_DIR [--only XCTestIdentifier | --reuse-ci-build]
// Local runs also set DSH_PREVIEW_LOCAL_OWNED_SIMULATOR=UUID. CI must allocate its own fresh UUID.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { X509Certificate, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const host = '127.0.0.1';
const defaultNow = () => performance.now();

export const AGGREGATE_BUDGET_MS = Object.freeze({
  ci: 48 * 60_000,
  local: 25 * 60_000,
});

export const STEP_CAPS_MS = Object.freeze({
  'simctl-list': Object.freeze({ ci: 300_000, local: 30_000 }),
  'build-for-testing': Object.freeze({ ci: 900_000, local: 300_000 }),
  'add-root-cert': Object.freeze({ ci: 300_000, local: 30_000 }),
  openssl: Object.freeze({ ci: 120_000, local: 30_000 }),
  python3: Object.freeze({ ci: 120_000, local: 30_000 }),
  'test-without-building': Object.freeze({ ci: 1_500_000, local: 900_000 }),
  xcresulttool: Object.freeze({ ci: 300_000, local: 30_000 }),
});

export const LEGACY_TAP_TIMEOUT_MS = 8_000;
export const TLS_PROBE_TIMEOUT_MS = 5_000;
export const SIGKILL_GRACE_MS = 5_000;

export function isCIEnv(env = process.env) {
  return env.CI === 'true';
}

export function stepCapMs(name, isCI = false) {
  if (!Object.hasOwn(STEP_CAPS_MS, name)) {
    throw new Error(`Unknown preview trust runner step: ${name}`);
  }
  const entry = STEP_CAPS_MS[name];
  return isCI ? entry.ci : entry.local;
}

export function stepBudget(name, isCI = false, remainingMs) {
  const cap = stepCapMs(name, isCI);
  if (remainingMs === undefined) return cap;
  const clippedRemaining = Math.floor(remainingMs);
  if (!Number.isFinite(remainingMs) || clippedRemaining <= 0) {
    throw new Error(`Preview trust runner budget exhausted before ${name} (remainingMs=${remainingMs})`);
  }
  return Math.min(cap, clippedRemaining);
}

export function createBudget({ isCI = false, now = defaultNow, totalMs } = {}) {
  const aggregateMs = totalMs ?? (isCI ? AGGREGATE_BUDGET_MS.ci : AGGREGATE_BUDGET_MS.local);
  assert(Number.isFinite(aggregateMs) && aggregateMs > 0, `Invalid aggregate budget: ${aggregateMs}`);
  const startedAt = now();

  function elapsedMs() {
    return Math.max(0, now() - startedAt);
  }

  function remainingMs() {
    return Math.floor(aggregateMs - elapsedMs());
  }

  function forStep(name) {
    const cap = stepCapMs(name, isCI);
    const elapsed = elapsedMs();
    const remaining = Math.floor(aggregateMs - elapsed);
    if (!Number.isFinite(remaining) || remaining <= 0) {
      throw new Error(
        `Preview trust runner budget exhausted before ${name} (elapsedMs=${Math.round(elapsed)}, budgetMs=${aggregateMs})`,
      );
    }
    return Math.min(cap, remaining);
  }

  return {
    isCI,
    totalMs: aggregateMs,
    elapsedMs,
    remainingMs,
    stepBudget: forStep,
  };
}

function assertAbsoluteRunnerTemp(env) {
  assert(
    typeof env.RUNNER_TEMP === 'string' && env.RUNNER_TEMP.length > 0 && env.RUNNER_TEMP.trim() === env.RUNNER_TEMP && isAbsolute(env.RUNNER_TEMP),
    '--reuse-ci-build requires an absolute RUNNER_TEMP path',
  );
  return env.RUNNER_TEMP;
}

export function parseArgs(argv, env = process.env) {
  const values = Object.create(null);
  let reuseCIBuild = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--reuse-ci-build') {
      assert(!reuseCIBuild, 'Duplicate --reuse-ci-build flag');
      reuseCIBuild = true;
      continue;
    }
    if (arg === '--owned-simulator' || arg === '--evidence' || arg === '--only') {
      assert(values[arg] === undefined, `Duplicate ${arg} flag`);
      const value = argv[i + 1];
      const valid = typeof value === 'string' && value.trim() !== '' && !value.startsWith('--');
      // A valueless `--only` must never expand into a full-suite run or bind to a later positional arg.
      assert(valid, arg === '--only'
        ? '--only requires a following non-empty XCTest identifier (DSHMobilePreviewTests/Class[/test]); refusing to fall back to the full suite'
        : 'Pass --owned-simulator UUID and --evidence NEW_DIR');
      values[arg] = value;
      i += 1;
      continue;
    }
    assert.fail('Pass --owned-simulator UUID and --evidence NEW_DIR');
  }

  const udid = values['--owned-simulator'];
  const evidenceArg = values['--evidence'];
  const only = values['--only'];
  assert(udid && evidenceArg, 'Pass --owned-simulator UUID and --evidence NEW_DIR');
  assert(/^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(udid), 'An exact Simulator UDID is required');
  const isCI = isCIEnv(env);
  if (reuseCIBuild) {
    assert(isCI, '--reuse-ci-build requires CI=true');
    assert(!only, '--reuse-ci-build cannot be combined with --only');
    assertAbsoluteRunnerTemp(env);
  }
  assert(isCI || udid === env.DSH_PREVIEW_LOCAL_OWNED_SIMULATOR,
    'Local runs require DSH_PREVIEW_LOCAL_OWNED_SIMULATOR to match the explicitly authorized --owned-simulator UUID');
  assert(!only || /^DSHMobilePreviewTests\/[A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)?$/.test(only), 'Invalid focused test identifier');
  return { udid, evidenceArg, only, isCI, reuseCIBuild };
}

export function checked(bin, argv, options = {}) {
  const {
    spawnSyncImpl = spawnSync,
    now = defaultNow,
    timeout = 30_000,
    ...spawnOptions
  } = options;
  const timeoutMs = Math.floor(timeout);
  assert(Number.isFinite(timeout) && timeoutMs > 0, `Invalid command timeout: ${timeout}`);
  const startedAt = now();
  const result = spawnSyncImpl(bin, argv, {
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024,
    ...spawnOptions,
  });
  const elapsedMs = Math.max(0, Math.round(now() - startedAt));
  if (result.error || result.signal || result.status !== 0) {
    const code = result.error && typeof result.error === 'object' && 'code' in result.error && result.error.code
      ? ` code=${result.error.code}`
      : '';
    const detail = result.error ? String(result.error) : (result.stderr ?? '');
    const command = argv[0] ? `${bin} ${argv[0]}` : bin;
    throw new Error(
      `${command}: exit=${result.status} signal=${result.signal}${code} timeoutMs=${timeoutMs} elapsedMs=${elapsedMs}\n${detail}`,
    );
  }
  return result.stdout;
}

export function requireOwnedSimulator(udid, options = {}) {
  assert(typeof udid === 'string' && udid.length > 0, 'An exact Simulator UDID is required');
  const {
    budget,
    isCI = false,
    spawnSyncImpl = spawnSync,
    now = defaultNow,
  } = options;
  const timeout = budget ? budget.stepBudget('simctl-list') : stepBudget('simctl-list', isCI);
  const devices = JSON.parse(checked('/usr/bin/xcrun', ['simctl', 'list', 'devices', '--json'], {
    timeout,
    spawnSyncImpl,
    now,
  }));
  assert(
    devices && typeof devices === 'object' && !Array.isArray(devices) &&
    devices.devices && typeof devices.devices === 'object' && !Array.isArray(devices.devices),
    'Unexpected simctl device list format',
  );
  const matches = Object.entries(devices.devices).flatMap(([runtime, entries]) => {
    assert(Array.isArray(entries), 'Unexpected simctl runtime device entries');
    return entries
      .filter(device => device && typeof device === 'object' &&
        device.udid === udid &&
        device.isAvailable === true &&
        device.state === 'Booted' &&
        typeof device.deviceTypeIdentifier === 'string' &&
        device.deviceTypeIdentifier.startsWith('com.apple.CoreSimulator.SimDeviceType.iPhone-'))
      .map(() => runtime);
  });
  assert(matches.length === 1 && matches[0].startsWith('com.apple.CoreSimulator.SimRuntime.iOS-'),
    'The exact owned available iPhone Simulator must already be booted');
  const major = Number(matches[0].split('-')[1]);
  assert(Number.isInteger(major) && major > 0,
    'The exact owned available iPhone Simulator must already be booted');
  return major;
}

export function buildBuildForTestingArgs(destination, derived) {
  return [
    'build-for-testing', '-project', 'apps/ios/DSHMobilePreview.xcodeproj', '-scheme', 'DSHMobilePreview',
    '-destination', destination, '-derivedDataPath', derived, '-parallel-testing-enabled', 'NO', 'CODE_SIGNING_ALLOWED=NO',
  ];
}

export async function runBuildForTesting(runImpl, budget, destination, derived) {
  await runImpl('/usr/bin/xcodebuild', buildBuildForTestingArgs(destination, derived), 'build-for-testing', budget.stepBudget('build-for-testing'));
}

export function resolveCIProducts(env = process.env) {
  assert(isCIEnv(env), '--reuse-ci-build requires CI=true');
  const runnerTemp = assertAbsoluteRunnerTemp(env);
  const derived = join(runnerTemp, 'preview-derived');
  const buildDir = join(derived, 'Build');
  const products = join(buildDir, 'Products');
  for (const dir of [derived, buildDir, products]) {
    const stat = lstatSync(dir);
    assert(!stat.isSymbolicLink() && stat.isDirectory(), `Expected a real directory at ${dir}`);
  }

  const testRuns = readdirSync(products).filter(file => file.toLowerCase().endsWith('.xctestrun'));
  assert.equal(testRuns.length, 1, `Expected exactly one original .xctestrun in CI products, found ${testRuns.length}`);
  const testRunName = testRuns[0];
  assert(testRunName.endsWith('.xctestrun'), 'CI .xctestrun must use the standard .xctestrun extension');
  assert(testRunName.toLowerCase() !== 'fixture.xctestrun', 'Refusing to reuse fixture.xctestrun as an original CI test run');

  const testRunStat = lstatSync(join(products, testRunName));
  assert(!testRunStat.isSymbolicLink() && testRunStat.isFile(),
    'CI .xctestrun must be a regular file, not a symlink or directory');
  return products;
}

export function validateOriginalXctestrun(products, options = {}) {
  const { budget, isCI = true, spawnSyncImpl = spawnSync, now = defaultNow } = options;
  const testRuns = readdirSync(products).filter(file => file.endsWith('.xctestrun'));
  assert.equal(testRuns.length, 1, 'Expected exactly one original .xctestrun');
  const timeout = budget ? budget.stepBudget('python3') : stepBudget('python3', isCI);
  checked('/usr/bin/python3', ['-c', `
import plistlib, sys
with open(sys.argv[1], 'rb') as f:
    data = plistlib.load(f)
targets = [t for c in data['TestConfigurations'] for t in c['TestTargets'] if t.get('BlueprintName') == 'DSHMobilePreviewTests']
assert len(targets) == 1, 'Expected exactly one hosted test target'
env = targets[0].get('EnvironmentVariables')
assert env is None or isinstance(env, dict), 'Unexpected EnvironmentVariables format'
env = env or {}
for key in ('DSH_PREVIEW_TRUST_REQUIRED', 'DSH_PREVIEW_FIXTURE_MAP', 'DSH_PREVIEW_LEGACY_TAP_TOKEN', 'DSH_PREVIEW_HOSTED_CI'):
    assert key not in env, f'CI .xctestrun is already patched with {key}'
`, join(products, testRuns[0])], { timeout, spawnSyncImpl, now });
}

export async function resolveTestProducts({
  reuseCIBuild,
  env = process.env,
  derived,
  destination,
  budget,
  run,
  runBuildForTestingImpl = runBuildForTesting,
  spawnSyncImpl = spawnSync,
}) {
  if (reuseCIBuild) {
    const products = resolveCIProducts(env);
    validateOriginalXctestrun(products, { budget, isCI: true, spawnSyncImpl });
    return products;
  }
  await runBuildForTestingImpl(run, budget, destination, derived);
  return join(derived, 'Build', 'Products');
}

export function writeAllSync(fd, text, writeSyncImpl = writeSync) {
  const buffer = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    const written = writeSyncImpl(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) throw new Error(`Short write to log fd (${written} bytes)`);
    offset += written;
  }
}

export function isDirectEntrypoint(argv1 = process.argv[1], moduleUrl = import.meta.url) {
  if (!argv1) return false;
  try {
    return realpathSync.native(resolve(argv1)) === realpathSync.native(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

const MAX_FAILURE_MESSAGE_LENGTH = 300;
const MAX_FAILURE_MESSAGES_PER_TEST = 3;
const TOP_SLOWEST_LIMIT = 10;

function leafName(filePath) {
  if (typeof filePath !== 'string') return '';
  const parts = filePath.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

// Precompiled path-sanitization patterns. Windows drive patterns always run before POSIX
// patterns (and POSIX roots refuse a preceding `[A-Za-z]:` drive prefix) so `C:/Users/...`
// and `file:///C:/Users/...` strip the drive letter too. Unquoted spaced directory segments
// allow up to 3 words and stop before `.ext ` or lowercase prose connectors so an unquoted
// path never bridges across prose into a later relative slash or timestamp.
const SPACED_FORBIDDEN = '/\\\\:()\\[\\]{}<>"\'=,;~';
const SPACED_QUOTED_SEG = `[^${SPACED_FORBIDDEN}\\s](?:[^${SPACED_FORBIDDEN}]*[^${SPACED_FORBIDDEN}\\s])?`;
const SPACED_DIR_WORD = `(?![^${SPACED_FORBIDDEN}\\s]+\\.[A-Za-z0-9]{1,10}(?=\\s))[^${SPACED_FORBIDDEN}\\s]+`;
const SPACED_PROSE_STOP = '(?!(?:and|or|vs|to|in|at|on|for|from|with|by|of|via|is|was|are|were|be|not|as|if|then|than|into|onto|over|under|during|failed|after|before|match|reading|saw|expected|actual|got|but|while|when|where|without|between|against)\\b)';
const SPACED_DIR_CONT_WORD = `${SPACED_PROSE_STOP}${SPACED_DIR_WORD}`;
const SPACED_UNQUOTED_DIR_SEG = `${SPACED_DIR_WORD}(?: ${SPACED_DIR_CONT_WORD}){0,2}`;
const SPACED_LOC_DIR_SEG = `${SPACED_DIR_WORD}(?: (?:${SPACED_DIR_CONT_WORD}|(?:and|or|of|for) ${SPACED_DIR_CONT_WORD})){0,2}`;
const SPACED_LEAF_WORD = `[^${SPACED_FORBIDDEN}\\s]+`;
const SPACED_LEAF_EXT = `${SPACED_LEAF_WORD}\\.[A-Za-z0-9]{1,10}`;
const SPACED_LEAF_SPACED_EXT = `(?:${SPACED_DIR_WORD} (?:${SPACED_DIR_CONT_WORD} )?)?${SPACED_LEAF_EXT}`;
const FILE_SCHEME = '(?:[Ff][Ii][Ll][Ee]:\\/\\/\\/?)?';
const SPACED_WIN_ROOT = `${FILE_SCHEME}[A-Za-z]:[\\\\/]+`;
const SPACED_UNIX_ROOT = `${FILE_SCHEME}(?:~|(?<![A-Za-z]:)\\/+(?:Users|home|private|var|tmp|opt|Applications|Library|Volumes|System|usr|etc|runner|workspace|github|nix|root))`;
const SPACED_LOC = '(:\\d+(?::\\d+)?)';
const SPACED_LEAD = '(^|[\\s([{"\'=,;:])';
const SPACED_LOOKAHEAD = '(?=$|[\\s)\\]\\}"\'=,;:])';

const QUOTED_SPACED_PATTERNS = [
  new RegExp(`(["'])(${SPACED_WIN_ROOT}${SPACED_QUOTED_SEG}(?:[\\\\/]+${SPACED_QUOTED_SEG})*?)(?:${SPACED_LOC})?\\1`, 'g'),
  new RegExp(`(["'])(${SPACED_UNIX_ROOT}(?:\\/+${SPACED_QUOTED_SEG})*?\\/+${SPACED_QUOTED_SEG})(?:${SPACED_LOC})?\\1`, 'g'),
];

const UNQUOTED_SPACED_LOC_PATTERNS = [
  new RegExp(`${SPACED_LEAD}(${SPACED_WIN_ROOT}(?:${SPACED_LOC_DIR_SEG}[\\\\/]+)*?${SPACED_LEAF_SPACED_EXT})${SPACED_LOC}${SPACED_LOOKAHEAD}`, 'g'),
  new RegExp(`${SPACED_LEAD}(${SPACED_UNIX_ROOT}(?:\\/+${SPACED_LOC_DIR_SEG})*?\\/+${SPACED_LEAF_SPACED_EXT})${SPACED_LOC}${SPACED_LOOKAHEAD}`, 'g'),
];

const UNQUOTED_SPACED_EXT_PATTERNS = [
  new RegExp(`${SPACED_LEAD}(${SPACED_WIN_ROOT}(?:${SPACED_UNQUOTED_DIR_SEG}[\\\\/]+)*?${SPACED_LEAF_EXT})${SPACED_LOOKAHEAD}`, 'g'),
  new RegExp(`${SPACED_LEAD}(${SPACED_UNIX_ROOT}(?:\\/+${SPACED_UNQUOTED_DIR_SEG})*?\\/+${SPACED_LEAF_EXT})${SPACED_LOOKAHEAD}`, 'g'),
];

function sanitizeFailureText(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(/\r\n?/g, '\n').replace(/[\t\n\f\v]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  if (!text) return '';

  // 1. Quoted spaced rooted paths (with or without :line[:col]); quotes bound the leaf cleanly.
  for (const pattern of QUOTED_SPACED_PATTERNS) {
    text = text.replace(pattern, (_match, quote, rawPath, loc) => `${quote}${leafName(rawPath) || 'file'}${loc ?? ''}${quote}`);
  }

  // 2. Unquoted spaced rooted paths with .ext:line[:col] (including leaves with up to 2 spaces).
  for (const pattern of UNQUOTED_SPACED_LOC_PATTERNS) {
    text = text.replace(pattern, (_match, lead, rawPath, loc) => `${lead}${leafName(rawPath) || 'file'}${loc}`);
  }

  // 3. Unquoted spaced rooted paths without :line[:col] ending in a no-space filename.ext.
  for (const pattern of UNQUOTED_SPACED_EXT_PATTERNS) {
    text = text.replace(pattern, (_match, lead, rawPath) => `${lead}${leafName(rawPath) || 'file'}`);
  }

  // Strip file:// URLs down to basename[:line[:col]].
  text = text.replace(
    /(^|[\s([{"'=,;:])file:\/\/\/?((?:[A-Za-z]:)?[^\s:)\]}"'=,;]+)(?::(\d+(?::\d+)?))?(?=$|[\s)\]}"'=,;:])/gi,
    (_match, lead, rawPath, loc) => {
      const base = leafName(rawPath);
      return `${lead}${base || 'file'}${loc ? `:${loc}` : ''}`;
    },
  );

  // Strip Windows drive paths (C:\... or C:/...) down to basename[:line[:col]].
  text = text.replace(
    /(^|[\s([{"'=,;:])([A-Za-z]:[\\/][^\s:)\]}"'=,;]+)(?::(\d+(?::\d+)?))?(?=$|[\s)\]}"'=,;:])/g,
    (_match, lead, rawPath, loc) => {
      const base = leafName(rawPath);
      return `${lead}${base || 'file'}${loc ? `:${loc}` : ''}`;
    },
  );

  // Strip POSIX home-relative and OS/runner absolute path prefixes down to basename[:line[:col]].
  text = text.replace(
    /(^|[\s([{"'=,;:])((?:~|\/(?:Users|home|private|var|tmp|opt|Applications|Library|Volumes|System|usr|etc|runner|workspace|github|nix|root))\/[^\s:)\]}"'=,;]+)(?::(\d+(?::\d+)?))?(?=$|[\s)\]}"'=,;:])/g,
    (_match, lead, rawPath, loc) => {
      const base = leafName(rawPath);
      return `${lead}${base || 'file'}${loc ? `:${loc}` : ''}`;
    },
  );

  // Strip any other multi-segment POSIX path carrying a :line[:col] suffix down to basename:line[:col].
  text = text.replace(
    /(^|[\s([{"'=,;:])(\/(?:[^\s:/)\]}"'=,;]+\/)+[^\s:/)\]}"'=,;]+):(\d+(?::\d+)?)(?=$|[\s)\]}"'=,;:])/g,
    (_match, lead, rawPath, loc) => `${lead}${leafName(rawPath)}:${loc}`,
  );

  if (text.length > MAX_FAILURE_MESSAGE_LENGTH) {
    text = `${text.slice(0, MAX_FAILURE_MESSAGE_LENGTH - 3).trimEnd()}...`;
  }
  return text;
}

function collectTestCases(nodes) {
  const cases = [];
  function walk(list) {
    if (!Array.isArray(list)) return;
    for (const node of list) {
      if (!node || typeof node !== 'object') continue;
      if (node.nodeType === 'Test Case') {
        cases.push(node);
        continue;
      }
      walk(node.children);
    }
  }
  walk(nodes);
  return cases;
}

function stripKnownFilePath(rawText, filePath, base) {
  const normalized = filePath.replace(/[\\/]+$/, '');
  if (!normalized || normalized === base) return rawText;
  const candidates = new Set([normalized, `file://${normalized}`, `file:///${normalized.replace(/^\/+/, '')}`]);
  if (normalized.includes('\\')) {
    const slash = normalized.replaceAll('\\', '/');
    candidates.add(slash);
    candidates.add(`file:///${slash}`);
  }
  let result = rawText;
  for (const candidate of [...candidates].sort((a, b) => b.length - a.length)) {
    if (result.includes(candidate)) result = result.replaceAll(candidate, () => base);
  }
  return result;
}

function collectFailureMessages(testCaseNode) {
  const messages = [];
  function walk(list) {
    if (!Array.isArray(list)) return;
    // Check the cap before descending so nested and parent messages never exceed it.
    if (messages.length >= MAX_FAILURE_MESSAGES_PER_TEST) return;
    for (const node of list) {
      if (messages.length >= MAX_FAILURE_MESSAGES_PER_TEST) return;
      if (!node || typeof node !== 'object') continue;
      if (node.nodeType === 'Test Case') continue;
      if (node.nodeType === 'Failure Message') {
        let rawText = typeof node.name === 'string' && node.name.trim()
          ? node.name
          : (typeof node.details === 'string' ? node.details : '');
        const sourceLocation = node.sourceLocation && typeof node.sourceLocation === 'object' ? node.sourceLocation : null;
        const sourceFile = sourceLocation && typeof sourceLocation.filePath === 'string' ? sourceLocation.filePath.trim() : '';
        const base = leafName(sourceFile);
        if (sourceFile && base && sourceFile !== base) {
          rawText = stripKnownFilePath(rawText, sourceFile, base);
        }
        let sanitized = sanitizeFailureText(rawText);
        if (sourceLocation) {
          const line = Number.isInteger(sourceLocation.lineNumber) ? sourceLocation.lineNumber : null;
          if (base && line !== null) {
            const loc = `${base}:${line}`;
            if (!sanitized.includes(loc)) {
              sanitized = sanitized ? `${loc}: ${sanitized}` : loc;
              if (sanitized.length > MAX_FAILURE_MESSAGE_LENGTH) {
                sanitized = `${sanitized.slice(0, MAX_FAILURE_MESSAGE_LENGTH - 3).trimEnd()}...`;
              }
            }
          }
        }
        if (sanitized && !messages.includes(sanitized)) {
          messages.push(sanitized);
        }
      }
      walk(node.children);
    }
  }
  walk(testCaseNode.children);
  return messages;
}

function formatDurationSeconds(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? `${value.toFixed(2)}s`
    : 'n/a';
}

export function formatSanitizedFailureReport(testResultsJson) {
  const cases = collectTestCases(testResultsJson?.testNodes);
  const normalized = cases.map(node => {
    const rawName = typeof node.nodeIdentifier === 'string' && node.nodeIdentifier.trim()
      ? node.nodeIdentifier
      : (typeof node.name === 'string' ? node.name : 'unknown');
    const name = sanitizeFailureText(rawName) || 'unknown';
    const result = typeof node.result === 'string' && node.result.trim()
      ? node.result.trim()
      : 'unknown';
    const durationInSeconds = typeof node.durationInSeconds === 'number'
      && Number.isFinite(node.durationInSeconds)
      && node.durationInSeconds >= 0
      ? node.durationInSeconds
      : null;
    return {
      name,
      result,
      durationInSeconds,
      failures: result === 'Passed' ? [] : collectFailureMessages(node),
    };
  });

  const failing = normalized.filter(entry => entry.result !== 'Passed');
  const slowest = normalized
    .filter(entry => entry.durationInSeconds !== null)
    .sort((a, b) => (b.durationInSeconds - a.durationInSeconds) || a.name.localeCompare(b.name))
    .slice(0, TOP_SLOWEST_LIMIT);

  const lines = [
    `Sanitized CI failure summary (${failing.length} failing / ${normalized.length} total):`,
    'Failing test cases:',
  ];
  if (failing.length === 0) {
    lines.push('- (none recorded)');
  } else {
    for (const entry of failing) {
      const detail = entry.failures.length > 0 ? entry.failures.join(' | ') : '(no failure message)';
      lines.push(`- ${entry.name} [${entry.result}, ${formatDurationSeconds(entry.durationInSeconds)}]: ${detail}`);
    }
  }

  lines.push(`Top ${TOP_SLOWEST_LIMIT} slowest test cases:`);
  if (slowest.length === 0) {
    lines.push('- (none recorded)');
  } else {
    slowest.forEach((entry, index) => {
      lines.push(`${index + 1}. ${entry.name} (${formatDurationSeconds(entry.durationInSeconds)})`);
    });
  }

  return lines.join('\n');
}

const documents = new Set([
  '/', '/__preview/canary', '/__preview/redirect-local', '/__preview/local', '/__preview/redirect-foreign',
  '/__preview/foreign', '/__preview/frame', '/__preview/frame-driver', '/__preview/top-target', '/__preview/attachment',
  '/__preview/binary', '/__preview/window-target', '/__preview/download-target', '/__preview/form',
  '/__preview/form-result', '/__preview/set-cookie', '/__preview/cookie-echo', '/__preview/disconnect', '/mobile-access/pair',
  '/__preview/file-panel-held', '/__preview/retirement-probe', '/__preview/retirement-navigation',
  '/__preview/basic-auth', '/__preview/form-unavailable', '/__preview/form-unavailable/result', '/__preview/push-frame',
  '/__preview/push-held',
]);

function probe(origin, ca) {
  return new Promise((done, fail) => {
    const req = https.get(`${origin}/__preview/canary`, { ca, agent: false }, res => {
      res.resume();
      res.on('error', fail);
      res.on('end', () => done(res.statusCode));
    });
    req.setTimeout(TLS_PROBE_TIMEOUT_MS, () => req.destroy(new Error('fixture handshake timed out')));
    req.on('error', fail);
  });
}

function runB5LocaleAudit() {
  // B5: source-versus-catalog audit. Every String(localized:) key in
  // apps/ios/DSHMobilePreview/*.swift must exist in Localizable.xcstrings with
  // a non-empty value in each of the eight locales, and the camera purpose key
  // must exist in InfoPlist.xcstrings in all eight. Fail the lane on mismatch.
  const locales = ['it', 'en', 'zh', 'ja', 'ko', 'es', 'fr', 'de'];
  // Extract source keys with a tolerant quote parser (source uses double quotes).
  // Anchored at the repository root so an invocation from another working directory cannot
  // read a different tree's sources or catalogs.
  const sourceDir = join(repo, 'apps/ios/DSHMobilePreview');
  const sourceKeys = new Set();
  for (const file of readdirSync(sourceDir).filter(f => f.endsWith('.swift'))) {
    const text = readFileSync(join(sourceDir, file), 'utf8');
    for (const match of text.matchAll(/String\(localized:\s*"([^"]+)"/g)) sourceKeys.add(match[1]);
  }
  const localizable = JSON.parse(readFileSync(join(sourceDir, 'Localizable.xcstrings'), 'utf8'));
  const missing = [];
  for (const key of sourceKeys) {
    const entry = localizable.strings[key];
    if (!entry) { missing.push(`key not in catalog: ${key}`); continue; }
    for (const locale of locales) {
      const value = entry.localizations?.[locale]?.stringUnit?.value ?? '';
      if (!String(value).trim()) missing.push(`empty ${locale} value for ${key}`);
    }
  }
  for (const key of Object.keys(localizable.strings)) {
    if (!sourceKeys.has(key)) missing.push(`catalog key with no source: ${key}`);
  }
  const infoPlist = JSON.parse(readFileSync(join(sourceDir, 'InfoPlist.xcstrings'), 'utf8'));
  const purpose = infoPlist.strings['NSCameraUsageDescription'];
  if (!purpose) missing.push('camera purpose missing in InfoPlist.xcstrings');
  else for (const locale of locales) {
    const value = purpose.localizations?.[locale]?.stringUnit?.value ?? '';
    if (!String(value).trim()) missing.push(`empty ${locale} camera purpose`);
  }
  if (missing.length) throw new Error(`B5 locale audit failed (${missing.length} mismatch/es): ${missing.slice(0, 8).join('; ')}`);
  console.log(`B5 locale audit: ${sourceKeys.size} source keys verified in all 8 locales`);
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const { udid, evidenceArg, only, isCI, reuseCIBuild } = parseArgs(argv, env);
  const budget = createBudget({ isCI });

  // Older UIKit does not activate these alert buttons through the hosted AT driver.
  // Only the owned legacy Simulator receives HID input; 27+ uses in-process AT.
  const tapToken = requireOwnedSimulator(udid, { budget }) < 27 ? randomUUID() : '';
  if (tapToken) {
    const idbHelpRemaining = budget.remainingMs();
    if (idbHelpRemaining <= 0) {
      throw new Error(
        `Preview trust runner budget exhausted before idb-help (elapsedMs=${Math.round(budget.elapsedMs())}, budgetMs=${budget.totalMs})`,
      );
    }
    assert(
      checked('idb', ['ui', 'tap', '--help'], { timeout: Math.min(30_000, idbHelpRemaining) }).includes('--udid'),
      'Legacy Simulator tests require idb ui tap with --udid',
    );
  }

  const evidence = resolve(process.cwd(), evidenceArg);
  mkdirSync(evidence, { mode: 0o700 });
  const scratch = mkdtempSync(join(evidence, 'secrets-'));
  const derived = join(evidence, 'DerivedData');
  const resultBundle = join(evidence, 'tests.xcresult');
  const destination = `platform=iOS Simulator,id=${udid}`;
  const fixtureName = `DSH Preview ${randomUUID()}`;
  const running = new Set();
  const servers = [];
  const connections = new Set();
  let interrupted;
  function interrupt(signal) {
    interrupted = signal;
    for (const child of running) child.kill('SIGTERM');
  }
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);

  async function run(bin, argv, name, maxMs = 300_000, onLine, {
    spawnImpl = spawn,
    now = defaultNow,
    evidenceDir = evidence,
    cwd = repo,
  } = {}) {
    if (interrupted) throw new Error(`Interrupted by ${interrupted}`);
    const timeoutMs = Math.floor(maxMs);
    assert(Number.isFinite(maxMs) && timeoutMs > 0, `Invalid timeout for ${name}: ${maxMs}`);
    const startedAt = now();
    const file = openSync(join(evidenceDir, `${name}.log`), 'wx', 0o600);
    let child;
    try {
      child = spawnImpl(bin, argv, { cwd, stdio: onLine ? ['ignore', 'pipe', 'pipe'] : ['ignore', file, file] });
    } finally {
      if (!onLine || !child) closeSync(file);
    }
    let writeFailure;
    let stopKillDeadline;
    if (onLine) {
      const stopOnWriteError = error => {
        if (writeFailure) return;
        writeFailure = error instanceof Error ? error : new Error(String(error));
        child.kill('SIGTERM');
        stopKillDeadline = setTimeout(() => child.kill('SIGKILL'), SIGKILL_GRACE_MS);
      };
      for (const stream of [child.stdout, child.stderr]) {
        let partial = '';
        stream.setEncoding('utf8');
        stream.on('data', chunk => {
          if (writeFailure) return;
          try {
            writeAllSync(file, chunk);
          } catch (error) {
            stopOnWriteError(error);
            return;
          }
          const lines = (partial + chunk).split('\n');
          partial = lines.pop();
          for (const line of lines) onLine(line);
        });
      }
    }
    running.add(child);
    console.log(`$ ${[bin, ...argv].map(arg => JSON.stringify(arg)).join(' ')}`);
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    let killDeadline;
    const [code, signal] = await new Promise(done => {
      child.on('error', error => console.error(`Spawn error: ${error.message}`));
      child.once('close', (...result) => done(result));
      child.once('spawn', () => {
        killDeadline = setTimeout(() => child.kill('SIGKILL'), timeoutMs + SIGKILL_GRACE_MS);
        if (interrupted || writeFailure) child.kill('SIGTERM');
      });
    }).finally(() => {
      if (onLine) closeSync(file);
      clearTimeout(deadline);
      clearTimeout(killDeadline);
      clearTimeout(stopKillDeadline);
      running.delete(child);
    });
    const elapsedMs = Math.max(0, Math.round(now() - startedAt));
    console.log(`${name}: exit=${code}, signal=${signal ?? 'none'}, timeout=${timedOut}`);
    if (writeFailure) {
      throw new Error(`${name} log write failed: ${writeFailure.message}`, { cause: writeFailure });
    }
    if (code !== 0 || signal || timedOut || interrupted) {
      throw new Error(`${name} failed (timeoutMs=${timeoutMs}, elapsedMs=${elapsedMs}); see ${name}.log`);
    }
  }

  // The hosted test reports the observed button center on stdout, not via a
  // network endpoint. Only accept this run's token, and dispatch each marker once.
  const tapMarker = new RegExp(`^DSH_PREVIEW_TEST_TAP ${tapToken} ([A-F0-9-]{36}) ([0-9]{1,4}) ([0-9]{1,4})$`);
  const receivedTaps = new Set();
  let pendingTaps = Promise.resolve();
  let tapError;
  function observeLegacyTap(line) {
    const marker = tapMarker.exec(line.trim());
    if (!marker || receivedTaps.has(marker[1])) return;
    const [, request, x, y] = marker;
    receivedTaps.add(request);
    pendingTaps = pendingTaps.then(async () => {
      if (tapError) return;
      // Explicit UDID on every command. Never let idb choose a device by default.
      requireOwnedSimulator(udid, { budget });
      await run('idb', ['ui', 'tap', '--udid', udid, x, y], `legacy-tap-${request}`, LEGACY_TAP_TIMEOUT_MS);
    }).catch(error => { tapError = error; });
  }

  function openssl(...argv) {
    return checked('/usr/bin/openssl', argv, { cwd: scratch, timeout: budget.stepBudget('openssl') });
  }

  function issueCertificates() {
    function root(name, commonName) {
      writeFileSync(join(scratch, `${name}.conf`), `[req]\ndistinguished_name=dn\nx509_extensions=root\n[dn]\n[root]\n` +
        'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n');
      openssl('req', '-new', '-x509', '-nodes', '-newkey', 'rsa:2048', '-sha256', '-days', '7',
        '-config', `${name}.conf`, '-subj', `/CN=${commonName}`, '-keyout', `${name}.key`, '-out', `${name}.pem`);
      writeFileSync(join(scratch, `${name}.index`), '');
      writeFileSync(join(scratch, `${name}.serial`), '0100\n');
      mkdirSync(join(scratch, `${name}-issued`));
      writeFileSync(join(scratch, `${name}-ca.conf`), `[ca]\ndefault_ca=fixture\n[fixture]\n` +
        `database=${name}.index\nserial=${name}.serial\nnew_certs_dir=${name}-issued\ncertificate=${name}.pem\nprivate_key=${name}.key\n` +
        'default_md=sha256\npolicy=fixture_dn\nunique_subject=no\n[fixture_dn]\ncommonName=supplied\n');
    }
    const time = Date.now();
    const day = 86_400_000;
    const stamp = delta => new Date(time + delta).toISOString().slice(2, 19).replace(/\D/g, '') + 'Z';
    function leaf(name, issuer, ip, end = 2 * day) {
      // Expired leaf was valid yesterday; all other leaf usages and identity are unchanged.
      writeFileSync(join(scratch, `${name}.conf`), '[tls]\nbasicConstraints=critical,CA:FALSE\n' +
        'keyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' +
        `subjectAltName=IP:${ip}\nauthorityKeyIdentifier=keyid\nsubjectKeyIdentifier=hash\n`);
      openssl('req', '-new', '-nodes', '-newkey', 'rsa:2048', '-sha256', '-config', 'trusted.conf',
        '-subj', `/CN=${host}`, '-keyout', `${name}.key`, '-out', `${name}.csr`);
      openssl('ca', '-batch', '-notext', '-config', `${issuer}-ca.conf`, '-extfile', `${name}.conf`, '-extensions', 'tls',
        '-startdate', stamp(-2 * day), '-enddate', stamp(end), '-in', `${name}.csr`, '-out', `${name}.pem`);
    }
    root('trusted', fixtureName);
    root('untrusted-root', `${fixtureName} Untrusted`);
    leaf('valid', 'trusted', host);
    leaf('untrusted', 'untrusted-root', host);
    leaf('mismatch', 'trusted', '127.0.0.2');
    leaf('expired', 'trusted', host, -day);

    const cert = name => readFileSync(join(scratch, `${name}.pem`));
    for (const [name, issuer, ip, expired] of [
      ['valid', 'trusted', host, false], ['untrusted', 'untrusted-root', host, false],
      ['mismatch', 'trusted', '127.0.0.2', false], ['expired', 'trusted', host, true],
    ]) {
      const x509 = new X509Certificate(cert(name));
      const ca = new X509Certificate(cert(issuer));
      assert(ca.ca && !x509.ca && x509.checkIssued(ca) && x509.verify(ca.publicKey));
      assert.equal(x509.checkIP(ip), ip);
      assert.equal(Boolean(x509.checkIP(host)), name !== 'mismatch');
      assert(new Date(x509.validFrom).getTime() < time);
      assert.equal(new Date(x509.validTo).getTime() < time, expired);
      assert(x509.keyUsage.includes('1.3.6.1.5.5.7.3.1'), 'Leaf must advertise serverAuth');
    }
    return { cert, key: name => readFileSync(join(scratch, `${name}.key`)) };
  }

  const counters = [];
  const origins = {};
  let pairingStatus = 404;
  // The `unavailable` role's root: 503, as a reverse proxy answers while the gateway starts,
  // until a test switches it to 200, or to 401 with an HTTP Basic challenge.
  let unavailableRoot = 503;
  const cookie = 'dsh_preview_fixture=' + randomUUID();
  const heldFilePanelResponses = new Set();
  const heldPushResponses = new Map();

  function handle(role, req, res) {
    const url = new URL(req.url, `http://${host}`);
    const path = url.pathname;
    const method = req.method;
    const headers = { 'Cache-Control': 'no-store' };
    function send(status, type, body, extra = {}) {
      res.writeHead(status, { ...headers, 'Content-Type': type, ...extra });
      res.end(body);
    }
    const html = (title, body = '', status = 200, extra) => send(status, 'text/html; charset=utf-8',
      `<!doctype html><title>${title}</title>${body}`, extra);
    const redirect = target => send(302, 'text/plain', '', { Location: target });
    if (documents.has(path)) counters.push({ role, path, method, destination: req.headers['sec-fetch-dest'] ?? null });

    const enrolledDocument = () => html('Enrolled', `<iframe src="${origins.foreign}/__preview/frame"></iframe>` +
      '<iframe name="driver" src="/__preview/frame-driver"></iframe>' +
      '<a id="download" download="fixture.html" href="/__preview/download-target">Download</a>');
    const basicChallenge = () => html('Unauthorized', '', 401, { 'WWW-Authenticate': 'Basic realm="DSH Preview Fixture"' });
    if ((role === 'enrolled' || role === 'foreign') && method === 'GET' && path === '/__preview/cookie-echo') {
      const authenticated = (req.headers.cookie ?? '').split(/;\s*/).includes(cookie);
      return html(authenticated ? 'Authenticated' : 'Unauthenticated', '', authenticated ? 200 : 401);
    }
    if (role === 'unavailable') {
      if (method === 'POST' && /^\/__preview\/control\/root\/(?:200|401|503)$/.test(path)) {
        unavailableRoot = Number(path.slice(-3));
        return send(204, 'text/plain', '');
      }
    }
    // Stateless on every role: failures a gateway can answer at the HTTP layer.
    if (method === 'GET' && path === '/__preview/basic-auth') return basicChallenge();
    if ((role === 'enrolled' || role === 'foreign') && method === 'GET' && path === '/__preview/push-frame') {
      return html('Push Frame', `<script>
      (async () => {
        const handler = window.webkit?.messageHandlers?.dshMobilePush;
        if (!handler) return parent.postMessage('missing', ${JSON.stringify(origins.enrolled)});
        try {
          await handler.postMessage({action: 'requestPermissionAndToken'});
          parent.postMessage('accepted', ${JSON.stringify(origins.enrolled)});
        } catch {
          parent.postMessage('rejected', ${JSON.stringify(origins.enrolled)});
        }
      })();
    </script>`);
    }
    if (role === 'enrolled' && path === '/__preview/push-held') {
      const id = url.searchParams.get('id');
      if (!/^[A-F0-9-]{36}$/.test(id ?? '')) return send(400, 'text/plain', 'Missing push fixture identifier');
      const held = heldPushResponses.get(id);
      if (method === 'GET') {
        if (held) return send(409, 'text/plain', 'Push document already held');
        heldPushResponses.set(id, { response: res, release: () => html('Preview Push Replacement') });
        res.once('close', () => {
          if (heldPushResponses.get(id)?.response === res) heldPushResponses.delete(id);
        });
        return;
      }
      if (method === 'HEAD') return send(held ? 204 : 404, 'text/plain', '');
      if (method === 'POST') {
        if (!held) return send(409, 'text/plain', 'No active push document to release');
        heldPushResponses.delete(id);
        held.release();
        return send(204, 'text/plain', '');
      }
    }
    if (method === 'GET' && path === '/__preview/form-unavailable') {
      return html('Fixture Form', '<form method="post" action="/__preview/form-unavailable/result"><button>Continue</button></form>');
    }
    if (method === 'POST' && path === '/__preview/form-unavailable/result') return html('Unavailable', '', 503, { 'Retry-After': '1' });
    // `unavailable` serves the enrolled documents behind a reverse proxy that fails its root.
    if (role === 'enrolled' || role === 'unavailable') {
      switch (`${method} ${path}`) {
        case 'GET /':
          if (role === 'unavailable' && unavailableRoot === 401) return basicChallenge();
          if (role === 'unavailable' && unavailableRoot !== 200) return html('Unavailable', '', unavailableRoot, { 'Retry-After': '1' });
          return enrolledDocument();
        case 'GET /__preview/frame-driver':
          return html('Frame Driver', `<a id="go" target="_top" href="${origins.foreign}/__preview/top-target">Go</a>`);
        case 'GET /__preview/redirect-local': return redirect('/__preview/local');
        case 'GET /__preview/local': return html('Same Origin');
        case 'GET /__preview/window-target': return html('New Window');
        case 'GET /__preview/download-target': return html('Download');
        case 'GET /__preview/redirect-foreign': return redirect(`${origins.foreign}/__preview/foreign`);
        case 'GET /__preview/attachment': return html('Attachment', '', 200, { 'Content-Disposition': 'attachment; filename="fixture.html"' });
        case 'GET /__preview/binary': return send(200, 'application/x-dsh-test-blob', 'fixture only');
        case 'GET /__preview/form': return html('Fixture Form', '<form method="post" action="/__preview/form-result"><button>Continue</button></form>');
        case 'POST /__preview/form-result': return html('Posted');
        case 'GET /__preview/file-panel': return html('Preview File Fixture',
          '<meta name="viewport" content="width=device-width, initial-scale=1">' +
          '<label>Attach fixture file <input id="files" type="file" multiple></label>' +
          '<iframe src="/__preview/panel-frame"></iframe>');
        case 'GET /__preview/panel-frame': return html('Preview Frame Fixture',
          '<input id="frame-file" type="file"><script>' +
          'window.askFromFrame = () => window.confirm("Fixture subframe confirmation");' +
          'window.chooseFromFrame = () => document.getElementById("frame-file").click();' +
          'document.getElementById("frame-file").oncancel = () => { window.fileRefused = true; };' +
          '</script>');
        case 'GET /__preview/file-panel-held': {
          const release = () => html('Preview Replacement Fixture', '<p>Replacement document</p>');
          heldFilePanelResponses.add(release);
          res.once('close', () => heldFilePanelResponses.delete(release));
          return;
        }
        case 'POST /__preview/file-panel-release': {
          if (heldFilePanelResponses.size !== 1) return send(409, 'text/plain', 'Expected one held document');
          for (const release of heldFilePanelResponses) release();
          heldFilePanelResponses.clear();
          return send(204, 'text/plain', '');
        }
        case 'GET /__preview/location': return html('Preview Location Fixture',
          '<p id="fixture-ready">Gateway document loaded</p><a href="/__preview/local">Continue to fixture page</a>');
        // Dedicated to testOwnerRetirementEndsThePagesScript: counted, requested by no other test.
        case 'GET /__preview/retirement-probe': return send(204, 'text/plain', '');
        case 'GET /__preview/retirement-navigation': return html('Retired Navigation');
        case 'GET /__preview/set-cookie': return html('Seeded', '', 200,
          { 'Set-Cookie': `${cookie}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=300` });
        case 'GET /__preview/disconnect': return res.destroy();
        case 'GET /mobile-access/pair': return html(pairingStatus === 200 ? 'Pairing Open' : 'Pairing Closed', '', pairingStatus);
        case 'GET /__preview/control/counts': return send(200, 'application/json', JSON.stringify(counters));
        case 'POST /__preview/control/pairing/200': pairingStatus = 200; return send(204, 'text/plain', '');
        case 'POST /__preview/control/pairing/404': pairingStatus = 404; return send(204, 'text/plain', '');
        default: break;
      }
    }
    if (role === 'foreign') {
      if (path === '/__preview/frame') return html('Frame');
      if (path === '/__preview/foreign' || path === '/__preview/top-target') return html('Foreign Document');
    }
    if (path === '/__preview/canary') return html('TLS Canary');
    return html('Not Found', '', 404);
  }

  async function serve(role, identities, certName) {
    const handler = (req, res) => handle(role, req, res);
    const server = certName
      ? https.createServer({ key: identities.key(certName), cert: identities.cert(certName), minVersion: 'TLSv1.2' }, handler)
      : http.createServer(handler);
    // Keep connections owned and spurious browser connections out of document evidence.
    servers.push(server);
    server.on('connection', socket => {
      connections.add(socket);
      socket.once('close', () => connections.delete(socket));
    });
    server.listen(0, host);
    await once(server, 'listening');
    origins[role] = `${certName ? 'https' : 'http'}://${host}:${server.address().port}`;
  }

  async function closeServers() {
    const draining = Promise.all(servers.filter(server => server.listening).map(server => new Promise((done, fail) => {
      server.close(error => error ? fail(error) : done());
    })));
    const sockets = Array.from(connections, socket => {
      const closed = new Promise(done => socket.once('close', done));
      socket.destroy();
      return closed;
    });
    await Promise.all([draining, ...sockets]);
  }

  function resultSummary() {
    runB5LocaleAudit();
    const json = JSON.parse(checked(
      '/usr/bin/xcrun',
      ['xcresulttool', 'get', 'test-results', 'tests', '--path', resultBundle],
      { timeout: budget.stepBudget('xcresulttool') },
    ));
    writeFileSync(join(evidence, 'test-results.json'), JSON.stringify(json, null, 2));
    const visit = nodes => (nodes ?? []).flatMap(node => [node, ...visit(node.children)]);
    const results = visit(json.testNodes).filter(node => node.nodeType === 'Test Case');
    // Keep the full count in step with the pure-lane exclusions.
    const EXPECTED_TOTAL = 150;
    const requiredCases = [
      'testOnlyEnrolledMainNavigationDispatches', 'testTLSUsesPlatformTrust', 'testForeignRedirectResponseOnlyNegativeControl',
      // Later regressions named by the wave: History API, file panel, retirement.
      'testFragmentAfterHistoryRewriteKeepsLiveDocument', 'testConfiguredWebViewUsesNativeFileDelegate',
      'testOwnerRetirementEndsThePagesScript', 'testConfirmedForgetRemovesStoreAndReturnsToSetup',
      'testProductionNewWindowShowsRefusalNotice', 'testAcceptedTransitionPrecedesCommitAndLateResponseCannotOfferRetry',
      'testExternalLinkPolicyHandoffAndRefusalBoundaries',
      'testExternalLinkConfirmationPresenterRefusesInactiveBusyOrOffWindowOwner',
      'testUserTappedExternalLinksOpenExternallyWhileProgrammaticAndNonWebSchemesRefuse',
      'testProductionExternalLinksHandOffToSafariWhileProgrammaticAndNonWebRefuse',
      'testRefusalNoticeShowsDismissAndClearsWithoutReloading',
      'testSetupValidationNoticeDoesNotShowDismissButton',
      'testLiveSameURLNavigationOwnsItsCommitAndFailure', 'testHistoryTraversalMeasurement',
      'testShellAlertPresentedWhileInactiveIsCoveredImmediately', 'testConsecutiveConfirmationsEachPresentTheirOwnAlert',
      'testChooserCancelThenConfirmationPresentsTheConfirmation', 'testConfirmationThenChooserPresentsTheChooser',
      'testTestHostLaunchIsIsolatedFromProductionEnrollment',
      'testHealthyGatewaySettingsKeepsTheDocumentAndCollapsesChrome', 'testRetryableFailureOffersGatewaySettingsWithTheCanonicalOrigin',
      'testGatewaySettingsCoalescesDeferredAndWarmRequestsWithoutExposingSetup', 'testGatewaySettingsAndConfirmationAreCoveredUntilActive',
      'testGatewaySettingsAndForgetSucceedAfterPushGrant',
      'testFailedForgetWhileOfflineKeepsSettingsAndRetryBeforeFirstCommit',
      'testExternalHandoffRefusesURLsWithUserInfo',
      'testRefusalBeforeAnyDocumentCommitsOffersGatewaySettingsInsteadOfDismiss',
      'testScenePrivacyOverlayCoversShellAlertsWithoutMutatingAlertHierarchy',
      'testWindowFallbackOverlayCoversAlertsWhenNoWindowSceneExists',
      'testScenePrivacyOverlayCoversLivePageConfirmationAndSettingsWithoutReloading',
      'testStorageDefaultLimitsRejectOutOfBudgetFilesCountsAndPixelsWithoutResidue',
      'testCIImageBackedPhotoRendersOffMainNormalizesOrientationStripsMetadataAndEnforcesBounds',
      'testSecurityScopedResourceLifetimeAcrossSuccessErrorAndCancellation',
      'testAsyncStagingRunsOffMainActorAndHandlesCancellationAndRetirementCleanly',
      'testAttachmentPickerOpensOriginalDocuments',
      'testColdTapIsTheFirstLoad', 'testLateWarmTapLoadsOnce',
      'testInactiveTapLoadsOnlyWhenActive', 'testInvalidEnrollmentStatesDropPendingTap',
      'testWrongRecipientDoesNotReplaceQueuedMatchingTap',
      'testWrongLegacyAndReenrolledTapsNeverForwardToCurrentGateway',
      'testActivationLoadsMatchingTapQueuedBehindStaleRecipient',
      'testStatusAndStartupNeverRequestAuthorization', 'testRequestPermissionDenialAndCachedSuccess',
      'testSingleWaitingReplyTimeoutFailureAndInvalidation', 'testProfileEnvironmentUsesEntitlementThenBuildFallback',
      'testRevokedOSAuthorizationWhileWaitingForTokenReturnsDenied',
      'testEnrollmentStoreExcludesWrittenGrantFromBackup',
      'testEnrollmentStoreExcludesCreatedGatewayPreviewDirectoryFromBackup',
      'testWarmActivationRetriesSilentRegistrationOnlyWithoutCachedToken',
      'testBridgeRejectsSubframesForeignOriginsAndMalformedMessages',
      'testProvisionalAndCommittedNavigationInvalidateOldReply', 'testRetirementRemovesHandlerAndReleasesView',
      'testHostedSwitchReenrollRestartAndExplicitRetryRegistration',
      'testHostedPushConsentAlertCoveredByScenePrivacyOverlayAndCancelledOnNavigation',
      'testStaleOrCorruptEnrollmentRefusesNativeAlertAndOSPrompt',
      // Warm tap opens in place through the page's call; the reload stays as the fallback.
      'testWarmTapOpensInPlaceWithoutLoading', 'testWarmTapFallsBackToOneLoadWhenThePageDeclines',
      'testTestNotificationAlwaysLoadsTheRoot', 'testWarmTapWithASheetPresentedLoadsTheRootAndOnlyAsksThePageToDropItsTap',
      'testNewerWarmTapSupersedesAnOlderReply', 'testDeclinedWarmTapStillFallsBackAfterTheSceneBecomesInactive',
      'testDeclinedWarmTapDoesNotLoadARetiredView', 'testPushReferenceAndLiteralAreStrict',
      // Only a true reply opens in place; the fallback is guarded and observed, not slept for.
      'testWarmTapDeclinesTruthyNonBooleanReplies', 'testWarmTapDeclinesWhenThePageCallThrows',
      'testNewerMatchingTapQueuedWhileCoveredStopsTheOlderFallback', 'testPendingTapForAnotherGrantDoesNotStopTheFallback',
      'testReplacedOwnerNeverLoadsFromAStaleReply', 'testColdTapQueuedBeforeTheFirstLoadNeverAsksThePage',
      'testNotificationTapProjectionReadsARealRequest', 'testNotificationDelegateSelectorsAreImplemented',
      // The delegate completion runs on the main thread: inline, and from another thread through a hop.
      'testMainThreadAnswerRunsInlineOnTheMainThread', 'testMainThreadAnswerRunsOnTheMainQueueFromAnotherThread',
      'testBothIngressOrdersProduceOneNavigation',
      // A declined reply loads nothing while a forget cleanup runs or after the enrollment was replaced.
      'testDeclinedReplyDuringForgetCleanupNeverLoads', 'testDeclinedReplyForAReplacedEnrollmentNeverLoads',
      // Before a fallback the shell takes without asking, a live enrolled page is told to drop its tap.
      'testFallbackStartsWhileTheCancelReplyIsHeld', 'testFailedFallbackLoadLeavesTheOldPageAskedToDropItsTap',
      'testNoCommittedDocumentMeansNoEvaluation',
      // A cold launch from a tap leaves a redacted phase trace in the unified log.
      'testEveryPhaseAndRestoreRawValueIsALowercaseReasonCode', 'testRestoreLineIsThePhaseAndOneReasonCode',
      'testLoggerUsesTheBundleIdentifierAndNotificationLaunchCategory',
    ];
    const nonPassed = results.filter(node => node.result !== 'Passed');
    if (isCI && nonPassed.length > 0) {
      try {
        console.error(formatSanitizedFailureReport(json));
      } catch (reportError) {
        console.error(`CI failure summary unavailable: ${reportError instanceof Error ? reportError.message : String(reportError)}`);
      }
    }
    assert(results.length > 0 && nonPassed.length === 0, `No tests found or not all fixture-lane tests passed: ${nonPassed.map(n => `${n.name} (${n.result})`).join(', ')}`);
    if (!only) {
      // A change in the count must fail visibly (B4).
      assert.equal(results.length, EXPECTED_TOTAL, `Expected ${EXPECTED_TOTAL} tests, executed ${results.length}: a new test was added or one silently never executed — update EXPECTED_TOTAL and the guides' counts`);
      for (const name of requiredCases) {
        assert(results.some(node => node.name === `${name}()` || node.name === name), `Required test not run: ${name}`);
      }
    }
  }

  try {
    const products = await resolveTestProducts({
      reuseCIBuild,
      env,
      derived,
      destination,
      budget,
      run,
    });

    const identities = issueCertificates();
    for (const [role, certName] of [
      ['enrolled', 'valid'], ['foreign', 'valid'], ['untrusted', 'untrusted'], ['mismatch', 'mismatch'], ['expired', 'expired'], ['cleartext', null],
      ['unavailable', 'valid'],
    ]) await serve(role, identities, certName);
    assert.equal(await probe(origins.enrolled, identities.cert('trusted')), 200);
    assert.equal(await probe(origins.foreign, identities.cert('trusted')), 200);
    assert.equal(await probe(origins.untrusted, identities.cert('untrusted-root')), 200);
    assert.equal(await probe(origins.unavailable, identities.cert('trusted')), 200);
    for (const [role, code] of [
      ['untrusted', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'], ['mismatch', 'ERR_TLS_CERT_ALTNAME_INVALID'], ['expired', 'CERT_HAS_EXPIRED'],
    ]) {
      await assert.rejects(probe(origins[role], identities.cert('trusted')), { code });
      console.log(`Host certificate control ${role}: ${code}`);
    }

    const caPath = join(scratch, 'trusted.pem');
    requireOwnedSimulator(udid, { budget });
    console.log(`Installing generated CA ${fixtureName} (${new X509Certificate(identities.cert('trusted')).fingerprint256}) only in ${udid}`);
    await run('/usr/bin/xcrun', ['simctl', 'keychain', udid, 'add-root-cert', caPath], 'add-root-cert', budget.stepBudget('add-root-cert'));

    const testRuns = readdirSync(products).filter(file => file.endsWith('.xctestrun'));
    assert.equal(testRuns.length, 1, 'Expected exactly one scratch xctestrun');
    // Keep __TESTROOT__ pointing at the build products, without editing the build-generated plist.
    const patched = join(products, 'fixture.xctestrun');
    const written = checked('/usr/bin/python3', ['-c', `
import json, plistlib, sys
source, out, endpoints, tap_token, hosted_ci = sys.argv[1:]
with open(source, 'rb') as f:
    data = plistlib.load(f)
targets = [t for c in data['TestConfigurations'] for t in c['TestTargets'] if t['BlueprintName'] == 'DSHMobilePreviewTests']
assert len(targets) == 1, 'Expected exactly one hosted test target'
env = targets[0].setdefault('EnvironmentVariables', {})
assert 'DSH_PREVIEW_TRUST_REQUIRED' not in env and 'DSH_PREVIEW_FIXTURE_MAP' not in env
assert 'DSH_PREVIEW_HOSTED_CI' not in env
env['DSH_PREVIEW_TRUST_REQUIRED'] = '1'
env['DSH_PREVIEW_FIXTURE_MAP'] = json.dumps(json.loads(endpoints))
if tap_token:
    env['DSH_PREVIEW_LEGACY_TAP_TOKEN'] = tap_token
if hosted_ci:
    env['DSH_PREVIEW_HOSTED_CI'] = '1'
with open(out, 'xb') as f:
    plistlib.dump(data, f)
print('Required fixture map installed in hosted test target environment')
`, join(products, testRuns[0]), patched, JSON.stringify(origins), tapToken, isCI ? '1' : ''], {
      timeout: budget.stepBudget('python3'),
    });
    console.log(written.trim());
    try {
      await run('/usr/bin/xcodebuild', [
        'test-without-building', '-xctestrun', patched, '-destination', destination,
        '-parallel-testing-enabled', 'NO', '-resultBundlePath', resultBundle, 'CODE_SIGNING_ALLOWED=NO',
        ...(only ? [`-only-testing:${only}`] : []),
      ], 'test-without-building', budget.stepBudget('test-without-building'), tapToken ? observeLegacyTap : undefined);
    } catch (error) {
      if (isCI && !interrupted && existsSync(resultBundle)) {
        try {
          const json = JSON.parse(checked(
            '/usr/bin/xcrun',
            ['xcresulttool', 'get', 'test-results', 'tests', '--path', resultBundle],
            { timeout: budget.stepBudget('xcresulttool') },
          ));
          console.error(formatSanitizedFailureReport(json));
        } catch (reportError) {
          const message = reportError instanceof Error ? reportError.message : String(reportError);
          console.error(`Sanitized CI failure summary unavailable: ${sanitizeFailureText(message)}`);
        }
      }
      throw error;
    } finally {
      await pendingTaps;
      if (tapError) throw tapError;
    }
    resultSummary();
  } catch (error) {
    process.exitCode = 1;
    console.error(error);
  } finally {
    try {
      await closeServers();
      writeFileSync(join(evidence, 'document-counts.json'), JSON.stringify(counters, null, 2));
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
      // rm only the private directory allocated by this invocation; never reset the Simulator keychain.
      const owned = realpathSync(scratch);
      assert.equal(owned, join(realpathSync(evidence), basename(scratch)));
      rmSync(owned, { recursive: true });
      console.log('Fixture listeners closed; scratch certificates and private keys removed. Generated CA, if installed, remains in the owned Simulator.');
    }
  }
}

if (isDirectEntrypoint()) {
  await main();
}
