// Measures the built pages in Chromium and fails when a state change moves something
// the player is looking at or about to click.
// Usage: node check-layout-stability.cjs [public-dir]
// Overwolf is a stub and external requests are blocked, as in smoke-review-ui.cjs.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { readFile, mkdir } = require('node:fs/promises');
const path = require('node:path');

const publicDir = path.resolve(process.argv[2] || path.join(__dirname, '../public'));
const shots = process.env.LAYOUT_SCREENSHOTS;
const failures = [];

const ITEMS = [3862866912, 968099481, 1342610602, 1437614329, 7409189, 26002154, 138320648, 668299740, 3633614685];
const route = (ids, revision = 'a') => ({
  ready: true, blockers: [], heroId: 72, decisionId: revision, stateRevision: revision, gameState: 'EVEN',
  nextAction: { actionKey: 'BUY:' + ids[0], type: 'BUY', buyItemId: ids[0], targetItemId: ids[0], reasonCodes: [] },
  recommendedBuild: [], changes: [], rankedImmediateCandidates: [], totalScore: 0.8, confidence: 0.8,
  scorerVersion: 's', plannerVersion: 'p', configVersion: 'c',
  evidence: { rulesetVersion: 'r', catalogSha256: 'c', snapshotIds: [], families: [], degradedReasons: [] },
  planActions: ids.map((id, i) => ({
    planActionId: revision + ':' + (i + 1), sequence: i + 1, status: i ? 'PLANNED' : 'READY',
    action: { actionKey: 'BUY:' + id, type: 'BUY', buyItemId: id, targetItemId: id, reasonCodes: [] },
    targetItemId: id, sourceItemIds: [], requirements: [], reasonCodes: [],
  })),
});

function installOverwolf() {
  const events = { addListener() {}, removeListener() {} };
  // `?as=in_game` runs the overlay entry point against either page. It is the only
  // one that exposes its render functions, and both pages share them.
  const name = new URLSearchParams(location.search).get('as') || 'desktop';
  const bindings = [['toggle_overlay', 68, 'D'], ['show_desktop_build', 66, 'B'], ['reset_desktop_build', 36, 'Home']]
    .map(([action, virtualKeycode, label]) => ({ name: action, virtualKeycode, modifierKeys: 6, binding: 'Ctrl+Shift+' + label }));
  window.finishAssign = null;
  window.overwolf = {
    utils: {},
    windows: {
      getCurrentWindow: (cb) => cb({ success: true, window: { id: name, name } }),
      getMainWindow: () => window,
      getWindowState: (_id, cb) => cb({ success: true, window_state: 'normal', window_state_ex: 'normal' }),
      obtainDeclaredWindow: (id, cb) => cb({ success: true, window: { id, name: id } }),
      onStateChanged: events, changeSize() {}, dragMove() {}, minimize() {}, maximize() {}, restore() {}, close() {},
    },
    settings: { hotkeys: {
      onChanged: events, onPressed: events,
      get: (cb) => cb({ success: true, globals: [], games: { 24482: bindings } }),
      assign: (input, cb) => { window.finishAssign = () => {
        bindings.find((x) => x.name === input.name).binding = 'Ctrl+Alt+Shift+Home';
        cb({ success: true });
      }; },
    } },
    games: { events: { setRequiredFeatures: (_f, cb) => cb({ success: false, error: 'off' }) } },
  };
}

const rects = (page, selectors) => page.evaluate((list) => Object.fromEntries(list.map((selector) => {
  const el = document.querySelector(selector);
  const r = el?.getBoundingClientRect();
  return [selector, r && { x: r.x, y: r.y, w: r.width, h: r.height }];
})), selectors);

async function stable(page, label, selectors, steps) {
  const before = await rects(page, selectors);
  for (const [step, run] of steps) {
    await run();
    const after = await rects(page, selectors);
    const moved = [];
    for (const selector of selectors) {
      const a = before[selector], b = after[selector];
      if (!a || !b) { moved.push(selector + ' is missing'); continue; }
      const d = Object.keys(a).filter((k) => Math.abs(a[k] - b[k]) > 0.5)
        .map((k) => k + ' ' + a[k].toFixed(1) + '→' + b[k].toFixed(1));
      if (d.length) moved.push(selector + ' (' + d.join(', ') + ')');
    }
    if (moved.length) failures.push(label + ' / ' + step + ': ' + moved.join('; '));
  }
}

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    // Headless mode hides scrollbars, which hides the shifts they cause.
    ignoreDefaultArgs: ['--hide-scrollbars'],
  });
  const errors = [];
  if (shots) await mkdir(shots, { recursive: true });
  const shot = (page, name) => (shots ? page.screenshot({ path: path.join(shots, name + '.png') }) : undefined);
  const open = async (viewport, url) => {
    const ctx = await browser.newContext({ viewport, serviceWorkers: 'block' });
    await ctx.route('**/*', async (r) => {
      const u = new URL(r.request().url());
      if (u.origin !== 'http://local.test') return r.abort();
      const type = { '.js': 'text/javascript', '.html': 'text/html', '.png': 'image/png' }[path.extname(u.pathname)];
      return r.fulfill({ contentType: type, body: await readFile(path.join(publicDir, u.pathname)) });
    });
    await ctx.addInitScript(installOverwolf);
    const page = await ctx.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('http://local.test/' + url);
    return page;
  };
  const update = (page, data) => page.evaluate((d) => window.inGameAdaptiveUpdate(d), data);

  try {
    for (const viewport of [{ width: 860, height: 520 }, { width: 1100, height: 680 }, { width: 1366, height: 720 }]) {
      const at = ' @' + viewport.width;
      const page = await open(viewport, 'desktop.html');

      await stable(page, 'First-run guide' + at, ['#first-run .first-run-card'], [
        ['Next', () => page.locator('#first-run-step-1 .first-run-primary').click()],
      ]);
      await page.locator('#first-run-step-2 .first-run-primary').click();

      await page.locator('#nav-settings').click();
      // The titles differ in length; only their position has to match.
      await page.evaluate(() => document.querySelectorAll('.build-head h1').forEach((el) => { el.style.width = '200px'; }));
      await stable(page, 'Page header' + at, ['.workspace > section:not([hidden]) h1'], [
        ['back to Build', () => page.locator('#nav-build').click()],
      ]);
      await page.locator('#nav-settings').click();
      const row = ['.hotkey-row', '#hotkey-action', '#setting-hotkey', '#change-hotkey', '.hotkey-row + .settings-row'];
      await shot(page, 'settings-' + viewport.width);
      const listen = () => page.locator('#change-hotkey').click();
      // The in-app shortcut editor is not on every branch.
      if (await page.locator('#hotkey-action').count()) await stable(page, 'Keyboard shortcuts' + at, row, [
        ['Change', listen],
        ['Escape', () => page.keyboard.press('Escape')],
        ['Change again', listen],
        ['unsupported key', () => page.keyboard.press('a')],
        ['Change after error', listen],
        ['taken shortcut', () => page.keyboard.press('Control+Shift+B')],
        ['Change after conflict', listen],
        ['saving', () => page.keyboard.press('Control+Shift+K')],
        ['saved, longest label', async () => {
          await page.evaluate(() => window.finishAssign());
          await shot(page, 'settings-saved-' + viewport.width);
        }],
        ['another action', () => page.selectOption('#hotkey-action', 'reset_desktop_build')],
      ]);

      await page.locator('#support summary').click();
      await stable(page, 'Support' + at, ['.support-actions', '#diagnostic-summary', '.support-privacy'], [
        ['Copy diagnostics', () => page.evaluate(() => document.querySelector('.support-actions .support-button:not(.support-primary)').click())],
      ]);

      // Opening a section must not change the page width by adding a scrollbar.
      await page.locator('#support summary').click();
      await page.setViewportSize({ width: viewport.width, height: 900 });
      await stable(page, 'Settings scrollbar' + at, ['.settings-heading'], [
        ['Support opened', () => page.evaluate(() => { document.querySelector('#support').open = true; })],
      ]);

      await page.setViewportSize(viewport);
      await page.locator('#nav-build').click();
      await stable(page, 'Refresh' + at, ['#refresh-build'], [
        ['pending', () => page.evaluate(() => {
          const b = document.querySelector('#refresh-build');
          b.textContent = 'Refreshing';
        })],
      ]);
      await page.evaluate(() => { document.querySelector('#post-match-feedback').hidden = false; });
      await stable(page, 'Post-match feedback' + at, ['#post-match-feedback-title', '#post-match-feedback-answer'], [
        ['No', () => page.evaluate(() => { document.querySelector('#post-match-feedback-reasons').hidden = false; })],
      ]);
      await page.context().close();
    }

    for (const [label, viewport, file, count] of [
      ['Build page', { width: 1100, height: 680 }, 'desktop.html', 9],
      ['Build page small', { width: 860, height: 520 }, 'desktop.html', 9],
      ['Overlay', { width: 340, height: 620 }, 'in_game.html', 5],
    ]) {
      const page = await open(viewport, file + '?as=in_game');
      await page.evaluate(() => document.querySelectorAll('.first-run').forEach((el) => { el.hidden = true; }));
      await update(page, route(ITEMS));
      await shot(page, label.replaceAll(' ', '-').toLowerCase());
      const rows = Array.from({ length: count }, (_, i) => '.purchase-row:nth-child(' + (i + 1) + ')');
      const note = () => page.evaluate(() => window.inGameAdaptiveError('offline'));
      await stable(page, label, rows, [
        ['connection note appears', async () => { await note(); await shot(page, label.replaceAll(' ', '-').toLowerCase() + '-note'); }],
        ['note clears', () => update(page, route(ITEMS))],
      ]);
      if (!await page.evaluate(() => {
        window.inGameAdaptiveError('offline');
        const el = document.querySelector('#rec-update-note'), r = el.getBoundingClientRect();
        return el.textContent.length > 0 && r.width > 40 && r.height > 8 && r.right <= innerWidth && r.bottom <= innerHeight;
      })) failures.push(label + ': the connection note is not fully visible');
      await update(page, route(ITEMS));

      // The poll answers every few seconds; an equal answer must not rebuild the icons.
      const kept = (n) => page.evaluate((min) => {
        const now = [...document.querySelectorAll('#rec-plan dl-item-card')];
        const same = now.filter((el) => window.cards.includes(el)).length;
        return same >= min ? '' : same + ' of ' + min + ' icons kept';
      }, n);
      const remember = () => page.evaluate(() => { window.cards = [...document.querySelectorAll('#rec-plan dl-item-card')]; });
      await remember();
      await update(page, route(ITEMS, 'b'));
      const repeat = await kept(count);
      if (repeat) failures.push(label + ' / same route again: ' + repeat);
      await remember();
      await update(page, route(ITEMS.slice(1), 'c'));
      const bought = await kept(count - 1);
      if (bought) failures.push(label + ' / first item bought: ' + bought);

      const columns = await page.evaluate(() => [...document.querySelectorAll('.purchase-price')].map((el) => Math.round(
        document.querySelector('.purchase-row').offsetWidth && (matchMedia('(max-width: 400px)').matches ? el.getBoundingClientRect().left : el.getBoundingClientRect().right))));
      if (new Set(columns).size > 1) failures.push(label + ': prices are not in one column (' + [...new Set(columns)].join(', ') + ')');
      await page.context().close();
    }
    failures.push(...errors.map((e) => 'page error: ' + e));
  } finally {
    await browser.close();
  }
  if (failures.length) {
    console.error('LAYOUT SHIFTS: ' + failures.length + '\n- ' + failures.join('\n- '));
    process.exitCode = 1;
  } else {
    console.log('PASS layout is stable');
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
