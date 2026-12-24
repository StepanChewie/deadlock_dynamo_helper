import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assignFromKey, gameBindings } from './native-hotkeys';
import { adLifecycle } from './desktop-ad';
const html = (file: string) =>
  readFileSync(join(__dirname, '../public', file), 'utf8');
const event = {
  keyCode: 75,
  ctrlKey: true,
  altKey: false,
  shiftKey: true,
  metaKey: false,
  repeat: false,
} as KeyboardEvent;
it('assigns to the Deadlock action without unassigning its working binding first', () => {
  const assign = jest.fn((_input, result) => result({ success: true }));
  const done = jest.fn();
  assignFromKey({ assign }, event, done);
  expect(assign).toHaveBeenCalledWith(
    {
      name: 'toggle_overlay',
      gameId: 24482,
      virtualKey: 75,
      modifiers: { ctrl: true, alt: false, shift: true },
    },
    expect.any(Function),
  );
  expect(done).toHaveBeenCalledWith(true, expect.any(String));
});
it('reports a rejected binding without a false success or retry', () => {
  const assign = jest.fn((_input, result) =>
    result({ success: false, error: 'conflict' }),
  );
  const done = jest.fn();
  assignFromKey({ assign }, event, done);
  expect(done).toHaveBeenCalledWith(false, expect.stringContaining('conflict'));
  expect(assign).toHaveBeenCalledTimes(1);
});
it('ignores modifiers, repeats, reserved combos and unmodified typing', () => {
  const assign = jest.fn();
  for (const change of [
    { keyCode: 16 },
    { repeat: true },
    { metaKey: true },
    { ctrlKey: false, shiftKey: false },
    { altKey: true, keyCode: 115 },
  ])
    assignFromKey(
      { assign },
      { ...event, ...change } as KeyboardEvent,
      jest.fn(),
    );
  expect(assign).not.toHaveBeenCalled();
});
it('does not displace another shortcut used by this app in Deadlock', () => {
  const assign = jest.fn(),
    done = jest.fn();
  assignFromKey(
    {
      assign,
      get: (cb) =>
        cb({
          success: true,
          games: {
            24482: [
              {
                name: 'show_desktop_build',
                virtualKeycode: 75,
                modifierKeys: 6,
              },
            ],
          },
        }),
    },
    event,
    done,
  );
  expect(assign).not.toHaveBeenCalled();
  expect(done).toHaveBeenCalledWith(false, expect.stringMatching(/already/));
});
it('uses only Deadlock overrides and preserves an explicitly unassigned key', () => {
  const entry = (binding: string) => ({
    name: 'toggle_overlay' as const,
    binding,
  });
  expect(
    gameBindings({
      globals: [entry('default')],
      games: {
        24482: [{ ...entry('stale default'), IsUnassigned: true }],
        99999: [entry('wrong')],
      },
    }).toggle_overlay,
  ).toBe('Unassigned');
});
it('starts one real SDK container only while visible and destroys it when hidden', () => {
  const shutdown = jest.fn();
  const create = jest.fn(() => ({ shutdown }));
  const update = adLifecycle(create);
  update(false);
  expect(create).not.toHaveBeenCalled();
  update(true);
  update(true);
  expect(create).toHaveBeenCalledTimes(1);
  update(false);
  update(false);
  expect(shutdown).toHaveBeenCalledTimes(1);
  update(true);
  expect(create).toHaveBeenCalledTimes(2);
});
it('exposes a desktop-only native window, visible ad container and live labels', () => {
  const m = JSON.parse(html('manifest.json'));
  expect(m.data.windows.desktop.native_window).toBe(true);
  expect(m.data.windows.in_game.native_window).not.toBe(true);
  expect(m.permissions).toEqual(
    expect.arrayContaining([
      'Hotkeys',
      'Extensions',
      'Streaming',
      'Profile',
      'GameInfo',
    ]),
  );
  expect(html('desktop.html')).toContain('id="onboarding-toggle"');
  expect(html('in_game.html')).toContain('id="ingame-toggle"');
  expect(html('desktop.html')).not.toMatch(/id="ow-ad-container" aria-hidden/);
  expect(html('in_game.html')).not.toContain('ow-ad-container');
});
