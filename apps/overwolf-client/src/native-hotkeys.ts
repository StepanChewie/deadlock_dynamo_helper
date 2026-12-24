export type Action =
  'toggle_overlay' | 'show_desktop_build' | 'reset_desktop_build';
const actions: readonly Action[] = [
  'toggle_overlay',
  'show_desktop_build',
  'reset_desktop_build',
];
export const DEADLOCK_ID = 24482;
type Result = { success?: boolean; status?: string; error?: string };
type Entry = {
  name?: Action;
  binding?: string;
  IsUnassigned?: boolean;
  isUnassigned?: boolean;
  virtualKeycode?: number;
  modifierKeys?: number;
};
type Assigned = { globals?: Entry[]; games?: Record<number, Entry[]> };
type Done = (success: boolean, message: string) => void;
interface Assignment {
  name: Action;
  gameId: number;
  virtualKey: number;
  modifiers: { ctrl: boolean; alt: boolean; shift: boolean };
}
interface API {
  get?: (cb: (r: Result & Assigned) => void) => void;
  assign: (options: Assignment, cb: (result: Result) => void) => void;
}
export function gameBindings(
  result: Assigned,
): Partial<Record<Action, string>> {
  const labels: Partial<Record<Action, string>> = {};
  for (const group of [result.globals, result.games?.[DEADLOCK_ID]]) {
    for (const item of Array.isArray(group) ? group : []) {
      if (item?.name && actions.includes(item.name))
        labels[item.name] =
          item.IsUnassigned || item.isUnassigned
            ? 'Unassigned'
            : item.binding?.trim() || 'Unassigned';
    }
  }
  return labels;
}
export function assignFromKey(
  api: API,
  ev: KeyboardEvent,
  done: Done,
  name: Action = 'toggle_overlay',
): void {
  const v = ev.keyCode;
  if (ev.repeat || [16, 17, 18].includes(v)) return;
  const isFunction = v >= 112 && v <= 123;
  const supported =
    (v >= 48 && v <= 57) ||
    (v >= 65 && v <= 90) ||
    isFunction ||
    [35, 36, 33, 34].includes(v);
  if (
    !supported ||
    ev.metaKey ||
    (!ev.ctrlKey && !ev.altKey && !ev.shiftKey && !isFunction) ||
    (ev.altKey && v === 115)
  ) {
    done(
      false,
      'Use Ctrl, Alt or Shift with a letter, number or Home/End, or choose F1–F12.',
    );
    return;
  }
  try {
    const submit = () =>
      api.assign(
        {
          name,
          gameId: DEADLOCK_ID,
          virtualKey: v,
          modifiers: { ctrl: ev.ctrlKey, alt: ev.altKey, shift: ev.shiftKey },
        },
        (result) => {
          if (result?.success === true || result?.status === 'success')
            done(true, 'Shortcut saved.');
          else
            done(
              false,
              'Shortcut not saved: ' +
                (result?.error ||
                  'it may be in use. Choose another combination.'),
            );
        },
      );
    if (!api.get) {
      submit();
      return;
    }
    api.get((r) => {
      if (r?.success !== true && r?.status !== 'success') {
        done(false, 'Could not read existing shortcuts. Try again.');
        return;
      }
      const modifiers =
        (ev.altKey ? 1 : 0) + (ev.ctrlKey ? 2 : 0) + (ev.shiftKey ? 4 : 0);
      const effective = new Map((r.globals || []).map((x) => [x.name, x]));
      for (const entry of r.games?.[DEADLOCK_ID] || [])
        effective.set(entry.name, entry);
      if (
        [...effective.values()].some(
          (x) =>
            !x.IsUnassigned &&
            !x.isUnassigned &&
            x.name !== name &&
            x.virtualKeycode === v &&
            x.modifierKeys === modifiers,
        )
      ) {
        done(
          false,
          'That shortcut is already assigned to another Dynamo Lab action.',
        );
        return;
      }
      submit();
    });
  } catch {
    done(false, 'Shortcut not saved. Open Overwolf and try again.');
  }
}
export function setupHotkeyEditor(
  api: API | undefined,
  refresh: () => void,
): void {
  const button = document.querySelector<HTMLButtonElement>('#change-hotkey');
  const status = document.querySelector<HTMLElement>('#hotkey-status');
  const action = document.querySelector<HTMLSelectElement>('#hotkey-action');
  if (!button || !status || !action) return;
  let listening = false,
    pending = false;
  const stop = () => {
    listening = false;
    window.removeEventListener('keydown', capture, true);
    window.removeEventListener('blur', cancel);
    button.textContent = 'Change';
    action.disabled = pending;
  };
  const cancel = () => {
    if (listening) {
      stop();
      status.textContent = 'Change cancelled.';
    }
  };
  const capture = (ev: KeyboardEvent) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.key === 'Escape') {
      cancel();
      return;
    }
    if (ev.repeat || [16, 17, 18].includes(ev.keyCode)) return;
    const name = action.value as Action;
    if (!actions.includes(name) || !api) return;
    pending = true;
    stop();
    button.disabled = true;
    status.textContent = 'Saving shortcut…';
    assignFromKey(
      api,
      ev,
      (success, message) => {
        pending = false;
        button.disabled = false;
        action.disabled = false;
        status.textContent = message;
        if (success) refresh();
      },
      name,
    );
  };
  button.addEventListener('click', () => {
    if (listening) {
      cancel();
      return;
    }
    if (pending) return;
    if (!api?.assign) {
      status.textContent = 'Hotkey editing is unavailable outside Overwolf.';
      return;
    }
    listening = true;
    action.disabled = true;
    button.textContent = 'Cancel';
    status.textContent = 'Press a new shortcut. Escape cancels.';
    window.addEventListener('keydown', capture, true);
    window.addEventListener('blur', cancel);
  });
  action.addEventListener('change', () => {
    status.textContent = '';
    refresh();
  });
  document.addEventListener('pointerdown', (e) => {
    if (listening && !button.contains(e.target as Node)) cancel();
  });
}
