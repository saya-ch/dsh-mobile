/** Local desktop controls for operator-managed APNs credentials. Browser-safe: no Node APIs. */

import type { MessageKey } from '../client-messages.js'
import { isLoopbackAdminHostname, localAdminRequestHeaders } from '../local-admin-host.js'
import {
  APNS_EDIT_REVISION_HEADER,
  APNS_EDIT_REVISION_PATTERN,
  type ApnsAdminEditStatus,
  type ApnsAdminEditUpdate,
  type ApnsAdminEnvironment,
  type ApnsAdminErrorCode,
} from './apns-contracts.js'

export const APNS_ADMIN_PATH = '/api/mobile-access/push/apns'

/** Every dictionary key consumed by the APNs admin control (labels, statuses, hints, and allowlisted errors). */
export const APNS_ADMIN_MESSAGE_KEYS = [
  'loadingStatus',
  'saving',
  'requestTimeout',
  'apnsTitle',
  'apnsBadgeConfigured',
  'apnsBadgeNotConfigured',
  'apnsBadgeLocalOnly',
  'apnsBadgeUnavailable',
  'apnsHelp',
  'apnsLocalOnlyNotice',
  'apnsStatusConfigured',
  'apnsStatusNotConfigured',
  'apnsStatusUnavailable',
  'apnsTeamIdLabel',
  'apnsKeyIdLabel',
  'apnsBundleIdLabel',
  'apnsEnvironmentLabel',
  'apnsEnvironmentAuto',
  'apnsEnvironmentHint',
  'apnsEnvironmentSandbox',
  'apnsEnvironmentProduction',
  'apnsPrivateKeyLabel',
  'apnsPrivateKeyPlaceholder',
  'apnsPrivateKeyKeepPlaceholder',
  'apnsPrivateKeyWriteOnlyHint',
  'apnsPrivateKeyStoredHint',
  'apnsSave',
  'apnsDelete',
  'apnsDeleting',
  'apnsRefresh',
  'apnsReload',
  'apnsSaved',
  'apnsDeleted',
  'apnsErrorConfigInvalid',
  'apnsErrorConfigConflict',
  'apnsErrorPrivateKeyRequired',
  'apnsErrorPrivateKeyInvalid',
  'apnsErrorUnavailable',
  'apnsErrorAuthRequired',
  'apnsErrorForbidden',
  'apnsLoadFailed',
  'apnsSaveFailed',
  'apnsDeleteFailed',
] as const satisfies readonly MessageKey[]

export type ApnsAdminSafeErrorCode =
  | ApnsAdminErrorCode
  | 'admin_authentication_required'
  | 'forbidden'
  | 'request_timeout'
  | 'apns_request_failed'

const ALLOWLISTED_SERVER_CODES = new Set<ApnsAdminSafeErrorCode>([
  'apns_config_invalid',
  'apns_config_conflict',
  'apns_private_key_required',
  'apns_private_key_invalid',
  'apns_admin_unavailable',
  'admin_authentication_required',
  'forbidden',
  'request_timeout',
])

const TEAM_OR_KEY_ID_PATTERN = /^[A-Za-z0-9]{10}$/u
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/u

/** Safe UI-layer error carrying only an allowlisted code, never raw transport, parse, or secret text. */
export class ApnsAdminUiError extends Error {
  constructor(readonly code: ApnsAdminSafeErrorCode) {
    super(code)
    this.name = 'ApnsAdminUiError'
  }
}

/**
 * Only exact loopback HTTP(S) origins and the recognized official DSH Desktop
 * document (`dsh-app://app`) may request or display APNs `.p8` administration.
 * Private-LAN and public Mobile Access screens stay open without requesting or
 * soliciting private keys.
 */
export function isApnsLocalAdminLocation(
  location: Pick<Location, 'hostname' | 'protocol'>,
): boolean {
  if (location.protocol === 'dsh-app:') return location.hostname === 'app'
  if (location.protocol === 'http:' || location.protocol === 'https:') {
    return isLoopbackAdminHostname(location.hostname)
  }
  return false
}

function isApnsEnvironment(value: unknown): value is ApnsAdminEnvironment {
  return value === 'auto' || value === 'sandbox' || value === 'production'
}

type VersionedApnsAdminStatus = ApnsAdminEditStatus & { readonly editRevision: string }

function sameApnsAdminStatus(a: ApnsAdminEditStatus | undefined, b: ApnsAdminEditStatus): boolean {
  if (a === undefined) return false
  return a.configured === b.configured
    && a.hasPrivateKey === b.hasPrivateKey
    && a.teamId === b.teamId
    && a.keyId === b.keyId
    && a.bundleId === b.bundleId
    && a.environment === b.environment
    && a.editRevision === b.editRevision
}

/** The panel requires an edit revision on every redacted success response, including unconfigured state. */
export function parseApnsAdminStatus(payload: unknown): VersionedApnsAdminStatus | undefined {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return undefined
  const record = payload as Record<string, unknown>
  if ('p8PrivateKey' in record || 'privateKey' in record) return undefined
  const { configured, hasPrivateKey, teamId, keyId, bundleId, environment, editRevision } = record
  if (typeof configured !== 'boolean' || typeof hasPrivateKey !== 'boolean') return undefined
  if (typeof editRevision !== 'string' || !APNS_EDIT_REVISION_PATTERN.test(editRevision)) return undefined
  if (!configured) {
    if (hasPrivateKey || teamId !== undefined || keyId !== undefined || bundleId !== undefined || environment !== undefined) {
      return undefined
    }
    return { configured: false, hasPrivateKey: false, editRevision }
  }
  if (!hasPrivateKey
    || typeof teamId !== 'string' || !TEAM_OR_KEY_ID_PATTERN.test(teamId)
    || typeof keyId !== 'string' || !TEAM_OR_KEY_ID_PATTERN.test(keyId)
    || typeof bundleId !== 'string' || bundleId.length === 0 || bundleId.length > 255 || !BUNDLE_ID_PATTERN.test(bundleId)
    || !isApnsEnvironment(environment)) {
    return undefined
  }
  return { configured: true, teamId, keyId, bundleId, environment, hasPrivateKey: true, editRevision }
}

function toSafeApnsError(error: unknown): ApnsAdminUiError {
  if (error instanceof ApnsAdminUiError) return error
  const taggedCode = error !== null && typeof error === 'object' ? (error as { readonly code?: unknown }).code : undefined
  if (typeof taggedCode === 'string' && ALLOWLISTED_SERVER_CODES.has(taggedCode as ApnsAdminSafeErrorCode)) {
    return new ApnsAdminUiError(taggedCode as ApnsAdminSafeErrorCode)
  }
  if (error instanceof Error && ALLOWLISTED_SERVER_CODES.has(error.message as ApnsAdminSafeErrorCode)) {
    return new ApnsAdminUiError(error.message as ApnsAdminSafeErrorCode)
  }
  return new ApnsAdminUiError('apns_request_failed')
}

function combineSignals(primary: AbortSignal | undefined, secondary: AbortSignal | null | undefined): AbortSignal | undefined {
  if (primary === undefined) return secondary ?? undefined
  if (secondary === undefined || secondary === null) return primary
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([primary, secondary])
  return secondary.aborted ? secondary : primary
}

export interface CreateApnsAdminRequestOptions {
  readonly requestJson: (path: string, init?: RequestInit) => Promise<unknown>
  readonly location: Pick<Location, 'hostname' | 'protocol'>
  readonly signal?: AbortSignal
}

/**
 * Wrap `requestJson` for `/api/mobile-access/push/apns` with strict local-only gating,
 * Desktop/Web authenticated source markers, `credentials:'same-origin'`, `cache:'no-store'`,
 * `redirect:'error'`, zero cross-origin fallback/retry, redacted DTO validation, and
 * allowlisted error normalization.
 */
export function createApnsAdminRequest(
  options: CreateApnsAdminRequestOptions,
): (path: string, init?: RequestInit) => Promise<VersionedApnsAdminStatus> {
  return async (path: string, init?: RequestInit): Promise<VersionedApnsAdminStatus> => {
    if (!isApnsLocalAdminLocation(options.location)) throw new ApnsAdminUiError('forbidden')
    if (path !== APNS_ADMIN_PATH) throw new ApnsAdminUiError('apns_request_failed')
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
      throw new ApnsAdminUiError('apns_request_failed')
    }
    const headers = localAdminRequestHeaders(
      { method, ...(init?.headers === undefined ? {} : { headers: init.headers }) },
      options.location,
    )
    const signal = combineSignals(options.signal, init?.signal)
    const requestInit: RequestInit = {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers,
      ...(method === 'POST' && init?.body !== undefined ? { body: init.body } : {}),
      ...(signal !== undefined ? { signal } : {}),
    }
    try {
      const payload = await options.requestJson(APNS_ADMIN_PATH, requestInit)
      const parsed = parseApnsAdminStatus(payload)
      if (parsed === undefined) throw new ApnsAdminUiError('apns_request_failed')
      return parsed
    } catch (error) {
      throw toSafeApnsError(error)
    }
  }
}

function errorKeyFor(error: unknown, action: 'load' | 'save' | 'delete'): MessageKey {
  const safe = toSafeApnsError(error)
  switch (safe.code) {
    case 'apns_config_invalid': return 'apnsErrorConfigInvalid'
    case 'apns_config_conflict': return 'apnsErrorConfigConflict'
    case 'apns_private_key_required': return 'apnsErrorPrivateKeyRequired'
    case 'apns_private_key_invalid': return 'apnsErrorPrivateKeyInvalid'
    case 'apns_admin_unavailable': return 'apnsErrorUnavailable'
    case 'admin_authentication_required': return 'apnsErrorAuthRequired'
    case 'forbidden': return 'apnsErrorForbidden'
    case 'request_timeout': return 'requestTimeout'
    case 'apns_request_failed':
      return action === 'load' ? 'apnsLoadFailed' : action === 'delete' ? 'apnsDeleteFailed' : 'apnsSaveFailed'
  }
}

export interface ApnsAdminControlOptions {
  readonly document: Document
  readonly signal: AbortSignal
  readonly location: Pick<Location, 'hostname' | 'protocol'>
  readonly request: (path: string, init?: RequestInit) => Promise<ApnsAdminEditStatus>
  readonly translate: (key: MessageKey) => string
  readonly defaultExpanded?: boolean
}

let apnsControlInstanceCounter = 0

/**
 * Imperative Mobile Access section for direct APNs credentials.
 * Independent of the selected LAN/Remote channel; never exposes secret inputs
 * or calls APNs endpoints on private-LAN/public screens.
 */
export function installApnsAdminControl(options: ApnsAdminControlOptions): {
  readonly section: HTMLElement
  readonly refresh: () => Promise<void>
  readonly dispose: () => void
} {
  const { document, signal, location, request, translate: t, defaultExpanded = false } = options
  const eligible = isApnsLocalAdminLocation(location)
  const instanceId = ++apnsControlInstanceCounter
  const idPrefix = instanceId === 1 ? 'dsh-mobile-apns' : `dsh-mobile-apns-${String(instanceId)}`

  const section = document.createElement('section')
  section.className = 'dsh-mobile-control__apns'
  section.dataset.apnsEligible = String(eligible)
  section.setAttribute('aria-label', t('apnsTitle'))

  const bodyId = `${idPrefix}-body`
  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = 'dsh-mobile-control__apns-toggle'
  toggle.setAttribute('aria-expanded', String(defaultExpanded))
  toggle.setAttribute('aria-controls', bodyId)

  const titleSpan = document.createElement('span')
  titleSpan.className = 'dsh-mobile-control__apns-title'
  titleSpan.textContent = t('apnsTitle')

  const badge = document.createElement('span')
  badge.className = 'dsh-mobile-control__apns-badge'

  const chevron = document.createElement('span')
  chevron.className = 'dsh-mobile-control__apns-chevron'
  chevron.setAttribute('aria-hidden', 'true')
  chevron.textContent = defaultExpanded ? '▴' : '▾'

  toggle.append(titleSpan, badge, chevron)

  const body = document.createElement('div')
  body.id = bodyId
  body.setAttribute('id', bodyId)
  body.className = 'dsh-mobile-control__apns-body'
  body.hidden = !defaultExpanded

  section.append(toggle, body)

  let expanded = defaultExpanded
  let disposed = false
  const live = (): boolean => !disposed && !signal.aborted

  const setExpanded = (next: boolean): void => {
    expanded = next
    body.hidden = !expanded
    toggle.setAttribute('aria-expanded', String(expanded))
    chevron.textContent = expanded ? '▴' : '▾'
  }
  toggle.addEventListener('click', () => {
    if (!live()) return
    setExpanded(!expanded)
  })

  if (!eligible) {
    badge.textContent = t('apnsBadgeLocalOnly')
    const note = document.createElement('p')
    note.className = 'dsh-mobile-control__apns-note'
    note.textContent = t('apnsLocalOnlyNotice')
    body.append(note)
    return {
      section,
      refresh: async () => {},
      dispose: () => {
        disposed = true
        section.remove()
      },
    }
  }

  const help = document.createElement('p')
  help.className = 'dsh-mobile-control__apns-help'
  help.textContent = t('apnsHelp')

  const statusLine = document.createElement('p')
  statusLine.className = 'dsh-mobile-control__apns-status'

  const fields = document.createElement('div')
  fields.className = 'dsh-mobile-control__apns-fields'

  const buildField = <T extends HTMLElement>(
    name: string,
    labelKey: MessageKey,
    control: T,
    fullWidth = false,
  ): { readonly wrapper: HTMLDivElement; readonly control: T } => {
    const fieldId = `${idPrefix}-${name}`
    const wrapper = document.createElement('div')
    wrapper.className = fullWidth ? 'dsh-mobile-control__apns-field is-full' : 'dsh-mobile-control__apns-field'
    const label = document.createElement('label')
    label.htmlFor = fieldId
    label.setAttribute('for', fieldId)
    label.textContent = t(labelKey)
    control.id = fieldId
    control.setAttribute('id', fieldId)
    control.dataset.apnsField = name
    wrapper.append(label, control)
    return { wrapper, control }
  }

  const teamIdInput = document.createElement('input')
  teamIdInput.type = 'text'
  teamIdInput.maxLength = 10
  teamIdInput.autocomplete = 'off'
  teamIdInput.spellcheck = false
  teamIdInput.placeholder = 'A1B2C3D4E5'
  const teamField = buildField('teamId', 'apnsTeamIdLabel', teamIdInput)

  const keyIdInput = document.createElement('input')
  keyIdInput.type = 'text'
  keyIdInput.maxLength = 10
  keyIdInput.autocomplete = 'off'
  keyIdInput.spellcheck = false
  keyIdInput.placeholder = '12345ABCDE'
  const keyField = buildField('keyId', 'apnsKeyIdLabel', keyIdInput)

  const bundleIdInput = document.createElement('input')
  bundleIdInput.type = 'text'
  bundleIdInput.maxLength = 255
  bundleIdInput.autocomplete = 'off'
  bundleIdInput.spellcheck = false
  bundleIdInput.placeholder = 'com.example.dshmobile'
  const bundleField = buildField('bundleId', 'apnsBundleIdLabel', bundleIdInput, true)

  const environmentSelect = document.createElement('select')
  for (const [value, key] of [
    ['auto', 'apnsEnvironmentAuto'],
    ['sandbox', 'apnsEnvironmentSandbox'],
    ['production', 'apnsEnvironmentProduction'],
  ] as const) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = t(key)
    environmentSelect.append(option)
  }
  environmentSelect.value = 'auto'
  const environmentHintId = `${idPrefix}-environment-hint`
  environmentSelect.setAttribute('aria-describedby', environmentHintId)
  const environmentField = buildField('environment', 'apnsEnvironmentLabel', environmentSelect, true)
  const environmentHint = document.createElement('p')
  environmentHint.id = environmentHintId
  environmentHint.setAttribute('id', environmentHintId)
  environmentHint.className = 'dsh-mobile-control__apns-hint'
  environmentHint.textContent = t('apnsEnvironmentHint')
  environmentField.wrapper.append(environmentHint)

  const keyHintId = `${idPrefix}-key-hint`
  const p8Input = document.createElement('textarea')
  p8Input.rows = 3
  p8Input.autocomplete = 'off'
  p8Input.spellcheck = false
  p8Input.setAttribute('autocapitalize', 'off')
  p8Input.setAttribute('aria-describedby', keyHintId)
  const p8Field = buildField('p8PrivateKey', 'apnsPrivateKeyLabel', p8Input, true)

  const keyHint = document.createElement('p')
  keyHint.id = keyHintId
  keyHint.setAttribute('id', keyHintId)
  keyHint.className = 'dsh-mobile-control__apns-hint'

  fields.append(teamField.wrapper, keyField.wrapper, bundleField.wrapper, environmentField.wrapper, p8Field.wrapper)

  const feedback = document.createElement('p')
  feedback.className = 'dsh-mobile-control__apns-feedback'
  feedback.hidden = true
  feedback.setAttribute('role', 'status')
  feedback.setAttribute('aria-live', 'polite')

  const actions = document.createElement('div')
  actions.className = 'dsh-mobile-control__apns-actions'

  const saveButton = document.createElement('button')
  saveButton.type = 'button'
  saveButton.className = 'dsh-mobile-control__primary'
  saveButton.dataset.apnsAction = 'save'

  const deleteButton = document.createElement('button')
  deleteButton.type = 'button'
  deleteButton.className = 'dsh-mobile-control__danger'
  deleteButton.dataset.apnsAction = 'delete'

  const refreshButton = document.createElement('button')
  refreshButton.type = 'button'
  refreshButton.className = 'dsh-mobile-control__secondary'
  refreshButton.dataset.apnsAction = 'refresh'
  refreshButton.textContent = t('apnsRefresh')
  refreshButton.hidden = true

  actions.append(saveButton, deleteButton, refreshButton)
  body.append(help, statusLine, fields, keyHint, feedback, actions)

  let status: ApnsAdminEditStatus | undefined
  let loaded = false
  let hadLoaded = false
  let reading = false
  let busyAction: 'save' | 'delete' | undefined
  let refreshPending = false
  let dirty = false
  let draftEditRevision: string | undefined
  let conflicted = false
  let revision = 0
  let feedbackText = ''
  let feedbackKind: 'success' | 'error' | undefined
  let feedbackSource: 'load' | 'save' | 'delete' | undefined
  let keepSuccessOnImmediateRead = false

  const clearSecret = (): void => {
    p8Input.value = ''
  }

  const clearInvalidMarkers = (): void => {
    for (const field of [teamIdInput, keyIdInput, bundleIdInput, environmentSelect, p8Input]) {
      field.removeAttribute('aria-invalid')
    }
  }

  const hydrateMetadata = (next: VersionedApnsAdminStatus): void => {
    teamIdInput.value = next.configured ? (next.teamId ?? '') : ''
    keyIdInput.value = next.configured ? (next.keyId ?? '') : ''
    bundleIdInput.value = next.configured ? (next.bundleId ?? '') : ''
    environmentSelect.value = next.configured ? (next.environment ?? 'auto') : 'auto'
    draftEditRevision = next.editRevision
  }

  const showConflict = (): void => {
    conflicted = true
    feedbackText = t('apnsErrorConfigConflict')
    feedbackKind = 'error'
    feedbackSource = 'save'
  }

  const render = (): void => {
    if (!live()) return
    const busy = reading || busyAction !== undefined
    const canEdit = loaded && !busy && !conflicted
    const configured = status?.configured === true
    const hasSavedKey = status?.hasPrivateKey === true

    section.setAttribute('aria-busy', String(busy))

    if (reading && !loaded) {
      badge.textContent = t('loadingStatus')
      badge.classList.toggle('is-configured', false)
      statusLine.textContent = t('loadingStatus')
    } else if (!loaded) {
      badge.textContent = t('apnsBadgeUnavailable')
      badge.classList.toggle('is-configured', false)
      statusLine.textContent = t('apnsStatusUnavailable')
    } else if (configured) {
      badge.textContent = t('apnsBadgeConfigured')
      badge.classList.toggle('is-configured', true)
      statusLine.textContent = t('apnsStatusConfigured')
    } else {
      badge.textContent = t('apnsBadgeNotConfigured')
      badge.classList.toggle('is-configured', false)
      statusLine.textContent = t('apnsStatusNotConfigured')
    }

    const inputsLocked = busyAction !== undefined || (reading && !dirty) || (!loaded && !dirty && !hadLoaded)
    teamIdInput.disabled = inputsLocked
    keyIdInput.disabled = inputsLocked
    bundleIdInput.disabled = inputsLocked
    environmentSelect.disabled = inputsLocked
    p8Input.disabled = inputsLocked

    p8Input.placeholder = hasSavedKey ? t('apnsPrivateKeyKeepPlaceholder') : t('apnsPrivateKeyPlaceholder')
    keyHint.textContent = hasSavedKey ? t('apnsPrivateKeyStoredHint') : t('apnsPrivateKeyWriteOnlyHint')

    saveButton.disabled = !canEdit
    saveButton.textContent = busyAction === 'save' ? t('saving') : t('apnsSave')

    deleteButton.disabled = !canEdit || !configured
    deleteButton.textContent = busyAction === 'delete' ? t('apnsDeleting') : t('apnsDelete')

    const showRefresh = conflicted || (!loaded && !reading) || feedbackSource === 'load'
    refreshButton.hidden = !showRefresh
    refreshButton.disabled = busy
    refreshButton.textContent = t(conflicted ? 'apnsReload' : 'apnsRefresh')

    feedback.hidden = feedbackText === ''
    feedback.textContent = feedbackText
    feedback.classList.toggle('is-error', feedbackKind === 'error')
  }

  const markDirty = (field: HTMLElement): void => {
    dirty = true
    field.removeAttribute('aria-invalid')
    if (feedbackKind === 'success') {
      feedbackText = ''
      feedbackKind = undefined
      feedbackSource = undefined
      keepSuccessOnImmediateRead = false
      render()
    }
  }

  teamIdInput.addEventListener('input', () => { markDirty(teamIdInput) })
  keyIdInput.addEventListener('input', () => { markDirty(keyIdInput) })
  bundleIdInput.addEventListener('input', () => { markDirty(bundleIdInput) })
  environmentSelect.addEventListener('change', () => { markDirty(environmentSelect) })
  p8Input.addEventListener('input', () => { markDirty(p8Input) })

  const refresh = async (reloadDraft = false): Promise<void> => {
    if (!live()) return
    if (reading || busyAction !== undefined) {
      refreshPending = true
      return
    }
    reading = true
    const current = ++revision
    render()
    try {
      const response = await request(APNS_ADMIN_PATH, { method: 'GET' })
      if (!live() || current !== revision) return
      const parsed = parseApnsAdminStatus(response)
      if (parsed === undefined) throw new ApnsAdminUiError('apns_request_failed')
      const previousStatus = status
      const wasLoaded = loaded
      status = parsed
      loaded = true
      hadLoaded = true
      if (reloadDraft) {
        dirty = false
        conflicted = false
        clearSecret()
        clearInvalidMarkers()
      }
      if (!dirty) hydrateMetadata(parsed)
      // A status refresh can report newer state, but only an explicit reload replaces a stale draft.
      if (conflicted || (dirty && draftEditRevision !== parsed.editRevision)) {
        showConflict()
        return
      }
      const corroboratedWriteSuccess = keepSuccessOnImmediateRead
        && feedbackKind === 'success'
        && (feedbackSource === 'save' || feedbackSource === 'delete')
        && sameApnsAdminStatus(previousStatus, parsed)
      keepSuccessOnImmediateRead = false
      if (!corroboratedWriteSuccess
        && (feedbackSource === 'load' || feedbackKind === 'success' || !wasLoaded || !sameApnsAdminStatus(previousStatus, parsed))) {
        feedbackText = ''
        feedbackKind = undefined
        feedbackSource = undefined
      }
    } catch (error) {
      if (live() && current === revision) {
        status = undefined
        loaded = false
        keepSuccessOnImmediateRead = false
        feedbackText = t(errorKeyFor(error, 'load'))
        feedbackKind = 'error'
        feedbackSource = 'load'
      }
    } finally {
      reading = false
      if (live()) {
        render()
        if (refreshPending && busyAction === undefined) {
          refreshPending = false
          await refresh()
        }
      }
    }
  }

  const save = async (): Promise<void> => {
    if (!live() || !loaded || reading || busyAction !== undefined || conflicted || draftEditRevision === undefined) return
    clearInvalidMarkers()

    const teamId = teamIdInput.value.trim()
    const keyId = keyIdInput.value.trim()
    const bundleId = bundleIdInput.value.trim()
    const rawEnvironment = environmentSelect.value
    const environment = isApnsEnvironment(rawEnvironment) ? rawEnvironment : undefined
    const p8PrivateKey = p8Input.value.trim()

    const invalidFields: HTMLElement[] = []
    if (!TEAM_OR_KEY_ID_PATTERN.test(teamId)) invalidFields.push(teamIdInput)
    if (!TEAM_OR_KEY_ID_PATTERN.test(keyId)) invalidFields.push(keyIdInput)
    if (bundleId.length === 0 || bundleId.length > 255 || !BUNDLE_ID_PATTERN.test(bundleId)) invalidFields.push(bundleIdInput)
    if (environment === undefined) invalidFields.push(environmentSelect)

    if (invalidFields.length > 0 || environment === undefined) {
      for (const field of invalidFields) field.setAttribute('aria-invalid', 'true')
      feedbackText = t('apnsErrorConfigInvalid')
      feedbackKind = 'error'
      feedbackSource = 'save'
      render()
      invalidFields[0]?.focus()
      return
    }

    if (p8PrivateKey === '' && status?.hasPrivateKey !== true) {
      p8Input.setAttribute('aria-invalid', 'true')
      feedbackText = t('apnsErrorPrivateKeyRequired')
      feedbackKind = 'error'
      feedbackSource = 'save'
      render()
      p8Input.focus()
      return
    }

    const payload: ApnsAdminEditUpdate = {
      teamId, keyId, bundleId, environment, editRevision: draftEditRevision,
      ...(p8PrivateKey === '' ? {} : { p8PrivateKey }),
    }

    busyAction = 'save'
    feedbackText = ''
    feedbackKind = undefined
    feedbackSource = undefined
    keepSuccessOnImmediateRead = false
    const current = ++revision
    render()
    try {
      const response = await request(APNS_ADMIN_PATH, {
        method: 'POST',
        body: JSON.stringify(payload),
      })
      if (!live() || current !== revision) return
      const parsed = parseApnsAdminStatus(response)
      if (parsed === undefined || !parsed.configured || !parsed.hasPrivateKey) {
        throw new ApnsAdminUiError('apns_request_failed')
      }
      clearSecret()
      status = parsed
      loaded = true
      hadLoaded = true
      dirty = false
      hydrateMetadata(parsed)
      feedbackText = t('apnsSaved')
      feedbackKind = 'success'
      feedbackSource = 'save'
      keepSuccessOnImmediateRead = true
    } catch (error) {
      if (live() && current === revision) {
        const safe = toSafeApnsError(error)
        if (safe.code === 'apns_config_conflict') {
          dirty = true
          showConflict()
          return
        }
        if (safe.code === 'apns_private_key_invalid' || safe.code === 'apns_private_key_required') {
          p8Input.setAttribute('aria-invalid', 'true')
        }
        if (safe.code !== 'apns_config_invalid' && safe.code !== 'apns_private_key_invalid') {
          status = undefined
          loaded = false
          keepSuccessOnImmediateRead = false
          dirty = true
        }
        feedbackText = t(errorKeyFor(safe, 'save'))
        feedbackKind = 'error'
        feedbackSource = 'save'
      }
    } finally {
      busyAction = undefined
      if (live()) {
        render()
        if (refreshPending && !reading) {
          refreshPending = false
          await refresh()
        }
      }
    }
  }

  const remove = async (): Promise<void> => {
    if (!live() || !loaded || reading || busyAction !== undefined || conflicted || status?.configured !== true || draftEditRevision === undefined) return
    clearInvalidMarkers()
    busyAction = 'delete'
    feedbackText = ''
    feedbackKind = undefined
    feedbackSource = undefined
    keepSuccessOnImmediateRead = false
    const current = ++revision
    render()
    try {
      const response = await request(APNS_ADMIN_PATH, {
        method: 'DELETE', headers: { [APNS_EDIT_REVISION_HEADER]: draftEditRevision },
      })
      if (!live() || current !== revision) return
      const parsed = parseApnsAdminStatus(response)
      if (parsed === undefined || parsed.configured || parsed.hasPrivateKey) {
        throw new ApnsAdminUiError('apns_request_failed')
      }
      clearSecret()
      status = parsed
      loaded = true
      hadLoaded = true
      dirty = false
      hydrateMetadata(parsed)
      feedbackText = t('apnsDeleted')
      feedbackKind = 'success'
      feedbackSource = 'delete'
      keepSuccessOnImmediateRead = true
    } catch (error) {
      if (live() && current === revision) {
        if (toSafeApnsError(error).code === 'apns_config_conflict') {
          dirty = true
          showConflict()
          return
        }
        status = undefined
        loaded = false
        keepSuccessOnImmediateRead = false
        feedbackText = t(errorKeyFor(error, 'delete'))
        feedbackKind = 'error'
        feedbackSource = 'delete'
      }
    } finally {
      busyAction = undefined
      if (live()) {
        render()
        if (refreshPending && !reading) {
          refreshPending = false
          await refresh()
        }
      }
    }
  }

  saveButton.addEventListener('click', () => { void save() })
  deleteButton.addEventListener('click', () => { void remove() })
  refreshButton.addEventListener('click', () => {
    if (!live() || reading || busyAction !== undefined) return
    feedbackText = ''
    feedbackKind = undefined
    feedbackSource = undefined
    keepSuccessOnImmediateRead = false
    void refresh(conflicted)
  })

  const onAbort = (): void => {
    clearSecret()
  }
  if (signal.aborted) clearSecret()
  else signal.addEventListener('abort', onAbort, { once: true })

  render()

  return {
    section,
    refresh,
    dispose: () => {
      disposed = true
      revision++
      signal.removeEventListener('abort', onAbort)
      clearSecret()
      section.remove()
    },
  }
}

/** Theme-owned APNs admin section mounted independently of LAN/Remote channels. */
export const APNS_ADMIN_STYLES = `
.dsh-mobile-control__apns{flex:none;box-sizing:border-box;min-width:0;border-top:1px solid var(--dsw-alias-border-l2,#e1e5eb);background:var(--dsw-alias-bg-layer-1,#f7f8fa);color:var(--dsw-alias-label-primary,#16181d)}
.dsh-mobile-control__apns[hidden],.dsh-mobile-control__apns [hidden]{display:none}
.dsh-mobile-control__apns-toggle{display:flex;align-items:center;justify-content:space-between;gap:8px;box-sizing:border-box;width:100%;min-height:44px;padding:10px 16px;border:0;background:transparent;color:inherit;font:600 13px/1.4 system-ui;text-align:left;cursor:pointer}
.dsh-mobile-control__apns-toggle:hover{background:var(--dsw-alias-interactive-bg-hover,#f1f5f9)}
.dsh-mobile-control__apns-title{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
.dsh-mobile-control__apns-badge{flex:none;padding:2px 8px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,#fff);border:1px solid var(--dsw-alias-border-l2,#dbe1e8);color:var(--dsw-alias-label-secondary,#606873);font:600 11px/1.3 system-ui}
.dsh-mobile-control__apns-badge.is-configured{background:var(--dsw-alias-state-success-tertiary,#eaf8f2);border-color:transparent;color:var(--dsw-alias-label-primary,#087454)}
.dsh-mobile-control__apns-chevron{flex:none;color:var(--dsw-alias-label-secondary,#606873);font-size:12px;line-height:1}
.dsh-mobile-control__apns-body{container-type:inline-size;box-sizing:border-box;max-height:min(52vh,380px);overflow-y:auto;padding:4px 16px 14px;border-top:1px solid var(--dsw-alias-border-l2,#e1e5eb);background:var(--dsw-alias-bg-layer-2,#fff)}
.dsh-mobile-control__apns-help,.dsh-mobile-control__apns-note,.dsh-mobile-control__apns-status,.dsh-mobile-control__apns-hint{margin:0 0 8px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,#606873);overflow-wrap:anywhere}
.dsh-mobile-control__apns-status{color:var(--dsw-alias-label-primary,#16181d);font-weight:500}
.dsh-mobile-control__apns-fields{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;margin:0 0 8px}
@container (min-width:340px){.dsh-mobile-control__apns-fields{grid-template-columns:repeat(2,minmax(0,1fr))}}
.dsh-mobile-control__apns-field{display:flex;flex-direction:column;gap:4px;min-width:0;font-size:12px;color:var(--dsw-alias-label-secondary,#606873)}
.dsh-mobile-control__apns-field.is-full{grid-column:1/-1}
.dsh-mobile-control__apns-field input,.dsh-mobile-control__apns-field select,.dsh-mobile-control__apns-field textarea{box-sizing:border-box;width:100%;min-width:0;min-height:44px;padding:9px 10px;border:1px solid var(--dsw-alias-border-l3,#cfd5dd);border-radius:10px;background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2,#fff));color:var(--dsw-alias-label-primary,#16181d);font:13px/1.4 system-ui}
.dsh-mobile-control__apns-field textarea{min-height:76px;resize:vertical;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px}
.dsh-mobile-control__apns-field input[aria-invalid=true],.dsh-mobile-control__apns-field select[aria-invalid=true],.dsh-mobile-control__apns-field textarea[aria-invalid=true]{border-color:var(--dsw-alias-state-error-primary,#dc2626)}
.dsh-mobile-control__apns-field input:disabled,.dsh-mobile-control__apns-field select:disabled,.dsh-mobile-control__apns-field textarea:disabled{cursor:wait;opacity:.55}
.dsh-mobile-control__apns textarea:focus-visible{outline:3px solid var(--dsw-alias-state-business-primary,#2563eb);outline-offset:2px}
.dsh-mobile-control__apns-feedback{margin:0 0 10px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary,#16181d);overflow-wrap:anywhere}
.dsh-mobile-control__apns-feedback.is-error{color:var(--dsw-alias-state-error-primary,#dc2626)}
.dsh-mobile-control__apns-actions{display:flex;flex-wrap:wrap;gap:8px}
.dsh-mobile-control__apns-actions button{flex:1 1 140px;box-sizing:border-box;min-width:0;min-height:44px;white-space:normal}
.dsh-mobile-control__apns-actions button:disabled{cursor:not-allowed;opacity:.5}
`
