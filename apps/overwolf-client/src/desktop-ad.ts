interface ManagedAd {
  shutdown(): void;
}
type AdClass = new (
  el: HTMLElement,
  options: { size: { width: number; height: number }; containerId: string },
) => ManagedAd;
export function adLifecycle(
  create: () => ManagedAd,
): (eligible: boolean) => void {
  let ad: ManagedAd | undefined;
  return (eligible) => {
    if (eligible && !ad) ad = create();
    if (!eligible && ad) {
      const old = ad;
      ad = undefined;
      old.shutdown();
    }
  };
}
// Loaded only by the desktop app, never in a game overlay or an ordinary browser.
export function startDesktopAd(ow: any, id: string): void {
  const slot = document.getElementById('ow-ad-container');
  const sidebar = document.getElementById('ad-sidebar');
  if (!slot || !sidebar || !ow?.windows || !id) return;
  let SDK: AdClass | undefined,
    nativeVisible = false,
    onscreen = false,
    disposed = false,
    failed = false;
  const manage = adLifecycle(
    () =>
      new SDK!(slot, {
        size: { width: 300, height: 250 },
        containerId: 'dyn_300x250_dt_left',
      }),
  );
  const sync = () => {
    try {
      manage(
        !!SDK &&
          !failed &&
          !disposed &&
          nativeVisible &&
          !document.hidden &&
          !sidebar.hidden &&
          onscreen &&
          !document.querySelector('.first-run:not([hidden])'),
      );
    } catch {
      failed = true;
      console.warn('Desktop ad unavailable.');
    }
  };
  const visibility = (state: string) => {
    nativeVisible = ['normal', 'maximized', 'fullscreen', 'restored'].includes(
      state?.toLowerCase(),
    );
    sync();
  };
  const windowState = (e: any) => {
    if (e.window_id === id || e.window_name === 'desktop')
      visibility(e.window_state_ex || e.window_state);
  };
  let revision = 0;
  const change = (e: any) => {
    if (e.window_id === id || e.window_name === 'desktop') {
      revision++;
      windowState(e);
    }
  };
  ow.windows.onStateChanged?.addListener(change);
  const initial = revision;
  ow.windows.getWindowState(id, (r: any) => {
    if (initial === revision && (r.success === true || r.status === 'success'))
      visibility(r.window_state_ex || r.window_state);
  });
  const observer = new IntersectionObserver(
    (entries) => {
      onscreen = entries.some(
        (e) => e.isIntersecting && e.intersectionRatio >= 0.999,
      );
      sync();
    },
    { threshold: [0, 0.999, 1] },
  );
  observer.observe(slot);
  const overlays = new MutationObserver(sync);
  document.querySelectorAll('.first-run').forEach((el) =>
    overlays.observe(el, {
      attributes: true,
      attributeFilter: ['hidden', 'class'],
    }),
  );
  // The shared content slot remains active across Build/Matches, but entering
  // Settings stops the SDK instance. Re-entering content must wait for a new
  // intersection check, not reuse stale visibility from before Settings.
  let sidebarHidden = sidebar.hidden;
  const workspaceObserver = new MutationObserver(() => {
    if (sidebar.hidden === sidebarHidden) return;
    sidebarHidden = sidebar.hidden;
    onscreen = false;
    observer.unobserve(slot);
    observer.observe(slot);
    sync();
  });
  workspaceObserver.observe(sidebar, {
    attributes: true,
    attributeFilter: ['hidden'],
  });
  document.addEventListener('visibilitychange', sync);
  const script = document.createElement('script');
  script.async = true;
  script.src = 'https://content.overwolf.com/libs/ads/latest/owads.min.js';
  script.onload = () => {
    SDK = (window as any).OwAd;
    sync();
  };
  script.onerror = () =>
    console.warn('Ads SDK unavailable; Dynamo Lab will continue without ads.');
  document.head.appendChild(script);
  window.addEventListener(
    'pagehide',
    () => {
      disposed = true;
      sync();
      observer.disconnect();
      overlays.disconnect();
      workspaceObserver.disconnect();
      document.removeEventListener('visibilitychange', sync);
      ow.windows.onStateChanged?.removeListener?.(change);
    },
    { once: true },
  );
}
