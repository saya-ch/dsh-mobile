# Mobile composer layout

[简体中文](MOBILE_COMPOSER_TOOLBAR.md) · [Third-party compatibility](../README.en.md#third-party-plugin-compatibility)

> Compact, wrapping narrow-screen composer controls have been available since plugin 0.6.0; toolbar layout corrections since 0.6.3; and public-slot wrapper touch-target corrections since 0.6.4. Android and mobile browsers use the plugin-served page; these web changes do not require reinstalling the App.

The narrow-screen composer preserves DSH's native structure and handlers. Model names truncate when space is limited, additional controls wrap, and Send/Stop retain touch dimensions. Entire native groups wrap according to their actual width. Switches are not stretched into action buttons, and inline dialogs, menus and lists do not receive compact toolbar sizing.

## Layout and limits

Current DSH puts left and right extensions under different React parents, and its width observer measures those two native groups. It exposes no parent `conversation.input.toolbar` entry. The current implementation does not combine all plugins into a shared upper scrollport, move DOM, copy core callbacks or flatten the tree with `display:contents`.

Compact/overflow fixes use the available public slots. A future upstream parent-toolbar capability can be evaluated separately.

## Statistics visibility

The statistics toggle is off by default. Turn on **Settings → General → Statistics dock: control button** and the authenticated dedicated Mobile page shows it on the right of the composer at widths up to 768px; while it is off the page is exactly as before, with no added control. Once on, statistics are visible by default, and the toggle hides the complete statistics dock, including its context control and dock extensions, and shows it again on the next tap. This changes presentation only: DSH keeps the original composer mounted, retains the draft and continues collecting statistics. If local storage rejects a write, the current page still keeps both choices; when storage is available, other pages at the same address synchronize the preference. Wide screens and ordinary DSH pages show neither the toggle nor the settings row, and keep the upstream default dock behavior.

An open statistics popup must close before its anchor is hidden. The control closes the panel it owns: DSH writes its supplier marker only onto its own `<style>` tags and never onto the element a popup hangs from, so keying on that marker would make the close unreachable and a tap on hide would record the preference while the dock stayed on screen. If the panel still refuses to unmount, the hide completes anyway after a short bound and the panel is left to the user. Third-party callbacks are left untouched; while closure is incomplete the anchor stays visible and the hide button remains available to retry.

## Jump to turns

The jump-to-turns setting is off by default. Turn it on at **Settings → General → Mobile access → Chat tab turn menu**. Only an authenticated dedicated Mobile page shows the row and installs the feature. While off, no session-header component is registered and no style, arrow, listener or DOM is added; the tab bar and its native click behavior are unchanged. Once on, a session with at least two turns gets the small arrow inside the Chat tab and the ARIA required by its menu; the decoration does not participate in tab sizing or layout. Inactive Chat tabs may show the decorative arrow but do not declare a menu: the first tap only performs the native view switch, and a second tap after returning to Chat opens the menu.

The menu is titled **Jump to turn** and shows **N turns**. Each item lists the turn number, a one-line prompt preview and a response preview clamped to two lines; missing prompts and unfinished responses use localized placeholder text. The current turn is marked with ✓ and selected styling; opening the menu focuses that item and reveals it, and a long list scrolls inside the menu. The menu opens fixed below the Chat tab, clamped inside the viewport with gutters, and is at most 320px wide on narrow screens. It closes on a pointer press outside the menu or the active Chat tab, Esc or Tab, the Android app's Back button, scrolling the conversation, a window or visual-viewport change, a view or session switch, or an outline change. Arrow Up/Down wrap through the items, Home/End jump to the ends, and Esc/Tab close the menu and return focus to the Chat tab.

Choosing a rendered turn scrolls natively inside the conversation scrollport `[data-conversation-scroll]` from the public `[data-chat-turn]` row anchor, landing the target row about 24px below the top. When the target turn is not loaded, the menu asks the public `sessions` service for history through `binding(sessionId).session.loadThrough(seq)`, waits up to 15 seconds for loading, then up to 3 seconds for the row to render before scrolling. A failed load, timeout, missing service or target that does not appear in time leaves the position unchanged without throwing or scrolling; switching sessions or views, disposing the controller, or removing the target from the outline invalidates a pending result. The implementation reads only the public `turnOutline` projection, the DOM markers above and the paging method. DSH currently exposes no public “jump to turn” action, so identifying the current turn and landing the scroll use DOM geometry rather than React fiber/props or private navigation fields.

The preference is stored in local storage at the current address. If the device rejects a write, the current page keeps the choice while it lives; when storage is available, other pages at the same address also synchronize it. The menu and arrow use existing DSH theme variables and respect `prefers-reduced-motion` by disabling the arrow transition. Turning the feature off or disposing a session removes the style, arrow, menu and listeners and restores the tab's previous inline position; the 28px tab height, 44px minimum touch width, right-aligned More button and single-line tab-bar budget are unchanged.

### Test scope

`tests/turn-menu.test.ts` and `tests/turn-menu-settings.test.ts` use Vitest to cover the preference defaults, persistence and synchronization, the dedicated-page and opt-in gate, slot wiring, copy in eight interface languages, outline validation, keyboard movement and menu geometry, and the bounded loader's success, rejection, timeout and cancellation results. `npm run smoke:turn-menu` bundles the real component and mobile stylesheet into synthetic session-header and conversation-scroll fixtures and checks, in local Playwright Chromium, that an off page adds no elements, the decoration and menu, focus and keyboard behavior, closing paths, loaded and paged turns, rejection, a target row that appears after rejection, target-row render timeout, stale results after a view switch or outline removal, disposal cleanup and layout budgets at 360/393/430px. The fixtures contain only synthetic text and stand-in services; this is not verification on a real DSH runtime or a physical phone, nor does it establish correctness under arbitrary third-party skins.

## Compact extension boundaries

The layout preserves native parent groups and adjusts wrapping, spacing and reachability. It does not guess third-party classes to hide labels, errors or task-recovery exits. Icons, quota summaries and compact preferences belong to the plugin providing the control; without a public compact interface, keep its existing presentation instead of adding an ineffective setting. Small visual icons still need reachable touch targets.

Public-slot checks also cover compact shapes representing an auto-continue switch, Fast icon, quota summary and existing-task recovery entry. These are presentation fixtures without service behavior, not evidence that a particular community plugin's interfaces, task operations or quota requests work.

On small screens, direct span/div wrappers with a non-switch button in the public left/right slots reserve room for the 44px target, preventing it from escaping the upstream slot wrapper into adjacent controls. The rule does not identify third-party classes; pure switches, popup wrappers and wrappers containing buttons only deeper in their trees are excluded, as are wide viewports.

## Display size and available space

When text is oversized or little reading space remains, first check **Settings → General → Mobile font size**. **More font settings** shows only the code size and text/code family controls actually supported by the current DSH theme. These web preferences are local to the current address, without changing the computer or other devices. They do not guarantee font changes in a terminal canvas or arbitrary third-party controls.

The Android App's **Settings → General → Page zoom** resizes the entire WebView independently of web font size; reset it to 100% when comparing defaults. It appears only when the App advertises the required native capability, not in mobile browsers or unsupported older Apps. See the [App manual](../apps/mobile/README.md#devices-and-settings) for its range and App requirements.

## Verification scope

The real DSH composer runs with test extensions genuinely registered through the public left/right/activity slots. Checks cover small viewports, landscape, larger text, both themes, model compactness, popups, switches and reachable Send/Stop. Editor, draft and active activity nodes remain mounted without a page reload.

The activity fixture verifies slot/mount continuity, not a physical microphone or recognition provider. Arbitrary community combinations can still have their own layout issues; [Mobile page modules](CLIENT_MODULES.en.md) can exclude unneeded optional modules.
