type RandomSource = { getRandomValues: (array: Uint8Array) => Uint8Array };

/** Idempotency key. `crypto.randomUUID` is missing on plain-HTTP origins, such as a phone on the LAN. */
export function createRequestId(source: RandomSource = crypto as RandomSource): string {
  return Array.from(source.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Applies only the most recently started load, so a slow poll cannot undo a newer refresh. */
export function createLatestOnly<T>(apply: (value: T) => void) {
  let latest = 0;
  return async (load: () => Promise<T>) => {
    const turn = ++latest;
    const value = await load();
    if (turn === latest) apply(value);
  };
}
