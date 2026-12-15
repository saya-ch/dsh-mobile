import UserNotifications
import WebKit
import XCTest
@testable import DSHMobilePreview

@MainActor
final class GatewayPushBridgeTests: XCTestCase {
    private let token = Data([0x00, 0xAB, 0xFF] + Array(repeating: 0x01, count: 29))
    private var tokenHex: String { "00abff" + String(repeating: "01", count: 29) }

    func testStatusAndStartupNeverRequestAuthorization() async throws {
        let system = SystemPush()
        let registration = system.registration()
        let consent = PushConsentDouble()
        let (store, enrollment) = try makeStore()
        let bridge = try makeBridge(registration, store: store, enrollment: enrollment, consent: consent)
        defer { bridge.invalidate(); consent.releaseAll() }
        let statuses: [(UNAuthorizationStatus, String)] = [
            (.notDetermined, "default"), (.denied, "denied"), (.provisional, "denied"), (.ephemeral, "denied"),
        ]
        for (status, permission) in statuses {
            system.status = status
            await registration.refreshIfAuthorized()
            let reply = try await call(bridge, .status)
            assertReply(reply, permission: permission)
        }
        XCTAssertEqual(system.authorizationOptions, [], "Neither status nor startup requests consent")
        XCTAssertEqual(system.registrations, 0, "Only full authorization permits APNs registration")

        system.status = .authorized
        registration.didRegister(token)
        assertReply(try await call(bridge, .status), permission: "default")
        XCTAssertEqual(consent.confirmations, 0, "Status must not prompt native confirmation")
        XCTAssertEqual(system.registrations, 0, "Status must not start registration")

        let granted = try store.grantPush(for: enrollment)
        let grantID = try XCTUnwrap(granted.pushGrantID)
        assertReply(try await call(bridge, .status), permission: "granted", token: tokenHex, installationId: grantID)
        await registration.refreshIfAuthorized()
        XCTAssertEqual(system.registrations, 0, "A silent refresh must not re-register a cached token")
        system.status = .denied
        assertReply(try await call(bridge, .status), permission: "denied", installationId: grantID)
        XCTAssertEqual(system.authorizationOptions, [])

        let uncached = SystemPush()
        uncached.status = .authorized
        let uncachedRegistration = uncached.registration()
        await uncachedRegistration.refreshIfAuthorized()
        XCTAssertEqual(uncached.registrations, 1)
        let uncachedBridge = try makeBridge(uncachedRegistration, store: store, enrollment: granted, consent: consent)
        defer { uncachedBridge.invalidate() }
        assertReply(try await call(uncachedBridge, .status), permission: "granted", installationId: grantID)
        XCTAssertEqual(uncached.registrations, 1, "Status must not start registration")
    }

    func testRequestPermissionDenialAndCachedSuccess() async throws {
        let system = SystemPush()
        let registration = system.registration()
        let consent = PushConsentDouble()
        let (store, enrollment) = try makeStore()
        let bridge = try makeBridge(registration, store: store, enrollment: enrollment, consent: consent)
        defer { bridge.invalidate(); consent.releaseAll() }
        registration.didRegister(token)

        for status in [UNAuthorizationStatus.denied, .provisional, .ephemeral] {
            system.status = status
            assertReply(try await call(bridge, .requestPermissionAndToken), permission: "denied")
        }
        XCTAssertEqual(consent.confirmations, 0, "Do not prompt native confirmation when iOS already blocks notifications")
        XCTAssertEqual(system.authorizationOptions, [], "Do not request authorization for any determined status")
        system.status = .notDetermined
        consent.allow = false
        assertReply(try await call(bridge, .requestPermissionAndToken), permission: "default")
        XCTAssertEqual(consent.confirmations, 1)
        XCTAssertEqual(system.authorizationOptions, [], "Cancelling native origin confirmation must not invoke the OS prompt")
        XCTAssertNil(store.pushGrantID(for: enrollment))

        consent.allow = true
        system.grantAuthorization = false
        assertReply(try await call(bridge, .requestPermissionAndToken), permission: "denied")
        XCTAssertEqual(consent.confirmations, 2)
        XCTAssertNil(store.pushGrantID(for: enrollment))

        system.grantAuthorization = true
        let firstGrantReply = try await call(bridge, .requestPermissionAndToken)
        let grantID = try XCTUnwrap(store.pushGrantID(for: enrollment))
        assertReply(firstGrantReply, permission: "granted", token: tokenHex, installationId: grantID)
        XCTAssertEqual(consent.confirmations, 3)

        system.status = .authorized
        assertReply(try await call(bridge, .requestPermissionAndToken), permission: "granted", token: tokenHex, installationId: grantID)
        XCTAssertEqual(consent.confirmations, 3, "An already-granted enrollment does not re-prompt native confirmation")
        XCTAssertEqual(system.authorizationOptions, [[.alert, .sound, .badge], [.alert, .sound, .badge]])
        XCTAssertEqual(system.registrations, 0, "Denied and cached-token replies both avoid registration")

        // A thrown system request leaves permission undecided, unlike a genuine denial.
        for alreadyGranted in [false, true] {
            let failingSystem = SystemPush()
            failingSystem.authorizationError = BridgeFixtureError.authorization
            let failingRegistration = failingSystem.registration()
            failingRegistration.didRegister(token)
            let (failingStore, enrollment) = try makeStore()
            let failingConsent = PushConsentDouble()
            let enrolled = alreadyGranted ? try failingStore.grantPush(for: enrollment) : enrollment
            let originalGrant = enrolled.pushGrantID
            let failingBridge = try makeBridge(failingRegistration, store: failingStore, enrollment: enrolled, consent: failingConsent)
            defer { failingBridge.invalidate(); failingSystem.releaseAll(); failingConsent.releaseAll() }

            assertReply(try await call(failingBridge, .requestPermissionAndToken), permission: "default",
                        error: "authorization_request_failed")
            XCTAssertEqual(failingStore.pushGrantID(for: enrolled), originalGrant, "A thrown OS request must not write a grant")
            XCTAssertEqual(failingConsent.confirmations, alreadyGranted ? 0 : 1)
            XCTAssertEqual(failingSystem.registrations, 0)
            XCTAssertEqual(failingSystem.authorizationOptions, [[.alert, .sound, .badge]])

            failingSystem.authorizationError = nil
            let successfulReply = try await call(failingBridge, .requestPermissionAndToken)
            let savedGrant = try XCTUnwrap(failingStore.pushGrantID(for: enrolled))
            if let originalGrant { XCTAssertEqual(savedGrant, originalGrant) }
            assertReply(successfulReply, permission: "granted", token: tokenHex, installationId: savedGrant)
            XCTAssertEqual(failingConsent.confirmations, alreadyGranted ? 0 : 2)
            XCTAssertEqual(failingSystem.authorizationOptions, [[.alert, .sound, .badge], [.alert, .sound, .badge]])
            XCTAssertEqual(failingSystem.registrations, 0, "Only the authorized retry may use the cached token")
        }
    }

    func testRevokedOSAuthorizationWhileWaitingForTokenReturnsDenied() async throws {
        let system = SystemPush()
        system.status = .authorized
        let registration = system.registration()
        let (store, rawEnrollment) = try makeStore()
        let enrollment = try store.grantPush(for: rawEnrollment)
        let grantID = try XCTUnwrap(enrollment.pushGrantID)
        let bridge = try makeBridge(registration, store: store, enrollment: enrollment, consent: PushConsentDouble())
        defer { bridge.invalidate() }

        let reply = Reply()
        bridge.handle(.requestPermissionAndToken, reply: reply.record)
        try await waitForPreview { system.registrations == 1 }
        XCTAssertEqual(reply.count, 0)

        system.status = .denied
        registration.didRegister(token)
        try await waitForPreview { reply.count == 1 }
        assertReply(try reply.value(), permission: "denied", installationId: grantID)
    }

    func testSingleWaitingReplyTimeoutFailureAndInvalidation() async throws {
        let system = SystemPush()
        system.status = .authorized
        let registration = system.registration()
        let clock = PushClock()
        let consent = PushConsentDouble()
        let (store, rawEnrollment) = try makeStore()
        let enrollment = try store.grantPush(for: rawEnrollment)
        let grantID = try XCTUnwrap(enrollment.pushGrantID)
        let bridge = try makeBridge(registration, store: store, enrollment: enrollment, consent: consent, sleep: clock.sleep)
        defer { bridge.invalidate(); system.releaseAll(); consent.releaseAll(); clock.releaseAll() }
        let first = Reply()
        bridge.handle(.requestPermissionAndToken, reply: first.record)
        try await waitForPreview { clock.durations.count == 1 }
        let second = Reply()
        bridge.handle(.requestPermissionAndToken, reply: second.record)
        assertReply(try first.value(), permission: "granted", installationId: grantID, unavailable: true)
        try await waitForPreview { clock.durations.count == 2 }
        XCTAssertEqual(clock.durations, [.seconds(15), .seconds(15)])
        clock.expire(0)
        try await waitForPreview { clock.finished[0] == true }
        XCTAssertEqual(second.count, 0, "A superseded deadline is cancelled, not transferred to the new call")
        clock.expire(1)
        try await waitForPreview { second.count == 1 }
        assertReply(try second.value(), permission: "default", error: "registration_timeout")

        let failed = Reply()
        bridge.handle(.requestPermissionAndToken, reply: failed.record)
        try await waitForPreview { clock.durations.count == 3 }
        registration.didFailToRegister()
        try await waitForPreview { failed.count == 1 }
        assertReply(try failed.value(), permission: "granted", installationId: grantID, unavailable: true)
        clock.expire(2)
        try await waitForPreview { clock.finished[2] == true }

        let cancelled = Reply()
        bridge.handle(.requestPermissionAndToken, reply: cancelled.record)
        try await waitForPreview { clock.durations.count == 4 }
        system.holdSettings = true
        let status = Reply()
        let anotherStatus = Reply()
        bridge.handle(.status, reply: status.record)
        bridge.handle(.status, reply: anotherStatus.record)
        try await waitForPreview { system.heldSettings.count == 2 }
        bridge.invalidate()
        assertReply(try cancelled.value(), permission: "granted", installationId: grantID, unavailable: true)
        assertReply(try status.value(), permission: "default")
        assertReply(try anotherStatus.value(), permission: "default")
        registration.didRegister(token)
        system.releaseAll()
        clock.expire(3)
        try await waitForPreview { clock.finished[3] == true }

        // Late permission must not open a token waiter or resurrect a reply after retirement.
        system.status = .notDetermined
        system.holdAuthorization = true
        let permission = Reply()
        bridge.handle(.requestPermissionAndToken, reply: permission.record)
        try await waitForPreview { system.heldAuthorization != nil }
        bridge.invalidate()
        assertReply(try permission.value(), permission: "default")
        system.releaseAll()
        system.status = .authorized
        assertReply(try await call(bridge, .status), permission: "granted", token: tokenHex, installationId: grantID)
        XCTAssertEqual(system.registrations, 4)
        XCTAssertEqual([first, second, failed, cancelled, status, anotherStatus, permission].map(\.count), Array(repeating: 1, count: 7))

        // Invalidation during suspended native origin confirmation cancels the alert and persists nothing.
        let ungranted = try makeStore()
        let heldConsent = PushConsentDouble()
        heldConsent.hold = true
        let pendingBridge = try makeBridge(registration, store: ungranted.store, enrollment: ungranted.enrollment, consent: heldConsent)
        defer { pendingBridge.invalidate(); heldConsent.releaseAll() }
        let heldPrompt = Reply()
        pendingBridge.handle(.requestPermissionAndToken, reply: heldPrompt.record)
        try await waitForPreview { heldConsent.held != nil }
        let duplicate = Reply()
        pendingBridge.handle(.requestPermissionAndToken, reply: duplicate.record)
        assertReply(try duplicate.value(), permission: "default")
        XCTAssertEqual(heldConsent.confirmations, 1, "Overlapping call must not dismiss or stack a second alert")
        pendingBridge.invalidate()
        assertReply(try heldPrompt.value(), permission: "default")
        XCTAssertEqual(heldConsent.cancellations, 1)
        heldConsent.releaseAll()
        XCTAssertNil(ungranted.store.pushGrantID(for: ungranted.enrollment), "Late confirmation after invalidation cannot persist a grant")

        // Two views may share the process-owned APNs registration. The old view's
        // invalidation cannot cancel the new view's registration wait.
        let sharedSystem = SystemPush()
        sharedSystem.status = .authorized
        let sharedRegistration = sharedSystem.registration()
        let oldStore = try makeStore()
        let oldGranted = try oldStore.store.grantPush(for: oldStore.enrollment)
        let newStore = try makeStore()
        let newGranted = try newStore.store.grantPush(for: newStore.enrollment)
        let oldGrantID = try XCTUnwrap(oldGranted.pushGrantID)
        let newGrantID = try XCTUnwrap(newGranted.pushGrantID)
        let oldBridge = try makeBridge(sharedRegistration, store: oldStore.store, enrollment: oldGranted, consent: consent)
        let newBridge = try makeBridge(sharedRegistration, store: newStore.store, enrollment: newGranted, consent: consent)
        defer { oldBridge.invalidate(); newBridge.invalidate() }
        let oldReply = Reply()
        let newReply = Reply()
        oldBridge.handle(.requestPermissionAndToken, reply: oldReply.record)
        try await waitForPreview { sharedSystem.registrations == 1 }
        newBridge.handle(.requestPermissionAndToken, reply: newReply.record)
        try await waitForPreview { sharedSystem.registrations == 2 }
        try await waitForPreview { oldReply.count == 1 }
        assertReply(try oldReply.value(), permission: "granted", installationId: oldGrantID, unavailable: true)
        oldBridge.invalidate()
        sharedRegistration.didRegister(token)
        try await waitForPreview { newReply.count == 1 }
        assertReply(try newReply.value(), permission: "granted", token: tokenHex, installationId: newGrantID)
        XCTAssertEqual([oldReply.count, newReply.count], [1, 1])

        // If the enrollment loses its durable grant before the 15s deadline expires,
        // the deadline settles cleanly without installationId or token_unavailable.
        let expiringSystem = SystemPush()
        expiringSystem.status = .authorized
        let expiringRegistration = expiringSystem.registration()
        let expiringClock = PushClock()
        let expiringPair = try makeStore()
        let expiringGranted = try expiringPair.store.grantPush(for: expiringPair.enrollment)
        let expiringBridge = try makeBridge(expiringRegistration, store: expiringPair.store, enrollment: expiringGranted, consent: consent, sleep: expiringClock.sleep)
        defer { expiringBridge.invalidate(); expiringClock.releaseAll() }
        let expiringReply = Reply()
        expiringBridge.handle(.requestPermissionAndToken, reply: expiringReply.record)
        try await waitForPreview { expiringClock.durations.count == 1 }
        try expiringPair.store.beginForget()
        expiringClock.expire(0)
        try await waitForPreview { expiringReply.count == 1 }
        assertReply(try expiringReply.value(), permission: "default")

        try await checkTokenDeadlineWhileSettingsAreHeld(store: store, enrollment: enrollment,
                                                        grantID: grantID, consent: consent)
    }

    private func checkTokenDeadlineWhileSettingsAreHeld(store: GatewayEnrollmentStore, enrollment: GatewayEnrollment,
                                                       grantID: UUID, consent: PushConsentDouble) async throws {
        for tokenArrivedBeforeDeadline in [false, true] {
            let system = SystemPush()
            system.status = .authorized
            let registration = system.registration()
            let clock = PushClock()
            let bridge = try makeBridge(registration, store: store, enrollment: enrollment, consent: consent, sleep: clock.sleep)
            defer { bridge.invalidate(); system.releaseAll(); clock.releaseAll() }

            let reply = Reply()
            bridge.handle(.requestPermissionAndToken, reply: reply.record)
            try await waitForPreview { system.registrations == 1 && clock.durations == [.seconds(15)] }
            system.holdSettings = true
            if tokenArrivedBeforeDeadline {
                registration.didRegister(token)
                try await waitForPreview { system.heldSettings.count == 1 }
                XCTAssertEqual(reply.count, 0, "A token received before the deadline still needs an authorization recheck")
            }

            // The initial authorization no longer reflects the OS. A deadline cannot
            // wait for another settings callback or claim that the grant is usable.
            system.status = .denied
            clock.expire(0)
            try await waitForPreview({ reply.count == 1 }, message: {
                "Token deadline must reply with settings held; token already arrived: \(tokenArrivedBeforeDeadline), suspended reads: \(system.heldSettings.count)"
            })
            assertReply(try reply.value(), permission: "default", error: "registration_timeout")

            if !tokenArrivedBeforeDeadline { registration.didRegister(token) }
            system.releaseAll()
            assertReply(try await call(bridge, .status), permission: "denied", installationId: grantID)
            system.status = .authorized
            assertReply(try await call(bridge, .status), permission: "granted", token: tokenHex, installationId: grantID)
            XCTAssertEqual(reply.count, 1, "A late token or settings result must not settle the same request again")
        }
    }

    func testEnrollmentStoreExcludesWrittenGrantFromBackup() throws {
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file, removeStore: { _ in })
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://gateway.test/"))
        let granted = try store.grantPush(for: store.enroll(origin))
        XCTAssertNotNil(granted.pushGrantID)
        // The fixture directory is not marked, so this checks the file's own exclusion.
        XCTAssertEqual(try state.file.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
    }

    func testEnrollmentStoreExcludesCreatedGatewayPreviewDirectoryFromBackup() throws {
        let state = try PreviewStateFixture(self)
        let directory = state.file.deletingLastPathComponent().appending(path: "GatewayPreview", directoryHint: .isDirectory)
        let file = directory.appending(path: "enrollment.json")
        let store = GatewayEnrollmentStore(fileURL: file, removeStore: { _ in })
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://gateway.test/"))
        try store.enroll(origin)
        XCTAssertEqual(try directory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
    }

    func testEnrollmentStorePushGrantLifecycleValidationAndLegacyDecode() async throws {
        let state = try PreviewStateFixture(self)
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://gateway.test/"))
        let store = GatewayEnrollmentStore(fileURL: state.file, removeStore: { _ in })

        // Legacy 1186cfe4 record without pushGrantID decodes cleanly with nil grant (no auto-migration).
        let legacyStoreID = UUID()
        let legacyBytes = try JSONEncoder().encode(["phase": "enrolled", "storeID": legacyStoreID.uuidString, "origin": origin.rootURL.absoluteString])
        try legacyBytes.write(to: state.file, options: .atomic)
        let legacyExpected = GatewayEnrollment(origin: origin, storeID: legacyStoreID, pushGrantID: nil)
        XCTAssertEqual(try store.state(), .enrolled(legacyExpected))
        XCTAssertNil(store.pushGrantID(for: legacyExpected))

        // Granting persists a valid RFC 4122 UUID distinct from storeID and is idempotent.
        let granted = try store.grantPush(for: legacyExpected)
        let grantID = try XCTUnwrap(granted.pushGrantID)
        XCTAssertNotEqual(grantID, legacyStoreID)
        XCTAssertTrue(GatewayEnrollmentStore.isValidPushUUID(grantID))
        XCTAssertTrue(granted.matchesIdentity(legacyExpected))
        XCTAssertEqual(try store.grantPush(for: legacyExpected), granted)
        XCTAssertEqual(store.pushGrantID(for: legacyExpected), grantID)

        // Forget erases pushGrantID durably; re-enrolling the same origin starts ungranted with a new storeID.
        try store.beginForget()
        XCTAssertEqual(try store.state(), .retiring(legacyStoreID))
        XCTAssertNil(store.pushGrantID(for: granted))
        try await store.finishForget(for: legacyStoreID)
        let reenrolled = try store.enroll(origin)
        XCTAssertNotEqual(reenrolled.storeID, legacyStoreID)
        XCTAssertFalse(reenrolled.matchesIdentity(granted))
        XCTAssertNil(reenrolled.pushGrantID)
        XCTAssertNil(store.pushGrantID(for: reenrolled))
        XCTAssertThrowsError(try store.grantPush(for: granted))

        // Write failure on grantPush fails closed and keeps disk unchanged.
        let failingStore = GatewayEnrollmentStore(fileURL: state.file, writeState: { _, _ in throw BridgeFixtureError.write }, removeStore: { _ in })
        XCTAssertThrowsError(try failingStore.grantPush(for: reenrolled))
        XCTAssertNil(store.pushGrantID(for: reenrolled))

        // Malformed pushGrantID or pushGrantID on non-enrolled phases fails closed.
        let badRecords: [[String: String]] = [
            ["phase": "enrolled", "storeID": reenrolled.storeID.uuidString, "origin": origin.rootURL.absoluteString, "pushGrantID": reenrolled.storeID.uuidString],
            ["phase": "enrolled", "storeID": reenrolled.storeID.uuidString, "origin": origin.rootURL.absoluteString, "pushGrantID": "00000000-0000-0000-0000-000000000000"],
            ["phase": "enrolled", "storeID": reenrolled.storeID.uuidString, "origin": origin.rootURL.absoluteString, "pushGrantID": "11111111-1111-0111-8111-111111111111"],
            ["phase": "enrolled", "storeID": reenrolled.storeID.uuidString, "origin": origin.rootURL.absoluteString, "pushGrantID": "11111111-1111-4111-0111-111111111111"],
            ["phase": "setup", "pushGrantID": grantID.uuidString],
            ["phase": "retiring", "storeID": reenrolled.storeID.uuidString, "pushGrantID": grantID.uuidString],
        ]
        for record in badRecords {
            let bytes = try JSONEncoder().encode(record)
            try bytes.write(to: state.file, options: .atomic)
            XCTAssertThrowsError(try store.state(), record.description)
            XCTAssertEqual(try Data(contentsOf: state.file), bytes)
        }
    }

    func testSwitchAndReenrollRequireNativeConfirmationWithoutExposingCachedToken() async throws {
        let system = SystemPush()
        system.status = .authorized
        let registration = system.registration()
        registration.didRegister(token)

        // Gateway A grants push and receives the cached process token.
        let consentA = PushConsentDouble()
        let originA = try XCTUnwrap(GatewayOrigin(rootInput: "https://gateway-a.test/"))
        let stateA = try PreviewStateFixture(self)
        let storeA = GatewayEnrollmentStore(fileURL: stateA.file, removeStore: { _ in })
        let enrollmentA = try storeA.enroll(originA)
        let bridgeA = try makeBridge(registration, store: storeA, enrollment: enrollmentA, consent: consentA)
        defer { bridgeA.invalidate(); consentA.releaseAll() }
        let replyA = try await call(bridgeA, .requestPermissionAndToken)
        let grantA = try XCTUnwrap(storeA.pushGrantID(for: enrollmentA))
        assertReply(replyA, permission: "granted", token: tokenHex, installationId: grantA)
        XCTAssertEqual(consentA.confirmations, 1)

        // Switching to Gateway B shares the same process token and OS authorization,
        // but status and retryRegistration must not expose the token without B's native grant.
        let consentB = PushConsentDouble()
        let originB = try XCTUnwrap(GatewayOrigin(rootInput: "https://gateway-b.test/"))
        let stateB = try PreviewStateFixture(self)
        let storeB = GatewayEnrollmentStore(fileURL: stateB.file, removeStore: { _ in })
        let enrollmentB = try storeB.enroll(originB)
        let bridgeB = try makeBridge(registration, store: storeB, enrollment: enrollmentB, consent: consentB)
        defer { bridgeB.invalidate(); consentB.releaseAll() }
        assertReply(try await call(bridgeB, .status), permission: "default")
        assertReply(try await call(bridgeB, .retryRegistration), permission: "default")
        XCTAssertEqual(consentB.confirmations, 0)
        XCTAssertEqual(system.registrations, 0)

        consentB.allow = false
        assertReply(try await call(bridgeB, .requestPermissionAndToken), permission: "default")
        XCTAssertEqual(consentB.confirmations, 1)
        XCTAssertNil(storeB.pushGrantID(for: enrollmentB))

        consentB.allow = true
        let replyB = try await call(bridgeB, .requestPermissionAndToken)
        let grantB = try XCTUnwrap(storeB.pushGrantID(for: enrollmentB))
        XCTAssertNotEqual(grantB, grantA)
        assertReply(replyB, permission: "granted", token: tokenHex, installationId: grantB)
        XCTAssertEqual(consentB.confirmations, 2)
        XCTAssertEqual(system.authorizationOptions, [], "OS was already authorized; only native origin confirmation ran")

        // Forgetting and re-enrolling the SAME origin A must also require fresh native confirmation and yield a new grant ID.
        try storeA.beginForget()
        try await storeA.finishForget(for: enrollmentA.storeID)
        let reenrolledA = try storeA.enroll(originA)
        let consentA2 = PushConsentDouble()
        let bridgeA2 = try makeBridge(registration, store: storeA, enrollment: reenrolledA, consent: consentA2)
        defer { bridgeA2.invalidate(); consentA2.releaseAll() }
        assertReply(try await call(bridgeA2, .status), permission: "default")
        let replyA2 = try await call(bridgeA2, .requestPermissionAndToken)
        let grantA2 = try XCTUnwrap(storeA.pushGrantID(for: reenrolledA))
        XCTAssertNotEqual(grantA2, grantA)
        assertReply(replyA2, permission: "granted", token: tokenHex, installationId: grantA2)
        XCTAssertEqual(consentA2.confirmations, 1)

        // Disk write failure on persistGrant fails closed without exposing token or installationId.
        var failGrantWrite = true
        var grantWriteAttempts = 0
        let failingStore = GatewayEnrollmentStore(fileURL: stateA.file, writeState: { bytes, url in
            grantWriteAttempts += 1
            if failGrantWrite { throw BridgeFixtureError.write }
            try bytes.write(to: url, options: .atomic)
        }, removeStore: { _ in })
        try storeA.beginForget()
        try await storeA.finishForget(for: reenrolledA.storeID)
        let failingEnrollment = try storeA.enroll(originA)
        let failingConsent = PushConsentDouble()
        let failingBridge = try makeBridge(registration, store: failingStore, enrollment: failingEnrollment, consent: failingConsent)
        defer { failingBridge.invalidate(); failingConsent.releaseAll() }
        assertReply(try await call(failingBridge, .requestPermissionAndToken), permission: "default", error: "grant_save_failed")
        XCTAssertNil(failingStore.pushGrantID(for: failingEnrollment))
        XCTAssertEqual(grantWriteAttempts, 1)
        assertReply(try await call(failingBridge, .status), permission: "default")

        failGrantWrite = false
        let retriedGrant = try await call(failingBridge, .requestPermissionAndToken)
        let savedGrant = try XCTUnwrap(failingStore.pushGrantID(for: failingEnrollment))
        assertReply(retriedGrant, permission: "granted", token: tokenHex, installationId: savedGrant)
        XCTAssertEqual(failingConsent.confirmations, 2, "Retry must confirm again when the first grant was not saved")
        XCTAssertEqual(grantWriteAttempts, 2)
    }

    func testExplicitRetryRegistrationRecoversOnlyAfterGrantWithoutConsentMutation() async throws {
        let system = SystemPush()
        let registration = system.registration()
        let consent = PushConsentDouble()
        let (store, enrollment) = try makeStore()
        let bridge = try makeBridge(registration, store: store, enrollment: enrollment, consent: consent)
        defer { bridge.invalidate(); consent.releaseAll() }

        // Ungranted enrollment: retryRegistration never registers or prompts across all OS states.
        for status in [UNAuthorizationStatus.notDetermined, .denied, .authorized] {
            system.status = status
            assertReply(try await call(bridge, .retryRegistration), permission: status == .denied ? "denied" : "default")
        }
        XCTAssertEqual(system.registrations, 0)
        XCTAssertEqual(system.authorizationOptions, [])
        XCTAssertEqual(consent.confirmations, 0)
        XCTAssertNil(store.pushGrantID(for: enrollment))

        // Granted enrollment: denied/notDetermined still do not register.
        let granted = try store.grantPush(for: enrollment)
        let grantID = try XCTUnwrap(granted.pushGrantID)
        for status in [UNAuthorizationStatus.notDetermined, .denied] {
            system.status = status
            assertReply(try await call(bridge, .retryRegistration), permission: status == .denied ? "denied" : "default", installationId: grantID)
        }
        XCTAssertEqual(system.registrations, 0)

        // Granted + OS authorized + missing token (startup failure): status reads only, retryRegistration kicks APNs once.
        system.status = .authorized
        assertReply(try await call(bridge, .status), permission: "granted", installationId: grantID)
        XCTAssertEqual(system.registrations, 0)
        assertReply(try await call(bridge, .retryRegistration), permission: "granted", installationId: grantID)
        XCTAssertEqual(system.registrations, 1)
        XCTAssertEqual(system.authorizationOptions, [])
        XCTAssertEqual(consent.confirmations, 0)

        // Delayed APNs callback delivers token to subsequent status read without activation or relaunch.
        registration.didRegister(token)
        assertReply(try await call(bridge, .status), permission: "granted", token: tokenHex, installationId: grantID)
        assertReply(try await call(bridge, .retryRegistration), permission: "granted", token: tokenHex, installationId: grantID)
        XCTAssertEqual(system.registrations, 1, "Cached token avoids redundant APNs registration")

        // While an explicit requestPermissionAndToken wait is active, retryRegistration must not disturb it or double-register.
        let waitingSystem = SystemPush()
        waitingSystem.status = .authorized
        let waitingRegistration = waitingSystem.registration()
        let clock = PushClock()
        let waitingBridge = try makeBridge(waitingRegistration, store: store, enrollment: granted, consent: consent, sleep: clock.sleep)
        defer { waitingBridge.invalidate(); clock.releaseAll() }
        let activeRequest = Reply()
        waitingBridge.handle(.requestPermissionAndToken, reply: activeRequest.record)
        try await waitForPreview { waitingSystem.registrations == 1 }
        assertReply(try await call(waitingBridge, .retryRegistration), permission: "granted", installationId: grantID)
        XCTAssertEqual(waitingSystem.registrations, 1, "retryRegistration must not re-register while permissionRequest is waiting")
        XCTAssertEqual(activeRequest.count, 0)
        waitingRegistration.didRegister(token)
        try await waitForPreview { activeRequest.count == 1 }
        assertReply(try activeRequest.value(), permission: "granted", token: tokenHex, installationId: grantID)
    }

    func testConsentPresenterRefusesInactiveOrOffWindowOwner() async throws {
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://gateway.test/"))
        let offWindowOwner = UIViewController()
        let presenter = GatewayPushConsentPresenter(owner: offWindowOwner, canPresent: { true })
        let offWindowAllowed = await presenter.confirm(origin: origin)
        XCTAssertFalse(offWindowAllowed)

        let inactivePresenter = GatewayPushConsentPresenter(owner: offWindowOwner, canPresent: { false })
        let inactiveAllowed = await inactivePresenter.confirm(origin: origin)
        XCTAssertFalse(inactiveAllowed)
        inactivePresenter.cancel()

        // Hosted UIKit check: alert carries exact enrolled origin, localized prompt, Cancel/Continue actions,
        // refuses when busy, and cancel() dismisses and resolves false once.
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let delegate = try XCTUnwrap(scene.delegate as? SceneDelegate)
        let window = try XCTUnwrap(delegate.window)
        let previous = window.rootViewController
        let host = UIViewController()
        window.rootViewController = host
        window.layoutIfNeeded()
        defer {
            host.dismiss(animated: false)
            window.rootViewController = previous
        }
        let livePresenter = GatewayPushConsentPresenter(owner: host, canPresent: { true })
        var answers: [Bool] = []
        livePresenter.present(origin: origin) { answers.append($0) }
        let alert = try XCTUnwrap(host.presentedViewController as? UIAlertController)
        XCTAssertEqual(alert.title, origin.rootURL.absoluteString)
        XCTAssertEqual(alert.message, "Allow push notifications from this gateway?")
        XCTAssertEqual(alert.actions.map(\.title), ["Cancel", "Continue"])
        XCTAssertEqual(alert.actions.map(\.style), [.cancel, .default])
        // Overlapping presentation while alert is up fails closed immediately without disturbing the open alert.
        let secondAllowed = await GatewayPushConsentPresenter(owner: host, canPresent: { true }).confirm(origin: origin)
        XCTAssertFalse(secondAllowed)
        XCTAssertTrue(host.presentedViewController === alert)
        livePresenter.cancel()
        try await waitForPreview { host.presentedViewController == nil }
        XCTAssertEqual(answers, [false])
    }

    func testProfileEnvironmentUsesEntitlementThenBuildFallback() throws {
        func profile(_ entitlements: [String: Any]) throws -> Data {
            // A CMS envelope is not an UTF-8 file. The payload alone is XML.
            let payload = try PropertyListSerialization.data(fromPropertyList: ["Entitlements": entitlements], format: .xml, options: 0)
            return Data([0x30, 0x82, 0xFF, 0xC0, 0x80, 0x00]) + payload + Data([0xA0, 0xFE, 0x00, 0xFF])
        }
        XCTAssertEqual(GatewayPushEnvironment.resolve(profile: try profile(["aps-environment": "development"]), debug: false), .sandbox)
        XCTAssertEqual(GatewayPushEnvironment.resolve(profile: try profile(["aps-environment": "production"]), debug: true), .production)
        for invalid in [nil, Data([0xFF, 0x00]), Data("<?xml><plist>bad</plist>".utf8),
                        try profile([:]), try profile(["aps-environment": "unexpected"]), try profile(["aps-environment": 1])] {
            XCTAssertEqual(GatewayPushEnvironment.resolve(profile: invalid, debug: true), .sandbox)
            XCTAssertEqual(GatewayPushEnvironment.resolve(profile: invalid, debug: false), .production)
        }
    }

    func testWarmActivationRetriesSilentRegistrationOnlyWithoutCachedToken() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let system = SystemPush()
        system.status = .authorized
        let registration = system.registration()
        let (store, enrollment, controller) = try enrolledWithStore(fixture, registration, granted: false)
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await ready(web)
        // Ungranted enrollment never registers silently on startup or activation, even when OS is authorized.
        controller.coverForInactivity()
        controller.uncoverAfterActivation()
        assertReply(try await jsReply(web, "{action:'status'}"), permission: "default")
        XCTAssertEqual(system.registrations, 0, "Ungranted enrollment must not call APNs registration on startup or activation")

        // Once granted, returning from Settings (.denied -> .authorized) silently retries only while uncached.
        system.status = .denied
        let granted = try store.grantPush(for: enrollment)
        let grantID = try XCTUnwrap(granted.pushGrantID)
        controller.coverForInactivity()
        controller.uncoverAfterActivation()
        try await waitForPreview { system.settingsReads >= 2 }
        XCTAssertEqual(system.registrations, 0)
        let originalURL = try XCTUnwrap(web.url)
        _ = try await web.evaluateJavaScript("window.activationMarker = 'same document'")

        controller.coverForInactivity()
        system.status = .authorized
        controller.uncoverAfterActivation()
        try await waitForPreview { system.registrations == 1 }
        assertReply(try await jsReply(web, "{action:'status'}"), permission: "granted", installationId: grantID)

        registration.didRegister(token)
        for _ in 0..<2 {
            controller.coverForInactivity()
            controller.uncoverAfterActivation()
            assertReply(try await jsReply(web, "{action:'status'}"), permission: "granted", token: tokenHex, installationId: grantID)
        }
        XCTAssertEqual(system.registrations, 1, "Warm activation does not re-register a cached token")
        XCTAssertEqual(system.authorizationOptions, [], "Warm activation never prompts for consent")
        XCTAssertIdentical(controller.webView, web)
        XCTAssertEqual(web.url, originalURL)
        let marker = try await web.evaluateJavaScript("window.activationMarker") as? String
        XCTAssertEqual(marker, "same document", "Retry must keep the current document, not reload its URL")
    }

    func testBridgeRejectsSubframesForeignOriginsAndMalformedMessages() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let system = SystemPush()
        system.status = .authorized
        let registration = system.registration()
        registration.didRegister(token)
        let (_, enrollment, controller) = try enrolledWithStore(fixture, registration, granted: true)
        defer { controller.retireOwner() }
        let grantID = try XCTUnwrap(enrollment.pushGrantID)
        let web = try XCTUnwrap(controller.webView)
        try await ready(web)
        XCTAssertEqual(system.registrations, 0, "showEnrollment does not re-register a cached token")
        assertReply(try await jsReply(web, "{action:'status'}"), permission: "granted", token: tokenHex, installationId: grantID)
        assertReply(try await jsReply(web, "{action:'requestPermissionAndToken'}"), permission: "granted", token: tokenHex, installationId: grantID)
        assertReply(try await jsReply(web, "{action:'retryRegistration'}"), permission: "granted", token: tokenHex, installationId: grantID)
        for body in ["null", "[]", "'status'", "{}", "{action:1}", "{action:'unknown'}", "{action:'status', extra:null}"] {
            let result = try await js(web, """
                const handler = window.webkit.messageHandlers.dshMobilePush;
                return await handler.postMessage(\(body)).then(() => 'accepted', () => 'rejected');
                """) as? String
            XCTAssertEqual(result, "rejected", body)
        }

        for role: LoopbackHTTPSFixture.Server in [.enrolled, .foreign] {
            let src = fixture.url(role, "/__preview/push-frame")
            let result = try await js(web, """
                return await new Promise(resolve => {
                    const frame = document.createElement('iframe');
                    const receive = event => {
                        if (event.source !== frame.contentWindow) return;
                        window.removeEventListener('message', receive);
                        frame.remove();
                        resolve([event.origin, event.data]);
                    };
                    window.addEventListener('message', receive);
                    frame.src = src;
                    document.body.appendChild(frame);
                });
                """, arguments: ["src": src.absoluteString]) as? [String]
            XCTAssertEqual(result, [String(fixture.url(role).absoluteString.dropLast()), "rejected"], role.rawValue)
        }
        // The navigation policy refuses foreign top-level loads. Probe the same admission
        // predicate with a synthetic default-port boundary and equivalent IPv6 spellings.
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://[2001:db8::1]"))
        XCTAssertTrue(GatewayPushBridge.admits(origin, scheme: "https", host: "2001:0db8:0:0:0:0:0:1", port: 0))
        XCTAssertTrue(GatewayPushBridge.admits(origin, scheme: "HTTPS", host: "[2001:DB8::1]", port: 443))
        XCTAssertFalse(GatewayPushBridge.admits(origin, scheme: "https", host: "2001:db8::1", port: 444))
        XCTAssertFalse(GatewayPushBridge.admits(origin, scheme: "http", host: "2001:db8::1", port: 443))
        XCTAssertFalse(GatewayPushBridge.admits(origin, scheme: "https", host: "2001:db8::2", port: 443))

        // Exercise the gate independently of GatewayWebNavigation, which prevents a
        // foreign top-level load in production. Same host, different TLS fixture port.
        let enrolledOrigin = try XCTUnwrap(GatewayOrigin(rootInput: fixture.url(.enrolled).absoluteString))
        let bridge = GatewayPushBridge(origin: enrolledOrigin, registration: registration,
                                       grantAccess: .init(isEnrollmentCurrent: { true }, currentGrantID: { grantID }, confirmGrant: { true },
                                                          cancelConfirmation: {}, persistGrant: { grantID }))
        let isolated = WKWebView()
        bridge.attach(to: isolated)
        defer { bridge.detach() }
        let foreignMain = fixture.url(.foreign, "/__preview/foreign")
        isolated.load(URLRequest(url: foreignMain))
        try await waitForPreview { isolated.url == foreignMain && isolated.title == "Foreign Document" && !isolated.isLoading }
        try await assertUntrustedMainPage(isolated)

        // WebKit exposes the handler in a different view sharing the content controller.
        // Even an otherwise allowed main-frame origin must be rejected from that view.
        let unrelated = WKWebView(frame: .zero, configuration: isolated.configuration)
        unrelated.load(URLRequest(url: fixture.url(.enrolled)))
        try await ready(unrelated)
        try await assertUntrustedMainPage(unrelated)
        XCTAssertEqual(system.authorizationOptions, [])
        XCTAssertEqual(system.registrations, 0, "Rejected frames and malformed calls cannot have push side effects")
    }

    func testProvisionalAndCommittedNavigationInvalidateOldReply() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let system = SystemPush()
        let registration = system.registration()
        let (_, enrollment, controller) = try enrolledWithStore(fixture, registration, granted: true)
        defer { controller.retireOwner(); system.releaseAll() }
        let grantID = try XCTUnwrap(enrollment.pushGrantID)
        let web = try XCTUnwrap(controller.webView)
        try await ready(web)
        controller.onDocumentInvalidated = {} // A replaceable observer must not own bridge retirement.
        system.status = .authorized
        try await startCall(web, "waiting", "requestPermissionAndToken")
        try await waitForPreview { system.registrations == 1 }
        system.holdSettings = true
        try await startCall(web, "checking", "status")
        try await waitForPreview { system.heldSettings.count == 1 }

        // Keep the old document live while navigation has been accepted but not committed.
        let held = fixture.url(.enrolled, "/__preview/push-held?id=\(UUID().uuidString)")
        web.load(URLRequest(url: held))
        assertReply(try await jsReply(web, "window.waiting", promise: true), permission: "granted", installationId: grantID, unavailable: true)
        assertReply(try await jsReply(web, "window.checking", promise: true), permission: "default")
        XCTAssertEqual(web.title, "Enrolled")
        system.releaseAll()

        // Acceptance precedes the outgoing GET. On legacy WebKit the old page can
        // settle both replies before the server has received the replacement request.
        try await awaitHeldResponse(held)

        // Calls arriving from the still-live page during provisional navigation need a
        // second fence at commit. Hold a request *inside* native permission work.
        system.status = .notDetermined
        system.holdAuthorization = true
        try await startCall(web, "late", "requestPermissionAndToken")
        try await waitForPreview { system.heldAuthorization != nil }
        system.holdSettings = true
        try await startCall(web, "lateStatus", "status")
        try await waitForPreview { system.heldSettings.count == 1 }
        var release = URLRequest(url: held, timeoutInterval: 5)
        release.httpMethod = "POST"
        let (_, response) = try await URLSession.shared.data(for: release)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204)
        try await waitForPreview { web.title == "Preview Push Replacement" && !web.isLoading }
        system.status = .authorized
        system.releaseAll()
        assertReply(try await jsReply(web, "{action:'status'}"), permission: "granted", installationId: grantID)
        XCTAssertEqual(system.registrations, 1, "The old document's late authorization cannot rearm registration after commit")
        registration.didRegister(token)
        assertReply(try await jsReply(web, "{action:'status'}"), permission: "granted", token: tokenHex, installationId: grantID)
        let missing = try await web.evaluateJavaScript("typeof window.late + ',' + typeof window.lateStatus") as? String
        XCTAssertEqual(missing, "undefined,undefined")

        // Drive the actual navigation delegate's termination event without killing a
        // simulator process, so the live document can inspect its cancellation reply.
        system.holdSettings = true
        try await startCall(web, "terminated", "status")
        try await waitForPreview { system.heldSettings.count == 1 }
        let navigation = try XCTUnwrap(web.navigationDelegate)
        navigation.webViewWebContentProcessDidTerminate?(web)
        assertReply(try await jsReply(web, "window.terminated", promise: true), permission: "default")
    }

    func testRetirementRemovesHandlerAndReleasesView() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let system = SystemPush()
        let registration = system.registration()
        let (_, _, controller) = try enrolledWithStore(fixture, registration, granted: true)
        defer { controller.retireOwner(); system.releaseAll() }
        weak let retired = controller.webView
        do {
            let web = try XCTUnwrap(controller.webView)
            try await ready(web)
            system.holdAuthorization = true
            try await startCall(web, "waiting", "requestPermissionAndToken")
            try await waitForPreview { system.heldAuthorization != nil }
            system.holdSettings = true
            try await startCall(web, "checking", "status")
            try await waitForPreview { system.heldSettings.count == 1 }
            controller.retireOwner()
            try await waitForPreview { web.url?.absoluteString == "about:blank" && !web.isLoading }
            let type = try await web.evaluateJavaScript("typeof window.webkit?.messageHandlers?.dshMobilePush") as? String
            XCTAssertEqual(type, "undefined", "Retirement removes the reply-bearing page handler, not just its delegate")
        }
        XCTAssertNil(controller.webView)
        try await waitForPreview { retired == nil }
        // Release both held native calls only after the old view is gone. A bridge
        // retaining the reply closure would keep the view alive until this point.
        system.status = .authorized
        system.releaseAll()
        let (_, replacementEnrollment, replacement) = try enrolledWithStore(fixture, registration, granted: true)
        defer { replacement.retireOwner() }
        let replacementGrant = try XCTUnwrap(replacementEnrollment.pushGrantID)
        let web = try XCTUnwrap(replacement.webView)
        try await ready(web)
        XCTAssertEqual(system.registrations, 1, "Only the replacement's authorized startup may register")
        registration.didRegister(token)
        assertReply(try await jsReply(web, "{action:'status'}"), permission: "granted", token: tokenHex, installationId: replacementGrant)
    }

    func testHostedSwitchReenrollRestartAndExplicitRetryRegistration() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await fixture.setRootStatus(200)
        addTeardownBlock { @MainActor in try await LoopbackHTTPSFixture.load().setRootStatus(503) }

        let system = SystemPush()
        system.status = .notDetermined
        let registration = system.registration()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let originA = try XCTUnwrap(GatewayOrigin(rootInput: fixture.url(.enrolled).absoluteString))
        let originB = try XCTUnwrap(GatewayOrigin(rootInput: fixture.url(.unavailable).absoluteString))

        // 1. Gateway A enrolls ungranted: status hides token and makes zero APNs registrations.
        let enrollmentA = try store.enroll(originA)
        state.cleanUp(enrollmentA.storeID, in: self)
        var allowPrompt = true
        var prompts: [GatewayOrigin] = []
        let grantA: UUID
        weak var releasedA: WKWebView?
        do {
            let controllerA = GatewayViewController(store: store, notificationRouter: GatewayNotificationRouter(),
                                                    pushRegistration: registration, confirmPushGrant: { origin in
                prompts.append(origin)
                return allowPrompt
            })
            defer { controllerA.retireOwner() }
            controllerA.loadViewIfNeeded()
            let webA = try XCTUnwrap(controllerA.webView)
            releasedA = webA
            try await ready(webA)
            assertReply(try await jsReply(webA, "{action:'status'}"), permission: "default")
            XCTAssertEqual(system.registrations, 0)

            // Explicit Enable confirms natively, requests OS auth, persists grantA, and awaits token.
            try await startCall(webA, "grantA", "requestPermissionAndToken")
            try await waitForPreview { system.registrations == 1 }
            registration.didRegister(token)
            grantA = try XCTUnwrap(store.pushGrantID(for: enrollmentA))
            assertReply(try await jsReply(webA, "window.grantA", promise: true), permission: "granted", token: tokenHex, installationId: grantA)
            XCTAssertEqual(prompts, [originA])
            XCTAssertEqual(system.authorizationOptions, [[.alert, .sound, .badge]])
        }
        try await waitForPreview { releasedA == nil }

        // 2. Restart with fresh uncached registration: granted startup silently registers;
        // if startup fails, explicit JS retryRegistration recovers without activation or prompt.
        let restartSystem = SystemPush()
        restartSystem.status = .authorized
        let restartRegistration = restartSystem.registration()
        weak var releasedRestartedA: WKWebView?
        do {
            let restartedA = GatewayViewController(store: store, notificationRouter: GatewayNotificationRouter(),
                                                   pushRegistration: restartRegistration, confirmPushGrant: { _ in
                XCTFail("Already-granted restart must not prompt native confirmation")
                return false
            })
            defer { restartedA.retireOwner() }
            restartedA.loadViewIfNeeded()
            let restartedWebA = try XCTUnwrap(restartedA.webView)
            releasedRestartedA = restartedWebA
            try await ready(restartedWebA)
            try await waitForPreview { restartSystem.registrations == 1 }
            restartRegistration.didFailToRegister()
            assertReply(try await jsReply(restartedWebA, "{action:'status'}"), permission: "granted", installationId: grantA)
            XCTAssertEqual(restartSystem.registrations, 1, "Plain status read cannot restart failed registration")
            assertReply(try await jsReply(restartedWebA, "{action:'retryRegistration'}"), permission: "granted", installationId: grantA)
            XCTAssertEqual(restartSystem.registrations, 2, "Explicit retryRegistration silently restarts APNs registration")
            restartRegistration.didRegister(token)
            assertReply(try await jsReply(restartedWebA, "{action:'status'}"), permission: "granted", token: tokenHex, installationId: grantA)
            XCTAssertEqual(restartSystem.authorizationOptions, [])
        }
        try await waitForPreview { releasedRestartedA == nil }

        // 3. Forget A and switch to Gateway B sharing the cached process token and OS authorization:
        // B must not see the cached token via status/retryRegistration until B confirms natively.
        try store.beginForget()
        try await store.finishForget(for: enrollmentA.storeID)
        let enrollmentB = try store.enroll(originB)
        state.cleanUp(enrollmentB.storeID, in: self)
        system.status = .authorized
        let grantB: UUID
        weak var releasedB: WKWebView?
        do {
            let controllerB = GatewayViewController(store: store, notificationRouter: GatewayNotificationRouter(),
                                                    pushRegistration: registration, confirmPushGrant: { origin in
                prompts.append(origin)
                return allowPrompt
            })
            defer { controllerB.retireOwner() }
            controllerB.loadViewIfNeeded()
            controllerB.uncoverAfterActivation()
            let webB = try XCTUnwrap(controllerB.webView)
            releasedB = webB
            try await ready(webB)
            assertReply(try await jsReply(webB, "{action:'status'}"), permission: "default")
            assertReply(try await jsReply(webB, "{action:'retryRegistration'}"), permission: "default")
            XCTAssertEqual(system.registrations, 1, "Ungranted switch must not register")

            allowPrompt = false
            assertReply(try await jsReply(webB, "{action:'requestPermissionAndToken'}"), permission: "default")
            XCTAssertNil(store.pushGrantID(for: enrollmentB))
            allowPrompt = true
            let replyB = try await jsReply(webB, "{action:'requestPermissionAndToken'}")
            grantB = try XCTUnwrap(store.pushGrantID(for: enrollmentB))
            XCTAssertNotEqual(grantB, grantA)
            assertReply(replyB, permission: "granted", token: tokenHex, installationId: grantB)
        }
        try await waitForPreview { releasedB == nil }

        // 4. Forget B and re-enroll SAME origin A: fresh storeID, ungranted status, fresh grant ID.
        try store.beginForget()
        try await store.finishForget(for: enrollmentB.storeID)
        let reenrolledA = try store.enroll(originA)
        state.cleanUp(reenrolledA.storeID, in: self)
        let controllerA2 = GatewayViewController(store: store, notificationRouter: GatewayNotificationRouter(),
                                                 pushRegistration: registration, confirmPushGrant: { origin in
            prompts.append(origin)
            return true
        })
        defer { controllerA2.retireOwner() }
        controllerA2.loadViewIfNeeded()
        let webA2 = try XCTUnwrap(controllerA2.webView)
        try await ready(webA2)
        assertReply(try await jsReply(webA2, "{action:'status'}"), permission: "default")
        let replyA2 = try await jsReply(webA2, "{action:'requestPermissionAndToken'}")
        let grantA2 = try XCTUnwrap(store.pushGrantID(for: reenrolledA))
        XCTAssertNotEqual(grantA2, grantA)
        XCTAssertNotEqual(grantA2, grantB)
        assertReply(replyA2, permission: "granted", token: tokenHex, installationId: grantA2)
        XCTAssertEqual(prompts, [originA, originB, originB, originA])
    }

    func testHostedPushConsentAlertCoveredByScenePrivacyOverlayAndCancelledOnNavigation() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let system = SystemPush()
        system.status = .authorized
        let registration = system.registration()
        registration.didRegister(token)
        let (store, enrollment, controller) = try enrolledWithStore(fixture, registration, granted: false)
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        let scene = try XCTUnwrap(mounted.window.windowScene)
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await ready(web)

        // Real GatewayPushConsentPresenter via presentShellAlert (no injected closure).
        try await startCall(web, "consent", "requestPermissionAndToken")
        try await waitForPreview { controller.presentedViewController is UIAlertController }
        let alert = try XCTUnwrap(controller.presentedViewController as? UIAlertController)
        XCTAssertEqual(alert.title, enrollment.origin.rootURL.absoluteString)
        XCTAssertEqual(alert.message, "Allow push notifications from this gateway?")
        XCTAssertEqual(alert.actions.map(\.title), ["Cancel", "Continue"])

        // Becoming inactive covers the push consent alert with ScenePrivacyOverlay without mutating alert subviews.
        controller.coverForInactivity()
        let overlay = try XCTUnwrap(scene.windows.first {
            !$0.isHidden && $0.rootViewController?.view.accessibilityIdentifier == "gateway.privacyOverlay"
        }, "ScenePrivacyOverlay must cover an open push consent alert during inactivity")
        XCTAssertGreaterThan(overlay.windowLevel.rawValue, mounted.window.windowLevel.rawValue)
        XCTAssertTrue(mounted.window.accessibilityElementsHidden)
        XCTAssertTrue(controller.presentedViewController === alert)
        XCTAssertNil(alert.view.previewSubview("gateway.alertCover", of: UIView.self))

        // Activation restores the alert without answering it.
        controller.uncoverAfterActivation()
        XCTAssertNil(scene.windows.first { !$0.isHidden && $0.rootViewController?.view.accessibilityIdentifier == "gateway.privacyOverlay" })
        XCTAssertFalse(mounted.window.accessibilityElementsHidden)
        XCTAssertTrue(controller.presentedViewController === alert)
        XCTAssertNil(store.pushGrantID(for: enrollment))

        // Main-frame navigation cancels the open push consent alert and persists no grant.
        web.load(URLRequest(url: fixture.url(.enrolled, "/__preview/local")))
        try await waitForPreview { controller.presentedViewController == nil && web.title == "Same Origin" && !web.isLoading }
        XCTAssertNil(store.pushGrantID(for: enrollment))

        // Calling requestPermissionAndToken while inactive refuses immediately without presenting an alert.
        controller.coverForInactivity()
        assertReply(try await jsReply(web, "{action:'requestPermissionAndToken'}"), permission: "default")
        XCTAssertNil(controller.presentedViewController)
        XCTAssertNil(store.pushGrantID(for: enrollment))
    }

    func testStaleOrCorruptEnrollmentRefusesNativeAlertAndOSPrompt() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let system = SystemPush()
        system.status = .notDetermined
        let registration = system.registration()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file, removeStore: { _ in })
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: fixture.url(.enrolled).absoluteString))
        let enrollment = try store.enroll(origin)
        state.cleanUp(enrollment.storeID, in: self)

        // 1. Live view with real GatewayPushConsentPresenter: .retiring, replaced, and corrupt disk states
        // must refuse immediately with permission "default", zero alert presentation, and zero OS prompts.
        weak var releasedFirst: WKWebView?
        do {
            let controller = GatewayViewController(store: store, notificationRouter: GatewayNotificationRouter(),
                                                   pushRegistration: registration)
            let mounted = try mountPreview(controller)
            defer { mounted.restore() }
            controller.uncoverAfterActivation()
            let web = try XCTUnwrap(controller.webView)
            releasedFirst = web
            try await ready(web)

            try store.beginForget()
            assertReply(try await jsReply(web, "{action:'requestPermissionAndToken'}"), permission: "default")
            XCTAssertNil(controller.presentedViewController, "Retiring enrollment must not present native push confirmation")
            XCTAssertEqual(system.authorizationOptions, [], "Retiring enrollment must not invoke OS authorization")

            try await store.finishForget(for: enrollment.storeID)
            let replacement = try store.enroll(origin)
            state.cleanUp(replacement.storeID, in: self)
            assertReply(try await jsReply(web, "{action:'requestPermissionAndToken'}"), permission: "default")
            XCTAssertNil(controller.presentedViewController, "Replaced enrollment must not present native push confirmation")
            XCTAssertEqual(system.authorizationOptions, [], "Replaced enrollment must not invoke OS authorization")

            try Data("corrupt".utf8).write(to: state.file, options: .atomic)
            assertReply(try await jsReply(web, "{action:'requestPermissionAndToken'}"), permission: "default")
            XCTAssertNil(controller.presentedViewController, "Corrupt enrollment must not present native push confirmation")
            XCTAssertEqual(system.authorizationOptions, [], "Corrupt enrollment must not invoke OS authorization")
        }
        try await waitForPreview { releasedFirst == nil }

        // 2. Mid-confirmation disappearance: enrollment becomes retiring while confirmation is suspended;
        // returning true must not call OS requestAuthorization or persist a grant.
        try FileManager.default.removeItem(at: state.file)
        let secondEnrollment = try store.enroll(origin)
        state.cleanUp(secondEnrollment.storeID, in: self)
        weak var releasedSecond: WKWebView?
        do {
            var midContinuation: CheckedContinuation<Bool, Never>?
            let midController = GatewayViewController(store: store, notificationRouter: GatewayNotificationRouter(),
                                                      pushRegistration: registration, confirmPushGrant: { _ in
                await withCheckedContinuation { midContinuation = $0 }
            })
            defer {
                midController.retireOwner()
                midContinuation?.resume(returning: false)
                midContinuation = nil
            }
            midController.loadViewIfNeeded()
            let midWeb = try XCTUnwrap(midController.webView)
            releasedSecond = midWeb
            try await ready(midWeb)
            try await startCall(midWeb, "midDisappear", "requestPermissionAndToken")
            try await waitForPreview { midContinuation != nil }
            try store.beginForget()
            midContinuation?.resume(returning: true)
            midContinuation = nil
            assertReply(try await jsReply(midWeb, "window.midDisappear", promise: true), permission: "default")
            XCTAssertEqual(system.authorizationOptions, [], "Disappearing enrollment mid-confirmation must not burn OS prompt")
            XCTAssertEqual(try store.state(), .retiring(secondEnrollment.storeID))
        }
        try await waitForPreview { releasedSecond == nil }
    }

    private func makeStore(originText: String = "https://gateway.test/") throws -> (store: GatewayEnrollmentStore, enrollment: GatewayEnrollment) {
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file, removeStore: { _ in })
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: originText))
        let enrollment = try store.enroll(origin)
        return (store, enrollment)
    }

    private func makeBridge(_ registration: GatewayPushRegistration,
                            store: GatewayEnrollmentStore,
                            enrollment: GatewayEnrollment,
                            consent: PushConsentDouble,
                            sleep: GatewayPushBridge.Sleep? = nil) throws -> GatewayPushBridge {
        GatewayPushBridge(
            origin: enrollment.origin,
            registration: registration,
            grantAccess: .init(
                isEnrollmentCurrent: { store.hasCurrentEnrollment(enrollment) },
                currentGrantID: { store.pushGrantID(for: enrollment) },
                confirmGrant: { await consent.confirm() },
                cancelConfirmation: { consent.cancel() },
                persistGrant: { try store.grantPush(for: enrollment).pushGrantID! }
            ),
            sleep: sleep
        )
    }

    private func call(_ bridge: GatewayPushBridge, _ action: GatewayPushBridge.Action) async throws -> [String: Any] {
        let result = Reply()
        bridge.handle(action, reply: result.record)
        try await waitForPreview { result.count > 0 }
        return try result.value()
    }

    private func assertReply(_ reply: [String: Any], permission: String, token: String? = nil,
                             installationId: UUID? = nil, unavailable: Bool = false, error: String? = nil,
                             file: StaticString = #filePath, line: UInt = #line) {
        var keys: Set<String> = ["supported", "permission", "token", "bundleId", "environment"]
        let expectedError = unavailable ? "token_unavailable" : error
        if installationId != nil { keys.insert("installationId") }
        if expectedError != nil { keys.insert("error") }
        XCTAssertEqual(Set(reply.keys), keys, file: file, line: line)
        XCTAssertEqual(reply["supported"] as? Bool, true, file: file, line: line)
        XCTAssertEqual(reply["permission"] as? String, permission, file: file, line: line)
        if let token { XCTAssertEqual(reply["token"] as? String, token, file: file, line: line) }
        else { XCTAssertTrue(reply["token"] is NSNull, file: file, line: line) }
        XCTAssertEqual(reply["installationId"] as? String, installationId?.uuidString.lowercased(), file: file, line: line)
        XCTAssertEqual(reply["error"] as? String, expectedError, file: file, line: line)
        XCTAssertEqual(reply["bundleId"] as? String, Bundle.main.bundleIdentifier, file: file, line: line)
        #if DEBUG
        XCTAssertEqual(reply["environment"] as? String, "sandbox", file: file, line: line)
        #else
        XCTAssertEqual(reply["environment"] as? String, "production", file: file, line: line)
        #endif
    }

    private func enrolledWithStore(_ fixture: LoopbackHTTPSFixture, _ registration: GatewayPushRegistration,
                                   granted: Bool) throws -> (GatewayEnrollmentStore, GatewayEnrollment, GatewayViewController) {
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: fixture.url(.enrolled).absoluteString))
        var enrollment = try store.enroll(origin)
        if granted { enrollment = try store.grantPush(for: enrollment) }
        state.cleanUp(enrollment.storeID, in: self)
        let controller = GatewayViewController(store: store, notificationRouter: GatewayNotificationRouter(), pushRegistration: registration)
        controller.loadViewIfNeeded()
        return (store, enrollment, controller)
    }

    private func ready(_ web: WKWebView) async throws {
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        let type = try await web.evaluateJavaScript("typeof window.webkit?.messageHandlers?.dshMobilePush?.postMessage") as? String
        _ = try XCTUnwrap(type == "function" ? type : nil, "The enrolled main page has no reply-bearing push handler (observed \(type ?? "nil"))")
    }

    private func startCall(_ web: WKWebView, _ key: String, _ action: String) async throws {
        _ = try await web.evaluateJavaScript("window.\(key) = window.webkit.messageHandlers.dshMobilePush.postMessage({action:'\(action)'}); null")
    }

    private func assertUntrustedMainPage(_ web: WKWebView) async throws {
        let result = try await js(web, """
            const handler = window.webkit.messageHandlers.dshMobilePush;
            return await handler.postMessage({action:'status'}).then(() => 'accepted', () => 'rejected');
            """) as? String
        XCTAssertEqual(result, "rejected")
    }

    private func awaitHeldResponse(_ url: URL) async throws {
        var probe = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2)
        probe.httpMethod = "HEAD"
        let deadline = ContinuousClock.now + .seconds(5)
        repeat {
            let (_, response) = try await URLSession.shared.data(for: probe)
            let status = (response as? HTTPURLResponse)?.statusCode
            if status == 204 { return }
            _ = try XCTUnwrap(status == 404 ? status : nil, "Unexpected held-response readiness status: \(String(describing: status))")
            try await Task.sleep(for: .milliseconds(20))
        } while ContinuousClock.now < deadline
        XCTFail("The server never held the replacement request")
        throw URLError(.timedOut)
    }

    private func jsReply(_ web: WKWebView, _ expression: String, promise: Bool = false) async throws -> [String: Any] {
        let request = promise ? expression : "window.webkit.messageHandlers.dshMobilePush.postMessage(\(expression))"
        let value = try await js(web, "return await \(request);")
        return try XCTUnwrap(value as? [String: Any])
    }

    private func js(_ web: WKWebView, _ script: String, arguments: [String: Any] = [:]) async throws -> Any? {
        try await web.callAsyncJavaScript("""
            return await Promise.race([(async () => { \(script) })(),
                new Promise((_, reject) => setTimeout(() => reject(new Error('push fixture reply deadline')), 3000))]);
            """, arguments: arguments, in: nil, contentWorld: .page)
    }
}

@MainActor
private final class Reply {
    private(set) var count = 0
    private var result: Any?
    private var error: String?

    func record(_ result: Any?, _ error: String?) {
        count += 1
        if count != 1 { XCTFail("Reply completed more than once") }
        self.result = result
        self.error = error
    }

    func value() throws -> [String: Any] {
        XCTAssertNil(error, "Valid messages never use WebKit's error slot")
        return try XCTUnwrap(result as? [String: Any], "Expected a reply dictionary")
    }
}

@MainActor
private final class SystemPush {
    var status: UNAuthorizationStatus = .notDetermined
    var grantAuthorization = true
    var authorizationError: BridgeFixtureError?
    var holdSettings = false
    var holdAuthorization = false
    private(set) var settingsReads = 0
    private(set) var registrations = 0
    private(set) var authorizationOptions: [UNAuthorizationOptions] = []
    private(set) var heldSettings: [CheckedContinuation<UNAuthorizationStatus, Never>] = []
    private(set) var heldAuthorization: CheckedContinuation<Bool, Never>?

    func registration() -> GatewayPushRegistration {
        GatewayPushRegistration(authorizationStatus: { [self] in
            settingsReads += 1
            if holdSettings { return await withCheckedContinuation { heldSettings.append($0) } }
            return status
        }, requestAuthorization: { [self] options in
            authorizationOptions.append(options)
            if let authorizationError { throw authorizationError }
            if holdAuthorization { return await withCheckedContinuation { heldAuthorization = $0 } }
            if grantAuthorization { status = .authorized }
            return grantAuthorization
        }, register: { [self] in registrations += 1 })
    }

    func releaseAll() {
        holdSettings = false
        holdAuthorization = false
        let settings = heldSettings
        heldSettings.removeAll()
        for continuation in settings { continuation.resume(returning: status) }
        heldAuthorization?.resume(returning: grantAuthorization)
        heldAuthorization = nil
    }
}

@MainActor
private final class PushClock {
    private(set) var durations: [Duration] = []
    private var pending: [Int: CheckedContinuation<Void, Never>] = [:]
    private(set) var finished: [Int: Bool] = [:]

    func sleep(_ duration: Duration) async throws {
        let id = durations.count
        durations.append(duration)
        await withCheckedContinuation { pending[id] = $0 }
        finished[id] = Task.isCancelled
        try Task.checkCancellation()
    }

    func expire(_ id: Int) { pending.removeValue(forKey: id)?.resume() }
    func releaseAll() { for id in Array(pending.keys) { expire(id) } }
}

private enum BridgeFixtureError: Error { case write, authorization }

@MainActor
private final class PushConsentDouble {
    var allow = true
    var hold = false
    private(set) var confirmations = 0
    private(set) var cancellations = 0
    private(set) var held: CheckedContinuation<Bool, Never>?

    func confirm() async -> Bool {
        confirmations += 1
        if hold { return await withCheckedContinuation { held = $0 } }
        return allow
    }

    func cancel() {
        cancellations += 1
    }

    func releaseAll() {
        hold = false
        held?.resume(returning: allow)
        held = nil
    }
}
