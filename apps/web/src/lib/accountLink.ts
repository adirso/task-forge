/** The secret of an invite or reset link. It sits after #, which browsers never send to a server. */
export function readAccountLink(hash: string): string | null {
  return /^#(?:invite|reset)=([\w-]+)$/.exec(hash)?.[1] ?? null;
}
