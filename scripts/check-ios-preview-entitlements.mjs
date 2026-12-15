import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const targetName = 'DSHMobilePreview';
const setting = 'CODE_SIGN_ENTITLEMENTS';
const entitlementPath = 'DSHMobilePreview/DSHMobilePreview.entitlements';
const projectPath = 'DSHMobilePreview.xcodeproj/project.pbxproj';

class CheckFailure extends Error {}

// This source plist must contain just one literal entitlement. Accept Xcode's
// normal XML prolog and comments, but do not expand entities or accept a second key.
const space = String.raw`[ \t\r\n]*`;
const xmlGap = `${space}(?:<!--(?:(?!--)[\\s\\S])*-->${space})*`;
const declaration = String.raw`<\?xml[ \t]+version="1\.0"(?:[ \t]+encoding="UTF-8")?[ \t]*\?>`;
const doctype = String.raw`<!DOCTYPE\s+plist\s+PUBLIC\s+"-//Apple//DTD PLIST 1\.0//EN"\s+"http://www\.apple\.com/DTDs/PropertyList-1\.0\.dtd"\s*>`;
const entitlementXml = new RegExp(`^\\uFEFF?(?:${declaration})?${xmlGap}(?:${doctype}${xmlGap})?` +
  `<plist[ \\t]+version="1\\.0"${space}>${xmlGap}<dict>${xmlGap}` +
  `<key>aps-environment</key>${xmlGap}<string>development</string>${xmlGap}</dict>${xmlGap}</plist>${xmlGap}$`);

// project.pbxproj is an OpenStep plist. Parse its dictionaries and arrays so
// comments, string literals, and settings on unrelated targets cannot match.
function parseProject(text) {
  const lexer = /\s+|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|("(?:\\[\s\S]|[^"\\])*"|[{}()=;,]|(?:(?!\/[*\/])[\w.$/+:\-])+)/y;
  const invalid = () => new CheckFailure('Invalid Xcode project structure.');
  function next() {
    while (lexer.lastIndex < text.length) {
      const match = lexer.exec(text);
      if (!match) throw invalid();
      if (match[1] !== undefined) return match[1];
    }
  }
  let token = next();
  function take(expected) {
    if (expected !== undefined && token !== expected) throw invalid();
    const current = token;
    token = next();
    return current;
  }
  function scalar() {
    const raw = take();
    if (raw?.startsWith('"')) return raw.slice(1, -1);
    if (!raw || /^[{}()=;,]$/.test(raw)) throw invalid();
    return raw;
  }
  function value() {
    if (token === '{') {
      take('{');
      const entries = new Map();
      while (token !== '}') {
        const key = scalar();
        // OpenStep permits quoted keys; reject escaped keys rather than
        // overlooking escapes that could alias a second structural key.
        if (key.includes('\\')) throw invalid();
        if (entries.has(key)) throw new CheckFailure(key === setting
          ? `Duplicate ${setting} in Xcode project.` : 'Duplicate key in Xcode project.');
        take('=');
        entries.set(key, value());
        take(';');
      }
      take('}');
      return entries;
    }
    if (token === '(') {
      take('(');
      const items = [];
      while (token !== ')') {
        items.push(value());
        if (token !== ')') take(',');
      }
      take(')');
      return items;
    }
    return scalar();
  }
  const project = value();
  if (!(project instanceof Map) || token !== undefined) throw invalid();
  return project;
}

/** Check the source files only; unsigned Simulator builds have no embedded APNs entitlement. */
export function checkIosPreviewEntitlements(entitlementsXml, projectText) {
  if (!entitlementXml.test(entitlementsXml)) {
    throw new CheckFailure('Expected exactly one aps-environment entitlement with the string value development.');
  }

  const project = parseProject(projectText);
  const objects = project.get('objects');
  function lookup(ref, isa) {
    const object = typeof ref === 'string' && objects instanceof Map ? objects.get(ref) : undefined;
    if (!(object instanceof Map) || (isa && object.get('isa') !== isa)) {
      throw new CheckFailure('Invalid Xcode project object reference.');
    }
    return object;
  }
  function references(list, isa) {
    if (!Array.isArray(list)) throw new CheckFailure('Invalid Xcode project reference list.');
    return list.map(ref => lookup(ref, isa));
  }
  function nameIs(object, name) {
    const value = object.get('name');
    if (typeof value !== 'string' || value.includes('\\')) throw new CheckFailure('Invalid Xcode target or configuration name.');
    return value === name;
  }

  const root = lookup(project.get('rootObject'), 'PBXProject');
  const apps = references(root.get('targets')).filter(target => nameIs(target, targetName));
  const [app] = apps;
  if (apps.length !== 1 || app.get('isa') !== 'PBXNativeTarget' ||
      app.get('productType') !== 'com.apple.product-type.application') {
    throw new CheckFailure(`Expected exactly one ${targetName} application target.`);
  }
  const list = lookup(app.get('buildConfigurationList'), 'XCConfigurationList');
  const configs = references(list.get('buildConfigurations'), 'XCBuildConfiguration');
  for (const name of ['Debug', 'Release']) {
    const matches = configs.filter(config => nameIs(config, name));
    if (matches.length !== 1) throw new CheckFailure(`Expected exactly one ${targetName} ${name} configuration.`);
    const settings = matches[0].get('buildSettings');
    if (!(settings instanceof Map) || settings.get(setting) !== entitlementPath ||
        [...settings.keys()].some(key => /^CODE_SIGN_ENTITLEMENTS\s*\[/.test(key))) {
      throw new CheckFailure(`${targetName} ${name} must set ${setting} to ${entitlementPath} without a conditional override.`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = relativePath => {
    try {
      return readFileSync(new URL(`../apps/ios/${relativePath}`, import.meta.url), 'utf8');
    } catch {
      throw new CheckFailure(`Could not read apps/ios/${relativePath}.`);
    }
  };
  try {
    checkIosPreviewEntitlements(read(entitlementPath), read(projectPath));
    console.log('iOS preview entitlement source and app target configurations match.');
  } catch (error) {
    console.error(`iOS preview entitlements: ${error instanceof CheckFailure ? error.message : 'Could not validate source metadata.'}`);
    process.exitCode = 1;
  }
}
