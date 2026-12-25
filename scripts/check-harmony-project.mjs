#!/usr/bin/env node
/**
 * Validate HarmonyOS client project invariants across manifests, resources,
 * version alignment, ArkTS security hygiene, signing config, and OHPM notices.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const harmonyRoot = resolve(repositoryRoot, 'apps/harmony')

const STRING_LOCALES = ['base', 'en', 'zh_CN', 'ja', 'ko', 'es', 'fr', 'de', 'it']
const COLOR_VARIANTS = ['base', 'dark']
const PORTABLE_ETS_FILES = [
  'security/GatewayPolicy.ets',
  'security/BridgePolicy.ets',
  'security/ClientLogPolicy.ets',
  'security/AppVersion.ets',
  'model/PairingModels.ets',
  'model/SettingsModels.ets',
]
const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const PLACEHOLDER_PATTERN = /%(?:[1-9]\d*\$)?[sd]/g

const errors = []
const fail = (section, message) => errors.push(`[${section}] ${message}`)

function readUtf8(path) {
  return readFileSync(path, 'utf8')
}

function rel(path) {
  return relative(repositoryRoot, path).replaceAll('\\', '/')
}

/**
 * Minimal strict JSON5 parser for HarmonyOS manifests (app.json5, module.json5,
 * oh-package.json5, build-profile.json5). Supports comments, trailing commas,
 * unquoted identifier keys, and single/double-quoted strings.
 */
function parseJson5(source, label) {
  let index = 0
  const length = source.length

  function skipWsAndComments() {
    while (index < length) {
      const ch = source[index]
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\ufeff') {
        index += 1
      } else if (ch === '/' && source[index + 1] === '/') {
        index += 2
        while (index < length && source[index] !== '\n') index += 1
      } else if (ch === '/' && source[index + 1] === '*') {
        index += 2
        const close = source.indexOf('*/', index)
        if (close < 0) throw new Error(`${label}: unterminated block comment`)
        index = close + 2
      } else {
        break
      }
    }
  }

  function parseString(quote) {
    index += 1
    let out = ''
    while (index < length) {
      const ch = source[index]
      if (ch === quote) {
        index += 1
        return out
      }
      if (ch === '\\') {
        index += 1
        const esc = source[index]
        index += 1
        if (esc === 'n') out += '\n'
        else if (esc === 'r') out += '\r'
        else if (esc === 't') out += '\t'
        else if (esc === 'b') out += '\b'
        else if (esc === 'f') out += '\f'
        else if (esc === 'u') {
          const hex = source.slice(index, index + 4)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error(`${label}: invalid unicode escape`)
          out += String.fromCharCode(Number.parseInt(hex, 16))
          index += 4
        } else {
          out += esc ?? ''
        }
      } else {
        out += ch
        index += 1
      }
    }
    throw new Error(`${label}: unterminated string literal`)
  }

  function parseIdentifier() {
    const start = index
    while (index < length && /[A-Za-z0-9_$]/.test(source[index])) index += 1
    if (index === start) throw new Error(`${label}: expected key at offset ${index}`)
    return source.slice(start, index)
  }

  function parseNumberOrLiteral() {
    const start = index
    while (index < length && !/[\s,}\]:]/.test(source[index])) index += 1
    const token = source.slice(start, index)
    if (token === 'true') return true
    if (token === 'false') return false
    if (token === 'null') return null
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(token)) return Number(token)
    throw new Error(`${label}: unexpected token '${token}' at offset ${start}`)
  }

  function parseArray() {
    index += 1
    const arr = []
    skipWsAndComments()
    while (index < length && source[index] !== ']') {
      arr.push(parseValue())
      skipWsAndComments()
      if (source[index] === ',') {
        index += 1
        skipWsAndComments()
      } else if (source[index] !== ']') {
        throw new Error(`${label}: expected ',' or ']' at offset ${index}`)
      }
    }
    if (source[index] !== ']') throw new Error(`${label}: unterminated array`)
    index += 1
    return arr
  }

  function parseObject() {
    index += 1
    const obj = {}
    skipWsAndComments()
    while (index < length && source[index] !== '}') {
      let key
      const ch = source[index]
      if (ch === '"' || ch === "'") key = parseString(ch)
      else key = parseIdentifier()
      skipWsAndComments()
      if (source[index] !== ':') throw new Error(`${label}: expected ':' after key '${key}' at offset ${index}`)
      index += 1
      skipWsAndComments()
      obj[key] = parseValue()
      skipWsAndComments()
      if (source[index] === ',') {
        index += 1
        skipWsAndComments()
      } else if (source[index] !== '}') {
        throw new Error(`${label}: expected ',' or '}' at offset ${index}`)
      }
    }
    if (source[index] !== '}') throw new Error(`${label}: unterminated object`)
    index += 1
    return obj
  }

  function parseValue() {
    skipWsAndComments()
    const ch = source[index]
    if (ch === '{') return parseObject()
    if (ch === '[') return parseArray()
    if (ch === '"' || ch === "'") return parseString(ch)
    return parseNumberOrLiteral()
  }

  const value = parseValue()
  skipWsAndComments()
  if (index !== length) throw new Error(`${label}: trailing content at offset ${index}`)
  return value
}

function loadJson5(filePath, section) {
  if (!existsSync(filePath)) {
    fail(section, `missing file ${rel(filePath)}`)
    return null
  }
  try {
    return parseJson5(readUtf8(filePath), rel(filePath))
  } catch (error) {
    fail(section, `invalid JSON5 in ${rel(filePath)}: ${error.message}`)
    return null
  }
}

function loadJson(filePath, section) {
  if (!existsSync(filePath)) {
    fail(section, `missing file ${rel(filePath)}`)
    return null
  }
  try {
    return JSON.parse(readUtf8(filePath))
  } catch (error) {
    fail(section, `invalid JSON in ${rel(filePath)}: ${error.message}`)
    return null
  }
}

/** Strip line and block comments while preserving string/template literals. */
function stripComments(source) {
  let out = ''
  let i = 0
  const n = source.length
  while (i < n) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      out += ch
      i += 1
      while (i < n) {
        const inner = source[i]
        out += inner
        if (inner === '\\' && i + 1 < n) {
          out += source[i + 1]
          i += 2
          continue
        }
        i += 1
        if (inner === quote) break
      }
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < n && source[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n'
        i += 1
      }
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function collectEtsFiles(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collectEtsFiles(full, found)
    else if (entry.name.endsWith('.ets')) found.push(full)
  }
  return found.sort()
}

function sortedPlaceholders(value) {
  return [...value.matchAll(PLACEHOLDER_PATTERN)].map(match => match[0]).sort()
}

function hasWildcardPostMessage(source) {
  const callPattern = /\bpostMessage\s*\(/g
  let match
  while ((match = callPattern.exec(source)) !== null) {
    let i = match.index + match[0].length
    let depth = 1
    while (i < source.length && depth > 0) {
      const ch = source[i]
      if (ch === '"' || ch === "'" || ch === '`') {
        const quote = ch
        i += 1
        let literal = ''
        while (i < source.length) {
          const inner = source[i]
          if (inner === '\\' && i + 1 < source.length) {
            literal += inner + source[i + 1]
            i += 2
            continue
          }
          if (inner === quote) {
            i += 1
            break
          }
          literal += inner
          i += 1
        }
        if (literal === '*') return true
        continue
      }
      if (ch === '(') depth += 1
      else if (ch === ')') depth -= 1
      i += 1
    }
  }
  return false
}

function isEmptySigningValue(value) {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') return value.trim().length === 0
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value).length === 0
  return false
}

// 1) Version alignment
const appScope = loadJson5(resolve(harmonyRoot, 'AppScope/app.json5'), 'version')
const rootOhPkg = loadJson5(resolve(harmonyRoot, 'oh-package.json5'), 'version')
const entryOhPkg = loadJson5(resolve(harmonyRoot, 'entry/oh-package.json5'), 'version')
const appVersionPath = resolve(harmonyRoot, 'entry/src/main/ets/security/AppVersion.ets')
if (!existsSync(appVersionPath)) {
  fail('version', `missing file ${rel(appVersionPath)}`)
} else {
  const versionSource = stripComments(readUtf8(appVersionPath))
  const appVersionMatch = versionSource.match(/export\s+const\s+APP_VERSION\s*:\s*string\s*=\s*['"]([^'"]+)['"]/)
  const userAgentMatch = versionSource.match(/export\s+const\s+USER_AGENT\s*:\s*string\s*=\s*['"]([^'"]+)['"]/)
  const appVersion = appVersionMatch?.[1]
  const userAgent = userAgentMatch?.[1]
  if (!appVersion) fail('version', `${rel(appVersionPath)} does not declare APP_VERSION`)
  if (!userAgent) fail('version', `${rel(appVersionPath)} does not declare USER_AGENT`)
  if (appVersion && userAgent && userAgent !== `DSHMobileHarmonyOS/${appVersion}`) {
    fail('version', `USER_AGENT '${userAgent}' does not equal 'DSHMobileHarmonyOS/${appVersion}'`)
  }
  const declared = [
    ['AppScope/app.json5 versionName', appScope?.app?.versionName],
    ['oh-package.json5 version', rootOhPkg?.version],
    ['entry/oh-package.json5 version', entryOhPkg?.version],
    ['AppVersion.ets APP_VERSION', appVersion],
  ]
  for (const [label, value] of declared) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      fail('version', `${label} is missing or empty`)
    } else if (appVersion && value !== appVersion) {
      fail('version', `${label} (${value}) does not match APP_VERSION (${appVersion})`)
    }
  }
}

// 2) String resources
const stringMaps = new Map()
for (const locale of STRING_LOCALES) {
  const path = resolve(harmonyRoot, `entry/src/main/resources/${locale}/element/string.json`)
  const parsed = loadJson(path, 'strings')
  if (!parsed) continue
  if (!Array.isArray(parsed.string)) {
    fail('strings', `${rel(path)} must contain a "string" array`)
    continue
  }
  const map = new Map()
  const seen = new Set()
  for (const item of parsed.string) {
    if (!item || typeof item.name !== 'string' || item.name.trim().length === 0) {
      fail('strings', `${rel(path)} has an entry with an invalid name`)
      continue
    }
    if (seen.has(item.name)) {
      fail('strings', `${rel(path)} contains duplicate key '${item.name}'`)
      continue
    }
    seen.add(item.name)
    if (typeof item.value !== 'string' || item.value.trim().length === 0) {
      fail('strings', `${rel(path)} key '${item.name}' has an empty or whitespace-only value`)
      continue
    }
    map.set(item.name, item.value)
  }
  stringMaps.set(locale, map)
}
const baseStrings = stringMaps.get('base')
if (baseStrings) {
  const baseKeys = [...baseStrings.keys()].sort()
  for (const locale of STRING_LOCALES) {
    if (locale === 'base') continue
    const map = stringMaps.get(locale)
    if (!map) continue
    const keys = [...map.keys()].sort()
    const missing = baseKeys.filter(key => !map.has(key))
    const extra = keys.filter(key => !baseStrings.has(key))
    if (missing.length > 0) fail('strings', `${locale} missing keys: ${missing.join(', ')}`)
    if (extra.length > 0) fail('strings', `${locale} extra keys: ${extra.join(', ')}`)
    for (const key of baseKeys) {
      if (!map.has(key)) continue
      const expectedPh = sortedPlaceholders(baseStrings.get(key))
      const actualPh = sortedPlaceholders(map.get(key))
      if (expectedPh.join(',') !== actualPh.join(',')) {
        fail('strings', `${locale} key '${key}' placeholders [${actualPh.join(', ')}] do not match base [${expectedPh.join(', ')}]`)
      }
    }
  }
}

// 3) Color resources
const colorMaps = new Map()
for (const variant of COLOR_VARIANTS) {
  const path = resolve(harmonyRoot, `entry/src/main/resources/${variant}/element/color.json`)
  const parsed = loadJson(path, 'colors')
  if (!parsed) continue
  if (!Array.isArray(parsed.color)) {
    fail('colors', `${rel(path)} must contain a "color" array`)
    continue
  }
  const map = new Map()
  const seen = new Set()
  for (const item of parsed.color) {
    if (!item || typeof item.name !== 'string' || item.name.trim().length === 0) {
      fail('colors', `${rel(path)} has an entry with an invalid name`)
      continue
    }
    if (seen.has(item.name)) {
      fail('colors', `${rel(path)} contains duplicate key '${item.name}'`)
      continue
    }
    seen.add(item.name)
    if (typeof item.value !== 'string' || !HEX_COLOR.test(item.value)) {
      fail('colors', `${rel(path)} key '${item.name}' has invalid hex color '${String(item.value)}'`)
      continue
    }
    map.set(item.name, item.value)
  }
  colorMaps.set(variant, map)
}
const baseColors = colorMaps.get('base')
const darkColors = colorMaps.get('dark')
if (baseColors && darkColors) {
  const missing = [...baseColors.keys()].filter(key => !darkColors.has(key)).sort()
  const extra = [...darkColors.keys()].filter(key => !baseColors.has(key)).sort()
  if (missing.length > 0) fail('colors', `dark missing keys: ${missing.join(', ')}`)
  if (extra.length > 0) fail('colors', `dark extra keys: ${extra.join(', ')}`)
}

// 4) Permissions & module.json5
const moduleJson = loadJson5(resolve(harmonyRoot, 'entry/src/main/module.json5'), 'permissions')
if (moduleJson) {
  if ('networkSecurityConfig' in moduleJson || (moduleJson.module && 'networkSecurityConfig' in moduleJson.module)) {
    fail('permissions', 'module.json5 must not declare networkSecurityConfig')
  }
  const rawPermissions = moduleJson.module?.requestPermissions
  const requested = Array.isArray(rawPermissions)
    ? rawPermissions.map(entry => entry?.name)
    : null
  if (!requested || requested.length !== 1 || requested[0] !== 'ohos.permission.INTERNET') {
    fail('permissions', "module.json5 requestPermissions must contain strictly ['ohos.permission.INTERNET']")
  }
}

// 5) network_config.json
const networkConfig = loadJson(resolve(harmonyRoot, 'entry/src/main/resources/base/profile/network_config.json'), 'network')
if (networkConfig) {
  if (networkConfig['network-security-config']?.['base-config']?.cleartextTrafficPermitted !== false) {
    fail('network', 'cleartextTrafficPermitted must be false')
  }
  if (networkConfig['trust-global-user-ca'] !== false) {
    fail('network', 'trust-global-user-ca must be false')
  }
  if (networkConfig['trust-current-user-ca'] !== false) {
    fail('network', 'trust-current-user-ca must be false')
  }
  const inspectNetworkNode = (node, path) => {
    if (Array.isArray(node)) {
      node.forEach((item, idx) => inspectNetworkNode(item, `${path}[${idx}]`))
      return
    }
    if (!node || typeof node !== 'object') return
    for (const [key, value] of Object.entries(node)) {
      const childPath = path ? `${path}.${key}` : key
      if (key === 'domain-config') {
        fail('network', `network_config.json must not contain '${childPath}'`)
      }
      if (key === 'cleartextTrafficPermitted' && value !== false) {
        fail('network', `network_config.json '${childPath}' must be strictly false`)
      }
      inspectNetworkNode(value, childPath)
    }
  }
  inspectNetworkNode(networkConfig, '')
}

// 6) Forbidden .ets patterns
const etsRoot = resolve(harmonyRoot, 'entry/src/main/ets')
if (!existsSync(etsRoot)) {
  fail('ets', `missing directory ${rel(etsRoot)}`)
} else {
  const etsFiles = collectEtsFiles(etsRoot)
  if (etsFiles.length === 0) {
    fail('ets', `no .ets files found under ${rel(etsRoot)}`)
  }
  const forbiddenPatterns = [
    { label: 'javaScriptProxy(', regex: /\bjavaScriptProxy\s*\(/ },
    { label: 'registerJavaScriptProxy(', regex: /\bregisterJavaScriptProxy\s*\(/ },
    { label: '.ets relative import suffix', regex: /(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s+['"]\.[^'"]*\.ets['"]/ },
    { label: ': any', regex: /:\s*any\b/ },
    { label: 'as any', regex: /\bas\s+any\b/ },
    { label: ': unknown', regex: /:\s*unknown\b/ },
    { label: 'as unknown', regex: /\bas\s+unknown\b/ },
    { label: 'certificatePinning', regex: /\bcertificatePinning\b/ },
    { label: 'verbose: true', regex: /\bverbose\s*:\s*true\b/ },
  ]
  for (const file of etsFiles) {
    const raw = readUtf8(file)
    const stripped = stripComments(raw)
    const relativeToEts = relative(etsRoot, file).replaceAll('\\', '/')
    if (hasWildcardPostMessage(stripped)) {
      fail('ets', `${rel(file)} contains forbidden pattern: postMessage(..., '*')`)
    }
    for (const rule of forbiddenPatterns) {
      if (rule.regex.test(stripped)) {
        fail('ets', `${rel(file)} contains forbidden pattern: ${rule.label}`)
      }
    }
    if (PORTABLE_ETS_FILES.includes(relativeToEts) && /@(?:kit|ohos)\./.test(stripped)) {
      fail('ets', `${rel(file)} must remain SDK-independent (found @kit. or @ohos. import)`)
    }
  }
  for (const portable of PORTABLE_ETS_FILES) {
    const full = resolve(etsRoot, portable)
    if (!existsSync(full)) fail('ets', `missing portable module ${rel(full)}`)
  }
}

// 7) Signing hygiene
const buildProfile = loadJson5(resolve(harmonyRoot, 'build-profile.json5'), 'signing')
if (buildProfile) {
  const signingConfigs = buildProfile.app?.signingConfigs
  if (!Array.isArray(signingConfigs) || signingConfigs.length > 0) {
    fail('signing', 'build-profile.json5 app.signingConfigs must be an empty array []')
  }
}
const entryBuildProfile = loadJson5(resolve(harmonyRoot, 'entry/build-profile.json5'), 'signing')
if (entryBuildProfile) {
  const inspectEntrySigning = (node, path) => {
    if (Array.isArray(node)) {
      node.forEach((item, idx) => inspectEntrySigning(item, `${path}[${idx}]`))
      return
    }
    if (!node || typeof node !== 'object') return
    for (const [key, value] of Object.entries(node)) {
      const childPath = path ? `${path}.${key}` : key
      if (key === 'signingConfigs' && (!Array.isArray(value) || value.length > 0)) {
        fail('signing', `entry/build-profile.json5 '${childPath}' must be an empty array []`)
      }
      if (key === 'signingConfig' && !isEmptySigningValue(value)) {
        fail('signing', `entry/build-profile.json5 must not specify non-empty '${childPath}'`)
      }
      inspectEntrySigning(value, childPath)
    }
  }
  inspectEntrySigning(entryBuildProfile, '')
}

// 8) OHPM dependencies & THIRD_PARTY_NOTICES.txt
const noticesPath = resolve(harmonyRoot, 'entry/src/main/resources/rawfile/THIRD_PARTY_NOTICES.txt')
let noticesText = ''
if (!existsSync(noticesPath) || statSync(noticesPath).size === 0) {
  fail('notices', `${rel(noticesPath)} must exist and be non-empty`)
} else {
  noticesText = readUtf8(noticesPath)
  if (noticesText.trim().length === 0) {
    fail('notices', `${rel(noticesPath)} must not be whitespace-only`)
  }
}
for (const [label, pkg] of [
  ['oh-package.json5', rootOhPkg],
  ['entry/oh-package.json5', entryOhPkg],
]) {
  if (!pkg) continue
  for (const field of ['dependencies', 'devDependencies']) {
    const deps = pkg[field]
    if (deps === undefined) continue
    if (deps === null || typeof deps !== 'object' || Array.isArray(deps)) {
      fail('notices', `${label} ${field} must be an object`)
      continue
    }
    for (const depName of Object.keys(deps)) {
      if (!noticesText.includes(depName)) {
        fail('notices', `${label} ${field} entry '${depName}' is missing from ${rel(noticesPath)}`)
      }
    }
  }
}

if (errors.length > 0) {
  console.error(`harmony project check failed: ${errors.length} problem(s)`)
  for (const error of errors) console.error(`  ${error}`)
  process.exit(1)
}

console.log(`harmony project check passed: ${STRING_LOCALES.length} locales, ${COLOR_VARIANTS.length} color variants`)
