import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const { checkIosPreviewEntitlements }: {
  checkIosPreviewEntitlements(entitlementsXml: string, projectText: string): void;
} = await import(new URL('../scripts/check-ios-preview-entitlements.mjs', import.meta.url).href);

const setting = 'CODE_SIGN_ENTITLEMENTS = DSHMobilePreview/DSHMobilePreview.entitlements;';
const entitlement = '<key>aps-environment</key><string>development</string>';
const plist = (body: string) => `<plist version="1.0"><dict>${body}</dict></plist>`;

function project({ debug = setting, release = setting, tests = '' } = {}) {
  return `// !$*UTF8*$!
{
  rootObject = PROJECT;
  objects = {
    PROJECT = { isa = PBXProject; targets = (APP, TESTS,); };
    APP = { isa = PBXNativeTarget; name = DSHMobilePreview;
      productType = "com.apple.product-type.application"; buildConfigurationList = APP_CONFIGS; };
    TESTS = { isa = PBXNativeTarget; name = DSHMobilePreviewTests;
      productType = "com.apple.product-type.bundle.unit-test"; buildConfigurationList = TEST_CONFIGS; };
    APP_CONFIGS = { isa = XCConfigurationList; buildConfigurations = (APP_DEBUG, APP_RELEASE,); };
    TEST_CONFIGS = { isa = XCConfigurationList; buildConfigurations = (TEST_DEBUG, TEST_RELEASE,); };
    APP_DEBUG = { isa = XCBuildConfiguration; name = Debug; buildSettings = { ${debug} }; };
    APP_RELEASE = { isa = XCBuildConfiguration; name = Release; buildSettings = { ${release} }; };
    TEST_DEBUG = { isa = XCBuildConfiguration; name = Debug; buildSettings = { ${tests} }; };
    TEST_RELEASE = { isa = XCBuildConfiguration; name = Release; buildSettings = { ${tests} }; };
  };
}
`;
}

test('the checked-in app links its development entitlement in both configurations', () => {
  const xml = readFileSync(new URL('../apps/ios/DSHMobilePreview/DSHMobilePreview.entitlements', import.meta.url), 'utf8');
  const source = readFileSync(new URL('../apps/ios/DSHMobilePreview.xcodeproj/project.pbxproj', import.meta.url), 'utf8');
  expect(() => checkIosPreviewEntitlements(xml, source)).not.toThrow();
});

test('accepts linked settings with quoted values and harmless comments', () => {
  const xml = plist(`<!-- ignored: ${entitlement} -->${entitlement}`);
  const source = project({ debug: 'CODE_SIGN_ENTITLEMENTS = "DSHMobilePreview/DSHMobilePreview.entitlements"; /* note */' });
  expect(() => checkIosPreviewEntitlements(xml, source)).not.toThrow();
});

test.each([
  ['production', entitlement.replace('development', 'production')],
  ['duplicate', entitlement.repeat(2)],
  ['missing', ''],
  ['commented-out', `<!-- ${entitlement} -->`],
  ['nested', `<key>decoy</key><dict>${entitlement}</dict>`],
  ['non-string', '<key>aps-environment</key><true/>'],
] as const)('rejects a %s aps-environment', (_variant, body) => {
  expect(() => checkIosPreviewEntitlements(plist(body), project())).toThrow(/aps-environment/);
});

test.each([
  ['missing in Release', { release: '' }],
  ['commented out in Release', { release: `/* ${setting} */` }],
  ['present only on the test target', { debug: '', release: '', tests: setting }],
  ['wrong in Debug', { debug: 'CODE_SIGN_ENTITLEMENTS = Other.entitlements;' }],
  ['duplicated in Debug', { debug: `${setting} ${setting}` }],
  ['overridden by SDK in Release', { release: `${setting} "CODE_SIGN_ENTITLEMENTS[sdk=iphoneos*]" = Other.entitlements;` }],
] as const)('rejects an entitlement path %s', (_variant, settings) => {
  expect(() => checkIosPreviewEntitlements(plist(entitlement), project(settings))).toThrow(/CODE_SIGN_ENTITLEMENTS/);
});

test('rejects ambiguous Debug configuration linkage', () => {
  const source = project().replace('(APP_DEBUG, APP_RELEASE,)', '(APP_DEBUG, APP_DEBUG, APP_RELEASE,)');
  expect(() => checkIosPreviewEntitlements(plist(entitlement), source)).toThrow(/Debug/);
});
