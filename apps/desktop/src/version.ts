export function semver(value: string) {
  const match =
    /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\w-]+(?:\.[\w-]+)*))?(?:\+[\w-]+(?:\.[\w-]+)*)?$/.exec(
      value,
    );
  const pre = match?.[4]?.split(".");
  if (!match || value.includes("_") || pre?.some((x) => /^0\d+$/.test(x)))
    throw new Error("Invalid release version");
  return { core: match.slice(1, 4), pre };
}
export function compareSemver(a: string, b: string) {
  const left = semver(a),
    right = semver(b);
  function compare(x: string, y: string) {
    if (x === y) return 0;
    const n = /^\d+$/;
    if (n.test(x) && n.test(y)) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (n.test(x) !== n.test(y)) return n.test(x) ? -1 : 1;
    return x < y ? -1 : 1;
  }
  for (const [i, x] of left.core.entries()) {
    const diff = compare(x, right.core[i] ?? "");
    if (diff) return diff;
  }
  if (!left.pre || !right.pre) return left.pre ? -1 : right.pre ? 1 : 0;
  for (const [i, x] of left.pre.entries()) {
    const y = right.pre[i];
    if (y === undefined) return 1;
    const diff = compare(x, y);
    if (diff) return diff;
  }
  return left.pre.length === right.pre.length ? 0 : -1;
}
