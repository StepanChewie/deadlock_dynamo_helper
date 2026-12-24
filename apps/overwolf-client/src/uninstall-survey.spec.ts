import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';

const root = join(__dirname, '..', 'public');
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
const respondentUrl =
  'https://docs.google.com/forms/d/e/1FAIpQLSfomJYek7Z_7JoXJFLdWmaBitlT4icOkuCAF9V83kUp02RWNQ/viewform';

function getHandler() {
  const html = readFileSync(
    join(root, manifest.data.uninstall_window.file),
    'utf8',
  );
  const script = html.match(/<script[^>]+src="([^"]+)"/)?.[1];
  expect(script).toBe('uninstall.js');
  return readFileSync(join(root, script!), 'utf8');
}

describe('optional uninstall survey', () => {
  it('registers a dedicated hidden uninstall page, not a normal launch target', () => {
    const config = manifest.data.uninstall_window;
    expect(config.file).toBe('uninstall.html');
    expect(config.required_runtime).toBeGreaterThanOrEqual(1000);
    expect(config.required_runtime).toBeLessThanOrEqual(2000);
    for (const window of Object.values(manifest.data.windows) as {
      file: string;
    }[]) {
      expect(window.file).not.toBe(config.file);
      expect(readFileSync(join(root, window.file), 'utf8')).not.toContain(
        'uninstall.js',
      );
    }
  });

  it('asks the native API to open the exact respondent page once, with no attached metadata', () => {
    const native = jest.fn();
    const context = createContext({
      window: { overwolf: { utils: { openUrlInDefaultBrowser: native } } },
    });
    const script = getHandler();
    runInContext(script, context);
    runInContext(script, context);
    expect(native.mock.calls).toEqual([[respondentUrl]]);
  });

  it('exits quietly when Overwolf is absent or the native browser launch fails', () => {
    const script = getHandler();
    expect(() =>
      runInContext(script, createContext({ window: {} })),
    ).not.toThrow();
    const native = jest.fn(() => {
      throw new Error('native handoff failed');
    });
    const context = createContext({
      window: { overwolf: { utils: { openUrlInDefaultBrowser: native } } },
    });
    expect(() => runInContext(script, context)).not.toThrow();
    expect(() => runInContext(script, context)).not.toThrow();
    expect(native).toHaveBeenCalledTimes(1);
  });
});
