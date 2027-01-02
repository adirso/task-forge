// Walk both globs together. A star can consume nothing or stay in place
// while the other pattern advances. Each pair of positions is visited once.
function intersect(a: string[], b: string[], star: string, matches: (x: string, y: string) => boolean) {
  const pending: [number, number][] = [[0, 0]];
  const seen = new Set<number>();
  while (pending.length) {
    const [i, j] = pending.pop()!;
    if (i === a.length && j === b.length) return true;
    const key = i * (b.length + 1) + j;
    if (seen.has(key)) continue;
    seen.add(key);
    const x = a[i], y = b[j];
    if (x === star) pending.push([i + 1, j]);
    if (y === star) pending.push([i, j + 1]);
    if (x && y && (x === star || y === star || matches(x, y))) {
      pending.push([x === star ? i : i + 1, y === star ? j : j + 1]);
    }
  }
  return false;
}

export function overlaps(a: string, b: string) {
  if (a === b) return true;
  const literalA = !/[*?]/.test(a);
  const literalB = !/[*?]/.test(b);
  if (literalA && literalB) return a.startsWith(b + "/") || b.startsWith(a + "/");

  // Literal paths also cover descendants. Explicit patterns keep their own depth.
  const left = a.split("/");
  const right = b.split("/");
  if (literalA) left.push("**");
  if (literalB) right.push("**");
  return intersect(left, right, "**", (x, y) =>
    x === y || intersect([...x], [...y], "*", (l, r) => l === r || l === "?" || r === "?"));
}

export function sharedPaths(left: string[], right: string[]) {
  const shared = new Set<string>();
  for (const a of left) for (const b of right) {
    if (!overlaps(a, b)) continue;
    if (a === b || a.startsWith(b + "/")) shared.add(a);
    else if (b.startsWith(a + "/")) shared.add(b);
    else if (!/[*?]/.test(a)) shared.add(a);
    else if (!/[*?]/.test(b)) shared.add(b);
    else shared.add([a, b].sort().join(" ∩ "));
    if (shared.size >= 10) return [...shared];
  }
  return [...shared];
}
