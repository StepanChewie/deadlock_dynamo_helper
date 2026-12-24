// Native CEF windows do not supply Overwolf's draggable header or caption buttons.
export function setupDesktopChrome(windows: any, id: string): void {
  const header = document.querySelector<HTMLElement>('.topbar');
  if (!header) return;
  const button = document.querySelector<HTMLButtonElement>('#window-maximize');
  let maximized = false;
  const reflect = (state: string) => {
    maximized = state === 'maximized';
    const label = maximized ? 'Restore window' : 'Maximize window';
    button?.setAttribute('aria-label', label);
    if (button) button.title = label;
  };
  const toggle = () =>
    windows.getWindowState(id, (r: any) => {
      if (r?.success !== true && r?.status !== 'success') return;
      const max = (r.window_state_ex || r.window_state) === 'maximized';
      if (max) windows.restore(id, () => {});
      else windows.maximize(id, () => {});
    });
  const interactive = (e: MouseEvent) =>
    !!(e.target as Element)?.closest('button,select,a,input');
  header.addEventListener('mousedown', (e) => {
    if (e.button === 0 && e.detail < 2 && !interactive(e)) windows.dragMove(id);
  });
  header.addEventListener('dblclick', (e) => {
    if (e.button === 0 && !interactive(e)) toggle();
  });
  button?.addEventListener('click', toggle);
  document
    .getElementById('window-minimize')
    ?.addEventListener('click', () => windows.minimize(id, () => {}));
  document
    .getElementById('window-close')
    ?.addEventListener('click', () => windows.close(id, () => {}));
  const changed = (e: any) => {
    if (e.window_id === id || e.window_name === 'desktop')
      reflect(e.window_state_ex || e.window_state);
  };
  windows.onStateChanged?.addListener(changed);
  windows.getWindowState(id, (r: any) => {
    if (r?.success === true || r?.status === 'success')
      reflect(r.window_state_ex || r.window_state);
  });
  window.addEventListener(
    'pagehide',
    () => windows.onStateChanged?.removeListener?.(changed),
    { once: true },
  );
}
