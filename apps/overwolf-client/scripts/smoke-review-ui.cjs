// Exercise the production HTML and webpack bundle in an isolated Chromium profile.
// SDK and game boundary are simulated; no SDK impressions, game input or HTTP leaves the browser.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
  try {
    const ctx = await browser.newContext({
      viewport: { width: 1100, height: 680 },
      serviceWorkers: 'block',
    });
    await ctx.route('**/*', async (r) => {
      const u = new URL(r.request().url());
      if (
        u.href === 'https://content.overwolf.com/libs/ads/latest/owads.min.js'
      )
        return r.fulfill({
          contentType: 'text/javascript',
          body: 'window.OwAd=class {constructor(el,o){window.qa.ads.push(["open",el.id,o.size]);} shutdown(){window.qa.ads.push(["shutdown"]);}}',
        });
      if (
        u.origin === 'http://local.test' &&
        [
          '/desktop.html',
          '/in_game.html',
          '/dist/index.js',
          '/uninstall.html',
          '/uninstall.js',
        ].includes(u.pathname)
      ) {
        return r.fulfill({
          contentType: u.pathname.endsWith('.js')
            ? 'text/javascript'
            : 'text/html',
          body: await readFile(path.join(__dirname, '../public', u.pathname)),
        });
      }
      return r.abort();
    });
    await ctx.addInitScript(() => {
      const hooks = () => {
        const set = new Set();
        return {
          addListener: (f) => set.add(f),
          removeListener: (f) => set.delete(f),
          emit: (e) => set.forEach((f) => f(e)),
        };
      };
      const changed = hooks(),
        pressed = hooks(),
        states = hooks();
      const current = location.pathname.includes('in_game')
        ? 'in_game'
        : 'desktop';
      const qa = (window.qa = {
        ads: [],
        actions: [],
        surveys: [],
        state: { desktop: 'normal', in_game: 'closed' },
      });
      const defaults = [
        ['toggle_overlay', 68, 'D'],
        ['show_desktop_build', 66, 'B'],
        ['reset_desktop_build', 36, 'Home'],
      ].map(([name, virtualKeycode, label]) => ({
        name,
        virtualKeycode,
        modifierKeys: 6,
        binding: 'Ctrl+Shift+' + label,
      }));
      const bindings = () =>
        JSON.parse(
          localStorage.getItem('test-bindings') || JSON.stringify(defaults),
        );
      const setState = (qa.setState = (id, s) => {
        qa.state[id] = s;
        qa.actions.push([id, s]);
        states.emit({ window_id: id, window_name: id, window_state_ex: s });
      });
      window.overwolf = {
        utils: { openUrlInDefaultBrowser: (url) => qa.surveys.push(url) },
        windows: {
          getCurrentWindow: (cb) =>
            cb({ success: true, window: { id: current, name: current } }),
          getMainWindow: () => window,
          getWindowState: (id, cb) =>
            cb({
              success: true,
              window_state: qa.state[id],
              window_state_ex: qa.state[id],
            }),
          obtainDeclaredWindow: (name, cb) =>
            cb({ success: true, window: { id: name, name } }),
          minimize: (id, cb) => {
            setState(id, 'minimized');
            cb?.({ success: true });
          },
          maximize: (id, cb) => {
            setState(id, 'maximized');
            cb?.({ success: true });
          },
          restore: (id, cb) => {
            setState(id, 'normal');
            cb?.({ success: true });
          },
          close: (id, cb) => {
            setState(id, 'closed');
            cb?.({ success: true });
          },
          dragMove: (id) => qa.actions.push([id, 'drag']),
          onStateChanged: states,
          changeSize: () => {},
        },
        settings: {
          hotkeys: {
            onChanged: changed,
            onPressed: pressed,
            get: (cb) =>
              cb({ success: true, globals: [], games: { 24482: bindings() } }),
            assign: (input, cb) => {
              if (input.gameId !== 24482)
                return cb({ success: false, error: 'Invalid game ID' });
              const b = bindings(),
                x = b.find((a) => a.name === input.name),
                m = input.modifiers;
              x.modifierKeys =
                (m.ctrl ? 2 : 0) + (m.shift ? 4 : 0) + (m.alt ? 1 : 0);
              x.virtualKeycode = input.virtualKey;
              x.binding =
                (m.ctrl ? 'Ctrl+' : '') +
                (m.alt ? 'Alt+' : '') +
                (m.shift ? 'Shift+' : '') +
                String.fromCharCode(x.virtualKeycode);
              localStorage.setItem('test-bindings', JSON.stringify(b));
              cb({ success: true });
              changed.emit({ name: x.name, gameId: 24482, binding: x.binding });
            },
          },
        },
        games: {
          events: {
            setRequiredFeatures: (_f, cb) =>
              cb({ success: false, error: 'Game not running' }),
          },
        },
      };
      // Model the runtime boundary only: resolve the current registered binding to its action.
      // The production handler decides which window operation to perform.
      document.addEventListener('keydown', (e) => {
        const match = bindings().find(
          (x) =>
            x.virtualKeycode === e.keyCode &&
            x.modifierKeys ===
              (e.ctrlKey ? 2 : 0) + (e.shiftKey ? 4 : 0) + (e.altKey ? 1 : 0),
        );
        if (match) pressed.emit({ name: match.name });
      });
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(5000);
    await page.goto('http://local.test/desktop.html');
    assert.deepEqual(await page.evaluate(() => qa.surveys), []);
    await page
      .getByRole('button', { name: 'Skip', exact: true })
      .first()
      .click();
    await page.waitForFunction(() => qa.ads.some((x) => x[0] === 'open'));
    assert.deepEqual(await page.evaluate(() => qa.ads[0]), [
      'open',
      'ow-ad-container',
      { width: 300, height: 250 },
    ]);
    // Settings may not display ads, and returning to the build page opens one new unit.
    await page.locator('#nav-settings').click();
    assert.equal(await page.locator('#ow-ad-container').isVisible(), false);
    await page.waitForFunction(() => qa.ads.at(-1)?.[0] === 'shutdown');
    const settingsEvents = await page.evaluate(() => qa.ads.length);
    await page.evaluate(() => {
      qa.setState('desktop', 'minimized');
      qa.setState('desktop', 'normal');
    });
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    assert.equal(await page.evaluate(() => qa.ads.length), settingsEvents);
    await page.locator('#nav-build').click();
    await page.waitForFunction(() => qa.ads.at(-1)?.[0] === 'open');
    const contentEvents = await page.evaluate(() => qa.ads.length);
    // Pressing the tab that is already open must not recreate the live unit.
    await page.locator('#nav-build').click();
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    assert.equal(await page.evaluate(() => qa.ads.length), contentEvents);
    await page.locator('#nav-settings').click();
    assert.equal(await page.locator('#ow-ad-container').isVisible(), false);
    await page.waitForFunction(() => qa.ads.at(-1)?.[0] === 'shutdown');
    await page.locator('#change-hotkey').click();
    await page.keyboard.press('Escape');
    assert.match(await page.locator('#hotkey-status').innerText(), /cancelled/);
    await page.locator('#change-hotkey').click();
    await page.keyboard.press('Control+Shift+B');
    assert.match(await page.locator('#hotkey-status').innerText(), /already/);
    assert.equal(
      await page.locator('#setting-hotkey').innerText(),
      'Ctrl+Shift+D',
    );
    await page.locator('#change-hotkey').click();
    await page.keyboard.press('Control+Shift+K');
    assert.equal(
      await page.locator('#setting-hotkey').innerText(),
      'Ctrl+Shift+K',
    );
    assert.equal(
      await page.locator('#onboarding-toggle').textContent(),
      'Ctrl+Shift+K',
    );
    await page.reload();
    assert.equal(
      await page.locator('#hint-hotkey-toggle').innerText(),
      'Ctrl+Shift+K',
    );
    assert.equal(await page.evaluate(() => qa.state.in_game), 'closed');
    await page.keyboard.press('Control+Shift+D');
    assert.equal(await page.evaluate(() => qa.state.in_game), 'closed');
    await page.keyboard.press('Control+Shift+K');
    assert.equal(await page.evaluate(() => qa.state.in_game), 'normal');
    await page.keyboard.press('Control+Shift+K');
    assert.equal(await page.evaluate(() => qa.state.in_game), 'minimized');
    await page.locator('#nav-settings').click();
    for (const [action, key, label] of [
      ['show_desktop_build', 'L', 'Ctrl+Shift+L'],
      ['reset_desktop_build', 'J', 'Ctrl+Shift+J'],
    ]) {
      await page.selectOption('#hotkey-action', action);
      await page.locator('#change-hotkey').click();
      await page.keyboard.press('Control+Shift+' + key);
      assert.equal(await page.locator('#setting-hotkey').innerText(), label);
    }
    await page.reload();
    for (const [old, key] of [
      ['B', 'L'],
      ['Home', 'J'],
    ]) {
      await page.evaluate(() => qa.setState('desktop', 'minimized'));
      await page.keyboard.press('Control+Shift+' + old);
      assert.equal(await page.evaluate(() => qa.state.desktop), 'minimized');
      await page.keyboard.press('Control+Shift+' + key);
      assert.equal(await page.evaluate(() => qa.state.desktop), 'normal');
    }
    for (const viewport of [
      { width: 860, height: 520 },
      { width: 1100, height: 680 },
      { width: 1366, height: 720 },
    ]) {
      await page.setViewportSize(viewport);
      const rect = await page.locator('#ow-ad-container').boundingBox();
      assert(
        rect &&
          rect.width === 300 &&
          rect.height === 250 &&
          rect.x >= 0 &&
          rect.y >= 0 &&
          rect.x + 300 <= viewport.width &&
          rect.y + 250 <= viewport.height,
      );
      const nav = await page.locator('.app-nav nav').boundingBox();
      const sidebar = await page.locator('.app-nav').boundingBox();
      assert(
        nav &&
          sidebar &&
          rect.y >= nav.y + nav.height &&
          rect.x + 300 < sidebar.x + sidebar.width,
      );
      assert(sidebar.y + sidebar.height >= rect.y + rect.height);
      const check = await page.locator('.workspace').evaluate((node) => ({
        width: node.clientWidth,
        scrollWidth: node.scrollWidth,
      }));
      assert(
        check.scrollWidth <= check.width,
        'Workspace overflows at width ' + viewport.width,
      );
      assert(
        await page.locator('#ow-ad-container').evaluate((el) => {
          const r = el.getBoundingClientRect();
          return document.elementFromPoint(r.x + 150, r.y + 125) === el;
        }),
      );
    }
    await page.setViewportSize({ width: 800, height: 490 });
    assert.equal(await page.locator('#ow-ad-container').isVisible(), false);
    await page.waitForFunction(() => qa.ads.at(-1)?.[0] === 'shutdown');
    await page.setViewportSize({ width: 1100, height: 680 });
    await page.waitForFunction(() => qa.ads.at(-1)?.[0] === 'open');
    await page.locator('.topbar').click({ position: { x: 10, y: 10 } });
    await page.locator('#window-maximize').click();
    assert.equal(await page.evaluate(() => qa.state.desktop), 'maximized');
    await page.locator('#window-maximize').click();
    assert.equal(await page.evaluate(() => qa.state.desktop), 'normal');
    assert(await page.evaluate(() => qa.actions.some((x) => x[1] === 'drag')));
    await page.locator('#window-minimize').click();
    await page.waitForFunction(() => qa.ads.at(-1)?.[0] === 'shutdown');
    await page.evaluate(() => qa.setState('desktop', 'normal'));
    await page.waitForFunction(() => qa.ads.at(-1)?.[0] === 'open');
    await page.goto('http://local.test/in_game.html');
    assert.equal(
      await page.locator('#ingame-toggle').textContent(),
      'Ctrl+Shift+K',
    );
    assert.equal(await page.evaluate(() => qa.ads.length), 0);
    assert.deepEqual(await page.evaluate(() => qa.surveys), []);
    await page.goto('http://local.test/uninstall.html');
    const respondentUrl =
      'https://docs.google.com/forms/d/e/1FAIpQLSfomJYek7Z_7JoXJFLdWmaBitlT4icOkuCAF9V83kUp02RWNQ/viewform';
    assert.deepEqual(await page.evaluate(() => qa.surveys), [respondentUrl]);
    assert.deepEqual(errors, []);
    console.log(
      'PASS production desktop/overlay entry points, rebind/cancel/conflict/reload, native-control calls, 3 viewport layouts, compliant 300x250 sidebar and Settings exclusion, desktop-only ad lifecycle, and one public survey handoff only on uninstall (mocked native SDK)',
    );
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
