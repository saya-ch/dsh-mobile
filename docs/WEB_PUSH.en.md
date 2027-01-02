# Mobile browser Web Push

[简体中文](<WEB_PUSH.md>) · [Documentation](<README.md>)

> **Plugin 0.8.0 adds iPhone / iPad Web Push.** Pair in Safari, add the page to your Home Screen, then explicitly enable notifications inside DSH. Push targets capable iOS/iPadOS **18.4+ Home Screen web apps**; no native iOS app or notification SaaS account is needed.

> **Android Chrome candidate:** Web Push can be enabled in a paired, ordinary tab in stable Google Chrome on Android without installing a Home Screen app. Physical Android Chrome delivery and taps are not yet verified. This path does not change the Android App or iOS behavior.

## Using DSH Mobile on iPhone and iPad

DSH Mobile runs as a plugin on your **computer**. On iPhone/iPad, open its dedicated Mobile Access page in **Safari**, pair with the computer, then optionally add it to the Home Screen as a web app (PWA). No native iOS app download is needed. Start with the [connection guide](<../README.en.md#connection-guide>); you can use DSH sessions and Workspaces without enabling notifications.

Home Screen installation does not provide offline DSH: the computer, DSH and its Mobile Gateway must stay running, and the phone must be able to reach the gateway to use it. The **18.4+ target below applies to optional Web Push**, not to ordinary browser access; browser compatibility still depends on the DSH frontend.

## Requirements

- On Apple, use a capable iPhone/iPad Home Screen web app, opened in standalone mode, with the page-level `window.pushManager` API. Ordinary Safari tabs and older iOS do not get a worker fallback.
- On Android, use stable Google Chrome in a top-level regular tab; the page must expose the required browser APIs and Android/Google Chrome client hints. The Android App WebView, in-app browsers, other Chromium browsers and desktop Chrome are not supported by this path. No HarmonyOS compatibility is claimed.
- A **stable, trusted HTTPS origin** and an existing DSH Mobile browser pairing. HTTP and continuing through a certificate warning are not supported push configurations. The Android app's private-CA pin does not make an iPhone browser trust that CA.
- A computer plugin build that supports your browser (Apple Home Screen support began in **0.8.0**), with DSH and the Mobile Gateway for the exact HTTPS origin running. Some DSH versions lack a public service push depends on; push is then disabled while ordinary Mobile access keeps working.
- Apple needs outbound access to Apple's push infrastructure from the host and phone. Chrome needs outbound DNS and HTTPS (TCP 443) from the host to `fcm.googleapis.com`, and the phone's Chrome installation must be able to reach Google's push infrastructure. No Apple developer membership, Firebase project, notification SaaS account or new public inbound port is required. This feature does not create a VPN, change certificates, open a firewall or configure a proxy.

A publicly trusted private HTTPS hostname is architecturally eligible. The phone must still reach that origin to install, enable, authenticate and open a conversation. Delivery over a private/Tailscale origin is **unverified**; do not expose a private backend just to try push. Random tunnel hostnames are unsuitable for stable installation consent: an origin change never migrates authorization or subscriptions automatically. For persistent addresses, see [Cloudflare named tunnels](<CLOUDFLARE_TUNNEL.en.md>) or [your own HTTPS reverse proxy](<SELF_HOSTED_ORIGIN.en.md>); configuring an address alone does not prove push delivery.

## Enable explicitly

1. Open and pair the dedicated DSH Mobile page on the intended HTTPS origin. On iPhone/iPad, use Safari's **Share → Add to Home Screen**, then launch that icon rather than an ordinary tab. If a pairing-code form appears, follow the [fresh-code recovery steps](<#if-the-home-screen-app-shows-a-pairing-form>). On Android, stay in the paired Chrome tab.
2. **Inside the DSH page**, open **Settings → General** and find **Web push notifications**, separate from the Android **Task notifications** action. This is not the iPhone/iPad system Settings app.
3. In Chrome, select **Prepare browser** first. This registers only the notification worker; it does not request permission, subscribe or save consent. Then select **Enable** and respond to Chrome's permission prompt. In the Apple Home Screen app, go straight to **Enable**. Page load, reconnect and host restart never request permission or subscribe automatically. Enable completes only after the host saves consent.
4. Choose the categories you want. **Send test** allows one request per installation per minute, with a 60-second TTL; its success means **accepted by the push provider**, not delivered, displayed, read or answered on the phone.

The browser installation ID only distinguishes containers; it is not a credential. Another browser/profile or origin has separate consent. The host derives ownership from the authenticated paired device, not an ID supplied by the page.

An unsupported browser may show an explanation instead of an Enable control. Switching to another Chromium-based browser is not a workaround for missing Google Chrome support.

### If the Home Screen app shows a pairing form

Safari and the installed app may have separate login state. This recovery is for a **Pairing code** form, not the ordinary reconnect page that renews an existing pairing; it is also independent of whether you enable push.

1. On the computer, stay on the **same LAN/Remote connection and HTTPS origin** used for the Home Screen installation. For LAN, select **Generate pairing QR code**, then **Copy pairing link**. For Remote, select **Generate pairing QR code** in the remote panel as well (the two generate buttons share that label and are told apart by the panel they appear in), then **Copy remote pairing link**. Copy reuses the current code; generate a new one before pairing another installation instead of copying an already consumed link again.
2. From that fresh link's fragment (after `#`), copy **only the 43-character value of `token=`** into the installed app's **Pairing code** field. Do not paste the whole URL or an Android `dsh1.`/`dsh2.` key. If the link has no `token=` field, check that you selected a browser-compatible HTTPS entry; do not extract a code from an Android key or bypass a certificate warning.
3. Complete pairing in the **Home Screen app** before the new code expires; do not consume it in Safari first. Pairing codes work once, so generate a new link after use or expiry. Treat the entire link and code as secrets: do not post them in issues or logs. Keep existing installations, paired-device records and site data.

### Everyday notification expectations

Push is best effort, not an alarm service. Host sleep/shutdown, disabled origin, phone connectivity, Focus settings and platform scheduling can delay or prevent delivery.

Closing the page does **not** disable saved push consent. **Disable** stops future eligible sends but retains the browser subscription so the next explicit Enable can reuse it if it is still usable, without unsubscribing and creating a replacement. Explicit logout and device revocation have the separate effects listed [below](<#consent-logout-and-revocation>). A notification tap may require login and never answers or approves anything; **Send test** opens the app root, not a conversation.

## What can notify

All six categories default on **after** master opt-in. They cover authorized user-facing sessions, including off-screen sessions and ordinary forks; they are not restricted to the conversation currently open on the phone.

| Category | Meaning |
| --- | --- |
| Questions | A public input request remains unresolved/answerable. A timed question that continues after timeout may still qualify; a queued matching answer (or one currently being admitted from the inbox, `admitting`) suppresses the obsolete alert and is rechecked at provider preflight ([#623](https://github.com/saya-ch/dsh-mobile/issues/623)/[#624](https://github.com/saya-ch/dsh-mobile/issues/624)). |
| Plans | An actual unresolved plan-review request. |
| Approvals | A permission request actually dispatched through the public request lifetime, not merely an audit entry. |
| Responses | An ordinary non-goal response has committed and remains current after coalescing. While the lead's subagent tree is still working, its response waits for the tree to settle so a team handoff notifies once; a newer lead turn supersedes the held alert. The wait does not extend the 30-minute outcome expiry counted from the source event: a tree still working when it passes produces no response alert. |
| Goals | A committed goal completion or genuine blocked outcome, not each continuation round. |
| Failures | A confirmed unrecovered terminal failure requiring attention, not every error or retry. |

Routine streaming/progress, runtime-child completion chatter and user-requested Stop do not notify. A child blocker is observed only when DSH exposes an actual human-directed request through the owning workflow; the plugin never fabricates parent questions or inspects private child state. Quick auto-decisions can settle before the attention delay and produce no alert. A notification says an event occurred, not that someone currently owns a wait. The lead's tree wait relies on the optional public subagent runtime: when DSH does not provide it, a response keeps the ordinary coalescing delay, and questions, plans, approvals, goals and failures never wait behind it.

Lock-screen text is generic and localized in English, Simplified Chinese, Italian, Japanese, Korean, Spanish, French or German. It contains no question body, tool arguments, goal objective, conversation excerpt or raw error. Notification tags do not guarantee replacement or withdrawal.

## Consent, logout and revocation

| Action/event | Effect |
| --- | --- |
| Close the page or let its short login session expire | Saved push consent remains while persistent pairing authorization and the origin remain valid. Opening DSH still requires authentication. |
| Select Disable | Durably stop Host sends and revoke the registration while retaining the browser subscription in a non-delivering state for the next explicit Enable. Clear the subscription through browser site-data controls when required. |
| Explicit Mobile logout | Disable this paired device's push on the current origin before clearing its short session; retain the pairing. A failed disable must not report a completed logout. |
| Revoke/reset a device or let its persistent credential expire | Purge affected push registrations and queued work, including devices with no open page. |
| Stop a Gateway/provider or change its origin | Stop that origin's sends. Other origins keep their own consent. Re-enabling on a new origin is explicit. |
| Restart DSH | Preserve keys, consent and bounded fresh delivery state, then recheck authorization and source eligibility. Do not replay historical conversations. |

A send already accepted/in flight at the provider may still arrive after disable or revocation; it cannot reliably be recalled. Re-enabling does not announce old history to a newly enrolled installation. Stale settings must be refreshed before a new user action; old Enable/preferences/Disable requests are never automatically replayed after an authentication or generation failure.

## Tap behavior and privacy

The notification tap URL is the same-origin HTTPS root (`/`), either by itself or with only the `mobile-push` query parameter carrying an opaque delivery reference (`/?mobile-push=<reference>`). The reference contains no conversation text or authorization token. The Gateway authenticates the paired device and checks scope, device, origin and expiry before resolving it. Expired login uses the existing safe root-return flow; an opaque reference does not bypass login.

After the public Workspace and Session lists are ready, Mobile rechecks that the session exists and opens it through DSH's normal UI action. A resolved request can open its session with a neutral notice; a tap never answers, approves or reopens an old prompt. An expired, foreign, missing or deleted target gives a neutral unavailable/session-list fallback. Consuming the reference removes only its query parameter without forcing a reload.

Do not assume unsent drafts or in-flight sends survive notification navigation. On Apple the browser chooses warm versus cold navigation; the Chrome worker asks the browser to open a window at the validated tap URL. A fresh DSH launch may initially show the most recently active conversation. The Chrome worker has a notification-only scope: it does not control the app page, intercept requests or cache authenticated pages or API data. The Apple page-level path does not register or unregister a worker, and it does not intercept requests or cache authenticated pages or API data.

## Host-plugin custom text

A trusted computer-side plugin may depend on the `mobilePush` service and submit a Session, title and body for categories the user already enabled:

```ts
await ctx.mobilePush.notify({
  sessionId,
  title: 'Conversation name',
  body: 'The response is ready',
  category: 'response',
})
```

Titles are limited to 80 characters and bodies to 200; control characters become spaces. The result reports how many recipient deliveries were newly queued. The Host still checks Session existence, pairing authorization, each device's category preference, registration limits, expiry and concurrency. A tap keeps the Gateway-generated opaque reference instead of putting the raw Session ID in the URL. Custom text remains in the private push state until delivery or at most 30 minutes of expiry; do not submit passwords, Tokens or content that must never leave the computer.

## Limits and delivery failures

- At most **4 registrations per paired device**, **256 registrations and 256 pending deliveries per authorization scope**, and **4 concurrent sends**. Overflow rejects new work rather than deleting another installation or blocking DSH.
- Attention expires **5 minutes** after the original request; outcomes expire **30 minutes** after their source event, including a lead response still held for its subagent tree. Retries do not renew freshness.
- At most **3 attempts**, each with an absolute **10-second** budget; retry delays start at **1 second**, then **5 seconds**, with bounded Retry-After only inside the original lifetime.
- An eligible send that meets HTTP 404/410 retires a dead registration, which the Host then deletes once that save succeeds. For a Chrome (FCM) subscription the Host first records that subscription's fingerprint, not its endpoint or keys, with its owner, installation and retirement time in a sidecar file, then offers **Repair** instead of a plain Enable, and while the Host retains the matching record it refuses the old subscription. A record file that is missing when the Host starts simply means no records, with no warning; an unreadable one is ignored with a warning and the Host continues with no retired subscriptions. A failed save leaves the record in memory while the file on disk may lag, and the oldest records are evicted past 4 per device or 256 per scope, so that refusal is not permanent: once the record is gone the old subscription may be enrolled again if it passes the other enrollment checks, and if it is, a later 404/410 from an eligible send can retire it again. HTTP 401/403 suspends delivery for configuration/key repair without clearing pairings. Other permanent errors drop the job; network/429/5xx retries remain bounded.
- Receipts and tap references are bounded. A crash after provider acceptance but before saving the receipt can cause a duplicate; delivery is not exactly once.

The sender accepts only validated Apple HTTPS endpoints and supported `fcm.googleapis.com` Web Push endpoints. It rejects redirects and unsafe DNS destinations, and encrypts payloads with Web Push/VAPID. Subscription endpoints, keys and private notification state are credentials: do not paste them into issues or logs. A notification storage/network failure must not change a DSH answer, approval or turn result.

## Troubleshooting and deliberate repair

| State/problem | Next step |
| --- | --- |
| Unavailable explanation shown | Check the supported browser context above, trusted HTTPS, the authenticated dedicated Mobile page and DSH public services. Android Chrome must identify as Google Chrome on Android. Ordinary Safari and older iOS have no worker fallback. |
| Install guidance on Apple | Launch the Home Screen icon rather than an ordinary Safari tab. Android Chrome does not require installation. |
| Chrome offers Repair | Check site notification permission, reopen or refresh the paired page, then select **Repair** if offered. This is explicit; no automatic re-enrollment occurs. Where a registration still exists, use **Disable** to stop Host sends even if the browser subscription is no longer usable. A foreign worker occupying the scope or an existing subscription with a different key is not automatically replaced. |
| Chrome offers Repair after the push provider rejected the subscription | FCM retired this browser's saved subscription (HTTP 404/410), so FCM no longer delivers notifications for that subscription, and while the Host retains the matching retirement record it refuses to register that subscription again for this device. On restart the Host uses the records saved on disk; a missing file is silent and an unreadable file logs a warning, and with no matching record the obsolete subscription may be accepted again if it passes the other enrollment checks, after which another eligible 404/410 can retire it again. **Repair** only removes the rejected subscription, after a fresh read, and nothing is removed until you choose it. Then choose **Enable** on a fresh click to create a new subscription. Normally no **Disable** is offered in this state, because the Host has already stopped sending to that subscription. If a **Disable** does appear beside **Repair**, the Host still holds this device's registration, so use **Disable** only to stop Host sends; it does not touch the browser subscription. |
| Chrome says the rejected subscription could not be removed | In Chrome's site settings, change this site's notification permission (Chrome removes the subscription when the permission is changed), then reload this page and choose **Enable**. If it still cannot be enabled, clear this site's data and pair again. |
| Permission denied | Change the site's notification permission in system/browser settings, return to the app and make a new explicit Enable action. No prompt is forced. |
| It says granted but the Home Screen app stays silent | iOS records notification permission at site level; a re-added Home Screen app can inherit `granted` without receiving an independent authorization. The settings row shows this site-level state. If Disable/Enable still produces no delivery, remove the Home Screen app, clear the site's data, then add and authorize it again; do not guess or silently recreate the current app's subscription. |
| Registration failed / stale settings | Refresh/reopen to read current state, then explicitly retry. Do not repeatedly resubmit an old request. |
| Existing subscription uses another application key | Do not automatically unsubscribe it. After a host key reset, retrying Enable alone will not fix this conflict; identify its owner and arrange deliberate browser-side repair. |
| Suspended / repair-required | Check host key/configuration and private-file access. Do not delete paired-device state or silently replace VAPID keys. |
| Logout temporarily unavailable | Saved notification consent cannot yet be safely disabled. Keep the page and explicitly retry after the computer's push services recover; closing the page is not disabling notifications. |
| Test accepted but no alert | Check phone permission/Focus/network, whether the host and gateway are running, and original freshness; provider acceptance is not a delivery receipt. |

Lost/corrupt VAPID material with existing registrations fails closed. A host administrator may deliberately reset **notification state only** with `POST /api/mobile-access/push/reset` and JSON `{ "confirm": "reset-web-push" }` through the existing trusted local desktop-admin API. This is a destructive notification reset, not a phone endpoint or an automatic repair button: all browser push consents require explicit re-enrollment afterwards, while pairings remain intact. The reset is **host-registry-wide** — it clears registrations across attached devices and origins, not only the browser that later meets the conflict — so an existing subscription can keep ordinary re-enable failing; no validated destructive repair recipe is promised here. Keep the normal desktop Host/Origin/source protections; never expose this administration path publicly or manually remove paired-device files.

### Downgrading the plugin

If possible, **Disable** Chrome Web Push on the existing origin before downgrading. Older plugin builds that do not support FCM cannot deliver Chrome notifications but retain compatibility with the existing Apple state format. They also ignore the private `mobile-push/push-state.retired.json` file, which remembers Chrome subscriptions the push provider retired; it is kept beside `push-state.json`, never inside it, so after upgrading again those subscriptions may be offered as Repair again. That file is what the upgraded Host works from: a missing file is silent, an unreadable one logs a warning, and while the Host retains a matching record it refuses the old subscription. The Chrome worker or subscription can remain in the browser; downgrading does not remove them. After upgrading again, review the current status and explicitly Enable or Repair if needed. Do not reset all Web Push state, clear all site data or remove pairings just to downgrade.

## Independent channels and acceptance

Android's native permission/SSE path stays independent of Apple and Chrome Web Push. A newer Android App can explicitly enable background reminders below Task notifications: a foreground service keeps the paired connection available after Android suspends the page. This requires an additional persistent notification and remains subject to foreground-service time limits, battery policy and connectivity; iroh does not participate in this background service yet. The independently maintained **dsh-ping** channel is not modified or automatically disabled; enabling both can produce separate alerts. Web Push adds no cross-channel deduplication or foreground suppression.

Web Push, native iOS push (APNs) and Android task notifications all follow the [team response rule](<#what-can-notify>) when DSH provides the optional subagent service. A newer lead turn replaces a pending response, and a response still waiting after 30 minutes expires. Android can also notify from a progress snapshot, so Mobile keeps the lead task running until teammates finish. Child progress and failures still update immediately. Older hosts keep their previous timing.

For everyday setup, send a test notification first, then check the categories you need. Keep the existing Home Screen installation and pairing data; reopen the page after updating the computer plugin to load its new interface. See [contribution checks](https://github.com/saya-ch/dsh-mobile/blob/main/CONTRIBUTING.md#select-behavior-checks) for packed runtime validation and maintenance commands.

## Verification status

Historical Web Push acceptance uses the contributor's development testing on **iPhone 17 Pro Max / iOS 27.0.1**, covering six notification categories, background/locked/closed-page delivery, taps, disable/revocation, offline windows and host restarts. The maintainer has not independently repeated Apple-device tests; no corresponding physical iPad or other device/OS record is available. Reusing a subscription after Disable and custom Host text still require physical iOS verification; Android background reminders have been verified on Debug build 0.7.3/build 88 (one device over a cloudflared public tunnel) for the foreground service, the persistent notification, a real completed-turn event arriving while backgrounded and locked, a tap opening the `dsh-session` conversation, and disabling the opt-in stopping the service and removing the notification; the official-signer APK, iroh, and other networks/OEMs remain unverified.

Automation covers settings, authentication, encrypted payloads, tap ownership, restart and cleanup, not actual Apple delivery. The missing-target fixture uses a never-created session; a genuinely persisted-then-deleted session remains untested because the current public DSH API does not expose the needed delete operation. Push is best effort and does not replace manual confirmation of important tasks.

The packed Chrome smoke separates synthetic provider acceptance, a real Chromium worker notification record and synthetic click-handler/navigation checks. Production Google delivery, Android Chrome background/closed-tab or locked-screen receipt, and physical notification taps (including expired login) still need device verification. Deferring the Android App's task completion announcement behind the subagent tree is covered by source tests only; it has not been checked on a physical Android device, and no channel promises exactly-once delivery.
