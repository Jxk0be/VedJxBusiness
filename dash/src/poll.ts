import { onMounted, onUnmounted } from 'vue';

/**
 * Re-run a loader while the tab is actually being looked at.
 *
 * The ops dashboard used to fetch once on mount and never again, which is fine
 * until you mark a lead won in the owner app, switch tabs, and the internal
 * view still says "new" — at which point you are debugging a write that
 * already worked.
 *
 * Visibility-gated on purpose: a dashboard left open on a second monitor for a
 * week should not be a query a minute forever.
 */
export function usePolling(load: () => unknown, ms = 60_000): void {
  let timer: ReturnType<typeof setInterval> | undefined;

  const run = () => {
    if (document.visibilityState === 'visible') void load();
  };

  onMounted(() => {
    timer = setInterval(run, ms);
    // Coming back to the tab is the moment stale data is most obvious, so
    // refresh then too rather than waiting out the rest of the interval.
    document.addEventListener('visibilitychange', run);
  });

  onUnmounted(() => {
    if (timer) clearInterval(timer);
    document.removeEventListener('visibilitychange', run);
  });
}
