# Overwolf QA candidate 0.1.19
Built from `main` plus the Overwolf review fixes only. Match history and the situational items list from `uat` are not included.
The 0.1.15 review's three Critical issues and the Low survey recommendation are addressed in this branch, not submitted.
No backend changes are required for this candidate. The owner has published an optional public Google Form for uninstall feedback. All features remain free.

- Desktop: the 300×250 slot at the bottom of the left sidebar uses the official managed [OwAd SDK](https://dev.overwolf.com/ow-native/reference/ads/owad/), not an empty slot. One instance while the full slot and desktop window are visible; dispose on Settings, minimize/hide/modal/exit; returning to Build creates one new instance. The game overlay never initializes the SDK. No synthetic impressions, custom tracking, polling or ad refresh timers. Empty inventory or a blocked SDK must not disable app features.
- Native desktop window: non-transparent, resizable, dedicated draggable top bar, minimize/maximize/restore/close controls. The in-game overlay is not native.
- Settings → Keyboard shortcuts: pick an action, Change, then press the shortcut; Escape or Cancel leaves it untouched. The native Overwolf assign API stores the dedicated Deadlock binding. Startup, external edits and both app surfaces re-read the actual bindings. No registry editing and no default-browser deep link.

## Reproduce the automated checks
From the workspace with its Yarn dependencies installed:

    yarn workspace @dynamo-lab/overwolf-client test
    OVERWOLF_API_BASE_URL=https://aboba-telegramovich.duckdns.org OVERWOLF_PUBLIC_TARGET=/tmp/dynamo-qa-isolated-public019 yarn workspace @dynamo-lab/overwolf-client build
    bash apps/overwolf-client/scripts/check-manifest-schema.sh
    node apps/overwolf-client/scripts/smoke-review-ui.cjs
    python3 apps/overwolf-client/scripts/build-opk.py /tmp/Dynamo-Lab-0.1.19.opk

The browser smoke requires Playwright plus Chromium (optional overrides PLAYWRIGHT_MODULE and CHROMIUM_PATH). It loads the built desktop, overlay and uninstall pages, stubs native calls and the ad SDK, blocks external network traffic, and checks all three native actions after a simulated restart, plus exactly one native survey handoff only on uninstall. It also checks clickable ad geometry, sidebar/nav separation, and no workspace overflow at 860×520, 1100×680 and 1366×720. Those checks do not prove native shortcut interception, real inventory, or store approval. Ads are not permitted on [Settings pages](https://dev.overwolf.com/ow-native/monetization/advertising/standard-ads/working-with-ads/).

## Manual sign-off before resubmitting (roughly 10–20 minutes with Deadlock installed)
1. In Overwolf developer mode, load this worktree's built apps/overwolf-client/public; verify app version 0.1.19 in Settings. On the desktop drag the title bar to a second location, resize all edges, maximize, restore, minimize and restore from the taskbar. Refresh and window controls must remain clickable. Verify the startup guide still works on a fresh profile.
2. In Overwolf's supported developer/test-ad environment confirm a real test creative is visible in the bottom of the left sidebar. Do not click ads to test. Check the app remains usable on no-fill / offline, the container goes away when minimized or fully covered by the app's modal, and the Settings and game surfaces never show ads; leaving Settings restores the banner on Build. Availability depends on Overwolf, the extension identity, geographic inventory and the test environment.
3. In Deadlock's practice range, note the old shortcut for each action; change it to an unused combination. On a fresh app/game session check the new key performs exactly one action and the old one no longer triggers it. Check onboarding, Settings and the in-game footer, and repeat after editing a shortcut externally in Overwolf Settings.
4. Publish the updated linked privacy notice at the existing public URL alongside release after owner approval. Keep the package local until native testing succeeds.

**Low: uninstall survey.** The owner-approved respondent URL is a public Google Form (“Dynamo Lab — Uninstall Feedback”). The hidden `data.uninstall_window` handler only asks the native browser API to open the exact public respondent URL; it sends no account, player or match data, never retries, and does not wait for a submitted response. A two-second runtime budget replaces the platform's ten-second default. Verify under a disposable test installation: normal launch/exit does not open any form, uninstall opens exactly one browser tab and completes without an answer, and the form can be closed immediately. Do not submit test responses to the live form. A read-only, unsigned HTTP GET to the bare respondent URL returned 200 with the live response form and no permission or sign-in gate. [Manifest reference](https://dev.overwolf.com/ow-native/reference/manifest/manifest-json/).
