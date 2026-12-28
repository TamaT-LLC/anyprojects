// Flowchart / Statechart 構文を扱い、ラベルは常に SVG のテキストとして渡す。
export function decodeLabel(value: string) {
  return value
    .replace(/ﬂ°°(\d+)¶ß/g, "#$1;")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/#(\d+);/g, (_, digits: string) => {
      const n = Number(digits);
      return n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff)
        ? String.fromCodePoint(n)
        : "\uFFFD";
    });
}
const colors = new Map(
  Object.entries({
    blue: "var(--accent-fg)",
    purple: "color-mix(in srgb, var(--accent-fg), var(--danger-fg) 40%)",
    orange: "var(--privileged-fg)",
    teal: "var(--success-fg)",
    goalRoot: "var(--accent-fg)",
    target: "var(--accent-fg)",
    closed: "var(--success-fg)",
    sorry: "var(--untrusted-fg)",
    error: "var(--danger-fg)",
    open: "var(--privileged-fg)",
    folded: "color-mix(in srgb, var(--accent-fg), var(--danger-fg) 40%)",
    note: "var(--fg-muted)",
  }),
);
function wrap(label: string) {
  let width = 0;
  const lines: string[] = [];
  for (const part of label.split("\n")) {
    let row = "",
      w = 0;
    for (const char of part) {
      const size = char.charCodeAt(0) > 255 ? 14 : 8;
      if (w + size > 258) {
        lines.push(row);
        row = "";
        w = 0;
      }
      row += char;
      w += size;
      width = Math.max(width, w);
    }
    lines.push(row);
  }
  return { lines, w: Math.max(90, width + 36), h: lines.length * 19 + 30 };
}
type NodeBox = ReturnType<typeof wrap> & {
  id: string;
  label: string;
  shape: string;
  group: string;
  color: string;
  x: number;
  y: number;
  rank: number;
  order: number;
};
interface Link {
  from: string;
  to: string;
  label: string;
  style: string;
}

const MAX_DIAGRAM_NODES = 500;
const MAX_DIAGRAM_EDGES = 2000;

const UNSUPPORTED_HEADER_RE =
  /^(?:sequenceDiagram|classDiagram(?:-v2)?|erDiagram|gantt|pie|xychart-beta|journey|gitGraph|mindmap|timeline|quadrantChart|requirementDiagram|C4Context|C4Container|C4Component|C4Dynamic|C4Deployment|sankey-beta|block-beta|packet-beta|kanban|architecture-beta|radar-beta|treemap-beta)\b/i;
const FLOWCHART_HEADER_RE = /^(?:flowchart|graph)(?:\s+(TB|TD|BT|RL|LR))?$/i;
const STATE_HEADER_RE = /^stateDiagram(?:-v2)?$/i;
const DIRECTION_RE = /^direction\s+(TB|TD|BT|RL|LR)$/i;
const IGNORED_DIRECTIVE_RE = /^(?:classDef|style|linkStyle|click)\b|^acc(?:Title|Descr)\s*:/i;
const INLINE_CLASS_RE = /^:::(\w+)/;
const EDGE_OP_GLOBAL_RE = /-->|==>|-\.->|---|===|-\.-/;

interface ParsedEndpoint {
  readonly id: string;
  readonly shape?: string | undefined;
  readonly rawLabel?: string | undefined;
  readonly className?: string | undefined;
  readonly nextIndex: number;
}

const ENDPOINT_PATTERNS: readonly [string, RegExp][] = [
  ["([", /^\(\[(?:"([^"]*)"|([^\]]*))\]\)/],
  ["((", /^\(\((?:"([^"]*)"|([^)]*))\)\)/],
  ["{{", /^\{\{(?:"([^"]*)"|([^}]*))\}\}/],
  ["[", /^\[(?:"([^"]*)"|([^\]]*))\]/],
  ["(", /^\((?:"([^"]*)"|([^)]*))\)/],
  ["{", /^\{(?:"([^"]*)"|([^}]*))\}/],
];

function matchEndpointAt(line: string, start: number): ParsedEndpoint | null {
  let idx = start;
  while (idx < line.length && (line[idx] === " " || line[idx] === "\t")) idx += 1;
  if (line.startsWith("[*]", idx)) {
    return { id: "[*]", nextIndex: idx + 3 };
  }
  const idMatch = /^(\w+)/.exec(line.slice(idx));
  if (!idMatch) return null;
  const id = idMatch[1] ?? "";
  let pos = idx + id.length;
  let shape: string | undefined;
  let rawLabel: string | undefined;
  let afterWs = pos;
  while (afterWs < line.length && (line[afterWs] === " " || line[afterWs] === "\t")) {
    afterWs += 1;
  }
  const rest = line.slice(afterWs);
  for (const [candidateShape, re] of ENDPOINT_PATTERNS) {
    const m = re.exec(rest);
    if (m) {
      shape = candidateShape;
      rawLabel = m[1] ?? m[2] ?? "";
      pos = afterWs + m[0].length;
      break;
    }
  }
  let className: string | undefined;
  if (line.startsWith(":::", pos)) {
    const clsMatch = INLINE_CLASS_RE.exec(line.slice(pos));
    if (!clsMatch) return null;
    className = clsMatch[1];
    pos += clsMatch[0].length;
    if (line.startsWith("::", pos)) return null;
  } else if (line.startsWith("::", pos)) {
    return null;
  }
  return { id, shape, rawLabel, className, nextIndex: pos };
}

const EDGE_OP_RE = /^\s*(-->|==>|-\.->|---|===|-\.-)(?:\s*\|(?:"([^"]*)"|([^|]*))\|)?\s*/;

interface ParsedChain {
  readonly endpoints: ParsedEndpoint[];
  readonly edges: {
    readonly from: string;
    readonly to: string;
    readonly style: string;
    readonly label: string;
  }[];
  readonly truncated: boolean;
}

function parseEdgeChain(line: string, maxEdges: number): ParsedChain | null {
  const first = matchEndpointAt(line, 0);
  if (!first) return null;
  const endpoints: ParsedEndpoint[] = [first];
  const edges: { from: string; to: string; style: string; label: string }[] = [];
  let cursor = first.nextIndex;
  let prevId = first.id;
  let truncated = false;
  while (cursor < line.length) {
    const opMatch = EDGE_OP_RE.exec(line.slice(cursor));
    if (!opMatch) break;
    if (edges.length >= maxEdges) {
      truncated = true;
      break;
    }
    const style = opMatch[1] ?? "";
    const edgeLabel = decodeLabel(opMatch[2] ?? opMatch[3] ?? "");
    const next = matchEndpointAt(line, cursor + opMatch[0].length);
    if (!next) return null;
    endpoints.push(next);
    edges.push({ from: prevId, to: next.id, style, label: edgeLabel });
    prevId = next.id;
    cursor = next.nextIndex;
  }
  if (edges.length === 0) return truncated ? { endpoints, edges, truncated } : null;
  if (!truncated) {
    const tail = line.slice(cursor).trim();
    if (tail.length > 0) {
      const colonLabel = /^:(?!:)\s*(.*)$/.exec(tail);
      if (!colonLabel) return null;
      const last = edges.at(-1);
      if (last && !last.label) {
        last.label = decodeLabel(colonLabel[1] ?? "");
      }
    }
  }
  return { endpoints, edges, truncated };
}

export function parseDiagram(source: string) {
  const nodes = new Map<string, NodeBox>(),
    legend: NodeBox[] = [],
    edges: Link[] = [];
  const classes = new Map<string, string>();
  let group = "",
    lr = false,
    unparsedLines = 0,
    unsupportedHeader = false,
    truncated = false;
  const title = decodeLabel(source.match(/^---\r?\ntitle: "([^\n]+)"/)?.[1] ?? "");
  const registerNode = (id: string, label: string, shape: string, overwrite = true): boolean => {
    if (!id || id === "title" || id === "[*]") return true;
    const isExisting = group !== "Legend" && nodes.has(id);
    if (!overwrite && isExisting) return true;
    if (!isExisting && nodes.size + legend.length >= MAX_DIAGRAM_NODES) {
      truncated = true;
      return false;
    }
    const clipped = label.slice(0, 4096);
    const box = {
      id,
      label: clipped,
      shape,
      group,
      color: "",
      x: 0,
      y: 0,
      rank: -1,
      order: 0,
      ...wrap(group && group !== "Legend" ? `${group}\n${clipped}` : clipped),
    };
    if (box.shape === "((") {
      const diameter = Math.ceil(Math.hypot(box.w, box.h));
      box.w = diameter;
      box.h = diameter;
    } else if (box.shape === "{") {
      box.w = Math.ceil(box.w * 1.25);
      box.h = Math.ceil(box.h * 1.35);
    }
    if (group === "Legend") legend.push(box);
    else nodes.set(id, box);
    return true;
  };
  const registerEndpoint = (ep: ParsedEndpoint): boolean => {
    if (ep.id === "[*]") return true;
    let ok = true;
    if (ep.shape !== undefined && ep.rawLabel !== undefined) {
      ok = registerNode(ep.id, decodeLabel(ep.rawLabel), ep.shape, true);
    } else if (!nodes.has(ep.id) && group !== "Legend") {
      ok = registerNode(ep.id, ep.id, "[", false);
    }
    if (ok && ep.className) {
      classes.set(ep.id, ep.className);
    }
    return ok;
  };

  const lines = source.split(/\r?\n/);
  let inFrontmatter = false;
  let seenNonEmpty = false;
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = (lines[i] ?? "").trim();
    if (!rawLine) continue;
    if (!seenNonEmpty && rawLine === "---") {
      seenNonEmpty = true;
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (rawLine === "---") inFrontmatter = false;
      continue;
    }
    seenNonEmpty = true;
    if (rawLine.startsWith("%%")) continue;
    const line = rawLine.endsWith(";") ? rawLine.slice(0, -1).trim() : rawLine;
    if (!line) continue;

    if (UNSUPPORTED_HEADER_RE.test(line)) {
      unsupportedHeader = true;
      break;
    }
    if (nodes.size + legend.length >= MAX_DIAGRAM_NODES || edges.length >= MAX_DIAGRAM_EDGES) {
      truncated = true;
      break;
    }
    const flowHeader = FLOWCHART_HEADER_RE.exec(line);
    if (flowHeader) {
      const dir = flowHeader[1]?.toUpperCase();
      if (dir === "LR" || dir === "RL") lr = true;
      continue;
    }
    if (STATE_HEADER_RE.test(line)) continue;
    const dirMatch = DIRECTION_RE.exec(line);
    if (dirMatch) {
      if (!group) {
        const dir = dirMatch[1]?.toUpperCase();
        lr = dir === "LR" || dir === "RL";
      }
      continue;
    }
    if (IGNORED_DIRECTIVE_RE.test(line)) continue;
    if (line === "end" || line === "}") {
      group = "";
      continue;
    }
    const sub =
      /^subgraph\s+\w+\s*\["(.*)"\]$/.exec(line) ??
      /^subgraph\s+"(.*)"$/.exec(line) ??
      /^subgraph\s+(\w+)$/.exec(line);
    const stateBlock =
      /^state\s+"([^"]*)"(?:\s+as\s+\w+)?\s*\{$/.exec(line) ?? /^state\s+(\w+)\s*\{$/.exec(line);
    if (sub || stateBlock || line.startsWith('state "Legend"')) {
      group = decodeLabel(sub?.[1] ?? stateBlock?.[1] ?? "Legend").slice(0, 200);
      continue;
    }
    const cls = /^class\s+([\w,]+)\s+(\w+)$/.exec(line);
    if (cls) {
      for (const id of cls[1]?.split(",") ?? []) classes.set(id, cls[2] ?? "");
      continue;
    }
    const chain = parseEdgeChain(line, MAX_DIAGRAM_EDGES - edges.length);
    if (chain) {
      if (chain.truncated) truncated = true;
      const firstEp = chain.endpoints[0];
      if (!firstEp || !registerEndpoint(firstEp)) {
        if (truncated) break;
        continue;
      }
      for (let eIdx = 0; eIdx < chain.edges.length; eIdx += 1) {
        const edge = chain.edges[eIdx];
        const targetEp = chain.endpoints[eIdx + 1];
        if (!edge || !targetEp) break;
        if (edges.length >= MAX_DIAGRAM_EDGES) {
          truncated = true;
          break;
        }
        if (!registerEndpoint(targetEp)) {
          break;
        }
        edges.push(edge);
      }
      if (truncated) break;
      continue;
    }
    const standalone = matchEndpointAt(line, 0);
    if (
      standalone &&
      line.slice(standalone.nextIndex).trim().length === 0 &&
      ((standalone.shape !== undefined && standalone.rawLabel !== undefined) ||
        standalone.className !== undefined)
    ) {
      registerEndpoint(standalone);
      if (truncated) break;
      continue;
    }
    const state = !EDGE_OP_GLOBAL_RE.test(line) ? /^(\w+):(?!:)\s*(.*)$/.exec(line) : null;
    if (state?.[1] && state[1] !== "title") {
      registerNode(state[1], decodeLabel(state[2] ?? ""), "(", true);
      if (truncated) break;
      continue;
    }
    unparsedLines += 1;
  }

  if (unsupportedHeader) {
    return {
      title,
      legend: [] as NodeBox[],
      nodes: [] as NodeBox[],
      edges: [] as (Link & { d: string; x: number; y: number })[],
      width: 200,
      height: 140,
      complete: false,
      unparsedLines: unparsedLines + 1,
    };
  }

  for (const n of [...nodes.values(), ...legend])
    n.color = colors.get(classes.get(n.id) ?? "") ?? "var(--accent-fg)";
  const incoming = new Map<string, NodeBox[]>(),
    outgoing = new Map<string, NodeBox[]>();
  const roots = new Set<NodeBox>();
  for (const e of edges) {
    const a = nodes.get(e.from),
      b = nodes.get(e.to);
    if (!b) continue;
    if (e.from === "[*]") roots.add(b);
    if (!a) continue;
    let inc = incoming.get(b.id);
    if (!inc) {
      inc = [];
      incoming.set(b.id, inc);
    }
    inc.push(a);
    let out = outgoing.get(a.id);
    if (!out) {
      out = [];
      outgoing.set(a.id, out);
    }
    out.push(b);
  }
  const rows: NodeBox[][] = [];
  for (const n of nodes.values()) if (!incoming.has(n.id)) roots.add(n);
  const queue = [...roots];
  for (const n of queue) n.rank = 0;
  let head = 0;
  for (const seed of [...queue, ...nodes.values()]) {
    if (seed.rank < 0) {
      seed.rank = 0;
      queue.push(seed);
    }
    while (head < queue.length) {
      const n = queue[head++];
      if (!n) break;
      const row = rows[n.rank] ?? [];
      rows[n.rank] = row;
      n.order = row.length;
      row.push(n);
      for (const child of outgoing.get(n.id) ?? [])
        if (child.rank < 0) {
          child.rank = n.rank + 1;
          queue.push(child);
        }
    }
  }
  // 隣接階層の重心順で上下に走査する。
  for (const reverse of [false, true, false]) {
    for (const row of reverse ? [...rows].reverse() : rows) {
      const center = (n: NodeBox) => {
        const peers =
          (reverse ? outgoing : incoming)
            .get(n.id)
            ?.filter((p) => p.rank === n.rank + (reverse ? 1 : -1)) ?? [];
        return peers.length ? peers.reduce((sum, p) => sum + p.order, 0) / peers.length : n.order;
      };
      row.sort((a, b) => center(a) - center(b));
      row.forEach((n, i) => {
        n.order = i;
      });
    }
  }
  const spans = rows.map((row) => row.reduce((sum, n) => sum + (lr ? n.h : n.w) + 40, 0));
  const span = Math.max(200, ...spans);
  let depth = 70;
  rows.forEach((row, i) => {
    let cross = (span - (spans[i] ?? 0)) / 2 + 90;
    const size = Math.max(...row.map((n) => (lr ? n.w : n.h)));
    for (const n of row) {
      const half = (lr ? n.h : n.w) / 2;
      n.x = lr ? depth + size / 2 : cross + half;
      n.y = lr ? cross + half : depth + size / 2;
      cross += half * 2 + 40;
    }
    depth += size + (lr ? 190 : 128);
  });
  let lane = 0;
  const paths = edges.flatMap((e) => {
    const a = nodes.get(e.from),
      b = nodes.get(e.to);
    if (a && e.to === "[*]") {
      const x = a.x + (lr ? a.w / 2 : 0);
      const y = a.y + (lr ? 0 : a.h / 2);
      return [
        {
          ...e,
          d: `M${x} ${y} l${lr ? "40 0" : "0 40"}`,
          x: x + (lr ? 20 : 0),
          y: y + (lr ? -10 : 24),
        },
      ];
    }
    if (!b) return [];
    const tx = b.x - (lr ? b.w / 2 : 0),
      ty = b.y - (lr ? 0 : b.h / 2);
    if (!a)
      return e.from === "[*]"
        ? [{ ...e, d: `M${tx - (lr ? 40 : 0)} ${ty - (lr ? 0 : 40)} L${tx} ${ty}`, x: tx, y: ty }]
        : [];
    const sx = a.x + (lr ? a.w / 2 : 0),
      sy = a.y + (lr ? 0 : a.h / 2);
    const mx = (sx + tx) / 2,
      my = (sy + ty) / 2;
    if (a.rank >= b.rank || b.rank > a.rank + 1) {
      const right = a.x + b.x > span + 140;
      const sign = right ? 1 : -1;
      const x = right ? (lr ? depth : span + 140) - 12 - (lane++ % 6) * 9 : 12 + (lane++ % 6) * 9;
      const start = a.x + (sign * a.w) / 2,
        end = b.x + (sign * b.w) / 2;
      return [
        {
          ...e,
          d: `M${start} ${a.y - 9} C${x} ${a.y - 58} ${x} ${b.y + 58} ${end} ${b.y + 9}`,
          x: (start + end + 6 * x) / 8,
          y: (a.y + b.y) / 2,
        },
      ];
    }
    return [
      {
        ...e,
        d: `M${sx} ${sy} C${lr ? mx : sx} ${lr ? sy : my} ${lr ? mx : tx} ${lr ? ty : my} ${tx} ${ty}`,
        x: lr ? mx : tx + (sx - tx) * 0.104,
        y: lr ? ty + (sy - ty) * 0.104 : my + 24,
      },
    ];
  });
  return {
    title,
    legend,
    nodes: [...nodes.values()],
    edges: paths,
    width: lr ? depth : span + 140,
    height: lr ? span + 140 : depth,
    complete: !truncated && unparsedLines === 0,
    unparsedLines,
  };
}
