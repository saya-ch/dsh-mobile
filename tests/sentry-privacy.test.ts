import { createServer } from 'node:http'
import { hostname } from 'node:os'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  buildEnvelope,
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
