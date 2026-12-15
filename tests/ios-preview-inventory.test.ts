import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

const script = new URL('../apps/ios/scripts/preview-tests.mjs', import.meta.url)
const cli = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(script), ...args], { encoding: 'utf8' })
const { selectTests, verifyResults, verifyTestCases } = await import(script.href)

function ids(suite: string, ...methods: string[]) {
  return methods.map(method => `DSHMobilePreviewTests/${suite}/${method}`)
}

// Independent baseline: the former workflow excluded one whole class and 75 individual tests.
const excluded = [
  ...ids('GatewayWebNavigationTests',
    'testOnlyEnrolledMainNavigationDispatches',
    'testUserTappedExternalLinksOpenExternallyWhileProgrammaticAndNonWebSchemesRefuse',
    'testForeignRedirectResponseOnlyNegativeControl',
    'testTLSUsesPlatformTrust',
    'testNetworkFailureAfterValidTLSHasSafeRootRetry',
    'testRefusalsDoNotReplaceAcceptedDocument',
    'testPublishedFixturePairingAndCookieContract',
    'testAuthChallengeIsRefusedAsAnHTTPFailureWithRootRetry',
    'testLiveSameURLNavigationOwnsItsCommitAndFailure',
    'testAcceptedTransitionPrecedesCommitAndLateResponseCannotOfferRetry',
    'testSameDocumentRequiresDestinationFragment',
    'testHistoryTraversalMeasurement',
    'testFragmentAfterHistoryRewriteKeepsLiveDocument',
    'testReturningToOriginalURLWithFragmentAfterHistoryRewriteReplacesDocument',
    'testFoundationAndWebKitHostRepresentations'),
  ...ids('GatewayEnrollmentTests',
    'testConfirmedForgetRemovesStoreAndReturnsToSetup',
    'testConfirmedForgetWaitsForAViewThatIsStillRetained',
    'testConfirmedForgetWithANeverReleasedViewKeepsTombstoneAndRetry',
    'testRetryTapsDuringForgetCleanupStartNothing',
    'testOwnerRetiredDuringForgetCleanupRemovesDataWithoutRedrawing',
    'testForgetCannotRestoreRetiredEnrollment',
    'testFailedRetirementWriteDoesNotDisposeLiveEnrollment',
    'testSetupOnlyEnrolledAddressCanOpenTheFirstDocument',
    'testRetiredStoreActuallyDisappears',
    'testHealthyGatewaySettingsKeepsTheDocumentAndCollapsesChrome',
    'testRetryableFailureOffersGatewaySettingsWithTheCanonicalOrigin',
    'testGatewaySettingsCoalescesDeferredAndWarmRequestsWithoutExposingSetup',
    'testGatewaySettingsAndConfirmationAreCoveredUntilActive',
    'testGatewaySettingsAndForgetSucceedAfterPushGrant',
    'testFailedForgetWhileOfflineKeepsSettingsAndRetryBeforeFirstCommit'),
  ...ids('GatewayRecoveryTests',
    'testRetryReturnsToPairingPageExactlyOnce',
    'testHTTPFailureOnTheFirstLoadOffersOneRootGETAndNeverReplaysAPost',
    'testAuthChallengeOnTheFirstLoadOffersTheRootGET',
    'testRefusedRedirectLeavesTheRefusalAsTheFinalNotice',
    'testRefusalBeforeAnyDocumentCommitsOffersGatewaySettingsInsteadOfDismiss',
    'testRefusalNoticeShowsDismissAndClearsWithoutReloading',
    'testWarmResumeDoesNotLoad',
    'testTerminationEventWaitsForExplicitRetry',
    'testScenePrivacyOverlayCoversLivePageConfirmationAndSettingsWithoutReloading',
    'testAcceptedNavigationClearsInformationalStorageNotice'),
  ...ids('GatewayFilePanelTests',
    'testStreamingMediaAlwaysDenied',
    'testConfiguredWebViewUsesNativeFileDelegate',
    'testConfiguredWebViewConfirmReturnsChosenBooleanAndRejectsSubframe',
    'testProductionFileChooserCancelsOnProvisionalNavigation',
    'testProductionConfirmationLabelsOriginAndRetirementEndsTheDocument',
    'testDocumentCommitCancelsPanelOpenedByTheOldPageDuringProvisionalLoad',
    'testOwnerRetirementEndsThePagesScript',
    'testGeolocationReportsPermissionDeniedAndGatewayRemainsUsable',
    'testProductionNewWindowShowsRefusalNotice',
    'testProductionExternalLinksHandOffToSafariWhileProgrammaticAndNonWebRefuse',
    'testProductViewDisablesLinkPreviewAndLinkContextMenu',
    'testRetirementGuardBlocksLoopingForeignNavigations',
    'testShellAlertsAreCoveredWhileInactive',
    'testShellAlertPresentedWhileInactiveIsCoveredImmediately',
    'testConsecutiveConfirmationsEachPresentTheirOwnAlert',
    'testChooserCancelThenConfirmationPresentsTheConfirmation',
    'testConfirmationThenChooserPresentsTheChooser'),
  ...ids('PreviewConfigurationTests', 'testTestHostLaunchIsIsolatedFromProductionEnrollment'),
  ...ids('GatewayNotificationRouterTests',
    'testColdTapIsTheFirstLoad',
    'testLateWarmTapLoadsOnce',
    'testInactiveTapLoadsOnlyWhenActive',
    'testInvalidEnrollmentStatesDropPendingTap',
    'testWrongLegacyAndReenrolledTapsNeverForwardToCurrentGateway',
    'testActivationLoadsMatchingTapQueuedBehindStaleRecipient',
    'testWarmTapOpensInPlaceWithoutLoading',
    'testWarmTapFallsBackToOneLoadWhenThePageDeclines',
    'testTestNotificationAlwaysLoadsTheRoot',
    'testWarmTapWithASheetPresentedLoadsTheRootAndOnlyAsksThePageToDropItsTap',
    'testNewerWarmTapSupersedesAnOlderReply',
    'testDeclinedWarmTapStillFallsBackAfterTheSceneBecomesInactive',
    'testDeclinedWarmTapDoesNotLoadARetiredView',
    'testDeclinedReplyDuringForgetCleanupNeverLoads',
    'testDeclinedReplyForAReplacedEnrollmentNeverLoads',
    'testFallbackStartsWhileTheCancelReplyIsHeld',
    'testFailedFallbackLoadLeavesTheOldPageAskedToDropItsTap',
    'testNoCommittedDocumentMeansNoEvaluation',
    'testWarmTapDeclinesTruthyNonBooleanReplies',
    'testWarmTapDeclinesWhenThePageCallThrows',
    'testNewerMatchingTapQueuedWhileCoveredStopsTheOlderFallback',
    'testPendingTapForAnotherGrantDoesNotStopTheFallback',
    'testReplacedOwnerNeverLoadsFromAStaleReply',
    'testColdTapQueuedBeforeTheFirstLoadNeverAsksThePage',
    'testBothIngressOrdersProduceOneNavigation'),
  ...ids('GatewayPushBridgeTests',
    'testWarmActivationRetriesSilentRegistrationOnlyWithoutCachedToken',
    'testBridgeRejectsSubframesForeignOriginsAndMalformedMessages',
    'testProvisionalAndCommittedNavigationInvalidateOldReply',
    'testRetirementRemovesHandlerAndReleasesView',
    'testHostedSwitchReenrollRestartAndExplicitRetryRegistration',
    'testHostedPushConsentAlertCoveredByScenePrivacyOverlayAndCancelledOnNavigation',
    'testStaleOrCorruptEnrollmentRefusesNativeAlertAndOSPrompt'),
].sort()

const minimum = [
  ...ids('GatewayOriginTests',
    'testHTTPSAndEffectivePort',
    'testPairingRetryRequiresExactGETAndNeutralHTTPStatus',
    'testRefusesAmbiguityAndResubmissionButPreservesInFrameNavigation',
    'testExternalHandoffRefusesURLsWithUserInfo',
    'testExternalLinkPolicyHandoffAndRefusalBoundaries'),
  ...ids('GatewayWebNavigationTests',
    'testTLSUsesPlatformTrust', 'testOnlyEnrolledMainNavigationDispatches',
    'testForeignRedirectResponseOnlyNegativeControl', 'testPublishedFixturePairingAndCookieContract'),
  ...ids('GatewayRecoveryTests',
    'testHTTPFailureOnTheFirstLoadOffersOneRootGETAndNeverReplaysAPost',
    'testScenePrivacyOverlayCoversLivePageConfirmationAndSettingsWithoutReloading'),
  ...ids('PreviewConfigurationTests',
    'testSingleIPhoneSceneWithoutTransportExceptionsOrExternalSchemes',
    'testTestHostLaunchIsIsolatedFromProductionEnrollment'),
  ...ids('GatewayEnrollmentTests',
    'testMalformedIdentifiersFailClosedBeforeWebKit', 'testConfirmedForgetRemovesStoreAndReturnsToSetup',
    'testForgetCannotRestoreRetiredEnrollment'),
  ...ids('GatewayFilePanelTests',
    'testRetirementGuardBlocksLoopingForeignNavigations', 'testOnlyEnrolledMainFrameCanChooseFiles',
    'testStreamingMediaAlwaysDenied', 'testSecurityScopedResourceLifetimeAcrossSuccessErrorAndCancellation',
    'testProductionFileChooserCancelsOnProvisionalNavigation', 'testRetiredGuardRefusesUIRequests'),
  ...ids('GatewayPushBridgeTests',
    'testBridgeRejectsSubframesForeignOriginsAndMalformedMessages',
    'testSwitchAndReenrollRequireNativeConfirmationWithoutExposingCachedToken',
    'testRevokedOSAuthorizationWhileWaitingForTokenReturnsDenied',
    'testSingleWaitingReplyTimeoutFailureAndInvalidation',
    'testProvisionalAndCommittedNavigationInvalidateOldReply'),
  ...ids('GatewayNotificationRouterTests',
    'testWrongLegacyAndReenrolledTapsNeverForwardToCurrentGateway',
    'testColdTapIsTheFirstLoad', 'testWarmTapOpensInPlaceWithoutLoading'),
].sort()
const enrollment = ids('GatewayEnrollmentTests',
  'testConfirmedForgetWithANeverReleasedViewKeepsTombstoneAndRetry', 'testRemovalRetryIsBoundedToStillRegisteredRetiredID')
const files = ids('GatewayFilePanelTests',
  'testAsyncStagingRunsOffMainActorAndHandlesCancellationAndRetirementCleanly',
  'testStorageDefaultLimitsRejectOutOfBudgetFilesCountsAndPixelsWithoutResidue')
const navigation = ids('GatewayWebNavigationTests',
  'testLiveSameURLNavigationOwnsItsCommitAndFailure', 'testNetworkFailureAfterValidTLSHasSafeRootRetry')
const push = [
  ...ids('GatewayPushBridgeTests',
    'testStaleOrCorruptEnrollmentRefusesNativeAlertAndOSPrompt',
    'testEnrollmentStoreExcludesWrittenGrantFromBackup',
    'testEnrollmentStoreExcludesCreatedGatewayPreviewDirectoryFromBackup'),
  ...ids('GatewayNotificationRouterTests', 'testWrongRecipientDoesNotReplaceQueuedMatchingTap'),
  ...ids('GatewayEnrollmentTests', 'testGatewaySettingsAndForgetSucceedAfterPushGrant'),
]

// Each test source currently declares a single XCTestCase. Fail on ambiguous ownership
// instead of deduplicating or inferring a class from the filename.
const root = fileURLToPath(new URL('../apps/ios/DSHMobilePreviewTests/', import.meta.url))
const sources = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.swift'))
const declared = sources.flatMap(file => {
  const swift = readFileSync(join(root, file), 'utf8')
  const methods = [...swift.matchAll(/\bfunc\s+(test\w*)\s*\(/g)].map(match => match[1]!)
  if (!methods.length) return []
  const classes = [...swift.matchAll(/\bclass\s+(\w+)\s*:\s*XCTestCase\b/g)]
  if (classes.length !== 1) throw new Error(`Check XCTest declarations in ${file}`)
  return ids(classes[0]![1]!, ...methods)
}).sort()
const pure = declared.filter(id => !excluded.includes(id))

test('full covers every XCTest declaration exactly once, including prior mandatory pure cases', () => {
  expect(selectTests('full')).toHaveLength(150)
  expect(selectTests('full')).toEqual(declared)
  expect(new Set(declared).size).toBe(declared.length)
  expect(selectTests('full')).toEqual(expect.arrayContaining([
    ...ids('GatewayFilePanelTests',
      'testExternalLinkConfirmationPresenterRefusesInactiveBusyOrOffWindowOwner',
      'testCIImageBackedPhotoRendersOffMainNormalizesOrientationStripsMetadataAndEnforcesBounds',
      'testAttachmentPickerOpensOriginalDocuments'),
    ...ids('GatewayRecoveryTests',
      'testSetupValidationNoticeDoesNotShowDismissButton',
      'testScenePrivacyOverlayCoversShellAlertsWithoutMutatingAlertHierarchy',
      'testWindowFallbackOverlayCoversAlertsWhenNoWindowSceneExists'),
    ...ids('GatewayNotificationRouterTests',
      'testMainThreadAnswerRunsInlineOnTheMainThread', 'testMainThreadAnswerRunsOnTheMainQueueFromAnotherThread',
      'testNotificationDelegateSelectorsAreImplemented', 'testNotificationTapProjectionReadsARealRequest',
      'testPushReferenceAndLiteralAreStrict'),
    ...ids('GatewayPushBridgeTests',
      'testStatusAndStartupNeverRequestAuthorization', 'testRequestPermissionDenialAndCachedSuccess',
      'testProfileEnvironmentUsesEntitlementThenBuildFallback'),
    ...ids('LaunchTraceTests',
      'testEveryPhaseAndRestoreRawValueIsALowercaseReasonCode', 'testRestoreLineIsThePhaseAndOneReasonCode',
      'testLoggerUsesTheBundleIdentifierAndNotificationLaunchCategory'),
  ]))
})

test('pure eligibility and individual xcodebuild exclusions match the former workflow', () => {
  expect(selectTests('pure')).toHaveLength(60)
  expect(selectTests('pure')).toEqual(pure)
  expect(cli('exclusions')).toMatchObject({ status: 0, stderr: '', stdout: excluded.map(id => `-skip-testing:${id}\n`).join('') })
})

test('discovery requires the complete enabled inventory before any focused filtering', () => {
  const dir = mkdtempSync(join(tmpdir(), 'private-enumeration-'))
  try {
    const path = join(dir, 'tests.json')
    const enabledTests = declared.toReversed().map(id => ({ identifier: `${id}()` }))
    const plan = { testPlan: 'DSHMobilePreview', disabledTests: [], enabledTests }
    const enumeration = { errors: [], values: [plan] }
    const check = (json: unknown) => {
      writeFileSync(path, JSON.stringify(json))
      return cli('discovery', path)
    }
    expect(check(enumeration)).toMatchObject({ status: 0, stdout: '', stderr: '' })
    expect(cli('discovery', path, 'focused')).toMatchObject({ status: 1, stdout: '' })

    const omitted = enabledTests.find(item => item.identifier.endsWith('/testAttachmentPickerOpensOriginalDocuments()'))!
    const rest = enabledTests.filter(item => item !== omitted)
    const extra = { identifier: 'DSHMobilePreviewTests/GatewayFilePanelTests/testUnexpected()' }
    const invalid = {
      'disabled outside focused': { enabledTests: rest, disabledTests: [omitted] },
      'disabled alongside full': { disabledTests: [extra] },
      'missing disabled field': { disabledTests: undefined },
      'wrong disabled type': { disabledTests: '' },
      'wrong plan': { testPlan: 'Other' },
      'filtered': { enabledTests: minimum.map(id => ({ identifier: `${id}()` })) },
      'missing': { enabledTests: rest },
      'extra': { enabledTests: [...enabledTests, extra] },
      'duplicate': { enabledTests: [...rest, rest[0]] },
      'substitution': { enabledTests: [...rest, extra] },
      'missing parentheses': { enabledTests: [...rest, { identifier: omitted.identifier.slice(0, -2) }] },
      'malformed record': { enabledTests: [...rest, omitted.identifier] },
      'nested record': { enabledTests: [...rest, { ...omitted, children: [extra] }] },
      'wrong enabled type': { enabledTests: {} },
    }
    for (const [reason, change] of Object.entries(invalid)) {
      expect(check({ errors: [], values: [{ ...plan, ...change }] }), reason).toMatchObject({ status: 1, stdout: '' })
    }
    for (const bad of [null, { values: [plan] }, { errors: ['private-error'], values: [plan] },
      { errors: '', values: [plan] }, { errors: [], values: [] }, { errors: [], values: [plan, plan] }]) {
      const result = check(bad)
      expect(result).toMatchObject({ status: 1, stdout: '' })
      expect(result.stderr).not.toContain('private-')
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('focused retains the exact security floor and unions only requested groups', () => {
  expect(selectTests('focused')).toHaveLength(30)
  expect(selectTests('focused')).toEqual(minimum)
  expect(selectTests('focused+push')).toHaveLength(35)
  expect(selectTests('focused+push')).toEqual([...minimum, ...push].sort())
  expect(selectTests('focused+enrollment+files+navigation+push')).toHaveLength(41)
  for (const [suffix, additions] of Object.entries({
    enrollment, files, navigation,
    'enrollment+files': [...enrollment, ...files],
    'enrollment+navigation': [...enrollment, ...navigation],
    'files+navigation': [...files, ...navigation],
    'enrollment+files+navigation': [...enrollment, ...files, ...navigation],
  })) {
    expect(selectTests(`focused+${suffix}`)).toEqual([...minimum, ...additions].sort())
    expect(selectTests(`focused+${suffix}+push`)).toEqual([...minimum, ...additions, ...push].sort())
  }
})

test('unknown, repeated, out-of-order and malformed selections never fall back to a smaller roster', () => {
  for (const value of [null, [], '', 'skip', 'full+files', 'pure+files', 'focused+', 'focused++files', 'focused+other',
    'focused+push+push', 'focused+push+navigation', 'full+push', 'pure+push',
    'focused+files+files', 'focused+files+enrollment', 'focused+navigation+files', 'focused\n', 'focused+files\n']) {
    expect(() => selectTests(value), String(value)).toThrow()
  }
})

test('validate accepts CI selections silently but not routing or lane names', () => {
  for (const selection of ['focused', 'focused+files', 'focused+push', 'focused+enrollment+files+navigation+push', 'full']) {
    expect(cli('validate', selection)).toMatchObject({ status: 0, stdout: '', stderr: '' })
  }
  for (const args of [['validate'], ['validate', 'pure'], ['validate', 'skip'], ['validate', 'full', 'extra'], ['exclusions', 'extra']]) {
    expect(cli(...args)).toMatchObject({ status: 1, stdout: '' })
  }
})

const udid = '11111111-2222-3333-4444-555555555555'

test('a symlinked scripts directory cannot bypass validation, while imports tolerate a missing argv path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preview-cli-'))
  try {
    const link = join(dir, 'linked scripts')
    symlinkSync(fileURLToPath(new URL('.', script)), link, 'junction')
    const entry = join(link, 'preview-tests.mjs')
    const missing = join(dir, 'missing')
    const run = (...args: string[]) => spawnSync(process.execPath, args, { encoding: 'utf8' })
    expect(run(entry, 'validate', 'skip')).toMatchObject({ status: 1, stdout: '' })
    expect(run(entry, 'verify', 'pure', missing, missing, udid)).toMatchObject({ status: 1, stdout: '' })
    expect(run(entry, 'exclusions')).toMatchObject({ status: 0, stdout: excluded.map(id => `-skip-testing:${id}\n`).join('') })
    expect(run('--input-type=module', '-e', `await import(${JSON.stringify(script.href)})`, missing))
      .toMatchObject({ status: 0, stdout: '', stderr: '' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const device = { deviceId: udid, platform: 'iOS Simulator', modelName: 'iPhone 17', osVersion: '27.2' }
const configuration = { configurationId: '1', configurationName: 'Test Scheme Action' }

// Xcode 27.2 xcresulttool summary and tests, omitting unrelated fields such as durations.
function evidence(selected = minimum) {
  const counts = { passedTests: selected.length, skippedTests: 0, failedTests: 0, expectedFailures: 0 }
  const run = { ...counts, device: { ...device }, testPlanConfiguration: { ...configuration } }
  const summary = { ...counts, result: 'Passed', totalTestCount: selected.length, testFailures: [], devicesAndConfigurations: [run] }
  const suites = Object.entries(Object.groupBy(selected, id => id.split('/')[1]!)).map(([name, methods]) => ({
    name, nodeType: 'Test Suite', result: 'Passed',
    children: methods!.map(id => ({
      nodeType: 'Test Case', result: 'Passed', name: `${id.split('/')[2]}()`, nodeIdentifier: `${id.slice(id.indexOf('/') + 1)}()`,
    })),
  }))
  const bundle = { name: 'DSHMobilePreviewTests', nodeType: 'Unit test bundle', result: 'Passed', children: suites }
  const plan = { name: 'DSHMobilePreview', nodeType: 'Test Plan', result: 'Passed', children: [bundle] }
  const tests = { testNodes: [plan], devices: [{ ...device }], testPlanConfigurations: [{ ...configuration }] }
  return { summary, tests, run, plan, bundle, suites, cases: suites[0]!.children }
}

test('accepts exact unordered evidence for each lane, keeping older local platforms separate', () => {
  for (const [selection, roster] of Object.entries({
    full: declared, pure, focused: minimum, 'focused+files': [...minimum, ...files], 'focused+push': [...minimum, ...push],
    'focused+enrollment+files+navigation+push': [...minimum, ...enrollment, ...files, ...navigation, ...push],
  })) {
    const { summary, tests } = evidence(roster.toReversed())
    verifyResults(selection, summary, tests, udid)
    tests.devices[0]!.osVersion = '26.0'
    verifyTestCases(selection, tests)
    expect(() => verifyResults(selection, summary, tests, udid)).toThrow()
  }
})

test('full rejects a missing or substituted push grant result despite passing counters', () => {
  const { summary, tests, suites } = evidence(declared)
  verifyResults('full', summary, tests, udid)
  const bridge = suites.find(suite => suite.name === 'GatewayPushBridgeTests')!
  bridge.children = bridge.children.filter(item => item.name !== 'testEnrollmentStoreExcludesWrittenGrantFromBackup()')
  expect(() => verifyResults('full', summary, tests, udid)).toThrow()
  bridge.children.push(bridge.children[0]!)
  expect(() => verifyResults('full', summary, tests, udid)).toThrow()
  expect(() => verifyTestCases('full', tests)).toThrow()
})

test('rejects missing, coerced, nonintegral and contradictory counters on the run and aggregate', () => {
  const { summary, run, tests } = evidence()
  for (const [key, count] of Object.entries({ totalTestCount: 30, passedTests: 30, skippedTests: 0, failedTests: 0, expectedFailures: 0 })) {
    for (const bad of [undefined, null, false, String(count), count + 0.1, count + 1]) {
      expect(() => verifyResults('focused', { ...summary, [key]: bad }, tests, udid), key).toThrow()
      if (key !== 'totalTestCount') {
        const changed = { ...summary, devicesAndConfigurations: [{ ...run, [key]: bad }] }
        expect(() => verifyResults('focused', changed, tests, udid), `device ${key}`).toThrow()
      }
    }
  }
  for (const bad of [null, [], {}, { ...summary, result: 'Failed' }, { ...summary, testFailures: [{}] }]) {
    expect(() => verifyResults('focused', bad, tests, udid)).toThrow()
  }
})

test('requires the single owned iPhone and matching configuration on both sides', () => {
  const { summary, run, tests } = evidence()
  expect(() => verifyResults('focused', summary, tests, '22222222-2222-3333-4444-555555555555')).toThrow()
  for (const bad of [undefined, {}, [], [run, run]]) {
    expect(() => verifyResults('focused', { ...summary, devicesAndConfigurations: bad }, tests, udid)).toThrow()
  }
  for (const [key, item] of Object.entries({ devices: device, testPlanConfigurations: configuration })) {
    for (const bad of [undefined, {}, [], [item, item]]) {
      expect(() => verifyResults('focused', summary, { ...tests, [key]: bad }, udid)).toThrow()
    }
  }
  for (const change of [{ deviceId: '' }, { platform: 'iOS' }, { modelName: 'iPhone 16' }, { osVersion: '27.20' }]) {
    const bad = { ...device, ...change }
    const changed = { ...summary, devicesAndConfigurations: [{ ...run, device: bad }] }
    expect(() => verifyResults('focused', changed, tests, udid)).toThrow()
    expect(() => verifyResults('focused', summary, { ...tests, devices: [bad] }, udid)).toThrow()
  }
  for (const bad of [{ ...configuration, configurationId: '2' }, { ...configuration, configurationName: 'Other' }, {}]) {
    expect(() => verifyResults('focused', summary, { ...tests, testPlanConfigurations: [bad] }, udid)).toThrow()
  }
  const missing = { ...summary, devicesAndConfigurations: [{ ...run, testPlanConfiguration: {} }] }
  expect(() => verifyResults('focused', missing, { ...tests, testPlanConfigurations: [{}] }, udid)).toThrow()
  run.device.deviceId = tests.devices[0]!.deviceId = 'booted'
  expect(() => verifyResults('focused', summary, tests, 'booted')).toThrow()
})

test('rejects a missing, extra, duplicated, substituted or misclassified result even with passing counts', () => {
  const changes: Record<string, (data: ReturnType<typeof evidence>) => void> = {
    'extra plan': ({ tests, plan }) => tests.testNodes.push(plan),
    'failed plan': ({ plan }) => { plan.result = 'Failed' },
    'wrong target': ({ bundle }) => { bundle.name = 'OtherTests' },
    'wrong bundle type': ({ bundle }) => { bundle.nodeType = 'Test Suite' },
    'extra bundle': ({ plan, bundle }) => plan.children.push(bundle),
    'failed bundle': ({ bundle }) => { bundle.result = 'Failed' },
    'wrong suite': ({ suites }) => { suites[0]!.name = 'OtherTests' },
    'duplicate suite': ({ suites, cases }) => suites.push({ ...suites[0]!, children: cases.splice(1) }),
    'skipped suite': ({ suites }) => { suites[0]!.result = 'Skipped' },
    'missing case': ({ cases }) => cases.pop(),
    'extra case': ({ cases }) => cases.push(cases[0]!),
    'duplicate case': ({ cases }) => { cases[1] = cases[0]! },
    'substituted case': ({ cases }) => {
      cases[0] = { ...cases[0]!, name: 'testSetupExplainsGatewayOperatorTrust()', nodeIdentifier: 'GatewayEnrollmentTests/testSetupExplainsGatewayOperatorTrust()' }
    },
    'identifier typo': ({ cases }) => { cases[0]!.nodeIdentifier += 'x' },
    'contradictory display name': ({ cases }) => { cases[0]!.name = cases[1]!.name },
    'missing identifier': ({ cases }) => Reflect.deleteProperty(cases[0]!, 'nodeIdentifier'),
    'nested case': ({ cases }) => Object.assign(cases[0]!, { children: [cases[1]] }),
    'wrong type': ({ cases }) => { cases[0]!.nodeType = 'Test Suite' },
    'skipped': ({ cases }) => { cases[0]!.result = 'Skipped' },
    'failed': ({ cases }) => { cases[0]!.result = 'Failed' },
  }
  for (const [reason, change] of Object.entries(changes)) {
    const data = evidence()
    change(data)
    expect(() => verifyResults('focused', data.summary, data.tests, udid), reason).toThrow()
    expect(() => verifyTestCases('focused', data.tests), reason).toThrow()
  }
  for (const bad of [null, [], {}, { testNodes: {} }]) expect(() => verifyTestCases('full', bad)).toThrow()
})

test('verify pure reads both reports and never echoes paths, result data or parse errors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'private-evidence-'))
  try {
    const { summary, tests, cases } = evidence(pure)
    const a = join(dir, 'summary.json')
    const b = join(dir, 'tests.json')
    writeFileSync(a, JSON.stringify(summary))
    writeFileSync(b, JSON.stringify(tests))
    expect(cli('verify', 'pure', a, b, udid)).toMatchObject({ status: 0, stderr: '', stdout: 'Verified pure: 60/60 selected identities passed\n' })
    cases[0]!.nodeIdentifier = 'private-result'
    for (const bad of [JSON.stringify(tests), 'private-invalid-json']) {
      writeFileSync(b, bad)
      const result = cli('verify', 'pure', a, b, udid)
      expect(result).toMatchObject({ status: 1, stdout: '' })
      expect(result.stderr).not.toContain('private-')
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
