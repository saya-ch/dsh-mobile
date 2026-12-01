import { createServer } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  buildEnvelope,
  parseDsn,
  parseStack,
  redactLocalPaths,
  redactUrl,
  redactUrlsInText,
  reportableErrors,
  scrubIdentity,
  scrubRequest,
  scrubStackPaths,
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

describe('Sentry identity scrubbing', () => {
  it('removes the user, the machine name and the device block', () => {
    const event = {
      user: { id: 'u1', email: 'a@example.com', username: 'alice' },
      server_name: 'DESKTOP-ALICE',
      extra: { note: 'private' },
      contexts: { device: { name: 'ALICE-LAPTOP', model: 'X1' }, runtime: { name: 'node' } },
    }
    scrubIdentity(event)
    expect(event).not.toHaveProperty('user')
    expect(event).not.toHaveProperty('server_name')
    expect(event).not.toHaveProperty('extra')
    expect(event.contexts.device).toEqual({ model: 'X1' })
    // An unrelated context must survive: it describes the runtime, not a person.
    expect(event.contexts.runtime).toEqual({ name: 'node' })
  })

  it('tolerates an event without contexts', () => {
    const event: Parameters<typeof scrubIdentity>[0] = {}
    expect(() => scrubIdentity(event)).not.toThrow()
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

  it('scrubs an exception message and its frames', () => {
    const exception = {
      value: 'failed at C:\\Users\\alice\\src\\thing.ts',
      stacktrace: {
        frames: [
          { filename: 'C:\\Users\\alice\\src\\thing.ts' },
          { filename: '/home/alice/src/other.ts' },
          { filename: 'node:internal/process/task_queues' },
        ],
      },
    }
    scrubStackPaths(exception)
    expect(exception.value).toBe('failed at thing.ts')
    const frames = exception.stacktrace?.frames ?? []
    expect(frames[0]?.filename).toBe('thing.ts')
    expect(frames[1]?.filename).toBe('other.ts')
    // A module specifier is not a path and must survive.
    expect(frames[2]?.filename).toBe('node:internal/process/task_queues')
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
      await flushSentry()
    } finally {
      if (savedVitest === undefined) delete process.env.VITEST
      else process.env.VITEST = savedVitest
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = savedNodeEnv
      if (savedDsn === undefined) delete process.env.DSH_MOBILE_SENTRY_DSN
      else process.env.DSH_MOBILE_SENTRY_DSN = savedDsn
    }

    expect(received).toHaveLength(1)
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
  })
})
