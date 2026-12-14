import { describe, expect, it, vi } from 'vitest'
import { createMobileApnsBrowserApi } from '../src/mobile-push/browser-api.js'

const path = '/mobile-access/push/apns/'
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const preferences = { question: true, plan: false, approval: true, response: false, goal: true, failure: false }
const registration = { generation: 6, preferences, enabled: true, health: 'ready', tokenDigest: 'a'.repeat(64), environment: 'production' }
const config = { available: true, configured: true, ownerGeneration: 4, registration }
const tokenInput = { installationId: id, deviceToken: 'ab'.repeat(32), bundleId: 'com.example.preview', environment: 'production' } as const

describe('phone APNs browser adapter', () => {
  it('uses the exact phone paths, write bodies and registration response envelopes', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(config))
      .mockResolvedValueOnce(Response.json({ ownerGeneration: 4, registration }))
      .mockResolvedValueOnce(Response.json({ registration }))
      .mockResolvedValueOnce(Response.json(registration))
      .mockResolvedValueOnce(Response.json({ disabled: true }))
      .mockResolvedValueOnce(Response.json({ disabled: true }))
      .mockResolvedValueOnce(Response.json({ accepted: true }))
    const api = createMobileApnsBrowserApi(request)

    expect(await api.getConfig(id)).toEqual(config)
    expect(await api.enroll({ ...tokenInput, preferences, locale: 'zh-CN' })).toEqual({ ownerGeneration: 4, registration })
    expect(await api.refreshToken(tokenInput)).toEqual({ registration })
    expect(await api.updatePreferences({ installationId: id, preferences, guard: { ownerGeneration: 4, registrationGeneration: 6 } })).toEqual(registration)
    expect(await api.disable({ installationId: id, ifGeneration: 6 })).toEqual({ disabled: true })
    expect(await api.disable({ installationId: id, ifGeneration: 6, ifOwnerGeneration: 0 })).toEqual({ disabled: true })
    expect(await api.sendTest({ installationId: id })).toEqual({ accepted: true })
    expect(request.mock.calls.map(([route, init]) => [route, init?.method, init?.body && JSON.parse(String(init.body))])).toEqual([
      [path + 'config?installationId=' + id, 'GET', undefined],
      [path + 'enroll', 'POST', { ...tokenInput, locale: 'zh-CN', preferences }],
      [path + 'token', 'POST', tokenInput],
      [path + 'preferences', 'POST', { installationId: id, preferences, guard: { ownerGeneration: 4, registrationGeneration: 6 } }],
      [path + 'disable', 'POST', { installationId: id, ifGeneration: 6 }],
      [path + 'disable', 'POST', { installationId: id, ifGeneration: 6, ifOwnerGeneration: 0 }],
      [path + 'test', 'POST', { installationId: id }],
    ])
  })

  it('retains only validated public fields even if the server returns raw extras', async () => {
    const registrationWithSecret = { ...registration, deviceToken: 'raw token', preferences: { ...preferences, raw: 'extra' } }
    const api = createMobileApnsBrowserApi(async () => Response.json({ ...config, registration: registrationWithSecret, unexpected: 'private' }))
    expect(await api.getConfig(id)).toEqual(config)
  })

  it('projects an exact preference guard without forwarding unknown caller fields', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(registration))
    const api = createMobileApnsBrowserApi(request)
    const contaminated = { installationId: id, preferences, guard: { ownerGeneration: 4, registrationGeneration: 6, other: 'unexpected' }, origin: 'https://wrong.test' }
    await api.updatePreferences(contaminated)
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({ installationId: id, preferences, guard: { ownerGeneration: 4, registrationGeneration: 6 } })
  })

  it.each([
    { ...config, available: 'true' }, { ...config, ownerGeneration: -1 }, { ...config, registration: null },
    { ...config, registration: { ...registration, environment: 'auto' } },
    { ...config, registration: { ...registration, preferences: { ...preferences, plan: 0 } } },
    { ...config, registration: { ...registration, tokenDigest: 'bad-value' } },
    { ...config, registration: { ...registration, error: 'credentials in a raw error' } },
  ])('fails safely rather than trusting malformed config (%#)', async body => {
    const api = createMobileApnsBrowserApi(async () => Response.json(body))
    await expect(api.getConfig(id)).rejects.toMatchObject({ message: 'Push request failed.', code: 'request_failed' })
  })

  it('rejects malformed success receipts instead of assuming delivery or disable', async () => {
    const api = createMobileApnsBrowserApi(async () => Response.json({ accepted: false, disabled: false }))
    await expect(api.sendTest({ installationId: id })).rejects.toMatchObject({ code: 'request_failed' })
    await expect(api.disable({ installationId: id })).rejects.toMatchObject({ code: 'request_failed' })
  })

  it.each([400, 404, 409])('classifies only stale token route failures (HTTP %s) without echoing upstream text', async status => {
    const api = createMobileApnsBrowserApi(async () => Response.json({ error: 'raw secret' }, { status }))
    await expect(api.refreshToken(tokenInput)).rejects.toMatchObject({ code: 'apns_token_stale', message: 'Push request failed.' })
    await expect(api.disable({ installationId: id })).rejects.toMatchObject({ code: 'request_failed', message: 'Push request failed.' })
  })

  it('distinguishes a rejected Repair from an ambiguous transport failure and never retries unguarded', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: 'push_conflict' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ error: 'bad_request' }, { status: 400 }))
      .mockRejectedValueOnce(Object.assign(new Error('transport'), { code: 'push_conflict' }))
    const api = createMobileApnsBrowserApi(request)
    const guarded = { installationId: id, ifGeneration: 6, ifOwnerGeneration: 0 }
    await expect(api.disable(guarded)).rejects.toMatchObject({ code: 'push_conflict' })
    await expect(api.disable(guarded)).rejects.toMatchObject({ code: 'request_failed' })
    await expect(api.disable(guarded)).rejects.toMatchObject({ code: 'request_failed' })
    expect(request).toHaveBeenCalledTimes(3)
    for (const [, init] of request.mock.calls) expect(JSON.parse(String(init?.body))).toEqual(guarded)
  })

  it('maps explicit enrollment mismatch and Test throttling to safe codes', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: 'apns_bundle_mismatch' }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ error: 'very secret' }, { status: 429 }))
    const api = createMobileApnsBrowserApi(request)
    await expect(api.enroll({ ...tokenInput, preferences, locale: 'en' })).rejects.toMatchObject({ code: 'apns_bundle_mismatch', message: 'Push request failed.' })
    await expect(api.sendTest({ installationId: id })).rejects.toMatchObject({ code: 'rate_limited', message: 'Push request failed.' })
  })
})
