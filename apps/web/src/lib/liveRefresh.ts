/** Loads fresh data in the background without undoing something the user is doing. */
export function createLiveRefresh<T>(load: () => Promise<T>, apply: (value: T) => void) {
  let started = 0;
  /** Loads numbered up to this one are out of date: newer data or a local change arrived after they started. */
  let settled = 0;
  let holds = 0;
  let missed = false;

  async function refresh() {
    if (holds) { missed = true; return; }
    const turn = ++started;
    let value: T;
    // The last known data stays on screen if one refresh fails.
    try { value = await load(); } catch { return; }
    if (turn <= settled) return;
    settled = turn;
    apply(value);
  }

  /** Ignores loads already on their way, because they may not include a change made here. */
  function discard() { settled = started; }

  /** Pauses refreshing until the returned function is called, then catches up on anything skipped. */
  function hold() {
    holds++;
    if (started > settled) missed = true;
    discard();
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      holds--;
      if (holds || !missed) return;
      missed = false;
      void refresh();
    };
  }

  /** Holds refreshing while a change made here is being saved. */
  async function during<R>(change: () => Promise<R>): Promise<R> {
    const release = hold();
    try { return await change(); } finally { release(); }
  }

  return { refresh, discard, hold, during };
}
