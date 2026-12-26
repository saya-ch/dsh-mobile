/**
 * Portable wire-protocol policy and page adapter script for the HarmonyOS WebMessagePort bridge.
 *
 * Mirrors the Android NativeBridgePolicy protocol without registering any native object proxy.
 * Uses no HarmonyOS SDK imports so Node/Vitest tests exercise the exact production logic.
 */

export const MAX_BRIDGE_MESSAGE_BYTES: number = 1024 * 1024
export const MAX_CLIPBOARD_BYTES: number = 256 * 1024
export const MAX_REQUEST_ID_CHARS: number = 128
export const MAX_PENDING_REQUESTS: number = 16
export const MAX_SAVE_BYTES: number = 8 * 1024 * 1024
export const PAGE_ACTIVITY_TIMEOUT_MS: number = 5 * 60 * 1000 + 5000

/**
 * Capabilities intentionally exposed on HarmonyOS.
 * Clipboard read, camera capture, file pick, notifications and sharing are omitted.
 */
export const HARMONY_CAPABILITIES: string[] = [
  'clipboard.write',
  'auth.renew',
  'mobile.switch-computer',
  'mobile.display-scale.get',
  'mobile.display-scale.set',
  'files.save',
]

const ALLOWED_BRIDGE_ACTIONS: string[] = [
  'clipboard.write',
  'auth.renew',
  'mobile.switch-computer',
  'mobile.display-scale.get',
  'mobile.display-scale.set',
  'files.save.begin',
  'files.save.append',
  'files.save.finish',
  'files.save.cancel',
  'device.revoked',
]

const ALLOWED_BRIDGE_EVENTS: string[] = [
  'auth.renew.cancel',
  'keyboard.subscribe',
  'page.background',
  'page.scroll',
]

export interface BridgeRequest {
  requestId: string
  action: string
  input: Record<string, Object>
}

export interface BridgeEvent {
  event: string
  payload: Record<string, Object>
}

export interface ParsedBridgeRequest {
  kind: 'request'
  request: BridgeRequest
}

export interface ParsedBridgeEvent {
  kind: 'event'
  event: BridgeEvent
}

export interface ParsedBridgeInvalid {
  kind: 'invalid'
  requestId: string
  message: string
}

export type ParsedBridgeMessage = ParsedBridgeRequest | ParsedBridgeEvent | ParsedBridgeInvalid

/** Surrogate-aware UTF-8 byte counter matching NativeBridgePolicy.isMessageWithinLimit. */
export function utf8ByteLength(raw: string): number {
  let bytes: number = 0
  let index: number = 0
  while (index < raw.length) {
    const code: number = raw.charCodeAt(index)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < raw.length) {
      const next: number = raw.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1
        bytes += 4
      } else {
        bytes += 3
      }
    } else if (code >= 0xd800 && code <= 0xdfff) {
      bytes += 3
    } else {
      bytes += 3
    }
    index += 1
  }
  return bytes
}

/** Counts UTF-8 bytes with early exit to avoid scanning or allocating oversized payloads. */
export function isBridgeMessageWithinLimit(raw: string, limit: number = MAX_BRIDGE_MESSAGE_BYTES): boolean {
  let bytes: number = 0
  let index: number = 0
  while (index < raw.length) {
    const code: number = raw.charCodeAt(index)
    let increment: number = 3
    if (code <= 0x7f) {
      increment = 1
    } else if (code <= 0x7ff) {
      increment = 2
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < raw.length) {
      const next: number = raw.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1
        increment = 4
      } else {
        increment = 3
      }
    } else if (code >= 0xd800 && code <= 0xdfff) {
      increment = 3
    }
    bytes += increment
    if (bytes > limit) return false
    index += 1
  }
  return true
}

export function isAllowedBridgeAction(action: string): boolean {
  return ALLOWED_BRIDGE_ACTIONS.indexOf(action) >= 0
}

export function isAllowedBridgeEvent(event: string): boolean {
  return ALLOWED_BRIDGE_EVENTS.indexOf(event) >= 0
}

export function isValidRgbChannel(value: Object | undefined): boolean {
  if (typeof value !== 'number') return false
  return Number.isFinite(value) && Number.isInteger(value) && value >= 0 && value <= 255
}

export function parseBridgeMessage(raw: string): ParsedBridgeMessage {
  if (typeof raw !== 'string' || !isBridgeMessageWithinLimit(raw, MAX_BRIDGE_MESSAGE_BYTES)) {
    return { kind: 'invalid', requestId: '', message: 'bridge message exceeds size limit' }
  }
  let parsed: Object
  try {
    parsed = JSON.parse(raw) as Object
  } catch (_) {
    return { kind: 'invalid', requestId: '', message: 'bridge message is not valid JSON' }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'invalid', requestId: '', message: 'bridge message must be a JSON object' }
  }
  const obj: Record<string, Object> = parsed as Record<string, Object>
  const rawRequestId: Object | undefined = obj.requestId
  const safeRequestId: string = typeof rawRequestId === 'string' && rawRequestId.length <= MAX_REQUEST_ID_CHARS
    ? rawRequestId
    : ''

  if (obj.version !== 1) {
    return { kind: 'invalid', requestId: safeRequestId, message: 'unsupported bridge protocol version' }
  }

  if (obj.event !== undefined) {
    if (typeof obj.event !== 'string' || obj.event.length === 0) {
      return { kind: 'invalid', requestId: safeRequestId, message: 'bridge event name must be a non-empty string' }
    }
    const payload: Record<string, Object> = {}
    const keys: string[] = Object.keys(obj)
    for (const key of keys) {
      if (key !== 'version' && key !== 'event' && key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
        payload[key] = obj[key]
      }
    }
    return {
      kind: 'event',
      event: { event: obj.event, payload },
    }
  }

  if (typeof rawRequestId !== 'string' || rawRequestId.length === 0 || rawRequestId.length > MAX_REQUEST_ID_CHARS) {
    return { kind: 'invalid', requestId: '', message: 'bridge requestId must be 1..128 characters' }
  }
  if (typeof obj.action !== 'string' || obj.action.length === 0) {
    return { kind: 'invalid', requestId: rawRequestId, message: 'bridge action must be a non-empty string' }
  }

  let input: Record<string, Object> = {}
  if (obj.input !== undefined) {
    if (obj.input === null || typeof obj.input !== 'object' || Array.isArray(obj.input)) {
      return { kind: 'invalid', requestId: rawRequestId, message: 'bridge input must be a JSON object' }
    }
    input = obj.input as Record<string, Object>
  }

  return {
    kind: 'request',
    request: {
      requestId: rawRequestId,
      action: obj.action,
      input,
    },
  }
}

export interface BridgeSuccessEnvelope {
  requestId: string
  ok: boolean
  value: Object
}

export interface BridgeErrorEnvelope {
  requestId: string
  ok: boolean
  code: string
  message: string
}

export interface KeyboardStateEnvelope {
  version: number
  event: string
  imeVisible: boolean
  noHardwareKeyboard: boolean
}

export interface BridgeOkPayload {
  ok: boolean
}

export interface BridgeRenewPayload {
  renewed: boolean
}

export interface BridgeDisplayScalePayload {
  percent: number
  minPercent: number
  maxPercent: number
}

export interface BridgeSaveBeginPayload {
  ok: boolean
  id: string
}

export interface BridgeSaveAppendPayload {
  ok: boolean
  nextOffset: number
}

export interface BridgeSaveCancelPayload {
  ok: boolean
  withdrawn: boolean
}

export function formatBridgeSuccess(requestId: string, value: Object): string {
  const response: BridgeSuccessEnvelope = {
    requestId,
    ok: true,
    value,
  }
  return JSON.stringify(response)
}

export function formatBridgeError(requestId: string, code: string, message: string): string {
  const response: BridgeErrorEnvelope = {
    requestId,
    ok: false,
    code,
    message,
  }
  return JSON.stringify(response)
}

export function formatKeyboardStateEvent(imeVisible: boolean, noHardwareKeyboard: boolean): string {
  const event: KeyboardStateEnvelope = {
    version: 1,
    event: 'keyboard.state',
    imeVisible,
    noHardwareKeyboard,
  }
  return JSON.stringify(event)
}

/**
 * Builds the page-side WebMessagePort adapter script.
 *
 * Binds a message listener once to accept the native WebMessagePort only from
 * `expectedOrigin` with the matching `initToken`, then removes the listener.
 */
export function buildPageAdapterScript(
  expectedOrigin: string,
  capabilities: string[],
  maxMessageBytes: number,
  initToken: string = '__dsh_mobile_port_init__',
): string {
  const encodedOrigin: string = JSON.stringify(expectedOrigin)
  const encodedCaps: string = JSON.stringify(capabilities)
  const encodedLimit: string = String(maxMessageBytes)
  const encodedTimeout: string = String(PAGE_ACTIVITY_TIMEOUT_MS)
  const encodedToken: string = JSON.stringify(initToken)

  return [
    '(() => {',
    '  const expectedOrigin = ' + encodedOrigin + ';',
    '  const expectedToken = ' + encodedToken + ';',
    '  const capabilitiesList = ' + encodedCaps + ';',
    '  const maxBytes = ' + encodedLimit + ';',
    '  const activityTimeoutMs = ' + encodedTimeout + ';',
    '  const installAdapter = (bridge) => {',
    '    const oldState = window.__DSH_MOBILE_NATIVE_STATE__;',
    '    const pending = oldState && oldState.pending instanceof Map ? oldState.pending : new Map();',
    '    window.__DSH_MOBILE_KEYBOARD_STATE__ = null;',
    '    const materialize = (value) => {',
    '      if (!value || typeof value !== "object" || typeof value.base64 !== "string" || typeof value.name !== "string") return value;',
    '      try {',
    '        const raw = atob(value.base64);',
    '        const bytes = Uint8Array.from(raw, (ch) => ch.charCodeAt(0));',
    '        return new File([bytes], value.name, { type: value.type || "application/octet-stream" });',
    '      } catch (_) { return value; }',
    '    };',
    '    const handleReply = (event) => {',
    '      try {',
    '        const response = JSON.parse(typeof event === "string" ? event : event.data);',
    '        if (response.event === "keyboard.state") {',
    '          if (typeof response.imeVisible === "boolean" && typeof response.noHardwareKeyboard === "boolean") {',
    '            window.__DSH_MOBILE_KEYBOARD_STATE__ = { imeVisible: response.imeVisible, noHardwareKeyboard: response.noHardwareKeyboard };',
    '          }',
    '          return;',
    '        }',
    '        const item = pending.get(response.requestId);',
    '        if (!item) return;',
    '        clearTimeout(item.timer);',
    '        if (item.cleanup) item.cleanup();',
    '        pending.delete(response.requestId);',
    '        if (response.ok) item.resolve(materialize(response.value));',
    '        else item.reject(Object.assign(new Error(response.message || response.code), { code: response.code }));',
    '      } catch (_) {}',
    '    };',
    '    bridge.onmessage = handleReply;',
    '    window.__DSH_MOBILE_NATIVE_STATE__ = { pending };',
    '    window.__DSH_MOBILE_NATIVE__ = {',
    '      capabilities: () => Promise.resolve(capabilitiesList.slice()),',
    '      invoke: (action, input = {}, options = {}) => new Promise((resolve, reject) => {',
    '        const signal = action === "auth.renew" ? options.signal : undefined;',
    '        const cancellation = () => Object.assign(new Error("session renewal was cancelled"), { name: "AbortError", code: "cancelled" });',
    '        if (signal && signal.aborted) { reject(cancellation()); return; }',
    '        const requestId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : String(Date.now()) + "-" + String(Math.random()).slice(2);',
    '        let raw;',
    '        try { raw = JSON.stringify({ version: 1, requestId, action, input }); }',
    '        catch (_) { reject(Object.assign(new Error("native message is invalid"), { code: "bad_message" })); return; }',
    '        if (new TextEncoder().encode(raw).byteLength > maxBytes) { reject(Object.assign(new Error("native message is too large"), { code: "bad_message" })); return; }',
    '        const waitsForActivity = action === "files.save.finish";',
    '        const timeout = waitsForActivity ? activityTimeoutMs : 60000;',
    '        const cancelNativeRenewal = () => {',
    '          if (action !== "auth.renew") return;',
    '          try { bridge.postMessage(JSON.stringify({ version: 1, event: "auth.renew.cancel", requestId })); } catch (_) {}',
    '        };',
    '        const cleanup = () => { if (signal) signal.removeEventListener("abort", onAbort); };',
    '        const onAbort = () => {',
    '          const item = pending.get(requestId); if (!item) return;',
    '          pending.delete(requestId); clearTimeout(item.timer); cleanup(); cancelNativeRenewal(); reject(cancellation());',
    '        };',
    '        const timer = setTimeout(() => {',
    '          const item = pending.get(requestId); if (!item) return;',
    '          pending.delete(requestId); cleanup(); cancelNativeRenewal(); item.reject(Object.assign(new Error("native capability timed out"), { code: "timeout" }));',
    '        }, timeout);',
    '        pending.set(requestId, { resolve, reject, timer, cleanup });',
    '        if (signal) {',
    '          signal.addEventListener("abort", onAbort, { once: true });',
    '          if (signal.aborted) { onAbort(); return; }',
    '        }',
    '        try { bridge.postMessage(raw); }',
    '        catch (_) { clearTimeout(timer); cleanup(); pending.delete(requestId); reject(Object.assign(new Error("native capability unavailable"), { code: "unavailable" })); }',
    '      })',
    '    };',
    '    window.dispatchEvent(new Event("dsh-mobile-native-ready"));',
    '    const previousChromeSync = window.__DSH_MOBILE_CHROME_SYNC__;',
    '    if (previousChromeSync && typeof previousChromeSync.dispose === "function") previousChromeSync.dispose();',
    '    let chromeFrame = 0;',
    '    let lastChromeColor = "";',
    '    const postEvent = (message) => { try { bridge.postMessage(JSON.stringify(Object.assign({ version: 1 }, message))); } catch (_) {} };',
    '    postEvent({ event: "keyboard.subscribe" });',
    '    const parseChromeColor = (value) => {',
    '      if (!value || !document.documentElement) return null;',
    '      const probe = document.createElement("span");',
    '      probe.style.position = "fixed"; probe.style.visibility = "hidden"; probe.style.pointerEvents = "none"; probe.style.color = value.trim();',
    '      document.documentElement.appendChild(probe);',
    '      const resolved = getComputedStyle(probe).color; probe.remove();',
    '      const match = resolved.match(/^rgba?\\(\\s*(\\d+(?:\\.\\d+)?)\\D+(\\d+(?:\\.\\d+)?)\\D+(\\d+(?:\\.\\d+)?)(?:\\D+(\\d+(?:\\.\\d+)?))?\\s*\\)$/i);',
    '      if (!match || (match[4] !== undefined && Number(match[4]) === 0)) return null;',
    '      return [Number(match[1]), Number(match[2]), Number(match[3])].map((c) => Math.max(0, Math.min(255, Math.round(c))));',
    '    };',
    '    const resolveChromeColor = () => {',
    '      const rootStyle = getComputedStyle(document.documentElement);',
    '      const candidates = [rootStyle.getPropertyValue("--dsw-alias-bg-base"), document.body ? getComputedStyle(document.body).backgroundColor : "", rootStyle.backgroundColor, "rgb(255, 255, 255)"];',
    '      for (const candidate of candidates) { const color = parseChromeColor(candidate); if (color) return color; }',
    '      return [255, 255, 255];',
    '    };',
    '    const syncChromeColor = () => {',
    '      chromeFrame = 0; const color = resolveChromeColor(); const key = color.join(",");',
    '      if (key === lastChromeColor) return; lastChromeColor = key;',
    '      postEvent({ event: "page.background", red: color[0], green: color[1], blue: color[2] });',
    '    };',
    '    const scheduleChromeSync = () => { if (!chromeFrame) chromeFrame = requestAnimationFrame(syncChromeColor); };',
    '    const chromeObserver = new MutationObserver(scheduleChromeSync);',
    '    chromeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });',
    '    if (document.body) chromeObserver.observe(document.body, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });',
    '    const colorScheme = matchMedia("(prefers-color-scheme: dark)");',
    '    if (typeof colorScheme.addEventListener === "function") colorScheme.addEventListener("change", scheduleChromeSync);',
    '    else if (typeof colorScheme.addListener === "function") colorScheme.addListener(scheduleChromeSync);',
    '    const previousScrollSync = window.__DSH_MOBILE_SCROLL_SYNC__;',
    '    if (previousScrollSync && typeof previousScrollSync.dispose === "function") previousScrollSync.dispose();',
    '    const rootScroller = document.scrollingElement || document.documentElement;',
    '    const scrollPositions = new WeakMap();',
    '    scrollPositions.set(rootScroller, Math.max(0, rootScroller.scrollTop || 0));',
    '    let lastScrollAt = 0;',
    '    const onPageScroll = (event) => {',
    '      const now = Date.now(); if (now - lastScrollAt < 120) return; lastScrollAt = now;',
    '      const scroller = event.target instanceof Element ? event.target : rootScroller;',
    '      const y = Math.max(0, scroller.scrollTop || 0); const previous = scrollPositions.get(scroller) || 0; const delta = y - previous; scrollPositions.set(scroller, y);',
    '      if (delta > 4) postEvent({ event: "page.scroll", direction: "down" });',
    '      else if (delta < -4) postEvent({ event: "page.scroll", direction: "up" });',
    '    };',
    '    document.addEventListener("scroll", onPageScroll, { passive: true, capture: true });',
    '    window.__DSH_MOBILE_SCROLL_SYNC__ = { dispose: () => document.removeEventListener("scroll", onPageScroll, { capture: true }) };',
    '    window.__DSH_MOBILE_CHROME_SYNC__ = { dispose: () => { chromeObserver.disconnect(); if (chromeFrame) cancelAnimationFrame(chromeFrame); if (typeof colorScheme.removeEventListener === "function") colorScheme.removeEventListener("change", scheduleChromeSync); else if (typeof colorScheme.removeListener === "function") colorScheme.removeListener(scheduleChromeSync); } };',
    '    scheduleChromeSync();',
    '  };',
    '  if (window.__DSH_MOBILE_PORT_LISTENER__) {',
    '    window.removeEventListener("message", window.__DSH_MOBILE_PORT_LISTENER__);',
    '  }',
    '  const onPortInit = (event) => {',
    '    if (event.origin !== expectedOrigin) return;',
    '    if (event.source !== window && event.source !== null) return;',
    '    if (event.data !== expectedToken) return;',
    '    if (!event.ports || !event.ports[0]) return;',
    '    window.removeEventListener("message", onPortInit);',
    '    window.__DSH_MOBILE_PORT_LISTENER__ = null;',
    '    const port = event.ports[0];',
    '    const wrapped = {',
    '      postMessage: (msg) => port.postMessage(msg),',
    '      set onmessage(fn) { port.onmessage = fn; },',
    '      get onmessage() { return port.onmessage; },',
    '    };',
    '    window.dshMobileNative = wrapped;',
    '    installAdapter(wrapped);',
    '    if (typeof port.start === "function") port.start();',
    '  };',
    '  window.__DSH_MOBILE_PORT_LISTENER__ = onPortInit;',
    '  window.addEventListener("message", onPortInit);',
    '})();',
  ].join('\n')
}
