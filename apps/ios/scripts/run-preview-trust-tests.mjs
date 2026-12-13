// Run only on an authorized, booted, disposable iPhone Simulator. This guard is not authorization.
// Usage: node apps/ios/scripts/run-preview-trust-tests.mjs --owned-simulator UUID --evidence NEW_DIR [--only XCTestIdentifier]
// Local runs also set DSH_PREVIEW_LOCAL_OWNED_SIMULATOR=UUID. CI must allocate its own fresh UUID.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { X509Certificate, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const host = '127.0.0.1';
const args = process.argv.slice(2);
function take(flag) {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  return args.splice(index, 2)[1];
}
const udid = take('--owned-simulator');
const evidenceArg = take('--evidence');
const only = take('--only');
assert(args.length === 0 && udid && evidenceArg, 'Pass --owned-simulator UUID and --evidence NEW_DIR');
assert(/^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(udid), 'An exact Simulator UDID is required');
assert(process.env.CI === 'true' || udid === process.env.DSH_PREVIEW_LOCAL_OWNED_SIMULATOR,
  'Local runs require DSH_PREVIEW_LOCAL_OWNED_SIMULATOR to match the explicitly authorized --owned-simulator UUID');
assert(!only || /^DSHMobilePreviewTests\/[A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)?$/.test(only), 'Invalid focused test identifier');

function checked(bin, argv, options = {}) {
  const result = spawnSync(bin, argv, { encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024, ...options });
  if (result.error || result.signal || result.status !== 0) {
    throw new Error(`${bin} ${argv[0]}: exit=${result.status} signal=${result.signal}\n${result.error ?? result.stderr}`);
  }
  return result.stdout;
}

function requireOwnedSimulator() {
  const devices = JSON.parse(checked('/usr/bin/xcrun', ['simctl', 'list', 'devices', '--json']));
  const matches = Object.entries(devices.devices).flatMap(([runtime, entries]) => entries
    .filter(device => device.udid === udid && device.isAvailable && device.state === 'Booted' &&
      device.deviceTypeIdentifier?.startsWith('com.apple.CoreSimulator.SimDeviceType.iPhone-'))
    .map(() => runtime));
  assert(matches.length === 1 && matches[0].startsWith('com.apple.CoreSimulator.SimRuntime.iOS-'),
    'The exact owned available iPhone Simulator must already be booted');
  return Number(matches[0].split('-')[1]);
}
// Older UIKit does not activate these alert buttons through the hosted AT driver.
// Only the owned legacy Simulator receives HID input; 27+ uses in-process AT.
const tapToken = requireOwnedSimulator() < 27 ? randomUUID() : '';
if (tapToken) assert(checked('idb', ['ui', 'tap', '--help']).includes('--udid'), 'Legacy Simulator tests require idb ui tap with --udid');

const evidence = resolve(process.cwd(), evidenceArg);
mkdirSync(evidence, { mode: 0o700 });
const scratch = mkdtempSync(join(evidence, 'secrets-'));
const derived = join(evidence, 'DerivedData');
const resultBundle = join(evidence, 'tests.xcresult');
const destination = `platform=iOS Simulator,id=${udid}`;
const fixtureName = `DSH Preview ${randomUUID()}`;
const running = new Set();
const servers = [];
const connections = new Set();
let interrupted;
function interrupt(signal) {
  interrupted = signal;
  for (const child of running) child.kill('SIGTERM');
}
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);

async function run(bin, argv, name, maxMs = 300_000, onLine) {
  if (interrupted) throw new Error(`Interrupted by ${interrupted}`);
  const file = openSync(join(evidence, `${name}.log`), 'wx', 0o600);
  let child;
  try {
    child = spawn(bin, argv, { cwd: repo, stdio: onLine ? ['ignore', 'pipe', 'pipe'] : ['ignore', file, file] });
  } finally {
    if (!onLine || !child) closeSync(file);
  }
  if (onLine) {
    for (const stream of [child.stdout, child.stderr]) {
      let partial = '';
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        writeSync(file, chunk);
        const lines = (partial + chunk).split('\n');
        partial = lines.pop();
        for (const line of lines) onLine(line);
      });
    }
  }
  running.add(child);
  console.log(`$ ${[bin, ...argv].map(arg => JSON.stringify(arg)).join(' ')}`);
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    child.kill('SIGTERM');
  }, maxMs);
  let killDeadline;
  const [code, signal] = await new Promise(done => {
    child.on('error', error => console.error(`Spawn error: ${error.message}`));
    child.once('close', (...result) => done(result));
    child.once('spawn', () => {
      killDeadline = setTimeout(() => child.kill('SIGKILL'), maxMs + 5_000);
      if (interrupted) child.kill('SIGTERM');
    });
  }).finally(() => {
    if (onLine) closeSync(file);
    clearTimeout(deadline);
    clearTimeout(killDeadline);
    running.delete(child);
  });
  console.log(`${name}: exit=${code}, signal=${signal ?? 'none'}, timeout=${timedOut}`);
  if (code !== 0 || signal || timedOut || interrupted) throw new Error(`${name} failed; see ${name}.log`);
}

// The hosted test reports the observed button center on stdout, not via a
// network endpoint. Only accept this run's token, and dispatch each marker once.
const tapMarker = new RegExp(`^DSH_PREVIEW_TEST_TAP ${tapToken} ([A-F0-9-]{36}) ([0-9]{1,4}) ([0-9]{1,4})$`);
const receivedTaps = new Set();
let pendingTaps = Promise.resolve();
let tapError;
function observeLegacyTap(line) {
  const marker = tapMarker.exec(line.trim());
  if (!marker || receivedTaps.has(marker[1])) return;
  const [, request, x, y] = marker;
  receivedTaps.add(request);
  pendingTaps = pendingTaps.then(async () => {
    if (tapError) return;
    // Explicit UDID on every command. Never let idb choose a device by default.
    requireOwnedSimulator();
    await run('idb', ['ui', 'tap', '--udid', udid, x, y], `legacy-tap-${request}`, 8_000);
  }).catch(error => { tapError = error; });
}

function openssl(...argv) {
  return checked('/usr/bin/openssl', argv, { cwd: scratch });
}

function issueCertificates() {
  function root(name, commonName) {
    writeFileSync(join(scratch, `${name}.conf`), `[req]\ndistinguished_name=dn\nx509_extensions=root\n[dn]\n[root]\n` +
      'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n');
    openssl('req', '-new', '-x509', '-nodes', '-newkey', 'rsa:2048', '-sha256', '-days', '7',
      '-config', `${name}.conf`, '-subj', `/CN=${commonName}`, '-keyout', `${name}.key`, '-out', `${name}.pem`);
    writeFileSync(join(scratch, `${name}.index`), '');
    writeFileSync(join(scratch, `${name}.serial`), '0100\n');
    mkdirSync(join(scratch, `${name}-issued`));
    writeFileSync(join(scratch, `${name}-ca.conf`), `[ca]\ndefault_ca=fixture\n[fixture]\n` +
      `database=${name}.index\nserial=${name}.serial\nnew_certs_dir=${name}-issued\ncertificate=${name}.pem\nprivate_key=${name}.key\n` +
      'default_md=sha256\npolicy=fixture_dn\nunique_subject=no\n[fixture_dn]\ncommonName=supplied\n');
  }
  const time = Date.now();
  const day = 86_400_000;
  const stamp = delta => new Date(time + delta).toISOString().slice(2, 19).replace(/\D/g, '') + 'Z';
  function leaf(name, issuer, ip, end = 2 * day) {
    // Expired leaf was valid yesterday; all other leaf usages and identity are unchanged.
    writeFileSync(join(scratch, `${name}.conf`), '[tls]\nbasicConstraints=critical,CA:FALSE\n' +
      'keyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' +
      `subjectAltName=IP:${ip}\nauthorityKeyIdentifier=keyid\nsubjectKeyIdentifier=hash\n`);
    openssl('req', '-new', '-nodes', '-newkey', 'rsa:2048', '-sha256', '-config', 'trusted.conf',
      '-subj', `/CN=${host}`, '-keyout', `${name}.key`, '-out', `${name}.csr`);
    openssl('ca', '-batch', '-notext', '-config', `${issuer}-ca.conf`, '-extfile', `${name}.conf`, '-extensions', 'tls',
      '-startdate', stamp(-2 * day), '-enddate', stamp(end), '-in', `${name}.csr`, '-out', `${name}.pem`);
  }
  root('trusted', fixtureName);
  root('untrusted-root', `${fixtureName} Untrusted`);
  leaf('valid', 'trusted', host);
  leaf('untrusted', 'untrusted-root', host);
  leaf('mismatch', 'trusted', '127.0.0.2');
  leaf('expired', 'trusted', host, -day);

  const cert = name => readFileSync(join(scratch, `${name}.pem`));
  for (const [name, issuer, ip, expired] of [
    ['valid', 'trusted', host, false], ['untrusted', 'untrusted-root', host, false],
    ['mismatch', 'trusted', '127.0.0.2', false], ['expired', 'trusted', host, true],
  ]) {
    const x509 = new X509Certificate(cert(name));
    const ca = new X509Certificate(cert(issuer));
    assert(ca.ca && !x509.ca && x509.checkIssued(ca) && x509.verify(ca.publicKey));
    assert.equal(x509.checkIP(ip), ip);
    assert.equal(Boolean(x509.checkIP(host)), name !== 'mismatch');
    assert(new Date(x509.validFrom).getTime() < time);
    assert.equal(new Date(x509.validTo).getTime() < time, expired);
    assert(x509.keyUsage.includes('1.3.6.1.5.5.7.3.1'), 'Leaf must advertise serverAuth');
  }
  return { cert, key: name => readFileSync(join(scratch, `${name}.key`)) };
}

const documents = new Set([
  '/', '/__preview/canary', '/__preview/redirect-local', '/__preview/local', '/__preview/redirect-foreign',
  '/__preview/foreign', '/__preview/frame', '/__preview/frame-driver', '/__preview/top-target', '/__preview/attachment',
  '/__preview/binary', '/__preview/window-target', '/__preview/download-target', '/__preview/form',
  '/__preview/form-result', '/__preview/set-cookie', '/__preview/cookie-echo', '/__preview/disconnect', '/mobile-access/pair',
  '/__preview/file-panel-held', '/__preview/retirement-probe', '/__preview/retirement-navigation',
  '/__preview/basic-auth', '/__preview/form-unavailable', '/__preview/form-unavailable/result',
]);
const counters = [];
const origins = {};
let pairingStatus = 404;
// The `unavailable` role's root: 503, as a reverse proxy answers while the gateway starts,
// until a test switches it to 200, or to 401 with an HTTP Basic challenge.
let unavailableRoot = 503;
const cookie = 'dsh_preview_fixture=' + randomUUID();
const heldFilePanelResponses = new Set();

function handle(role, req, res) {
  const path = new URL(req.url, `http://${host}`).pathname;
  const method = req.method;
  const headers = { 'Cache-Control': 'no-store' };
  function send(status, type, body, extra = {}) {
    res.writeHead(status, { ...headers, 'Content-Type': type, ...extra });
    res.end(body);
  }
  const html = (title, body = '', status = 200, extra) => send(status, 'text/html; charset=utf-8',
    `<!doctype html><title>${title}</title>${body}`, extra);
  const redirect = target => send(302, 'text/plain', '', { Location: target });
  if (documents.has(path)) counters.push({ role, path, method, destination: req.headers['sec-fetch-dest'] ?? null });

  const enrolledDocument = () => html('Enrolled', `<iframe src="${origins.foreign}/__preview/frame"></iframe>` +
    '<iframe name="driver" src="/__preview/frame-driver"></iframe>' +
    '<a id="download" download="fixture.html" href="/__preview/download-target">Download</a>');
  const basicChallenge = () => html('Unauthorized', '', 401, { 'WWW-Authenticate': 'Basic realm="DSH Preview Fixture"' });
  if ((role === 'enrolled' || role === 'foreign') && method === 'GET' && path === '/__preview/cookie-echo') {
    const authenticated = (req.headers.cookie ?? '').split(/;\s*/).includes(cookie);
    return html(authenticated ? 'Authenticated' : 'Unauthenticated', '', authenticated ? 200 : 401);
  }
  if (role === 'unavailable') {
    if (method === 'POST' && /^\/__preview\/control\/root\/(?:200|401|503)$/.test(path)) {
      unavailableRoot = Number(path.slice(-3));
      return send(204, 'text/plain', '');
    }
  }
  // Stateless on every role: failures a gateway can answer at the HTTP layer.
  if (method === 'GET' && path === '/__preview/basic-auth') return basicChallenge();
  if (method === 'GET' && path === '/__preview/form-unavailable') {
    return html('Fixture Form', '<form method="post" action="/__preview/form-unavailable/result"><button>Continue</button></form>');
  }
  if (method === 'POST' && path === '/__preview/form-unavailable/result') return html('Unavailable', '', 503, { 'Retry-After': '1' });
  // `unavailable` serves the enrolled documents behind a reverse proxy that fails its root.
  if (role === 'enrolled' || role === 'unavailable') {
    switch (`${method} ${path}`) {
      case 'GET /':
        if (role === 'unavailable' && unavailableRoot === 401) return basicChallenge();
        if (role === 'unavailable' && unavailableRoot !== 200) return html('Unavailable', '', unavailableRoot, { 'Retry-After': '1' });
        return enrolledDocument();
      case 'GET /__preview/frame-driver':
        return html('Frame Driver', `<a id="go" target="_top" href="${origins.foreign}/__preview/top-target">Go</a>`);
      case 'GET /__preview/redirect-local': return redirect('/__preview/local');
      case 'GET /__preview/local': return html('Same Origin');
      case 'GET /__preview/window-target': return html('New Window');
      case 'GET /__preview/download-target': return html('Download');
      case 'GET /__preview/redirect-foreign': return redirect(`${origins.foreign}/__preview/foreign`);
      case 'GET /__preview/attachment': return html('Attachment', '', 200, { 'Content-Disposition': 'attachment; filename="fixture.html"' });
      case 'GET /__preview/binary': return send(200, 'application/x-dsh-test-blob', 'fixture only');
      case 'GET /__preview/form': return html('Fixture Form', '<form method="post" action="/__preview/form-result"><button>Continue</button></form>');
      case 'POST /__preview/form-result': return html('Posted');
      case 'GET /__preview/file-panel': return html('Preview File Fixture',
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<label>Attach fixture file <input id="files" type="file" multiple></label>' +
        '<iframe src="/__preview/panel-frame"></iframe>');
      case 'GET /__preview/panel-frame': return html('Preview Frame Fixture',
        '<input id="frame-file" type="file"><script>' +
        'window.askFromFrame = () => window.confirm("Fixture subframe confirmation");' +
        'window.chooseFromFrame = () => document.getElementById("frame-file").click();' +
        'document.getElementById("frame-file").oncancel = () => { window.fileRefused = true; };' +
        '</script>');
      case 'GET /__preview/file-panel-held': {
        const release = () => html('Preview Replacement Fixture', '<p>Replacement document</p>');
        heldFilePanelResponses.add(release);
        res.once('close', () => heldFilePanelResponses.delete(release));
        return;
      }
      case 'POST /__preview/file-panel-release': {
        if (heldFilePanelResponses.size !== 1) return send(409, 'text/plain', 'Expected one held document');
        for (const release of heldFilePanelResponses) release();
        heldFilePanelResponses.clear();
        return send(204, 'text/plain', '');
      }
      case 'GET /__preview/location': return html('Preview Location Fixture',
        '<p id="fixture-ready">Gateway document loaded</p><a href="/__preview/local">Continue to fixture page</a>');
      // Dedicated to testOwnerRetirementEndsThePagesScript: counted, requested by no other test.
      case 'GET /__preview/retirement-probe': return send(204, 'text/plain', '');
      case 'GET /__preview/retirement-navigation': return html('Retired Navigation');
      case 'GET /__preview/set-cookie': return html('Seeded', '', 200,
        { 'Set-Cookie': `${cookie}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=300` });
      case 'GET /__preview/disconnect': return res.destroy();
      case 'GET /mobile-access/pair': return html(pairingStatus === 200 ? 'Pairing Open' : 'Pairing Closed', '', pairingStatus);
      case 'GET /__preview/control/counts': return send(200, 'application/json', JSON.stringify(counters));
      case 'POST /__preview/control/pairing/200': pairingStatus = 200; return send(204, 'text/plain', '');
      case 'POST /__preview/control/pairing/404': pairingStatus = 404; return send(204, 'text/plain', '');
      default: break;
    }
  }
  if (role === 'foreign') {
    if (path === '/__preview/frame') return html('Frame');
    if (path === '/__preview/foreign' || path === '/__preview/top-target') return html('Foreign Document');
  }
  if (path === '/__preview/canary') return html('TLS Canary');
  return html('Not Found', '', 404);
}

async function serve(role, identities, certName) {
  const handler = (req, res) => handle(role, req, res);
  const server = certName
    ? https.createServer({ key: identities.key(certName), cert: identities.cert(certName), minVersion: 'TLSv1.2' }, handler)
    : http.createServer(handler);
  // Keep connections owned and spurious browser connections out of document evidence.
  servers.push(server);
  server.on('connection', socket => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  server.listen(0, host);
  await once(server, 'listening');
  origins[role] = `${certName ? 'https' : 'http'}://${host}:${server.address().port}`;
}

function probe(origin, ca) {
  return new Promise((done, fail) => {
    const req = https.get(`${origin}/__preview/canary`, { ca, agent: false }, res => {
      res.resume();
      res.on('error', fail);
      res.on('end', () => done(res.statusCode));
    });
    req.setTimeout(5_000, () => req.destroy(new Error('fixture handshake timed out')));
    req.on('error', fail);
  });
}

async function closeServers() {
  const draining = Promise.all(servers.filter(server => server.listening).map(server => new Promise((done, fail) => {
    server.close(error => error ? fail(error) : done());
  })));
  const sockets = Array.from(connections, socket => {
    const closed = new Promise(done => socket.once('close', done));
    socket.destroy();
    return closed;
  });
  await Promise.all([draining, ...sockets]);
}

function runB5LocaleAudit() {
  // B5: source-versus-catalog audit. Every String(localized:) key in
  // apps/ios/DSHMobilePreview/*.swift must exist in Localizable.xcstrings with
  // a non-empty value in each of the eight locales, and the camera purpose key
  // must exist in InfoPlist.xcstrings in all eight. Fail the lane on mismatch.
  const locales = ['it', 'en', 'zh', 'ja', 'ko', 'es', 'fr', 'de'];
  // Extract source keys with a tolerant quote parser (source uses double quotes).
  const sourceDir = 'apps/ios/DSHMobilePreview';
  const sourceKeys = new Set();
  for (const file of readdirSync(sourceDir).filter(f => f.endsWith('.swift'))) {
    const text = readFileSync(join(sourceDir, file), 'utf8');
    for (const match of text.matchAll(/String\(localized:\s*"([^"]+)"/g)) sourceKeys.add(match[1]);
  }
  const localizable = JSON.parse(readFileSync(join(sourceDir, 'Localizable.xcstrings'), 'utf8'));
  const missing = [];
  for (const key of sourceKeys) {
    const entry = localizable.strings[key];
    if (!entry) { missing.push(`key not in catalog: ${key}`); continue; }
    for (const locale of locales) {
      const value = entry.localizations?.[locale]?.stringUnit?.value ?? '';
      if (!String(value).trim()) missing.push(`empty ${locale} value for ${key}`);
    }
  }
  for (const key of Object.keys(localizable.strings)) {
    if (!sourceKeys.has(key)) missing.push(`catalog key with no source: ${key}`);
  }
  const infoPlist = JSON.parse(readFileSync(join(sourceDir, 'InfoPlist.xcstrings'), 'utf8'));
  const purpose = infoPlist.strings['NSCameraUsageDescription'];
  if (!purpose) missing.push('camera purpose missing in InfoPlist.xcstrings');
  else for (const locale of locales) {
    const value = purpose.localizations?.[locale]?.stringUnit?.value ?? '';
    if (!String(value).trim()) missing.push(`empty ${locale} camera purpose`);
  }
  if (missing.length) throw new Error(`B5 locale audit failed (${missing.length} mismatch/es): ${missing.slice(0, 8).join('; ')}`);
  console.log(`B5 locale audit: ${sourceKeys.size} source keys verified in all 8 locales`);
}

function resultSummary() {
  runB5LocaleAudit();
  const json = JSON.parse(checked('/usr/bin/xcrun', ['xcresulttool', 'get', 'test-results', 'tests', '--path', resultBundle]));
  writeFileSync(join(evidence, 'test-results.json'), JSON.stringify(json, null, 2));
  const visit = nodes => (nodes ?? []).flatMap(node => [node, ...visit(node.children)]);
  const results = visit(json.testNodes).filter(node => node.nodeType === 'Test Case');
  // Keep the full count in step with the pure-lane exclusions and both iOS shell guides.
  const EXPECTED_TOTAL = 92;
  const requiredCases = [
    'testOnlyEnrolledMainNavigationDispatches', 'testTLSUsesPlatformTrust', 'testForeignRedirectResponseOnlyNegativeControl',
    // Later regressions named by the wave: History API, file panel, retirement.
    'testFragmentAfterHistoryRewriteKeepsLiveDocument', 'testConfiguredWebViewUsesNativeFileDelegate',
    'testOwnerRetirementEndsThePagesScript', 'testConfirmedForgetRemovesStoreAndReturnsToSetup',
    'testProductionNewWindowShowsRefusalNotice', 'testAcceptedTransitionPrecedesCommitAndLateResponseCannotOfferRetry',
    'testExternalLinkPolicyHandoffAndRefusalBoundaries',
    'testExternalLinkConfirmationPresenterRefusesInactiveBusyOrOffWindowOwner',
    'testUserTappedExternalLinksOpenExternallyWhileProgrammaticAndNonWebSchemesRefuse',
    'testProductionExternalLinksHandOffToSafariWhileProgrammaticAndNonWebRefuse',
    'testRefusalNoticeShowsDismissAndClearsWithoutReloading',
    'testSetupValidationNoticeDoesNotShowDismissButton',
    'testLiveSameURLNavigationOwnsItsCommitAndFailure', 'testHistoryTraversalMeasurement',
    'testShellAlertPresentedWhileInactiveIsCoveredImmediately', 'testConsecutiveConfirmationsEachPresentTheirOwnAlert',
    'testChooserCancelThenConfirmationPresentsTheConfirmation', 'testConfirmationThenChooserPresentsTheChooser',
    'testTestHostLaunchIsIsolatedFromProductionEnrollment',
    'testHealthyGatewaySettingsKeepsTheDocumentAndCollapsesChrome', 'testRetryableFailureOffersGatewaySettingsWithTheCanonicalOrigin',
    'testGatewaySettingsCoalescesDeferredAndWarmRequestsWithoutExposingSetup', 'testGatewaySettingsAndConfirmationAreCoveredUntilActive',
    'testFailedForgetWhileOfflineKeepsSettingsAndRetryBeforeFirstCommit',
    'testExternalHandoffRefusesURLsWithUserInfo',
    'testRefusalBeforeAnyDocumentCommitsOffersGatewaySettingsInsteadOfDismiss',
    'testScenePrivacyOverlayCoversShellAlertsWithoutMutatingAlertHierarchy',
    'testWindowFallbackOverlayCoversAlertsWhenNoWindowSceneExists',
    'testScenePrivacyOverlayCoversLivePageConfirmationAndSettingsWithoutReloading',
    'testStorageDefaultLimitsRejectOutOfBudgetFilesCountsAndPixelsWithoutResidue',
    'testCIImageBackedPhotoRendersOffMainNormalizesOrientationStripsMetadataAndEnforcesBounds',
    'testSecurityScopedResourceLifetimeAcrossSuccessErrorAndCancellation',
    'testAsyncStagingRunsOffMainActorAndHandlesCancellationAndRetirementCleanly',
    'testAttachmentPickerOpensOriginalDocuments',
  ];
  const nonPassed = results.filter(node => node.result !== 'Passed');
  assert(results.length > 0 && nonPassed.length === 0, `No tests found or not all fixture-lane tests passed: ${nonPassed.map(n => `${n.name} (${n.result})`).join(', ')}`);
  if (!only) {
    // A change in the count must fail visibly (B4).
    assert.equal(results.length, EXPECTED_TOTAL, `Expected ${EXPECTED_TOTAL} tests, executed ${results.length}: a new test was added or one silently never executed — update EXPECTED_TOTAL and the guides' counts`);
    for (const name of requiredCases) {
      assert(results.some(node => node.name === `${name}()` || node.name === name), `Required test not run: ${name}`);
    }
  }
}

try {
  await run('/usr/bin/xcodebuild', [
    'build-for-testing', '-project', 'apps/ios/DSHMobilePreview.xcodeproj', '-scheme', 'DSHMobilePreview',
    '-destination', destination, '-derivedDataPath', derived, '-parallel-testing-enabled', 'NO', 'CODE_SIGNING_ALLOWED=NO',
  ], 'build-for-testing');

  const identities = issueCertificates();
  for (const [role, certName] of [
    ['enrolled', 'valid'], ['foreign', 'valid'], ['untrusted', 'untrusted'], ['mismatch', 'mismatch'], ['expired', 'expired'], ['cleartext', null],
    ['unavailable', 'valid'],
  ]) await serve(role, identities, certName);
  assert.equal(await probe(origins.enrolled, identities.cert('trusted')), 200);
  assert.equal(await probe(origins.foreign, identities.cert('trusted')), 200);
  assert.equal(await probe(origins.untrusted, identities.cert('untrusted-root')), 200);
  assert.equal(await probe(origins.unavailable, identities.cert('trusted')), 200);
  for (const [role, code] of [
    ['untrusted', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'], ['mismatch', 'ERR_TLS_CERT_ALTNAME_INVALID'], ['expired', 'CERT_HAS_EXPIRED'],
  ]) {
    await assert.rejects(probe(origins[role], identities.cert('trusted')), { code });
    console.log(`Host certificate control ${role}: ${code}`);
  }

  const caPath = join(scratch, 'trusted.pem');
  requireOwnedSimulator();
  console.log(`Installing generated CA ${fixtureName} (${new X509Certificate(identities.cert('trusted')).fingerprint256}) only in ${udid}`);
  await run('/usr/bin/xcrun', ['simctl', 'keychain', udid, 'add-root-cert', caPath], 'add-root-cert', 30_000);

  const products = join(derived, 'Build', 'Products');
  const testRuns = readdirSync(products).filter(file => file.endsWith('.xctestrun'));
  assert.equal(testRuns.length, 1, 'Expected exactly one scratch xctestrun');
  // Keep __TESTROOT__ pointing at the build products, without editing the build-generated plist.
  const patched = join(products, 'fixture.xctestrun');
  const written = checked('/usr/bin/python3', ['-c', `
import json, plistlib, sys
source, out, endpoints, tap_token = sys.argv[1:]
with open(source, 'rb') as f:
    data = plistlib.load(f)
targets = [t for c in data['TestConfigurations'] for t in c['TestTargets'] if t['BlueprintName'] == 'DSHMobilePreviewTests']
assert len(targets) == 1, 'Expected exactly one hosted test target'
env = targets[0].setdefault('EnvironmentVariables', {})
assert 'DSH_PREVIEW_TRUST_REQUIRED' not in env and 'DSH_PREVIEW_FIXTURE_MAP' not in env
env['DSH_PREVIEW_TRUST_REQUIRED'] = '1'
env['DSH_PREVIEW_FIXTURE_MAP'] = json.dumps(json.loads(endpoints))
if tap_token:
    env['DSH_PREVIEW_LEGACY_TAP_TOKEN'] = tap_token
with open(out, 'xb') as f:
    plistlib.dump(data, f)
print('Required fixture map installed in hosted test target environment')
`, join(products, testRuns[0]), patched, JSON.stringify(origins), tapToken]);
  console.log(written.trim());
  try {
    await run('/usr/bin/xcodebuild', [
      'test-without-building', '-xctestrun', patched, '-destination', destination,
      '-parallel-testing-enabled', 'NO', '-resultBundlePath', resultBundle, 'CODE_SIGNING_ALLOWED=NO',
      ...(only ? [`-only-testing:${only}`] : []),
    ], 'test-without-building', 300_000, tapToken ? observeLegacyTap : undefined);
  } finally {
    await pendingTaps;
    if (tapError) throw tapError;
  }
  resultSummary();
} catch (error) {
  process.exitCode = 1;
  console.error(error);
} finally {
  try {
    await closeServers();
    writeFileSync(join(evidence, 'document-counts.json'), JSON.stringify(counters, null, 2));
  } finally {
    // rm only the private directory allocated by this invocation; never reset the Simulator keychain.
    const owned = realpathSync(scratch);
    assert.equal(owned, join(realpathSync(evidence), basename(scratch)));
    rmSync(owned, { recursive: true });
    console.log('Fixture listeners closed; scratch certificates and private keys removed. Generated CA, if installed, remains in the owned Simulator.');
  }
}
