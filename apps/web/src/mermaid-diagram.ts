// statechart が出力する構文だけを扱い、ラベルは常に SVG のテキストとして渡す。
export function decodeLabel(value: string) {
  return value
    .replace(/ﬂ°°(\d+)¶ß/g, "#$1;")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/#(\d+);/g, (_, digits: string) => {
      const n = Number(digits);
      return n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : "�";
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
export function parseDiagram(source: string) {
  const nodes = new Map<string, NodeBox>(),
    legend: NodeBox[] = [],
    edges: Link[] = [];
  const classes = new Map<string, string>();
  let group = "",
    lr = false;
  const title = decodeLabel(source.match(/^---\r?\ntitle: "([^\n]+)"/)?.[1] ?? "");
  const registerNode = (id: string, label: string, shape: string, overwrite = true) => {
    if (!id || id === "title" || id === "[*]") return;
    if (!overwrite && nodes.has(id)) return;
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
    }
    if (group === "Legend") legend.push(box);
    else nodes.set(id, box);
  };
  const NODE_TOKEN_RE = /^(\w+)(?:\s*(\(\[|\(\(|\{\{|\[|\()(?:"([^"]*)"|([^\])}"]*))[\])}]+)?$/;
  const EDGE_LINE_RE =
    /^(\[\*\]|\w+(?:\s*(?:\(\[|\(\(|\{\{|\[|\()(?:"[^"]*"|[^\])}"]*)[\])}]+)?)\s*(-->|==>|-\.->)(?:\|"?([^"|]*)"?\|)?\s*(\[\*\]|\w+(?:\s*(?:\(\[|\(\(|\{\{|\[|\()(?:"[^"]*"|[^\])}"]*)[\])}]+)?)(?::\s*(.*))?$/;
  const parseEndpoint = (token: string): string => {
    if (token === "[*]") return token;
    const m = NODE_TOKEN_RE.exec(token);
    if (!m) return token;
    const id = m[1] ?? token;
    const shape = m[2];
    const rawLabel = m[3] ?? m[4];
    if (shape !== undefined && rawLabel !== undefined) {
      registerNode(id, decodeLabel(rawLabel), shape, true);
    } else if (!nodes.has(id) && group !== "Legend") {
      registerNode(id, id, "[", false);
    }
    return id;
  };
  for (const raw of source.split("\n")) {
    const line = raw.trim();
    if (nodes.size + legend.length >= 500 || edges.length >= 2000) break;
    if (line === "flowchart LR" || line === "graph LR") {
      lr = true;
      continue;
    }
    if (line === "end" || line === "}") {
      group = "";
      continue;
    }
    const sub = line.match(/^subgraph \w+\s*\["(.*)"\]/);
    if (sub || line.startsWith('state "Legend"')) {
      group = decodeLabel(sub?.[1] ?? "Legend").slice(0, 200);
      continue;
    }
    const cls = line.match(/^class ([\w,]+) (\w+)/);
    if (cls) {
      for (const id of cls[1]?.split(",") ?? []) classes.set(id, cls[2] ?? "");
      continue;
    }
    const edge = EDGE_LINE_RE.exec(line);
    if (edge) {
      const from = parseEndpoint(edge[1] ?? "");
      const to = parseEndpoint(edge[4] ?? "");
      edges.push({
        from,
        style: edge[2] ?? "",
        to,
        label: decodeLabel(edge[3] ?? edge[5] ?? ""),
      });
      continue;
    }
    const flow = line.match(/^(\w+)(\(\[|\(\(|\{\{|\[|\()(?:"(.*)"|([^\])}"]*))[\])}]+$/);
    const state = line.match(/^(\w+):\s*(.*)$/);
    const id = flow?.[1] ?? state?.[1];
    if (!id || id === "title") continue;
    const label = decodeLabel(flow?.[3] ?? flow?.[4] ?? state?.[2] ?? "");
    registerNode(id, label, flow?.[2] ?? "(", true);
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
    incoming.set(b.id, [...(incoming.get(b.id) ?? []), a]);
    outgoing.set(a.id, [...(outgoing.get(a.id) ?? []), b]);
  }
  const rows: NodeBox[][] = [];
  for (const n of nodes.values()) if (!incoming.has(n.id)) roots.add(n);
  const queue = [...roots];
  for (const n of queue) n.rank = 0;
  for (const seed of [...queue, ...nodes.values()]) {
    if (seed.rank < 0) {
      seed.rank = 0;
      queue.push(seed);
    }
    while (queue.length) {
      const n = queue.shift();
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
  };
}
