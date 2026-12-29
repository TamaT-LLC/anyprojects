const MAX_SCOPE_HINTS_PER_NODE = 16;
const MAX_SCOPE_PATTERN_LENGTH = 256;
const MAX_SCOPE_SEGMENTS = 24;

// スコープ宣言の正規化は登録時と旧 Plan の実行時で共有する。Git の実パスは加工しない。
export function normalizeScopeHints(hints: readonly string[]): string[] | null {
  if (!Array.isArray(hints) || hints.length > MAX_SCOPE_HINTS_PER_NODE) return null;
  const normalized = new Set<string>();
  for (const hint of hints) {
    if (typeof hint !== "string" || hint.length > MAX_SCOPE_PATTERN_LENGTH || /\p{Cc}/u.test(hint))
      return null;
    const path = hint.trim().replaceAll("\\", "/");
    const parts = path.split("/").filter((p) => p && p !== ".");
    if (parts.includes("..")) return null;
    if (!parts.length) continue;
    if (path.endsWith("/")) parts.push("**");
    const pattern = parts.join("/");
    if (parts.length > MAX_SCOPE_SEGMENTS || pattern.length > MAX_SCOPE_PATTERN_LENGTH) return null;
    normalized.add(pattern);
  }
  return [...normalized];
}

// 1 文字のラベルはリテラル、空文字は ε 遷移。**/ は末尾の / を消費するか全体を飛ばす。
type Edge = readonly [label: string, to: number];
type Machine = Edge[][];
function compile(pattern: string): Machine {
  const states: Machine = [];
  // セグメント先頭の **/ だけが区切りごと省略できる。a**/b の / は必須。
  for (const token of pattern.match(/(?<![^/])\*\*\/|\*\*|./gsu) ?? []) {
    const i = states.length;
    if (token === "**/") {
      states.push(
        [
          ["", i + 2],
          ["", i + 1],
        ],
        [
          ["any", i + 1],
          ["/", i + 2],
        ],
      );
    } else if (token === "*" || token === "**") {
      states.push([
        ["", i + 1],
        [token === "*" ? "segment" : "any", i],
      ]);
    } else {
      states.push([[token === "?" ? "segment" : token, i + 1]]);
    }
  }
  if (!/[*?]/.test(pattern)) {
    const i = states.length;
    states.push(
      [
        ["", i + 2],
        ["/", i + 1],
      ],
      [
        ["any", i + 1],
        ["", i + 2],
      ],
    );
  }
  return states;
}

function accepts(label: string, ch: string) {
  return label === ch || label === "any" || (label === "segment" && ch !== "/");
}

// 直積の各状態を高々一度訪れる。末尾成分も空・.・..・通常名の4状態で追跡し、
// ファイル名にならない文字列だけが交差する場合を除外する。ワイルドカード同士は
// 通常文字と区切りだけで十分（. は通常文字に置換しても有効なパスを保つ）。
function intersects(a: Machine, b: Machine): boolean {
  const seen = new Set<number>();
  const stack: [number, number, number][] = [[0, 0, 0]];
  while (stack.length) {
    const state = stack.pop();
    if (!state) break;
    const [i, j, part] = state;
    if (i === a.length && j === b.length && part === 3) return true;
    const key = (i * (b.length + 1) + j) * 4 + part;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const [y, v] of b[j] ?? []) if (!y) stack.push([i, v, part]);
    for (const [x, u] of a[i] ?? []) {
      if (!x) {
        stack.push([u, j, part]);
        continue;
      }
      for (const [y, v] of b[j] ?? []) {
        if (!y) continue;
        const chars =
          x === "any" || x === "segment"
            ? y === "any" || y === "segment"
              ? ["x", "/"]
              : [y]
            : [x];
        for (const ch of chars) {
          if (!accepts(x, ch) || !accepts(y, ch)) continue;
          if (ch === "/" && part !== 3) continue;
          stack.push([u, v, ch === "/" ? 0 : ch === "." ? Math.min(3, part + 1) : 3]);
        }
      }
    }
  }
  return false;
}

export function scopeHintsIntersect(left: string, right: string) {
  return intersects(compile(left), compile(right));
}

export function scopeMatcher(hints: readonly string[]) {
  const machines = (normalizeScopeHints(hints) ?? []).map(compile);
  return (path: string) => {
    const literal: Machine = Array.from(path, (ch, i) => [[ch, i + 1]]);
    return machines.some((machine) => intersects(machine, literal));
  };
}
