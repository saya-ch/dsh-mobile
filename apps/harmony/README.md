# HarmonyOS HTTPS shell (experimental)

[简体中文](README.zh-CN.md)

This is an **unreleased community contribution**, not a published DSH Mobile app. It provides an ArkTS/ArkWeb client for the existing computer-side `dsh-mobile` gateway. It does not contain another DSH frontend, run a model, or replace the computer's tools and workspace.

## Scope

- Pair by the system QR scanner or by pasting the complete `dsh1.`/`dsh2.` pairing URL.
- Verify a private CA against the pairing key's instance fingerprint before sending credentials.
- Pair, renew and probe the existing native authentication endpoints; encrypt device tokens and CA records using a HUKS AES-256-GCM key.
- Install the four host-only secure Session/CSRF cookie aliases, then open the same authenticated DSH mobile web page used by other clients.
- Keep top-level navigation on the exact HTTPS origin, verify private-CA HTTPS and WSS certificate errors, clear old SSL decisions, and open only explicitly selected external HTTPS links in the system browser.
- Use ArkWeb's normal file picker/camera UI. No global JavaScript bridge, background task service, iroh transport, voice permission or persistent native notification is included in this first version.
- In-app downloads are outside this first version: a WebDownloadDelegate cancels them instead of leaving an unstarted task or temporary file behind.

The minimum is **HarmonyOS 6.0.0 (API 20)**. Older ArkWeb callbacks do not expose the certificate chain for both main resources and WSS, so this project does not pretend to support secure private-CA pairing there. Public-CA operation on older systems is not a tested fallback.

## Privacy and security boundary

- Only `ohos.permission.INTERNET` is requested. System QR scanning does not grant the app its own camera permission. Web permission requests are denied in this version.
- The complete pairing link and device token are secrets. Never include them in logs, issue reports, screenshots or test fixtures.
- `/mobile-access/ca.cer` is the **only** request allowed to use API 18+'s `remoteValidation: 'skip'` bootstrap mode. Its response is bounded and its self-signed CA, validity and SHA-256 instance fingerprint must pass before any authenticated request. There is no trust-all authentication or WebView mode.
- RCP uses the saved CA in memory, disables redirects for every native request, and uses `ValidationCallback` to validate the chain, hostname and validity period against that CA. It does not assume a leaf-key SPKI pin is valid while gateway leaf keys rotate. A redirect cannot forward a pairing token to another origin.
- Saved device records are encrypted, not just stored in preferences. Decryption failure is a storage error, not an empty device list, and must not overwrite existing data.
- SSL exceptions require `Untrusted`, the paired HTTPS/WSS authority and successful chain/hostname/date validation against the saved anchor. Other SSL errors are cancelled.
- Cookie host scope ignores ports, so alias batches are serialised per host. A batch that has begun must complete rather than leave a new Session with an old CSRF token.
- Cookies do not provide port isolation: connecting to a different gateway on the same host replaces that host's aliases. Use distinct hostnames if two independent web sessions must remain alive at once; reconnecting installs the selected gateway's fresh aliases.
- Failure to clear an old SSL decision closes the page rather than treating the cache as cleared. RCP callback chain shapes and private-CA WSS behaviour still require native/device verification.
- Removing a record only deletes the local encrypted credential. Revoke the device on the computer's Mobile Access page to revoke access.
- Cookie expiry is reported separately from record deletion. Failed origins are persisted in an encrypted retry list (`pending_cookie_origins_v1`), cleared for the host once fresh aliases are installed, and retried without dropping concurrent additions.
- No signing private key, real CA, real device token or personal conversation belongs in this project. Debug web inspection is disabled by default.

## Build

Use JDK 17 and the official **Command Line Tools 6.0.0.878 (API 20)**. Download the package from Huawei's [official download page](https://developer.huawei.com/consumer/cn/download/command-line-tools-for-hmos) and check its SHA-256. The project uses `modelVersion: 6.0.0`, `compatibleSdkVersion` and `targetSdkVersion` `6.0.0(20)`; these are not the hvigorw version numbers.

The CI workflow uses the Linux x64 package (`2,104,648,065` bytes) with SHA-256:

```text
e7259a012b0329267af6ac1c6885f3fcd4063c77c84c21999a9bbb5f2ee66e53
```

With the official tools' `bin` directory on `PATH`:

```sh
cd apps/harmony
ohpm install --all
(cd entry && ohpm install --all)
hvigorw clean --no-daemon
hvigorw assembleHap --mode module -p product=default -p buildMode=debug --no-daemon
```

On Linux, `scripts/build-harmony-linux.sh` wraps the verified download and the same commands. Set `HARMONY_CLI_URL` to the official Linux CLI URL; `HARMONY_CLI_DIR` optionally selects a private local tool cache (defaulting to `${XDG_CACHE_HOME:-$HOME/.cache}/dsh-mobile-harmony-cli` with mode `0700`, symlink/owner/writability checks, a `.verified-sha256` stamp, and `--prepare-only` for cache-priming). The archive's SHA-256 is fixed in the script. Generated `oh_modules`, locks from dependency resolution and HAP outputs are not source signing material.

The unsigned development HAP is only a build artifact. Physical-device installation requires the developer's own HarmonyOS signing setup. An unsigned HAP, a browser test or a Node test is not a physical-device acceptance result.

## Verification

From the repository root:

```sh
npx vitest run tests/harmony-gateway-policy.test.ts tests/harmony-project.test.ts tests/harmony-async-policy.test.ts
```

These tests execute the actual portable ArkTS policy through the repository's TypeScript toolchain, check URL/session rejection paths, resource parity, manifest restrictions and security wiring. They do **not** execute ArkUI, HUKS, X.509, ArkWeb cookies or TLS on HarmonyOS. Those still need the official native compiler and API 20 device tests, including:

- pair → web → renew → revoke, private-CA WSS, certificate replacement, cancellation, keyboard/draft retention, and picker cancellation;
- 302 redirect interception into `/mobile-access/login` across `onLoadIntercept`, `onOverrideUrlLoading` and `onPageBegin`;
- RCP `httpEventsHandler` (`onHeaderReceive` / `onDataReceive`) cancellation and body buffering behaviour for oversized responses;
- concurrent `onSslErrorEvent` callbacks and single-settlement cancellation;
- HUKS `abortSession` cleanup after a failed or interrupted crypto session;
- `setKeyboardAvoidMode(KeyboardAvoidMode.RESIZE)` applied inside the `loadContent` callback.

The workflow `.github/workflows/harmony.yml` builds and runs the HarmonyOS portable test suite; it does not duplicate the full repository `verify` job already run by `ci.yml`.

## Repository tests and contribution

No Android, plugin or Windows release version is advanced by this experiment. There is no published HarmonyOS download or release track yet. The project is Apache-2.0, like the repository; retain its licence and third-party notices.
