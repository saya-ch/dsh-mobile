# Xiaomi submission and MiPush setup

What is already in the tree and what still needs the Xiaomi console.

## Signing

The release APK is signed with a locally generated key (the repository had none):

| Item | Value |
| --- | --- |
| Keystore | `D:\work\ds1\build-output\dsh-mobile-release.jks` |
| Alias | `dsh-mobile` |
| Credentials | `D:\work\ds1\build-output\release-keystore.txt` |
| Certificate SHA-256 | `01:18:A8:5A:54:D6:6B:E5:90:5D:F0:61:FD:6B:FA:BF:31:0B:3B:1D:0A:9F:49:7E:98:37:89:BC:E9:7A:77:EA` |
| Package | `io.github.sayach.dshmobile` |
| versionCode / versionName | `101` / `0.8.8` |

Back up the keystore and password: an app update must carry the same key.
Register this SHA-256 fingerprint (and, for debug testing, the debug one) on the
Xiaomi platform.

## MiPush

The client SDK is vendored at
`apps/mobile/android/app/libs/MiPush_SDK_Client_7_12_4-C_3rd.aar`.
Registration is inert until the build carries credentials:

```powershell
cd apps/mobile/android
.\gradlew :app:assembleDebug -PirohNative=false -PmipushAppId=<AppID> -PmipushAppKey=<AppKey>
```

`MiPushReceiver` stores the RegID under the `dsh_mobile_mipush` preferences and
accepts pass-through task snapshots. Server-side sending (the DSH plugin calling
the MiPush HTTP API with AppSecret) is not implemented yet: it needs the RegID to
be reported to the Host first.

## Super Island

The client side is implemented in `TaskProgressLiveUpdate`:

- AOSP Live Updates: promotion is requested on API 36+ even before the user grants
  it, because the request is what exposes the per-app switch.
- Xiaomi focus notification: `miui.focus.param` with `param_v2` follows the
  published template example; the focus permission is queried before attaching it.

Island authorization is a Xiaomi-side service, not a runtime permission:

1. Certified Xiaomi developer account, application created and reviewed.
2. MiPush service enabled (for server push).
3. Super Island service enabled, certificate fingerprints configured.
4. Scenario pre-review and full plan review.
5. Device whitelist for testing (OAID, 30 days, up to 10 devices).
6. Add `com.xiaomi.xms.APP_ID` and `com.xiaomi.xms.BUILD_TYPE_DEBUG` meta-data
   for the testing build.
7. Online verification, then release.

I cannot register the app on the Xiaomi platform: it requires your account,
identity certification and console approvals. The APK, fingerprint and package
identity above are the inputs that step needs.
