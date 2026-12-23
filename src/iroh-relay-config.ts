import { lstat, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { writePrivateStateDurably } from './durable-state.js'
import { parseJsonText } from './json-file.js'
import { restrictPrivateFile } from './private-file.js'

export const OFFICIAL_IROH_RELAY_URL = 'https://relay.saya.work/'
export const MAX_IROH_RELAY_URLS = 8
export type IrohRelayMode = 'default' | 'official' | 'custom'

export interface IrohRelayConfig {
  readonly mode?: IrohRelayMode
  readonly urls?: readonly string[]
}

export interface IrohRelaySettings {
  readonly mode: IrohRelayMode
  readonly urls: readonly string[]
}

export interface IrohRelayConfiguration {
  readonly mode: IrohRelayMode
  readonly urls: readonly string[]
  readonly officialUrl: string
  readonly maxUrls: number
}

function invalid(): never {
  throw new Error('iroh_relay_invalid')
}

/** Validate one https relay origin; query, fragment, credentials and paths are refused. */
export function normalizeIrohRelayUrl(value: unknown): string {
  if (typeof value !== 'string' || value !== value.trim() || value.length === 0 || value.length > 512) invalid()
  let url: URL
  try { url = new URL(value) } catch { invalid() }
  if (url.protocol !== 'https:' || url.hostname.length === 0 || url.username !== '' || url.password !== ''
    || url.pathname !== '/' || url.search !== '' || url.hash !== '') invalid()
  return `${url.origin}/`
}

/** Resolve the configured mode into the concrete relay list sent to sidecars. */
export function parseIrohRelaySettings(raw: unknown): IrohRelaySettings {
  if (raw === undefined || raw === null) return Object.freeze({ mode: 'default', urls: Object.freeze([]) })
  if (typeof raw !== 'object' || Array.isArray(raw)) invalid()
  const record = raw as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.some(key => key !== 'mode' && key !== 'urls')) invalid()
  const mode = record.mode ?? 'default'
  if (mode !== 'default' && mode !== 'official' && mode !== 'custom') invalid()
  if (mode === 'default') {
    if (record.urls !== undefined && (!Array.isArray(record.urls) || record.urls.length > 0)) invalid()
    return Object.freeze({ mode, urls: Object.freeze([]) })
  }
  if (mode === 'official') {
    const valid = record.urls === undefined || (Array.isArray(record.urls) && record.urls.length === 1 && record.urls[0] === OFFICIAL_IROH_RELAY_URL)
    if (!valid) invalid()
    return Object.freeze({ mode, urls: Object.freeze([OFFICIAL_IROH_RELAY_URL]) })
  }
  if (!Array.isArray(record.urls) || record.urls.length === 0) invalid()
  const urls: string[] = []
  for (const item of record.urls) {
    const normalized = normalizeIrohRelayUrl(item)
    if (!urls.includes(normalized)) urls.push(normalized)
  }
  if (urls.length > MAX_IROH_RELAY_URLS) invalid()
  return Object.freeze({ mode, urls: Object.freeze(urls) })
}

export function irohRelayConfiguration(settings: IrohRelaySettings): IrohRelayConfiguration {
  const parsed = parseIrohRelaySettings(settings)
  return Object.freeze({
    mode: parsed.mode,
    urls: parsed.urls,
    officialUrl: OFFICIAL_IROH_RELAY_URL,
    maxUrls: MAX_IROH_RELAY_URLS,
  })
}

/** Persistent relay choice; defaults come from plugin config when the file is absent. */
export class JsonIrohRelayStore {
  private current: IrohRelaySettings

  constructor(
    private readonly file: string,
    defaults: IrohRelayConfig | undefined,
    private readonly warn: (message: string, ...args: unknown[]) => void = () => {},
  ) {
    this.current = parseIrohRelaySettings(defaults)
  }

  get(): IrohRelaySettings {
    return this.current
  }

  async load(): Promise<IrohRelaySettings> {
    try {
      const raw = await readFile(this.file)
      const parsed = parseJsonText(raw.toString('utf8')) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)
        || (parsed as Record<string, unknown>).version !== 1
        || Object.keys(parsed as Record<string, unknown>).some(key => key !== 'version' && key !== 'mode' && key !== 'urls')) {
        throw new Error('invalid relay state')
      }
      const record = parsed as Record<string, unknown>
      this.current = parseIrohRelaySettings({ mode: record.mode, urls: record.urls })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.warn('iroh relay state could not be loaded; using configured default: %s', String(error))
      }
    }
    return this.current
  }

  async save(settings: IrohRelaySettings): Promise<IrohRelaySettings> {
    const parsed = parseIrohRelaySettings(settings)
    const directory = dirname(this.file)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      const current = await lstat(this.file)
      if (!current.isFile() || current.isSymbolicLink()) throw new Error('iroh relay state target must remain a regular file')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await writePrivateStateDurably(this.file, `${JSON.stringify({ version: 1, ...parsed })}\n`, restrictPrivateFile)
    this.current = parsed
    return parsed
  }
}
