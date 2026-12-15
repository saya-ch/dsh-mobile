import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const target = 'DSHMobilePreviewTests';
const groups = ['enrollment', 'files', 'navigation', 'push'];
const identity = /^DSHMobilePreviewTests\/[A-Za-z]\w*Tests\/test\w+$/;

// Each row: method, no-fixture eligibility, optional focused membership.
// The complete controlled-trust lane always runs every row, including pure tests.
const suites = {
  GatewayEnrollmentTests: [
    ['testHealthyGatewaySettingsKeepsTheDocumentAndCollapsesChrome', 'fixture'],
    ['testRetryableFailureOffersGatewaySettingsWithTheCanonicalOrigin', 'fixture'],
    ['testGatewaySettingsCoalescesDeferredAndWarmRequestsWithoutExposingSetup', 'fixture'],
    ['testGatewaySettingsAndConfirmationAreCoveredUntilActive', 'fixture'],
    ['testConfirmedForgetRemovesStoreAndReturnsToSetup', 'fixture', 'focused'],
    ['testGatewaySettingsAndForgetSucceedAfterPushGrant', 'fixture', 'push'],
    ['testConfirmedForgetWaitsForAViewThatIsStillRetained', 'fixture'],
    ['testConfirmedForgetWithANeverReleasedViewKeepsTombstoneAndRetry', 'fixture', 'enrollment'],
    ['testRetryTapsDuringForgetCleanupStartNothing', 'fixture'],
    ['testOwnerRetiredDuringForgetCleanupRemovesDataWithoutRedrawing', 'fixture'],
    ['testForgetCannotRestoreRetiredEnrollment', 'fixture', 'focused'],
    ['testFailedRetirementWriteDoesNotDisposeLiveEnrollment', 'fixture'],
    ['testFailedForgetWhileOfflineKeepsSettingsAndRetryBeforeFirstCommit', 'fixture'],
    ['testSetupExplainsGatewayOperatorTrust', 'pure'],
    ['testSetupOnlyEnrolledAddressCanOpenTheFirstDocument', 'fixture'],
    ['testRetiredStoreActuallyDisappears', 'fixture'],
    ['testAbsentRetiredStoreIsFinishedWithoutReopeningIt', 'pure'],
    ['testRemovalRetryIsBoundedToStillRegisteredRetiredID', 'pure', 'enrollment'],
    ['testReconciledRetirementNeverRemovesAgain', 'pure'],
    ['testMalformedIdentifiersFailClosedBeforeWebKit', 'pure', 'focused'],
  ],
  GatewayFilePanelTests: [
    ['testOnlyEnrolledMainFrameCanChooseFiles', 'pure', 'focused'],
    ['testProductionNewWindowShowsRefusalNotice', 'fixture'],
    ['testExternalLinkConfirmationPresenterRefusesInactiveBusyOrOffWindowOwner', 'pure'],
    ['testProductionExternalLinksHandOffToSafariWhileProgrammaticAndNonWebRefuse', 'fixture'],
    ['testProductViewDisablesLinkPreviewAndLinkContextMenu', 'fixture'],
    ['testRetiredGuardRefusesUIRequests', 'pure', 'focused'],
    ['testRetirementGuardBlocksLoopingForeignNavigations', 'fixture', 'focused'],
    ['testStreamingMediaAlwaysDenied', 'fixture', 'focused'],
    ['testCameraAvailabilityAndAuthorization', 'pure'],
    ['testOnlyOneResultAcrossInvalidation', 'pure'],
    ['testConfirmUsesOnlyCurrentMainFrame', 'pure'],
    ['testFilesAreCopiedWithSafeOwnedLifetime', 'pure'],
    ['testStillPhotoJPEGNormalizesOrientationAndOmitsSourceLocation', 'pure'],
    ['testStorageDefaultLimitsRejectOutOfBudgetFilesCountsAndPixelsWithoutResidue', 'pure', 'files'],
    ['testStorageEnforcesExactBoundariesCumulativeBudgetGrowthAndNoFollow', 'pure'],
    ['testStillPhotoNormalizesAllEightOrientationsAndStripsMetadata', 'pure'],
    ['testCIImageBackedPhotoRendersOffMainNormalizesOrientationStripsMetadataAndEnforcesBounds', 'pure'],
    ['testAttachmentPickerOpensOriginalDocuments', 'pure'],
    ['testSecurityScopedResourceLifetimeAcrossSuccessErrorAndCancellation', 'pure', 'focused'],
    ['testAsyncStagingRunsOffMainActorAndHandlesCancellationAndRetirementCleanly', 'pure', 'files'],
    ['testFilePanelPresenterAsyncStagingAndCancellationLeaveNoResidue', 'pure'],
    ['testShellAlertsAreCoveredWhileInactive', 'fixture'],
    ['testShellAlertPresentedWhileInactiveIsCoveredImmediately', 'fixture'],
    ['testConsecutiveConfirmationsEachPresentTheirOwnAlert', 'fixture'],
    ['testChooserCancelThenConfirmationPresentsTheConfirmation', 'fixture'],
    ['testConfirmationThenChooserPresentsTheChooser', 'fixture'],
    ['testConfiguredWebViewUsesNativeFileDelegate', 'fixture'],
    ['testConfiguredWebViewConfirmReturnsChosenBooleanAndRejectsSubframe', 'fixture'],
    ['testProductionFileChooserCancelsOnProvisionalNavigation', 'fixture', 'focused'],
    ['testProductionConfirmationLabelsOriginAndRetirementEndsTheDocument', 'fixture'],
    ['testDocumentCommitCancelsPanelOpenedByTheOldPageDuringProvisionalLoad', 'fixture'],
    ['testOwnerRetirementEndsThePagesScript', 'fixture'],
    ['testGeolocationReportsPermissionDeniedAndGatewayRemainsUsable', 'fixture'],
  ],
  GatewayNotificationRouterTests: [
    ['testOnlyExactRelativeNotificationPaths', 'pure'],
    ['testDuplicateDeliveryAfterConsumptionDoesNotRequeue', 'pure'],
    ['testLatestValidResponseReplacesPendingWithoutInvalidInputErasingIt', 'pure'],
    ['testWrongRecipientDoesNotReplaceQueuedMatchingTap', 'pure', 'push'],
    ['testDiscardClearsPendingAndDoesNotRearmDuplicate', 'pure'],
    ['testRecipientMatchingDropsStaleAndLegacyTapsWithoutRetroactiveRevocation', 'pure'],
    ['testColdTapIsTheFirstLoad', 'fixture', 'focused'],
    ['testLateWarmTapLoadsOnce', 'fixture'],
    ['testInactiveTapLoadsOnlyWhenActive', 'fixture'],
    ['testActivationLoadsMatchingTapQueuedBehindStaleRecipient', 'fixture'],
    ['testInvalidEnrollmentStatesDropPendingTap', 'fixture'],
    ['testWrongLegacyAndReenrolledTapsNeverForwardToCurrentGateway', 'fixture', 'focused'],
    ['testWarmTapOpensInPlaceWithoutLoading', 'fixture', 'focused'],
    ['testWarmTapFallsBackToOneLoadWhenThePageDeclines', 'fixture'],
    ['testTestNotificationAlwaysLoadsTheRoot', 'fixture'],
    ['testWarmTapWithASheetPresentedLoadsTheRootAndOnlyAsksThePageToDropItsTap', 'fixture'],
    ['testFallbackStartsWhileTheCancelReplyIsHeld', 'fixture'],
    ['testFailedFallbackLoadLeavesTheOldPageAskedToDropItsTap', 'fixture'],
    ['testNoCommittedDocumentMeansNoEvaluation', 'fixture'],
    ['testNewerWarmTapSupersedesAnOlderReply', 'fixture'],
    ['testDeclinedWarmTapStillFallsBackAfterTheSceneBecomesInactive', 'fixture'],
    ['testDeclinedWarmTapDoesNotLoadARetiredView', 'fixture'],
    ['testDeclinedReplyDuringForgetCleanupNeverLoads', 'fixture'],
    ['testDeclinedReplyForAReplacedEnrollmentNeverLoads', 'fixture'],
    ['testWarmTapDeclinesTruthyNonBooleanReplies', 'fixture'],
    ['testWarmTapDeclinesWhenThePageCallThrows', 'fixture'],
    ['testNewerMatchingTapQueuedWhileCoveredStopsTheOlderFallback', 'fixture'],
    ['testPendingTapForAnotherGrantDoesNotStopTheFallback', 'fixture'],
    ['testReplacedOwnerNeverLoadsFromAStaleReply', 'fixture'],
    ['testColdTapQueuedBeforeTheFirstLoadNeverAsksThePage', 'fixture'],
    ['testNotificationTapProjectionReadsARealRequest', 'pure'],
    ['testNotificationDelegateSelectorsAreImplemented', 'pure'],
    ['testMainThreadAnswerRunsInlineOnTheMainThread', 'pure'],
    ['testMainThreadAnswerRunsOnTheMainQueueFromAnotherThread', 'pure'],
    ['testBothIngressOrdersProduceOneNavigation', 'fixture'],
    ['testPushReferenceAndLiteralAreStrict', 'pure'],
  ],
  GatewayOriginTests: [
    ['testHTTPSAndEffectivePort', 'pure', 'focused'],
    ['testPairingRetryRequiresExactGETAndNeutralHTTPStatus', 'pure', 'focused'],
    ['testRefusesAmbiguityAndResubmissionButPreservesInFrameNavigation', 'pure', 'focused'],
    ['testExternalHandoffRefusesURLsWithUserInfo', 'pure', 'focused'],
    ['testExternalLinkPolicyHandoffAndRefusalBoundaries', 'pure', 'focused'],
  ],
  GatewayPushBridgeTests: [
    ['testStatusAndStartupNeverRequestAuthorization', 'pure'],
    ['testRequestPermissionDenialAndCachedSuccess', 'pure'],
    ['testRevokedOSAuthorizationWhileWaitingForTokenReturnsDenied', 'pure', 'focused'],
    ['testSingleWaitingReplyTimeoutFailureAndInvalidation', 'pure', 'focused'],
    ['testEnrollmentStoreExcludesWrittenGrantFromBackup', 'pure', 'push'],
    ['testEnrollmentStoreExcludesCreatedGatewayPreviewDirectoryFromBackup', 'pure', 'push'],
    ['testEnrollmentStorePushGrantLifecycleValidationAndLegacyDecode', 'pure'],
    ['testSwitchAndReenrollRequireNativeConfirmationWithoutExposingCachedToken', 'pure', 'focused'],
    ['testExplicitRetryRegistrationRecoversOnlyAfterGrantWithoutConsentMutation', 'pure'],
    ['testConsentPresenterRefusesInactiveOrOffWindowOwner', 'pure'],
    ['testProfileEnvironmentUsesEntitlementThenBuildFallback', 'pure'],
    ['testWarmActivationRetriesSilentRegistrationOnlyWithoutCachedToken', 'fixture'],
    ['testBridgeRejectsSubframesForeignOriginsAndMalformedMessages', 'fixture', 'focused'],
    ['testProvisionalAndCommittedNavigationInvalidateOldReply', 'fixture', 'focused'],
    ['testRetirementRemovesHandlerAndReleasesView', 'fixture'],
    ['testHostedSwitchReenrollRestartAndExplicitRetryRegistration', 'fixture'],
    ['testHostedPushConsentAlertCoveredByScenePrivacyOverlayAndCancelledOnNavigation', 'fixture'],
    ['testStaleOrCorruptEnrollmentRefusesNativeAlertAndOSPrompt', 'fixture', 'push'],
  ],
  GatewayRecoveryTests: [
    ['testAcceptedNavigationClearsInformationalStorageNotice', 'fixture'],
    ['testRetryReturnsToPairingPageExactlyOnce', 'fixture'],
    ['testHTTPFailureOnTheFirstLoadOffersOneRootGETAndNeverReplaysAPost', 'fixture', 'focused'],
    ['testAuthChallengeOnTheFirstLoadOffersTheRootGET', 'fixture'],
    ['testRefusedRedirectLeavesTheRefusalAsTheFinalNotice', 'fixture'],
    ['testRefusalBeforeAnyDocumentCommitsOffersGatewaySettingsInsteadOfDismiss', 'fixture'],
    ['testRefusalNoticeShowsDismissAndClearsWithoutReloading', 'fixture'],
    ['testSetupValidationNoticeDoesNotShowDismissButton', 'pure'],
    ['testWarmResumeDoesNotLoad', 'fixture'],
    ['testTerminationEventWaitsForExplicitRetry', 'fixture'],
    ['testCommitAndResetInvalidateStaleRetry', 'pure'],
    ['testBuiltCatalogContainsAllNativeStringsInEightLocales', 'pure'],
    ['testScenePrivacyOverlayCoversShellAlertsWithoutMutatingAlertHierarchy', 'pure'],
    ['testWindowFallbackOverlayCoversAlertsWhenNoWindowSceneExists', 'pure'],
    ['testScenePrivacyOverlayCoversLivePageConfirmationAndSettingsWithoutReloading', 'fixture', 'focused'],
  ],
  GatewayWebNavigationTests: [
    ['testOnlyEnrolledMainNavigationDispatches', 'fixture', 'focused'],
    ['testUserTappedExternalLinksOpenExternallyWhileProgrammaticAndNonWebSchemesRefuse', 'fixture'],
    ['testForeignRedirectResponseOnlyNegativeControl', 'fixture', 'focused'],
    ['testTLSUsesPlatformTrust', 'fixture', 'focused'],
    ['testNetworkFailureAfterValidTLSHasSafeRootRetry', 'fixture', 'navigation'],
    ['testRefusalsDoNotReplaceAcceptedDocument', 'fixture'],
    ['testPublishedFixturePairingAndCookieContract', 'fixture', 'focused'],
    ['testAuthChallengeIsRefusedAsAnHTTPFailureWithRootRetry', 'fixture'],
    ['testLiveSameURLNavigationOwnsItsCommitAndFailure', 'fixture', 'navigation'],
    ['testAcceptedTransitionPrecedesCommitAndLateResponseCannotOfferRetry', 'fixture'],
    ['testSameDocumentRequiresDestinationFragment', 'fixture'],
    ['testHistoryTraversalMeasurement', 'fixture'],
    ['testFragmentAfterHistoryRewriteKeepsLiveDocument', 'fixture'],
    ['testReturningToOriginalURLWithFragmentAfterHistoryRewriteReplacesDocument', 'fixture'],
    ['testFoundationAndWebKitHostRepresentations', 'fixture'],
  ],
  LaunchTraceTests: [
    ['testEveryPhaseAndRestoreRawValueIsALowercaseReasonCode', 'pure'],
    ['testRestoreLineIsThePhaseAndOneReasonCode', 'pure'],
    ['testLoggerUsesTheBundleIdentifierAndNotificationLaunchCategory', 'pure'],
  ],
  PreviewConfigurationTests: [
    ['testTestHostStateLocationResolver', 'pure'],
    ['testFixtureMapValidatorRejectsBeforeIO', 'pure'],
    ['testSingleIPhoneSceneWithoutTransportExceptionsOrExternalSchemes', 'pure', 'focused'],
    ['testTestHostLaunchIsIsolatedFromProductionEnrollment', 'fixture', 'focused'],
    ['testOnlyCameraPurposeKeyAndAllEightLocales', 'pure'],
  ],
};

function requireValid(condition, reason) {
  if (!condition) throw new Error(reason);
}

export function selectTests(selection) {
  requireValid(typeof selection === 'string', 'Invalid iOS selection');
  const requested = selection.split('+');
  const canonical = ['focused', ...groups.filter(group => requested.includes(group))].join('+');
  requireValid(selection === 'full' || selection === 'pure' || selection === canonical, 'Invalid iOS selection');

  const seen = new Set();
  const selected = [];
  for (const [suite, rows] of Object.entries(suites)) {
    for (const [method, eligibility, group] of rows) {
      const id = `${target}/${suite}/${method}`;
      requireValid(identity.test(id) && !seen.has(id), 'Invalid or duplicate iOS test identity');
      seen.add(id);
      requireValid(eligibility === 'pure' || eligibility === 'fixture', 'Missing iOS lane classification');
      requireValid(group === undefined || group === 'focused' || groups.includes(group), 'Unknown iOS test group');
      if (selection === 'full' || selection === eligibility || requested.includes(group)) selected.push(id);
    }
  }
  requireValid(selected.length > 0, 'Empty iOS selection');
  return selected.sort();
}

function single(items) {
  requireValid(Array.isArray(items) && items.length === 1, 'Expected one iOS result record');
  return items[0];
}

// Check the built scheme's unfiltered flat enumeration, even for focused runs.
function verifyDiscovery(discovery) {
  requireValid(Array.isArray(discovery?.errors) && discovery.errors.length === 0, 'iOS discovery errors');
  const plan = single(discovery.values);
  requireValid(plan?.testPlan === 'DSHMobilePreview' && Array.isArray(plan.enabledTests) &&
    Array.isArray(plan.disabledTests) && plan.disabledTests.length === 0, 'Invalid or disabled iOS test plan');
  const remaining = new Set(selectTests('full').map(id => `${id}()`));
  for (const item of plan.enabledTests) {
    requireValid(typeof item?.identifier === 'string' && Object.keys(item).length === 1 &&
      remaining.delete(item.identifier), 'Invalid or repeated discovered iOS test');
  }
  requireValid(remaining.size === 0, 'Missing discovered iOS tests');
}

function passed(node, type) {
  requireValid(node?.nodeType === type && node.result === 'Passed', 'Unexpected or non-passing iOS result node');
}

// Match xcresulttool identifiers, never just display names or an aggregate pass count.
// Standalone runs use this check without imposing the CI device and OS requirements.
export function verifyTestCases(selection, tests) {
  const remaining = new Set(selectTests(selection));
  const plan = single(tests?.testNodes);
  passed(plan, 'Test Plan');
  const bundle = single(plan.children);
  passed(bundle, 'Unit test bundle');
  requireValid(bundle.name === target && Array.isArray(bundle.children), 'Wrong iOS test bundle');
  const visited = new Set();
  for (const suite of bundle.children) {
    passed(suite, 'Test Suite');
    requireValid(typeof suite.name === 'string' && !visited.has(suite.name), 'Invalid or repeated iOS suite');
    visited.add(suite.name);
    requireValid(Array.isArray(suite.children) && suite.children.length > 0, 'Empty iOS suite');
    for (const item of suite.children) {
      passed(item, 'Test Case');
      requireValid(item.children === undefined || (Array.isArray(item.children) && item.children.length === 0), 'Nested iOS case');
      const id = item.nodeIdentifier;
      requireValid(typeof id === 'string' && id.startsWith(`${suite.name}/`) && id.endsWith('()'), 'Invalid iOS case identifier');
      const method = id.slice(suite.name.length + 1, -2);
      requireValid(item.name === undefined || item.name === method || item.name === `${method}()`, 'Conflicting iOS case name');
      requireValid(remaining.delete(`${target}/${id.slice(0, -2)}`), 'Unexpected or repeated iOS test');
    }
  }
  requireValid(remaining.size === 0, 'Missing iOS tests');
}

export function verifyResults(selection, summary, tests, udid) {
  const count = selectTests(selection).length;
  const run = single(summary?.devicesAndConfigurations);
  requireValid(summary.result === 'Passed' && summary.totalTestCount === count &&
    Array.isArray(summary.testFailures) && summary.testFailures.length === 0, 'Invalid iOS summary');
  for (const report of [summary, run]) {
    requireValid(report?.passedTests === count && report.failedTests === 0 &&
      report.skippedTests === 0 && report.expectedFailures === 0, 'Unexpected iOS test counts');
  }
  requireValid(typeof udid === 'string' && /^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(udid), 'Invalid Simulator ID');
  for (const device of [run.device, single(tests?.devices)]) {
    requireValid(device?.deviceId === udid && device.platform === 'iOS Simulator' &&
      device.osVersion === '27.2' && device.modelName === 'iPhone 17', 'Unexpected iOS destination');
  }
  const config = single(tests.testPlanConfigurations);
  requireValid(typeof config?.configurationId === 'string' && config.configurationId.trim() &&
    typeof config.configurationName === 'string' && config.configurationName.trim() &&
    run.testPlanConfiguration?.configurationId === config.configurationId &&
    run.testPlanConfiguration.configurationName === config.configurationName, 'Unexpected iOS configuration');
  verifyTestCases(selection, tests);
}

function main(args) {
  const read = path => JSON.parse(readFileSync(path, 'utf8'));
  const [command, selection, summary, tests, udid] = args;
  if (command === 'validate' && args.length === 2 && selection !== 'pure') {
    selectTests(selection);
  } else if (command === 'discovery' && args.length === 2) {
    verifyDiscovery(read(args[1]));
  } else if (command === 'exclusions' && args.length === 1) {
    const full = selectTests('full');
    const pure = new Set(selectTests('pure'));
    const excluded = full.filter(id => !pure.has(id));
    requireValid(excluded.length === full.length - pure.size && excluded.every(id => identity.test(id)), 'Invalid iOS exclusions');
    console.log(excluded.map(id => `-skip-testing:${id}`).join('\n'));
  } else if (command === 'verify' && selection === 'pure' && args.length === 5) {
    const report = read(summary);
    verifyResults(selection, report, read(tests), udid);
    console.log(`Verified pure: ${report.passedTests}/${selectTests(selection).length} selected identities passed`);
  } else {
    throw new Error('Invalid iOS inventory command');
  }
}

function isDirectEntrypoint() {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  // Early Node 24 lacks import.meta.main. argv may retain directory aliases such as /var.
  if (!process.argv[1]) return false;
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false; // Imported from a process with no on-disk entry script.
  }
}

if (isDirectEntrypoint()) {
  try {
    main(process.argv.slice(2));
  } catch {
    // Never print caller-supplied arguments, result diagnostics or local filesystem paths.
    console.error('iOS test inventory or result validation failed');
    process.exitCode = 1;
  }
}
