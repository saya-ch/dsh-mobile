import { createServer } from 'node:http'
import { hostname } from 'node:os'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  buildEnvelope,
  buildEvent,
  classifyOrigin,
  parseDsn,
  parseStack,
  redactLocalPaths,
  redactUrl,
  redactUrlsInText,
  reportableErrors,
  reportableFailures,
  sentryEnabled,
  capturePluginError,
  flushSentry,
  initializeSentry,
} from '../src/sentry.js'
import { failureText } from '../src/plugin.js'

/**
 * The integration brief makes "no user data leaves the machine" a hard
 * constraint. These assertions pin the filters that enforce it instead of
 * trusting the SDK defaults, because a paired gateway URL carries its token in
 * the query string or the fragment and a stack frame can hold a session id.
 */
describe('Sentry log selection', () => {
  const failure = new Error('boom')

  it('reports an Error argument on an error record', () => {
    expect(reportableErrors({ type: 'error', args: ['failed: %s', failure] })).toEqual([failure])
  })

  it('ignores warn records even when they carry an Error', () => {
    // Most warns describe expected conditions such as a rejected pairing; the
    // reporter would bury real faults if it took them.
    expect(reportableErrors({ type: 'warn', args: [failure] })).toEqual([])
    expect(reportableErrors({ type: 'info', args: [failure] })).toEqual([])
  })

  it('ignores an error record with no Error argument', () => {
    expect(reportableErrors({ type: 'error', args: ['a formatted message only'] })).toEqual([])
  })

  it('keeps several Error arguments and drops the strings between them', () => {
    const other = new TypeError('second')
    expect(reportableErrors({ type: 'error', args: [failure, 'and', other, 7] }))
      .toEqual([failure, other])
  })
})


describe('URL redaction inside a span name', () => {
  it('redacts a URL that follows an operation, not only a leading one', () => {
    // A request span is named after its operation, so the token sat after
    // `GET ` and a leading-scheme match left the whole string intact.
    expect(redactUrlsInText('GET https://host:3080/pair?token=abc#frag'))
      .toBe('GET https://host:3080/pair')
  })

  it('redacts every URL in the text', () => {
    expect(redactUrlsInText('from https://a/x?t=1 to https://b/y#z'))
      .toBe('from https://a/x to https://b/y')
  })

  it('leaves text without a URL alone', () => {
    expect(redactUrlsInText('dsh-mobile started')).toBe('dsh-mobile started')
  })

  it('keeps a leading-scheme value working', () => {
    expect(redactUrlsInText('https://host/p?token=abc')).toBe('https://host/p')
  })
})

describe('local path redaction', () => {
  it('reduces a Windows path to its file name', () => {
    expect(redactLocalPaths('C:\\Users\\alice\\AppData\\Roaming\\dsh-mobile\\sessions\\a.json'))
      .toBe('a.json')
  })

  it('reduces a POSIX path to its file name', () => {
    expect(redactLocalPaths('/home/alice/.dsh/profiles/desktop/node_modules/dsh-mobile/lib/index.mjs'))
      .toBe('index.mjs')
  })

  it('reduces a file URL to its file name', () => {
    expect(redactLocalPaths('file:///C:/Users/alice/work/plugin.js'))
      .toBe('plugin.js')
  })

  it('reduces a path whose account name contains a space', () => {
    // The general rules stop at whitespace, so the home-directory rule has to
    // run first; otherwise the account name is exactly what survives.
    expect(redactLocalPaths(String.raw`C:\Users\Alice Smith\work\thing.js`)).toBe('thing.js')
    expect(redactLocalPaths('/home/Alice Smith/work/thing.js')).toBe('thing.js')
    expect(redactLocalPaths(String.raw`C:\Users\Alice Smith\x.json`)).not.toContain('Alice Smith')
  })

  it('matches the account directory regardless of case', () => {
    // A Windows path is not case-sensitive, so a lower-case `users` is the same
    // account directory.
    expect(redactLocalPaths(String.raw`c:\users\alice smith\x.json`)).toBe('x.json')
  })

  it('keeps a scheme that is not a drive letter intact', () => {
    // `ws://` used to be read as a drive `s:/`, mangling the URL into broken
    // text that still carried its query string.
    expect(redactLocalPaths('GET wss://host/pair')).toBe('GET wss://host/pair')
    expect(redactLocalPaths('open failed: content://media/42')).toBe('open failed: content://media/42')
  })

  it('reduces a file URL whose directory contains a space', () => {
    // The `file://` rule stops at whitespace like the others, so it used to
    // leave `Alice Smith/x.js` behind — the account name, which is the point.
    expect(redactLocalPaths(String.raw`file:///C:/Users/Alice Smith/x.js`)).toBe('x.js')
  })

  it('reduces a UNC path whose share directory contains a space', () => {
    expect(redactLocalPaths(String.raw`\\host\share\Alice Smith\x.dll`)).toBe('x.dll')
  })

  it('cuts the query even when the url carries brackets or an ipv6 authority', () => {
    // An IPv6 authority starts with a bracket and a path may carry either; a
    // pattern that stopped there left `?token=…` outside the match.
    for (const input of [
      'https://host/p(1)?token=abc',
      'https://host/p[1]?token=abc',
      'https://[::1]:8443/p?token=abc',
      'wss://[fe80::1%25eth0]:9443/p?token=abc',
    ]) {
      const scrubbed = redactUrlsInText(input)
      expect(scrubbed, input).not.toContain('token=abc')
    }
  })

  it('cuts the query out of a file url before taking the file name', () => {
    // The file rule keeps the file name; the query has to go first, or it rides
    // along inside the name.
    expect(redactLocalPaths('file:///home/alice/x.js?token=abc')).toBe('x.js')
  })

  it('reduces every root that can name a person', () => {
    // A message can quote an Android path too, and the pattern is specific
    // enough not to catch a URL path.
    expect(redactLocalPaths('/sdcard/DCIM/Alice Smith/photo.jpg')).toBe('photo.jpg')
    expect(redactLocalPaths('/data/data/io.github.sayach.dshmobile/files/Alice Smith/x.json')).toBe('x.json')
    expect(redactLocalPaths('/storage/emulated/0/Download/Alice Smith/x.jpg')).toBe('x.jpg')
  })

  it('reduces a UNC path to its file name', () => {
    // A UNC path names a machine and a share, not just a directory.
    expect(redactLocalPaths(String.raw`\\filehost\team\builds\thing.dll`)).toBe('thing.dll')
  })

  it('leaves a path with no directory alone', () => {
    expect(redactLocalPaths('index.mjs')).toBe('index.mjs')
  })

  it('keeps the message around the path', () => {
    expect(redactLocalPaths("Could not find a part of the path 'C:\\Users\\bob\\x.json'."))
      .toBe("Could not find a part of the path 'x.json'.")
  })

  it('scrubs the paths a parsed stack reports', () => {
    // `parseStack` is what `buildEvent` calls, so this is the path the report
    // actually takes; a separate scrubber for an event that is never built
    // would only prove that an unused function works.
    const frames = parseStack([
      'Error: boom',
      '    at f (C:\\Users\\alice\\src\\thing.ts:1:1)',
      '    at g (/home/alice/src/other.ts:2:2)',
      '    at h (node:internal/process/task_queues:95:5)',
    ].join('\n'))

    expect(frames.find(frame => frame.lineno === 1)?.filename).toBe('thing.ts')
    expect(frames.find(frame => frame.lineno === 2)?.filename).toBe('other.ts')
    // A module specifier is not a path and must survive.
    expect(frames.find(frame => frame.lineno === 95)?.filename).toBe('node:internal/process/task_queues')
  })
})

describe('Sentry envelope', () => {
  const endpoint = parseDsn('https://publickey@example.invalid/42')

  it('parses a DSN into the ingest endpoint', () => {
    expect(endpoint).not.toBeNull()
    expect(endpoint?.url).toBe('https://example.invalid/api/42/envelope/')
    expect(endpoint?.publicKey).toBe('publickey')
  })

  it('rejects a DSN without a key or a project', () => {
    expect(parseDsn('https://example.invalid/42')).toBeNull()
    expect(parseDsn('https://publickey@example.invalid/')).toBeNull()
    expect(parseDsn('not a url')).toBeNull()
  })

  it('writes three newline-separated documents with a matching length', () => {
    const event = { event_id: 'a'.repeat(32), message: 'boom' }
    const body = buildEnvelope(endpoint!, event)
    const lines = body.trimEnd().split('\n')
    expect(lines).toHaveLength(3)
    // The item header must carry the exact byte length of the event document.
    const item = JSON.parse(lines[1] ?? '{}')
    expect(item.type).toBe('event')
    expect(item.length).toBe(Buffer.byteLength(lines[2] ?? ''))
    expect(JSON.parse(lines[2] ?? '{}')).toEqual(event)
  })
})

describe('stack parsing', () => {
  it('reverses frames so the crash site comes last', () => {
    const frames = parseStack([
      'Error: boom',
      '    at inner (C:\\Users\\alice\\src\\inner.js:10:5)',
      '    at outer (C:\\Users\\alice\\src\\outer.js:20:3)',
    ].join('\n'))
    expect(frames.map(frame => frame.function)).toEqual(['outer', 'inner'])
    // Paths are reduced to file names: the directory carries the account name.
    expect(frames.map(frame => frame.filename)).toEqual(['outer.js', 'inner.js'])
  })

  it('parses a frame with no function name', () => {
    const frames = parseStack('    at /home/bob/src/thing.js:7:2')
    expect(frames[0]?.filename).toBe('thing.js')
    expect(frames[0]?.lineno).toBe(7)
  })

  it('keeps a module specifier that is not a path', () => {
    const frames = parseStack('    at processTicksAndRejections (node:internal/process/task_queues:95:5)')
    expect(frames[0]?.filename).toBe('node:internal/process/task_queues')
  })

  it('returns nothing for a missing stack', () => {
    expect(parseStack(undefined)).toEqual([])
    expect(parseStack('')).toEqual([])
  })
})

/**
 * The delivery path itself.
 *
 * Everything above tests a pure function. This one exercises the reporter end to
 * end against a local server, because a privacy-correct envelope that is never
 * posted, or posted in a shape the ingest rejects, would still be a broken
 * feature — which is exactly the failure this reporter replaced.
 */
describe('delivery', () => {
  const received: { url: string | undefined, auth: string | undefined, body: string }[] = []
  let server: ReturnType<typeof createServer>
  let port = 0

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => { body += chunk })
      request.on('end', () => {
        received.push({ url: request.url, auth: request.headers['x-sentry-auth'] as string, body })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"id":"ok"}')
      })
    })
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
    const address = server.address()
    port = typeof address === 'object' && address !== null ? address.port : 0
  })

  afterAll(async () => {
    await new Promise<void>(resolve => { server.close(() => { resolve() }) })
  })

  it('posts an envelope the ingest endpoint can read', async () => {
    // The reporter stays off inside a test run on purpose; this case is the one
    // that needs it on, so the guard is lifted for the duration.
    const savedVitest = process.env.VITEST
    const savedNodeEnv = process.env.NODE_ENV
    const savedDsn = process.env.DSH_MOBILE_SENTRY_DSN
    // Both markers have to go: the guard checks either one.
    delete process.env.VITEST
    delete process.env.NODE_ENV
    process.env.DSH_MOBILE_SENTRY_DSN = `http://publickey@127.0.0.1:${port}/42`
    try {
      await initializeSentry()
      capturePluginError(new Error('delivery probe at C:\\Users\\alice\\secret\\thing.ts'))
      // A failure that reached the logger was caught and described by the code
      // that survived it; it must not be recorded as a crash, or the crash-free
      // rate counts failures the App recovered from.
      capturePluginError(new Error('caught failure'), { source: 'logger' })
      await flushSentry()
    } finally {
      if (savedVitest === undefined) delete process.env.VITEST
      else process.env.VITEST = savedVitest
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = savedNodeEnv
      if (savedDsn === undefined) delete process.env.DSH_MOBILE_SENTRY_DSN
      else process.env.DSH_MOBILE_SENTRY_DSN = savedDsn
    }

    expect(received).toHaveLength(2)
    expect(received[0]?.url).toBe('/api/42/envelope/')
    expect(received[0]?.auth).toContain('sentry_key=publickey')

    const body = received[0]?.body ?? ''
    const lines = body.trimEnd().split('\n')
    expect(lines).toHaveLength(3)
    const header = JSON.parse(lines[0] ?? '{}')
    expect(typeof header.event_id).toBe('string')
    const item = JSON.parse(lines[1] ?? '{}')
    expect(item.type).toBe('event')
    expect(item.length).toBe(Buffer.byteLength(lines[2] ?? ''))

    const event = JSON.parse(lines[2] ?? '{}')
    expect(event.environment).toBe('plugin')
    expect(String(event.release)).toMatch(/^dsh-mobile@\d+\.\d+\.\d+$/u)
    expect(event.level).toBe('error')
    // The fields that must never be written are absent, not merely empty.
    for (const absent of ['user', 'server_name', 'request', 'contexts', 'breadcrumbs']) {
      expect(event).not.toHaveProperty(absent)
    }
    // The path in the message is reduced, so the account name never leaves.
    expect(body).not.toContain('alice')
    expect(body).not.toContain('secret')
    expect(body).toContain('thing.ts')

    // The whole payload, not just the message: no local path, no machine name
    // and no field the reporter never sets.
    expect(body).not.toMatch(/[A-Za-z]:[\\/]|\/(?:home|Users|root)\//u)
    expect(body).not.toContain(hostname())
    // The failure's text carries the stack, so it has to arrive as frames rather
    // than inside the message, with the placeholder the logger was given
    // expanded on the way.
    expect(event.exception?.values?.[0]?.value).not.toMatch(/(^|\n)\s*at\s/u)
    expect(String(event.exception?.values?.[0]?.value)).not.toContain('%s')
    expect(event.exception?.values?.[0]?.stacktrace?.frames?.length ?? 0).toBeGreaterThan(0)
    for (const absent of ['debug_meta', 'modules', 'extra', 'tags']) {
      expect(event).not.toHaveProperty(absent)
    }
    // The plugin assembles the event itself, so the sdk field names this
    // package rather than a client library.
    expect(event.sdk).toEqual({ name: 'dsh-mobile', version: expect.any(String) })

    // The second event came from the logger, so it is a caught failure.
    const caught = JSON.parse((received[1]?.body ?? '').trimEnd().split('\n')[2] ?? '{}')
    expect(caught.exception.values[0].mechanism).toEqual({ type: 'generic', handled: true })
    // The first one had no source, so it is the uncaught shape.
    expect(event.exception.values[0].mechanism).toEqual({ type: 'generic', handled: false })
  })
})

describe('text failures logged through the logger', () => {
  const stack = [
    'Error: boom',
    '    at inner (C:\\Users\\alice\\src\\inner.js:10:5)',
    '    at node:internal/process/task_queues:95:5',
  ].join('\n')

  it('expands the placeholder the logger was given', () => {
    // The exporter receives the raw arguments, so the message still contains
    // `%s` unless it is expanded here; the report would read like a formatting
    // failure instead of a failure.
    const failures = reportableFailures({ type: 'error', args: ['managed LAN setup failed: %s', stack] })
    expect(failures).toHaveLength(1)
    expect(String(failures[0])).not.toContain('%s')
    expect(String(failures[0])).toContain('managed LAN setup failed:')
    expect(String(failures[0])).toContain('at inner')
  })

  it('leaves a placeholder alone when there is no argument for it', () => {
    const failures = reportableFailures({ type: 'error', args: ['failed: %s at x.js:1:1\n    at y (z.js:2:2)'] })
    expect(failures).toHaveLength(1)
  })

  it('ignores the interruptions the project actually received', () => {
    // Copied from reported events: a declined elevation prompt arrives as a bare
    // unsigned exit code with no text, a slow download as an AbortError, and a
    // cancelled call as DSH's own name for it.
    const interruptions = [
      'managed LAN setup failed: Error: Windows firewall elevation was declined\n    at f (x.js:1:1)',
      'managed LAN setup failed: Error: Windows firewall operation failed (4294967295)\n    at f (x.js:1:1)',
      'cloudflared component install failed: AbortError: This operation was aborted\n    at f (x.js:1:1)',
      'frpc component install failed: AbortError: This operation was aborted\n    at f (x.js:1:1)',
      'CallCancelledError: Call was cancelled\n    at f (x.js:1:1)',
      'Windows firewall operation failed: The operation was canceled by the user\n    at f (x.js:1:1)',
    ]
    for (const message of interruptions) {
      expect(reportableFailures({ type: 'error', args: [message] }), message).toEqual([])
    }
  })

  it('still reports a transfer that timed out', () => {
    // `this operation was aborted` is AbortSignal's default reason, so it also
    // describes a download that hit its own deadline. Filtering on that phrase
    // alone dropped genuine timeouts from reports; the timeout code must win.
    const timedOut = 'cpolar component install failed: cpolar_download_timeout: This operation was aborted'
      + '\n    at install (/plugin/index.mjs:1:1)'
    expect(reportableFailures({ type: 'error', args: [timedOut] })).toEqual([timedOut])
    // The same wording without a timeout is the cancellation it looks like.
    const cancelled = 'cloudflared component install failed: This operation was aborted'
      + '\n    at install (/plugin/index.mjs:1:1)'
    expect(reportableFailures({ type: 'error', args: [cancelled] })).toEqual([])
  })

  it('still reports a firewall failure that is not a declined prompt', () => {
    // The exit code is what distinguishes "the user said no" from "the rule
    // could not be created", so a different code has to reach the project.
    const message = 'managed LAN setup failed: Error: Windows firewall operation failed (5): Access is denied\n    at f (x.js:1:1)'
    expect(reportableFailures({ type: 'error', args: [message] })).toHaveLength(1)
  })

  it('ignores a failure that records the user declining', () => {
    // Enabling the LAN firewall raises an elevation prompt; declining it
    // surfaces as a cancelled operation. That is a choice, not a defect, and
    // reporting it would put an error in the project every time somebody
    // changed their mind.
    const declined = [
      'managed LAN setup failed: %s Error: Windows firewall operation failed (1): Start-Process : '
        + 'This command cannot be run due to the error: The operation was canceled by the user.\n    at f (x.js:1:1)',
      'Windows firewall operation failed (1): The operation was cancelled by the user\n    at g (y.js:2:2)',
    ]
    for (const message of declined) {
      expect(reportableFailures({ type: 'error', args: [message] }), message).toEqual([])
    }
  })

  it('still reports a failure that merely mentions cancelling', () => {
    // The filter names the user's decision, not the word: a real fault that
    // happens to describe a cancellation has to reach the project.
    const faults = [
      'download failed: connection reset by peer\n    at f (x.js:1:1)',
      'cancelled the previous install after 30s: timeout\n    at g (y.js:2:2)',
    ]
    for (const message of faults) {
      expect(reportableFailures({ type: 'error', args: [message] }), message).toHaveLength(1)
    }
  })

  it('still reports an Error argument as itself', () => {
    const failure = new Error('boom')
    expect(reportableFailures({ type: 'error', args: [failure] })).toEqual([failure])
  })
})

describe('frames from Node internals', () => {
  it('does not mark a node: frame as application code', () => {
    // Sentry picks the frame that names the issue from `in_app`; marking every
    // frame as in-app points each report at node:internal.
    const frames = parseStack([
      'Error: boom',
      '    at mine (C:\\Users\\alice\\src\\mine.js:1:1)',
      '    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
    ].join('\n'))
    expect(frames.find(frame => frame.filename === 'mine.js')?.in_app).toBe(true)
    expect(frames.find(frame => frame.filename === 'node:internal/process/task_queues')?.in_app).toBe(false)
  })
})

/**
 * The frame name is a contract with the source-map uploader, not a display string.
 *
 * An artifact from this package is filed as `~/lib/index.mjs`; a frame that says
 * `index.mjs` matches nothing, which is why every bundled frame stayed
 * unsymbolised. These cases pin the exact name the uploader has to file under, and
 * pin that the name still carries no directory above the package root — the part
 * that names the operating-system account.
 */
describe('frames this package ships', () => {
  it('keeps the path below the package root for a file URL', () => {
    const frames = parseStack([
      'Error: boom',
      '    at install (file:///home/alice/.dsh/profiles/desktop/node_modules/dsh-mobile/lib/index.mjs:28219:5)',
    ].join('\n'))
    // The uploader files this artifact as `~/lib/index.mjs`.
    expect(frames[0]?.filename).toBe('lib/index.mjs')
  })

  it('keeps the same name for an equal path on Windows', () => {
    const frames = parseStack(String.raw`    at install (C:\Users\alice\AppData\Local\dsh\profiles\desktop\node_modules\dsh-mobile\lib\index.mjs:28219:5)`)
    expect(frames[0]?.filename).toBe('lib/index.mjs')
  })

  it('keeps a workspace package path below the same root', () => {
    const frames = parseStack('    at patch (/x/node_modules/dsh-mobile/packages/question-fixes/lib/index.mjs:12:3)')
    expect(frames[0]?.filename).toBe('packages/question-fixes/lib/index.mjs')
  })

  it('names each file in the package differently', () => {
    // This is what the bare file name destroyed: three different files — the
    // bundle, the CLI and the question-fixes component — all arrived as `index.mjs`.
    const frames = parseStack([
      'Error: boom',
      '    at a (/x/node_modules/dsh-mobile/lib/index.mjs:1:1)',
      '    at b (/x/node_modules/dsh-mobile/lib/cli.js:2:2)',
      '    at c (/x/node_modules/dsh-mobile/packages/question-fixes/lib/index.mjs:3:3)',
    ].join('\n'))
    expect(frames.map(frame => frame.filename)).toEqual([
      'packages/question-fixes/lib/index.mjs',
      'lib/cli.js',
      'lib/index.mjs',
    ])
  })

  it('never keeps the user name of a Windows path that contains a space', () => {
    const frames = parseStack(String.raw`    at save (C:\Users\Alice Smith\AppData\Roaming\dsh\node_modules\dsh-mobile\lib\cli.js:7:2)`)
    const filename = frames[0]?.filename ?? ''
    expect(filename).toBe('lib/cli.js')
    for (const leak of ['Alice', 'Smith', 'Users', 'AppData']) {
      expect(filename).not.toContain(leak)
    }
  })

  it('never keeps the user name of a POSIX path that contains a space', () => {
    const filename = parseStack('    at save (/home/Alice Smith/dsh/node_modules/dsh-mobile/lib/index.mjs:7:2)')[0]?.filename ?? ''
    expect(filename).toBe('lib/index.mjs')
    expect(filename).not.toContain('Alice')
  })

  it('keeps a foreign dependency path as its file name', () => {
    // The directory part is where the account name lives, so only this package's
    // own frames keep a path; the host and its dependencies do not.
    expect(parseStack('    at boot (/home/alice/dsh/node_modules/@deepseek-ai/dsh/lib/index.js:1:1)')[0]?.filename)
      .toBe('index.js')
    expect(parseStack(String.raw`    at boot (C:\Users\alice\AppData\Local\dsh\node_modules\@deepseek-ai\dsh\lib\index.js:1:1)`)[0]?.filename)
      .toBe('index.js')
  })

  it('does not treat a lookalike package as this one', () => {
    // `dsh-mobile-funnel-*` is a sibling package, not this one.
    expect(parseStack(String.raw`    at start (C:\Users\alice\dsh\node_modules\dsh-mobile-funnel-win32-x64\index.js:1:1)`)[0]?.filename)
      .toBe('index.js')
  })

  it('does not claim a dependency installed inside the package', () => {
    expect(parseStack('    at parse (/home/alice/dsh/node_modules/dsh-mobile/node_modules/ws/index.js:1:1)')[0]?.filename)
      .toBe('index.js')
  })

  it('refuses a path that walks out of the package root', () => {
    // A `//# sourceURL`, a `vm.Script` filename and a source map's `sources` entry can
    // put a virtual location into a stack, so `node_modules/dsh-mobile/` in the text is
    // not proof the file is below that root. The directories the `..` walks into may
    // name the user, so they must not be quoted: only the last segment survives. The
    // percent-encoded forms matter because `%2F` reads as one harmless segment until a
    // consumer decodes the name.
    const escaping = [
      'node_modules/dsh-mobile/../../../home/alice/x.js',
      'node_modules/dsh-mobile/lib%2F..%2F..%2Fhome%2Falice/x.js',
      'node_modules/dsh-mobile/lib/%2e%2e/%2e%2e/home/alice/x.js',
      'file:///home/alice/dsh/node_modules/dsh-mobile/lib/../../../home/alice/x.js',
      String.raw`C:\Users\alice\dsh\node_modules\dsh-mobile\..\..\alice\secret.js`,
    ]
    for (const location of escaping) {
      const filename = parseStack(`    at f (${location}:1:1)`)[0]?.filename ?? ''
      expect(filename, location).toMatch(/^(?:x|secret)\.js$/u)
      for (const leak of ['alice', 'Alice', 'home', 'Users', '..']) {
        expect(filename, location).not.toContain(leak)
      }
    }
    // The escaped location is not reported as this package's code either.
    expect(classifyOrigin('uncaught', `Error: x\n    at f (${escaping[0]}:1:1)`)).toBe('host')
  })

  it('leaves the free-text scrubber at the bare file name', () => {
    // `redactLocalPaths` is the scrubber for message text; the frame name is a
    // separate rule on top of it. Pinned here so the split stays deliberate and a
    // future edit cannot make free text carry more of the install path.
    expect(redactLocalPaths('/home/alice/.dsh/profiles/desktop/node_modules/dsh-mobile/lib/index.mjs'))
      .toBe('index.mjs')
    expect(parseStack('    at f (/home/alice/.dsh/profiles/desktop/node_modules/dsh-mobile/lib/index.mjs:1:1)')[0]?.filename)
      .toBe('lib/index.mjs')
  })

  it('records, rather than endorses, what a path outside the known roots keeps', () => {
    // The scrubber only cuts a path under a root that names a person: `/home`,
    // `/Users`, `/root`, `/tmp`, `/var/folders`, a drive letter, `/sdcard`,
    // `/data/data`. A foreign path outside those keeps its directory. That is
    // pre-existing behaviour of `redactLocalPaths`, not something this reporter
    // promises — it names no user, but it does quote the install layout. This case
    // exists so the comment on `frameFilename` cannot drift back into claiming "file
    // name only"; when the scrubber gains a general absolute-path rule, update this
    // assertion rather than treating it as a contract.
    expect(parseStack('    at boot (/opt/vendor/lib/x.js:1:1)')[0]?.filename).toBe('/opt/vendor/lib/x.js')
    // Our own frames are unaffected by that gap: the package root cuts the path first.
    expect(parseStack('    at boot (/opt/vendor/node_modules/dsh-mobile/lib/index.mjs:1:1)')[0]?.filename)
      .toBe('lib/index.mjs')
  })
})

/** The tag set a built event carries; a capture with no tags has none. */
function eventTags(event: Record<string, unknown>): Record<string, string> {
  return (event.tags ?? {}) as Record<string, string>
}

/** The frames a built event carries, for asserting the report's own shape. */
function eventFrames(event: Record<string, unknown>): { filename?: string, in_app?: boolean }[] {
  const exception = event.exception as
    { values?: { stacktrace?: { frames?: { filename?: string, in_app?: boolean }[] } }[] } | undefined
  return exception?.values?.[0]?.stacktrace?.frames ?? []
}

/**
 * Run a reporting body against a freshly evaluated copy of the reporter, capturing what
 * it posts.
 *
 * `initializeSentry` writes module-level state (`installed`, the endpoint, the duplicate
 * table) and registers two process listeners. Doing that on the module this file imports
 * statically would leave all of it behind for every test that runs after, so each run
 * happens on a second module instance: the registry is reset, a fresh copy is imported,
 * and the static instance is left exactly as it is. That is cheaper and less invasive
 * than exporting a reset hook from production code.
 *
 * Cleanup removes only the listeners that instance added — anything already registered,
 * the host's or vitest's, is left as it was — restores the environment, and asserts the
 * static instance's enabled state is unchanged.
 */
async function withFreshReporter(
  body: (reporter: typeof import('../src/sentry.js'), posted: string[]) => Promise<void>,
  hostVersion?: string,
): Promise<string[]> {
  const posted: string[] = []
  const savedVitest = process.env.VITEST
  const savedNodeEnv = process.env.NODE_ENV
  const savedDsn = process.env.DSH_MOBILE_SENTRY_DSN
  delete process.env.VITEST
  delete process.env.NODE_ENV
  process.env.DSH_MOBILE_SENTRY_DSN = 'http://publickey@127.0.0.1:9/42'
  vi.stubGlobal('fetch', async (_input: unknown, init?: { body?: unknown }) => {
    posted.push(String(init?.body ?? ''))
    return new Response('{"id":"ok"}')
  })
  vi.resetModules()
  const uncaughtBefore = new Set(process.listeners('uncaughtException'))
  const rejectionBefore = new Set(process.listeners('unhandledRejection'))
  // An earlier case in this file already enabled the statically imported instance, so
  // the property to hold is "this run did not change it", not "it is off".
  const staticEnabledBefore = sentryEnabled()
  try {
    const reporter = await import('../src/sentry.js')
    await reporter.initializeSentry(hostVersion)
    await body(reporter, posted)
    await reporter.flushSentry()
  } finally {
    vi.unstubAllGlobals()
    for (const listener of process.listeners('uncaughtException')) {
      if (!uncaughtBefore.has(listener)) process.removeListener('uncaughtException', listener)
    }
    for (const listener of process.listeners('unhandledRejection')) {
      if (!rejectionBefore.has(listener)) process.removeListener('unhandledRejection', listener)
    }
    // The fresh instance is dropped with its own `installed` flag, so the state this
    // file's statically imported copy exposes is exactly what it was before the run.
    expect(sentryEnabled()).toBe(staticEnabledBefore)
    if (savedVitest === undefined) delete process.env.VITEST
    else process.env.VITEST = savedVitest
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = savedNodeEnv
    if (savedDsn === undefined) delete process.env.DSH_MOBILE_SENTRY_DSN
    else process.env.DSH_MOBILE_SENTRY_DSN = savedDsn
  }
  // Nothing is left behind for a later test in this file to trip over.
  for (const listener of process.listeners('uncaughtException')) expect(uncaughtBefore.has(listener)).toBe(true)
  for (const listener of process.listeners('unhandledRejection')) expect(rejectionBefore.has(listener)).toBe(true)
  return posted
}

describe('runtime reporting boundaries', () => {
  it('releases unused ingest responses even when the endpoint returns an error', async () => {
    const cancel = vi.fn()
    await withFreshReporter(async reporter => {
      vi.stubGlobal('fetch', async () => new Response(new ReadableStream({ cancel }), { status: 503 }))
      reporter.capturePluginError(new Error('failed upload'))
    })
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('reports a listener or firewall retry once per cooldown, without suppressing an uncaught error', async () => {
    const bodies = await withFreshReporter(async reporter => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
      const log = (message: string) => reporter.capturePluginError(new Error(message), { source: 'logger' })
      const listen = 'Another process is already listening on 127.0.0.1:3443. This is usually a second DSH instance.'
      const firewall = 'managed LAN setup failed: Windows firewall operation failed (EPERM)'
      try {
        log(listen)
        log(firewall)
        now.mockReturnValue(121_000)
        log(listen)
        log(firewall)
        reporter.capturePluginError(new Error(listen), { source: 'uncaught' })
        log('managed LAN setup failed: Windows firewall operation failed (5)')
        now.mockReturnValue(901_001)
        log(listen)
        log(firewall)
      } finally { now.mockRestore() }
    })
    expect(bodies.map(body => JSON.parse(body.split('\n')[2]!).tags.source))
      .toEqual(['logger', 'logger', 'uncaught', 'logger', 'logger', 'logger'])
  })

  it('identifies the embedded entry separately from the loader resolution base', async () => {
    const bodies = await withFreshReporter(async reporter => {
      reporter.capturePluginError(new Error("failed to import loader entry dsh-ui-fixes (./packages/question-fixes/lib/index.mjs): Cannot find module 'index.mjs' imported from web"), { source: 'uncaught' })
      reporter.capturePluginError(new Error("Cannot find module 'index.mjs' imported from web"), { source: 'uncaught' })
    }, '0.2.3-alpha.2')
    const [loader, other] = bodies.map(body => JSON.parse(body.split('\n')[2]!).tags)
    expect(loader.dsh_version).toBe('0.2.3-alpha.2')
    expect(['present', 'missing']).toContain(loader.question_fixes_entry)
    expect(other).not.toHaveProperty('question_fixes_entry')
    expect(other).not.toHaveProperty('dsh_version')
  })
})

/**
 * `origin` separates this plugin's faults from the host's.
 *
 * `release` is stamped `dsh-mobile@<version>` on every event, so a failure the
 * host's own bundle threw was counted against this plugin's release and nothing on
 * the event said otherwise. These cases pin the rule that decides the tag, and that
 * the tag reaches the event and the envelope.
 */
describe('failure origin', () => {
  // The two shapes the project's reports show: a host bundle that cannot resolve its
  // own dependency (2Y: `Cannot find module '../internal/identifiers'`) and a host
  // bundle whose plugin tree fails to load (1V). The module names in the frames come
  // from those reports; the install paths are placeholders, and neither report carries
  // a `dsh-mobile` frame, so they are `host` under every rule.
  const hostStack = [
    "Error: Cannot find module '../internal/identifiers'",
    '    at resolve (/home/alice/.dsh/profiles/desktop/node_modules/semver/semver.js:12:9)',
    '    at boot (/home/alice/.dsh/profiles/desktop/node_modules/@deepseek-ai/dsh/lib/index.js:3:1)',
  ].join('\n')
  const pluginStack = [
    'Error: boom',
    '    at send (/home/alice/.dsh/profiles/desktop/node_modules/dsh-mobile/lib/index.mjs:28219:5)',
    '    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
  ].join('\n')

  it('marks a stack with no frame of this package as host', () => {
    expect(classifyOrigin('uncaught', hostStack)).toBe('host')
    expect(classifyOrigin('unhandled-rejection', hostStack)).toBe('host')
  })

  it('marks a stack that names this package as plugin', () => {
    expect(classifyOrigin('uncaught', pluginStack)).toBe('plugin')
    expect(classifyOrigin('unhandled-rejection', pluginStack)).toBe('plugin')
  })

  it('does not mistake a host package for this one', () => {
    expect(classifyOrigin('uncaught', 'Error: x\n    at boot (/opt/dsh/node_modules/@deepseek-ai/dsh/lib/index.js:2:2)'))
      .toBe('host')
  })

  it('attributes a mixed stack by its innermost frame, not by any frame of ours', () => {
    // The decision this locks: `origin` names the module the failure happened in, read
    // off the frame V8 printed first, not "some frame of this package is in the stack".
    // Which mixed stack that distinction matters for is a claim about shape, not about an
    // event we have seen: the host drives the plugin, so the ordinary mixed stack is the
    // host calling a plugin callback and failing inside host code — our frame is then
    // only a caller. The loose rule would read that as ours, so it is rejected. (The
    // host faults the project actually received — DSH-MOBILE-PLUGIN-1V and -5 — carry
    // no dsh-mobile frame at all, so every rule puts them in `host`; that is why the
    // reason here is the architecture and the readable frame, not those events.)
    // The second stack below is where the strict rule used to overreach: a failure that
    // starts inside a dependency of ours. Whether that is `host` depends on where the
    // dependency was installed, not on whose source it is. `ws` below `dsh-mobile/` ships
    // with this package and is upgraded in this repository, so its defect is one this
    // repository can repair; tagging it `host` would put it behind the alert filter that
    // hides host faults, which is how a repairable failure stops being reported. A
    // dependency the host installed stays `host`, because nothing here can fix it.
    const hostFailureThroughOurCallback = [
      'Error: plugin tree failed to load',
      '    at resolve (/opt/dsh/node_modules/semver/semver.js:12:9)',
      '    at ourCallback (/opt/dsh/node_modules/dsh-mobile/lib/index.mjs:28219:5)',
    ].join('\n')
    expect(classifyOrigin('uncaught', hostFailureThroughOurCallback)).toBe('host')

    const ourFailureInsideADependency = [
      'Error: boom',
      '    at parse (/opt/dsh/node_modules/dsh-mobile/node_modules/ws/index.js:7:2)',
      '    at connect (/opt/dsh/node_modules/dsh-mobile/lib/index.mjs:28219:5)',
    ].join('\n')
    expect(classifyOrigin('uncaught', ourFailureInsideADependency)).toBe('plugin')

    // The mirror image: our code is where it broke, the host is only the caller.
    const ourFailureCalledByTheHost = [
      'Error: boom',
      '    at patch (/opt/dsh/node_modules/dsh-mobile/lib/index.mjs:28219:5)',
      '    at apply (/opt/dsh/node_modules/@deepseek-ai/dsh/lib/index.js:3:1)',
    ].join('\n')
    expect(classifyOrigin('uncaught', ourFailureCalledByTheHost)).toBe('plugin')
  })

  it('steps over a frame that names no module position', () => {
    // V8 prints `at async frp.zip` for a symbol it could not place in a module, and
    // `<anonymous>`, `native` or `index 0` for code with no file. None of those carries a
    // position, so none is evidence of a side: stopping at one would tag a stack `host` on
    // no evidence, and the alert's `-origin:host` query would then drop it. This stack is
    // built to put such a frame innermost; no production event is known to do that.
    const fakeFrameOverOurRealFailure = [
      'Error: frpc install failed',
      '    at async frp.zip',
      '    at new Promise (<anonymous>)',
      '    at async installFunnel (/opt/dsh/node_modules/dsh-mobile/lib/index.mjs:11982:7)',
    ].join('\n')
    expect(classifyOrigin('uncaught', fakeFrameOverOurRealFailure)).toBe('plugin')

    // The shipped `frpc` install failure (`DSH-MOBILE-PLUGIN-2X`) is the other way round:
    // the frame V8 could not place is its **outermost** one, so its innermost module frame
    // decided the tag before this rule existed as well. Pinned so the event shape that was
    // actually observed cannot silently start reading as something else.
    const shippedOutermostFakeFrame = [
      'Error: frpc component install failed: Error: frp_archive_blocked',
      '    at FrpComponentManager.defaultExtractArtifact$2 [as extractArtifact] (/opt/dsh/node_modules/dsh-mobile/lib/index.mjs:11982:9)',
      '    at async frp.zip',
    ].join('\n')
    expect(classifyOrigin('logger', shippedOutermostFakeFrame)).toBe('plugin')

    // The direction that costs something: with a host frame below the unplaceable one, the
    // host frame decides and the tag stays `host`.
    const fakeFrameOverAHostFailure = [
      'Error: boom',
      '    at async frp.zip',
      '    at resolve (/opt/dsh/node_modules/semver/semver.js:12:9)',
    ].join('\n')
    expect(classifyOrigin('uncaught', fakeFrameOverAHostFailure)).toBe('host')

    // And the same skip loses the frame a native addon or a host anonymous callback fails
    // in, handing the decision to its caller: this reads `plugin` because this package
    // called it. That over-attribution is the accepted cost of the skip, recorded so it
    // stays a known trade rather than a surprise.
    const nativeFailureCalledFromPlugin = [
      'Error: boom',
      '    at native',
      '    at connect (/opt/dsh/node_modules/dsh-mobile/lib/index.mjs:28219:5)',
    ].join('\n')
    expect(classifyOrigin('uncaught', nativeFailureCalledFromPlugin)).toBe('plugin')

    // With nothing but such frames there is no module to attribute, and the tag is
    // withdrawn instead of guessed as `host`: `unknown` is not excluded by the alert's
    // `-origin:host` query, so the event stays visible.
    const fakeFramesOnly = [
      'Error: boom',
      '    at async frp.zip',
      '    at Array.forEach (<anonymous>)',
      '    at <anonymous>',
      '    at native',
      '    at async Promise.all (index 0)',
    ].join('\n')
    expect(classifyOrigin('uncaught', fakeFramesOnly)).toBe('unknown')
    expect(classifyOrigin('logger', fakeFramesOnly)).toBe('unknown')
    expect(classifyOrigin('uncaught', 'Error: boom\n    at <anonymous>')).toBe('unknown')
    // Attribution steps over them; the report still carries them, because the frame list
    // is the call path and dropping a frame would hide where the stack came from.
    expect(parseStack(fakeFramesOnly)).toHaveLength(5)
  })

  it('attributes a dependency by where it is installed, not by whose source it is', () => {
    // A dependency installed inside this package's directory travels with the package and
    // its version is pinned in this repository, so a failure that starts in it is one we
    // can repair: `plugin`, and the alert filter keeps it. The display rule still refuses
    // to name `node_modules/ws/index.js` as a path of this package (there is no artifact
    // for it); only the attribution reads the directory.
    const bundledDependencyOnly = [
      'Error: boom',
      '    at parse (/opt/dsh/node_modules/dsh-mobile/node_modules/ws/index.js:7:2)',
    ].join('\n')
    expect(classifyOrigin('uncaught', bundledDependencyOnly)).toBe('plugin')
    expect(classifyOrigin('uncaught', [
      'Error: boom',
      '    at parse (/opt/dsh/node_modules/dsh-mobile/node_modules/ws/index.js:7:2)',
      '    at connect (/opt/dsh/node_modules/dsh-mobile/lib/index.mjs:28219:5)',
    ].join('\n'))).toBe('plugin')
    // The displayed frame is unchanged by that: no artifact exists for the dependency, so
    // it is not named as a path below the package root and keeps the directory
    // `redactLocalPaths` leaves it with.
    expect(parseStack(bundledDependencyOnly)[0]?.filename)
      .toBe('/opt/dsh/node_modules/dsh-mobile/node_modules/ws/index.js')

    // The same shape installed by the host is outside the package, so nothing here can
    // repair it and it stays `host`.
    const hostDependency = [
      'Error: Cannot find module "../internal/identifiers"',
      '    at resolve (/opt/dsh/node_modules/semver/semver.js:12:9)',
      '    at boot (/opt/dsh/node_modules/@deepseek-ai/dsh/lib/index.js:3:1)',
    ].join('\n')
    expect(classifyOrigin('uncaught', hostDependency)).toBe('host')

    // A location that carries the package marker and then walks out of the package with
    // `..` is not this package's code, so it stays out of `plugin` — the encoded form is
    // decoded first, so `%2F%2E%2E` cannot sneak past the escape check either.
    expect(classifyOrigin('uncaught', 'Error: x\n    at f (/opt/dsh/node_modules/dsh-mobile/../../../home/alice/x.js:1:1)'))
      .toBe('host')
    expect(classifyOrigin(
      'uncaught',
      'Error: x\n    at f (file:///home/alice/dsh/node_modules/dsh-mobile/%2E%2E/%2E%2E/home/alice/x.js:1:1)',
    )).toBe('host')
  })

  it('skips a node: frame when looking for the innermost real module', () => {
    // Node is the mechanism on both sides, not a side. A frame in `node:` is what an
    // API raises from the caller's code, so it must not decide the attribution, and a
    // stack that carries only node: frames has no attributable frame at all.
    const raisedByNodeFromOurCode = [
      'TypeError: The "path" argument must be of type string',
      '    at validateString (node:internal/validators:152:11)',
      '    at join (node:path:1:1)',
      '    at send (/opt/dsh/node_modules/dsh-mobile/lib/index.mjs:28219:5)',
    ].join('\n')
    expect(classifyOrigin('uncaught', raisedByNodeFromOurCode)).toBe('plugin')

    const raisedByNodeFromTheHost = [
      'TypeError: bad argument',
      '    at validateString (node:internal/validators:152:11)',
      '    at boot (/opt/dsh/node_modules/@deepseek-ai/dsh/lib/index.js:3:1)',
    ].join('\n')
    expect(classifyOrigin('uncaught', raisedByNodeFromTheHost)).toBe('host')

    // Nothing but internals: no frame names a module, so there is nothing to attribute.
    const internalsOnly = [
      'Error: boom',
      '    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
      '    at runNextTicks (node:internal/process/task_queues:64:3)',
    ].join('\n')
    expect(classifyOrigin('uncaught', internalsOnly)).toBe('unknown')
    expect(classifyOrigin('unhandled-rejection', internalsOnly)).toBe('unknown')
    // A node: frame is still not application code in the report itself.
    const frames = parseStack(internalsOnly)
    expect(frames.every(frame => frame.in_app === false)).toBe(true)
    expect(frames.map(frame => frame.filename)).toEqual([
      'node:internal/process/task_queues',
      'node:internal/process/task_queues',
    ])
  })

  it('does not guess a side from node: internals alone, even through the logger', () => {
    // `DSH-MOBILE-PLUGIN-7`, the project's most frequent issue, is a `logger` record
    // whose whole stack is `node:net`: "another process owns the port", i.e. the user's
    // environment. Reading it as `plugin` because the logger produced it kept it in this
    // plugin's metrics. A node: stack is evidence that the call ran inside Node, which is
    // the mechanism on both sides — so it is `unknown` for both sources, and the logger
    // fallback applies only to a record with no frames at all.
    const portInUse = [
      'Error: listen EADDRINUSE: address already in use 0.0.0.0:3080',
      '    at Server.setupListenHandle [as _listen2] (node:net:1870:16)',
      '    at emitListeningNT (node:net:1932:21)',
    ].join('\n')
    expect(classifyOrigin('logger', portInUse)).toBe('unknown')
    expect(classifyOrigin('uncaught', portInUse)).toBe('unknown')
    const error = new Error('listen EADDRINUSE: address already in use 0.0.0.0:3080')
    error.stack = portInUse
    expect(eventTags(buildEvent(error, { source: 'logger' })))
      .toEqual({ source: 'logger', origin: 'unknown' })
    // The record still carries `handled: true`: it was caught. Only its attribution is
    // withdrawn.
    expect((buildEvent(error, { source: 'logger' }).exception as { values: { mechanism: unknown }[] }).values[0]?.mechanism)
      .toEqual({ type: 'generic', handled: true })
  })

  it('attributes a logger record by its stack when the stack is not ours', () => {
    // `source: 'logger'` says who reported, not where the defect is. The plugin logs a
    // host failure it caught — that is what `logger.error('… failed: %s', error.stack)`
    // does with a host error — and the record must still be tagged `host`, or the
    // host's faults keep being counted here through the logger path.
    expect(classifyOrigin('logger', hostStack)).toBe('host')
    const hostError = new Error('caught host failure')
    hostError.stack = hostStack
    expect(eventTags(buildEvent(hostError, { source: 'logger' })))
      .toEqual({ source: 'logger', origin: 'host' })
    // The same logger reporting its own code is still `plugin`.
    const ownError = new Error('caught own failure')
    ownError.stack = pluginStack
    expect(eventTags(buildEvent(ownError, { source: 'logger' })))
      .toEqual({ source: 'logger', origin: 'plugin' })
  })

  it('keeps the name of a file URL through its query, its escapes and its case', () => {
    // A file URL is how an ESM module on disk is named, so all of these are the same
    // artifact and must produce the same `filename`. The query is not a path; the
    // `%20` and the upper-case scheme are what a real stack prints on Windows and on a
    // path with a space in it. The last one combines the upper-case scheme with a
    // query on purpose: cutting the query is what keeps the token out of the name, and
    // the scheme match has to be case-insensitive for that cut to happen at all.
    for (const location of [
      'file:///home/alice/.dsh/profiles/desktop/node_modules/dsh-mobile/lib/index.mjs?token=abc',
      'file:///home/Alice%20Smith/.dsh/profiles/desktop/node_modules/dsh-mobile/lib/index.mjs',
      'FILE:///home/alice/.dsh/profiles/desktop/node_modules/dsh-mobile/lib/index.mjs',
      'FILE:///home/alice/.dsh/profiles/desktop/node_modules/dsh-mobile/lib/index.mjs?token=abc',
    ]) {
      const frames = parseStack(`    at install (${location}:28219:5)`)
      expect(frames[0]?.filename, location).toBe('lib/index.mjs')
    }
    // The escapes and the query survive only as far as the name; nothing above the
    // package root, and no token, reaches the report.
    const scrubbed = parseStack('    at install (file:///home/alice/.dsh/node_modules/dsh-mobile/lib/cli.js?token=abc:1:1)')[0]?.filename ?? ''
    expect(scrubbed).toBe('lib/cli.js')
    expect(scrubbed).not.toContain('token')
    expect(scrubbed).not.toContain('alice')
  })

  it('carries origin on the event next to the source', () => {
    const pluginError = new Error('boom')
    pluginError.stack = pluginStack
    expect(eventTags(buildEvent(pluginError, { source: 'uncaught' })))
      .toEqual({ source: 'uncaught', origin: 'plugin' })

    const hostError = new Error('boom')
    hostError.stack = hostStack
    expect(eventTags(buildEvent(hostError, { source: 'unhandled-rejection' })))
      .toEqual({ source: 'unhandled-rejection', origin: 'host' })
  })

  it('treats a logger record as this package even without a stack', () => {
    // Only the `dsh-mobile` logger reaches the exporter, so a record it produced is
    // this plugin's own report even when the error carried no stack.
    expect(classifyOrigin('logger', undefined)).toBe('plugin')
    expect(eventTags(buildEvent('boom', { source: 'logger' })))
      .toEqual({ source: 'logger', origin: 'plugin' })
  })

  it('does not guess host when there is no stack to read', () => {
    expect(classifyOrigin('uncaught', undefined)).toBe('unknown')
    expect(classifyOrigin('unhandled-rejection', 'boom')).toBe('unknown')
    expect(eventTags(buildEvent('boom', { source: 'uncaught' })))
      .toEqual({ source: 'uncaught', origin: 'unknown' })
  })

  it('writes the tag into the envelope', () => {
    const endpoint = parseDsn('https://publickey@example.invalid/42')!
    const error = new Error('boom')
    error.stack = hostStack
    const body = buildEnvelope(endpoint, buildEvent(error, { source: 'uncaught' }))
    expect(body).toContain('"origin":"host"')
  })

  it('posts the tag for a failure reported through the process path', async () => {
    // End to end: the entry point hands its `source` to the builder, and the tag is
    // in the body that is actually posted.
    const bodies = await withFreshReporter(async (reporter) => {
      const error = new Error('posted host failure')
      error.stack = hostStack
      reporter.capturePluginError(error, { source: 'uncaught' })
    })
    const event = JSON.parse((bodies[0] ?? '').trimEnd().split('\n')[2] ?? '{}')
    expect(event.tags).toEqual({ source: 'uncaught', origin: 'host' })
    // Host frames are still reduced to bare file names; no directory of the
    // install is quoted in what leaves the machine.
    expect(bodies[0] ?? '').not.toContain('alice')
    expect(bodies[0] ?? '').not.toContain('/home/')
    expect(bodies[0] ?? '').toContain('"filename":"index.js"')
  })

  it('posts a second report when the same message has a different origin', async () => {
    // The duplicate window keys on the failure's identity, and `origin` is part of it.
    // The same text can genuinely be both a host fault and a plugin fault — a host
    // error this plugin caught and logged, and one of its own with the same message —
    // and folding them into one key would drop the second side's report for a minute,
    // leaving that origin uncounted.
    const bodies = await withFreshReporter(async (reporter) => {
      const hostError = new Error('the same message')
      hostError.stack = hostStack
      reporter.capturePluginError(hostError, { source: 'logger' })
      const pluginError = new Error('the same message')
      pluginError.stack = pluginStack
      reporter.capturePluginError(pluginError, { source: 'logger' })
      // Same origin, same text: still one report, which is what the window is for.
      const hostAgain = new Error('the same message')
      hostAgain.stack = hostStack
      reporter.capturePluginError(hostAgain, { source: 'logger' })
    })
    expect(bodies).toHaveLength(2)
    const origins = bodies.map((body) => {
      const event = JSON.parse(body.trimEnd().split('\n')[2] ?? '{}')
      return String(event.tags?.origin)
    })
    expect(origins.sort()).toEqual(['host', 'plugin'])
  })

  it('attributes a failure to this package only when a frame of ours is in the app set', () => {
    // After the node:-only rule, a `plugin` origin requires an innermost frame that names
    // this package and is not a Node internal, so it is always an `in_app` frame: the
    // tag and the frame Sentry shows as the culprit cannot contradict each other.
    const pluginError = new Error('boom')
    pluginError.stack = pluginStack
    const pluginEvent = buildEvent(pluginError, { source: 'uncaught' })
    expect(eventTags(pluginEvent).origin).toBe('plugin')
    expect(eventFrames(pluginEvent).some(frame => frame.in_app === true)).toBe(true)

    // A stack of only Node internals withdraws the attribution instead of naming a
    // side, and its frames are all outside the app set — the same reading, twice.
    const internalsOnly = [
      'Error: listen EADDRINUSE: address already in use 0.0.0.0:3080',
      '    at Server.setupListenHandle [as _listen2] (node:net:1870:16)',
    ].join('\n')
    const internalsError = new Error('listen EADDRINUSE')
    internalsError.stack = internalsOnly
    const internalsEvent = buildEvent(internalsError, { source: 'logger' })
    expect(eventTags(internalsEvent).origin).toBe('unknown')
    expect(eventFrames(internalsEvent).every(frame => frame.in_app === false)).toBe(true)
  })
})

/**
 * failureText 的 cause 行与调用栈之间的边界。
 *
 * 生产路径是 failureText 先把 cause 顶成首行、调用栈原样跟在后面，logger 再加上
 * `… failed: %s` 前缀，exporter 展开后整段文本走 describeError 的文本分支：首个
 * `at ` 行之前的内容进 value，之后的内容进 frames。下面用 buildEvent 走同一条
 * 文本路径断言，因此这里锁的是两端拼在一起的形状，而不是某个中间量的巧合。
 */
describe('failureText cause 行', () => {
  const pluginFrame = '    at send (/opt/dsh/node_modules/dsh-mobile/lib/index.mjs:28219:5)'
  const hostFrame = '    at boot (/opt/dsh/node_modules/@deepseek-ai/dsh/lib/index.js:3:1)'

  function loggedText(cause: unknown, frames: string): { outer: Error, text: string } {
    const outer = new Error('outer failure')
    outer.stack = ['Error: outer failure', frames].join('\n')
    if (cause !== undefined) outer.cause = cause
    return { outer, text: `frpc component install failed: ${failureText(outer)}` }
  }

  function eventValue(event: Record<string, unknown>): string {
    const exception = event.exception as { values?: { value?: unknown }[] } | undefined
    return String(exception?.values?.[0]?.value ?? '')
  }

  it('把 cause 收成首行，调用栈保持完整', () => {
    // 正常 cause：首行是 cause，栈一帧不少，归因仍读最内层那一帧。
    const { text } = loggedText(new Error('read ECONNRESET'), `${pluginFrame}\n${hostFrame}`)
    expect(text.split('\n')[0]).toBe('frpc component install failed: cause: read ECONNRESET')
    const event = buildEvent(text, { source: 'logger' })
    expect(eventValue(event)).toContain('cause: read ECONNRESET')
    expect(eventValue(event)).not.toMatch(/(^|\n)\s*at\s/u)
    const frames = eventFrames(event)
    expect(frames).toHaveLength(2)
    expect(frames[frames.length - 1]?.filename).toBe('lib/index.mjs')
    expect(frames[frames.length - 1]).toMatchObject({ lineno: 28219 })
    expect(eventTags(event)).toEqual({ source: 'logger', origin: 'plugin' })
  })

  it('cause 里的换行与伪造 at 行翻转不了归因', () => {
    // 对抗形状：cause 自带换行和一个伪造的 `at ` 行。消毒把它压成空格，首个真正的
    // at 行仍是插件自己的帧，所以伪造行只能留在 value 里当普通文字，进不了 frames。
    const { text } = loggedText(
      new Error('first line\n    at fake (evil.js:1:1)\r\ntail'),
      pluginFrame,
    )
    expect(text.split('\n')).toHaveLength(3)
    expect(text.split('\n')[0]).toContain('cause: first line')
    expect(text.split('\n')[0]).toContain('at fake (evil.js:1:1) tail')
    const event = buildEvent(text, { source: 'logger' })
    expect(eventValue(event)).toContain('evil.js')
    expect(eventFrames(event).some(frame => frame.filename === 'evil.js')).toBe(false)
    expect(eventFrames(event)).toHaveLength(1)
    expect(eventFrames(event)[0]).toMatchObject({ filename: 'lib/index.mjs', lineno: 28219 })
    expect(eventTags(event).origin).toBe('plugin')
  })

  it('超长 cause 截断到 300 字符并带省略号', () => {
    // value 参与去重，超长 cause 不截断会把同一故障拆成无数个 key。
    const { text } = loggedText(new Error('x'.repeat(400)), pluginFrame)
    const causeLine = (text.split('\n')[0] ?? '').replace('frpc component install failed: cause: ', '')
    expect(causeLine).toHaveLength(300)
    expect(causeLine.endsWith('…')).toBe(true)
    const event = buildEvent(text, { source: 'logger' })
    expect(eventFrames(event)).toHaveLength(1)
    expect(eventTags(event).origin).toBe('plugin')
  })

  it('空 cause 不加行', () => {
    // cause 全是空白时消毒完什么都不剩，这时不该留一行 `cause: ` 在首行污染标题。
    const { outer, text } = loggedText(new Error('\n  \r\n '), pluginFrame)
    expect(text).toBe(`frpc component install failed: ${outer.stack}`)
    expect(text).not.toContain('cause:')
  })

  it('非 Error cause 按现状丢弃', () => {
    // 现状只认 Error 实例的 cause：字符串或普通对象即使长得像 cause 也不展开，
    // 其内容不会进首行。这里断言的就是这个丢弃，而不是展开后的样子。
    for (const cause of ['a plain string', { message: 'looks like a cause' }]) {
      const { outer, text } = loggedText(cause, pluginFrame)
      expect(text, JSON.stringify(cause)).toBe(`frpc component install failed: ${outer.stack}`)
    }
  })

  it('keeps both promotion and restore failures before the unchanged aggregate stack', () => {
    const promotion = new Error('rename EPERM promotion')
    const restore = new Error('rename EBUSY restore')
    const outer = new AggregateError([promotion, restore], 'iroh_component_restore_failed', { cause: promotion })
    outer.stack = `AggregateError: iroh_component_restore_failed\n${pluginFrame}\n${hostFrame}`
    const text = failureText(outer)
    expect(text).toBe(`cause: rename EPERM promotion\nerror 1: rename EPERM promotion\nerror 2: rename EBUSY restore\n${outer.stack}`)
    const event = buildEvent(`iroh component install failed: ${text}`, { source: 'logger' })
    expect(eventValue(event)).toContain('rename EPERM promotion')
    expect(eventValue(event)).toContain('rename EBUSY restore')
    expect(eventFrames(event)).toHaveLength(2)
    expect(eventTags(event).origin).toBe('plugin')
  })

  it('bounds aggregate entries and message lengths without following cycles', () => {
    const nested = new AggregateError([], 'nested failure')
    const outer = new AggregateError([
      new Error('x'.repeat(400)),
      nested,
      new Error('third failure'),
      new Error('fourth failure'),
      new Error('fifth failure'),
      new Error('sixth failure'),
    ], 'outer failure')
    nested.errors.push(outer)
    nested.cause = outer
    outer.cause = outer
    outer.stack = `AggregateError: outer failure\n${pluginFrame}`
    const text = failureText(outer)
    const lines = text.split('\n')
    expect(lines[0]).toBe('cause: outer failure')
    expect(lines[1]?.slice('error 1: '.length)).toHaveLength(300)
    expect(lines[1]?.endsWith('…')).toBe(true)
    expect(lines[2]).toBe('error 2: nested failure')
    expect(lines[5]).toBe('error 5: fifth failure')
    expect(text).not.toContain('sixth failure')
    expect(text.endsWith(outer.stack)).toBe(true)
    expect(lines).toHaveLength(8)
  })

  it('flattens aggregate messages and retains downstream privacy redaction', () => {
    const outer = new AggregateError([
      new Error('promotion C:\\Users\\fixture-private-user\\private-dir\\sidecar.exe\n    at fake (evil.js:1:1)'),
      new Error('restore https://fixture.invalid/sidecar?token=fixture-private-token#fixture-private-fragment\r\ntail'),
    ], 'iroh_component_restore_failed')
    outer.stack = `AggregateError: iroh_component_restore_failed\n${pluginFrame}`
    const text = failureText(outer)
    expect(text.split('\n')).toHaveLength(4)
    const event = buildEvent(`iroh component install failed: ${text}`, { source: 'logger' })
    const serialized = JSON.stringify(event)
    for (const privateValue of ['fixture-private-user', 'private-dir', 'fixture-private-token', 'fixture-private-fragment']) {
      expect(serialized).not.toContain(privateValue)
    }
    expect(eventValue(event)).toContain('sidecar.exe')
    expect(eventValue(event)).toContain('restore')
    expect(eventFrames(event)).toHaveLength(1)
    expect(eventFrames(event)[0]).toMatchObject({ filename: 'lib/index.mjs', lineno: 28219 })
    expect(eventTags(event).origin).toBe('plugin')
  })

  it('ignores empty and non-Error aggregate entries without serializing objects', () => {
    const entry = { toString: () => { throw new Error('must not serialize') } }
    const outer = new AggregateError([new Error('\n \r\n'), 'plain string', entry], 'outer failure')
    outer.stack = `AggregateError: outer failure\n${pluginFrame}`
    expect(failureText(outer)).toBe(outer.stack)
  })

  it('无栈文本即使带 cause 行也不上报（现状）', () => {
    // 现状是 STACK_MARKER 要求文本里带栈：没有栈的失败连同它的 cause 行一起被
    // 丢掉，而不是只报 value。若将来修掉这一条，就把下面的断言改成上报并更新
    // 这段注释，不要悄悄改。
    const outer = new Error('plain failure')
    outer.stack = 'Error: plain failure'
    outer.cause = new Error('read ECONNRESET')
    const text = `frpc component install failed: ${failureText(outer)}`
    expect(text).toBe('frpc component install failed: cause: read ECONNRESET\nError: plain failure')
    expect(reportableFailures({ type: 'error', args: [text] })).toEqual([])
  })
})
