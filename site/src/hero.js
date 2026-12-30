// ヒーローの立体図。1 本の依頼が Coordinator で 4 色に分かれ、4 層の検証を通って戻る流れを、
// 上の頂点（Coordinator）、水平の輪（4 つの Worktree）、下の頂点（Shared Context）で組み立てる。
import {
  EdgesGeometry,
  ExtrudeGeometry,
  Group,
  InstancedMesh,
  LineSegments,
  Matrix4,
  Mesh,
  PlaneGeometry,
  Quaternion,
  Shape,
  Vector3,
} from "three";
import {
  COLORS,
  crystal,
  faceted,
  glass,
  glow,
  outline,
  plate,
  ray,
  sheet,
  terminal,
} from "./gl.js";
import { createPlateArt } from "./plate-art.js";
import { clamp, createStage } from "./stage.js";

const RADIUS = 2.2;
const CORE = new Vector3(0, 2.2, 0);
const BASE = new Vector3(0, -3.15, 0);
const CENTER = new Vector3(0, 0, 0);
const ENGINES = ["claude", "codex", "gemini", "grok"];
// open は検証モードで板の間隔を広げたときの高さと倍率。
const LAYERS = [
  { name: "depgraph", y: -0.92, half: 0.98, open: { y: -0.5, scale: 1.14 } },
  { name: "tla", y: -1.34, half: 0.82, open: { y: -1.12, scale: 1.12 } },
  { name: "lean", y: -1.76, half: 0.66, open: { y: -1.74, scale: 1.12 } },
  { name: "bombadil", y: -2.18, half: 0.5, open: { y: -2.36, scale: 1.14 } },
];
const TERMINAL = [1.16, 0.78];

// 製品ロゴ（anyprojects.svg）の 3 つの形。座標は 128 x 128 の元図のまま。
const MARK = [
  {
    tint: COLORS.sky,
    points: [
      [17, 98],
      [53, 30],
      [56, 24, 63, 24],
      [75, 24],
      [36, 98],
    ],
  },
  {
    tint: COLORS.indigo,
    points: [
      [78, 32],
      [113, 98],
      [93, 98],
      [68, 51],
    ],
  },
  {
    tint: COLORS.light,
    points: [
      [64, 66],
      [76, 88],
      [52, 88],
    ],
  },
];

const VIEWS = {
  team: { yaw: 0.42, pitch: 0.27, x: 0, y: 0.2, width: 6.3, height: 7 },
  learn: { yaw: -0.4, pitch: 0.13, x: -0.2, y: -1.34, width: 6.3, height: 5 },
  prove: { yaw: 0.785, pitch: 0.4, x: 0, y: -1.02, width: 5, height: 4.6 },
};
const DIMS = {
  team: { mark: 1, node: 1, plate: 0.5, memory: 0.7, spread: 0, grow: 0 },
  learn: { mark: 0.7, node: 0.9, plate: 0.05, memory: 1, spread: 0, grow: 1 },
  prove: { mark: 0.7, node: 0.32, plate: 1, memory: 0.4, spread: 1, grow: 0 },
};

const span = (t, from, to) => clamp((t - from) / (to - from));
const ease = (x) => x * x * (3 - 2 * x);
const within = (t, from, to, soft = 0.25) =>
  ease(span(t, from, from + soft)) * (1 - ease(span(t, to, to + soft)));
const flash = (t, at, length = 0.5) => (t < at ? 0 : Math.exp(-(t - at) / length));

/** 光の粒を流す。signals は [開始, 終了, 色, 逆向き] の一覧。 */
function send(mesh, t, signals) {
  const { uPulse, uHead, uTail, uPulseColor, uBack } = mesh.material.uniforms;
  uPulse.value = 0;
  for (const [from, to, color, back] of signals) {
    if (t <= from || t >= to) continue;
    uHead.value = span(t, from, to) * (1 + uTail.value * 0.6);
    uPulse.value = 1;
    uPulseColor.value = color;
    uBack.value = back ? 1 : 0;
  }
}

function createMark() {
  const group = new Group();
  const scale = 1.62 / 96;
  const parts = MARK.map(({ tint, points }, i) => {
    const shape = new Shape();
    const at = (x, y) => [(x - 64) * scale, (61 - y) * scale];
    shape.moveTo(...at(...points[0]));
    for (const p of points.slice(1)) {
      if (p.length === 4) shape.quadraticCurveTo(...at(p[0], p[1]), ...at(p[2], p[3]));
      else shape.lineTo(...at(...p));
    }
    const depth = i === 2 ? 0.16 : 0.3;
    const geometry = new ExtrudeGeometry(shape, {
      depth,
      bevelThickness: 0.035,
      bevelSize: 0.03,
      bevelSegments: 2,
      curveSegments: 5,
    }).translate(0, 0, -depth / 2);
    const mesh = new Mesh(
      geometry,
      glass(tint, i === 2 ? { body: 0.8, glow: 0.5 } : { body: 0.62, glow: 0.06 }),
    );
    mesh.renderOrder = i === 2 ? 3 : 2;
    group.add(mesh, new LineSegments(new EdgesGeometry(geometry, 28), outline(tint, 0.42)));
    return mesh;
  });
  const halo = glow(COLORS.light, 2.6);
  halo.position.set(0, -20 * scale, 0);
  group.add(halo);
  return { group, parts, halo };
}

function createNodes() {
  const geometry = new PlaneGeometry(...TERMINAL);
  return ENGINES.map((name, i) => {
    const angle = (i * Math.PI) / 2;
    const tint = COLORS[name];
    const group = new Group();
    group.position.set(Math.cos(angle) * RADIUS, 0, Math.sin(angle) * RADIUS);
    // 奥に 2 枚重ね、同じ履歴から分かれた Worktree の束に見せる。
    const sheets = [2, 1, 0].map((depth) => {
      const mesh = new Mesh(geometry, terminal(tint, i + 1, TERMINAL));
      mesh.position.set(depth * 0.07, depth * 0.075, -depth * 0.12);
      mesh.renderOrder = 6 - depth;
      mesh.material.uniforms.uGhost.value = depth === 0 ? 0 : 1;
      group.add(mesh);
      return mesh;
    });
    const halo = glow(tint, 2.3);
    halo.position.z = -0.3;
    group.add(halo);
    return { name, angle, tint, group, sheets, halo, at: group.position };
  });
}

function createPlates() {
  const art = createPlateArt();
  return LAYERS.map(({ name, y, half, open }, i) => {
    const radius = half * 0.16;
    const shape = new Shape();
    const h = half;
    shape.moveTo(-h + radius, -h).lineTo(h - radius, -h);
    shape.quadraticCurveTo(h, -h, h, -h + radius).lineTo(h, h - radius);
    shape.quadraticCurveTo(h, h, h - radius, h).lineTo(-h + radius, h);
    shape.quadraticCurveTo(-h, h, -h, h - radius).lineTo(-h, -h + radius);
    shape.quadraticCurveTo(-h, -h, -h + radius, -h);
    const geometry = new ExtrudeGeometry(shape, {
      depth: 0.035,
      bevelEnabled: false,
      curveSegments: 6,
    }).rotateX(-Math.PI / 2);
    const mesh = new Mesh(geometry, plate(art[i], half, radius));
    mesh.position.y = y;
    mesh.rotation.y = Math.PI / 4;
    mesh.renderOrder = 4 - i;
    return {
      name,
      y,
      half,
      open,
      mesh,
      uniforms: mesh.material.uniforms,
      at: new Vector3(0, y, 0),
    };
  });
}

function createCrystals() {
  const sides = 6;
  const ring = (radius, y) =>
    Array.from({ length: sides }, (_, i) => {
      const a = (i / sides) * Math.PI * 2;
      return [Math.cos(a) * radius, y, Math.sin(a) * radius];
    });
  const foot = ring(0.12, 0);
  const waist = ring(0.17, 0.72);
  const faces = [];
  for (let i = 0; i < sides; i += 1) {
    const j = (i + 1) % sides;
    faces.push([foot[j], foot[i], waist[i], waist[j]], [waist[j], waist[i], [0.02, 1, 0]]);
  }
  // [方位, 傾き, 長さ, 太さ]。先頭の 9 本は初めからあり、残りは学習のたびに伸びる。
  const shards = [
    [0, 0, 1.12, 1.25],
    [0.5, 0.5, 0.8, 1],
    [1.75, 0.56, 0.86, 0.95],
    [2.9, 0.46, 0.92, 1.05],
    [4.1, 0.58, 0.78, 0.95],
    [5.3, 0.5, 0.88, 1],
    [1.1, 0.95, 0.56, 0.8],
    [3.5, 1, 0.54, 0.8],
    [4.8, 0.98, 0.5, 0.75],
    [2.3, 0.86, 0.66, 0.85],
    [0, 0.9, 0.68, 0.85],
    [5.75, 1.02, 0.58, 0.8],
    [2.9, 1.08, 0.6, 0.78],
  ];
  const mesh = new InstancedMesh(faceted(faces), crystal(COLORS.memory), shards.length);
  mesh.frustumCulled = false;
  const matrix = new Matrix4();
  const turn = new Quaternion();
  const up = new Vector3(0, 1, 0);
  const lean = new Vector3();
  const size = new Vector3();
  const grow = (index, amount) => {
    const [around, tilt, length, girth] = shards[index];
    lean.set(Math.cos(around) * Math.sin(tilt), Math.cos(tilt), Math.sin(around) * Math.sin(tilt));
    turn.setFromUnitVectors(up, lean);
    const s = Math.max(amount, 0.0001);
    size.set(girth * Math.min(1, s * 1.6), length * s, girth * Math.min(1, s * 1.6));
    mesh.setMatrixAt(index, matrix.compose(CENTER, turn, size));
    mesh.instanceMatrix.needsUpdate = true;
  };
  for (const i of shards.keys()) grow(i, 1);
  const group = new Group();
  group.position.copy(BASE);
  const halo = glow(COLORS.memory, 3.4);
  halo.position.y = 0.35;
  halo.renderOrder = -1;
  group.add(halo, mesh);
  return { group, mesh, halo, grow, initial: 9, total: shards.length };
}

/** 上下の頂点と輪を結ぶ 8 枚の面。輪の側ほど各エンジンの色になる。 */
function createShell(nodes) {
  const facets = (apex, tone) => {
    const positions = [];
    const colors = [];
    for (const [i, node] of nodes.entries()) {
      const next = nodes[(i + 1) % nodes.length];
      for (const [at, color, power] of [
        [apex, tone, 0.34],
        [node.at, node.tint, 1],
        [next.at, next.tint, 1],
      ]) {
        positions.push(...at);
        colors.push(color.x * power, color.y * power, color.z * power);
      }
    }
    return sheet(positions, colors);
  };
  return { upper: facets(CORE, COLORS.light), lower: facets(BASE, COLORS.memory) };
}

export function createHero(host, { still = false, onPhase, onProgress, onEnd } = {}) {
  let mode = "team";
  let clock = 0;
  let round = 0;
  let phase = -1;
  const dims = { ...DIMS.team };

  const stage = createStage(host, { still, update });
  if (!stage) return null;
  const { scene, goal } = stage;

  const mark = createMark();
  mark.group.position.set(0, CORE.y + 0.34, 0);
  const nodes = createNodes();
  const plates = createPlates();
  const crystals = createCrystals();
  const shell = createShell(nodes);
  const request = ray({
    from: new Vector3(0, 5.4, 0),
    to: CORE,
    color: COLORS.light,
    base: 0.3,
    fade: [0.55, 0.01],
  });
  const uppers = nodes.map(({ at, tint }) =>
    ray({ from: CORE, to: at, color: tint, base: 0.62, width: 0.11 }),
  );
  const lowers = nodes.map(({ at }) =>
    ray({ from: at, to: BASE, color: COLORS.memory, base: 0.24 }),
  );
  const spokes = nodes.map(({ at, tint }) =>
    ray({ from: at, to: CENTER, color: tint, base: 0.1, fade: [0.1, 0.1] }),
  );
  const arcs = nodes.map(({ angle, tint }) =>
    ray({
      arc: [angle, angle + Math.PI / 2, RADIUS, 0],
      color: tint,
      base: 0.42,
      width: 0.17,
      fade: [0.1, 0.1],
    }),
  );
  const shaft = ray({ from: BASE, to: CORE, color: COLORS.memory, base: 0.12, fade: [0.04, 0.04] });
  const patch = new Group();
  const gem = new Mesh(
    faceted(
      [0, 1, 2, 3].flatMap((i) => {
        const at = (k) => [
          Math.cos((k * Math.PI) / 2) * 0.13,
          0,
          Math.sin((k * Math.PI) / 2) * 0.13,
        ];
        return [
          [at(i + 1), at(i), [0, 0.17, 0]],
          [at(i), at(i + 1), [0, -0.17, 0]],
        ];
      }),
    ),
    crystal(COLORS.light),
  );
  gem.renderOrder = 8;
  const spark = glow(COLORS.light, 1.3);
  patch.add(gem, spark);

  scene.add(
    shell.upper,
    shell.lower,
    request,
    shaft,
    ...lowers,
    ...spokes,
    ...arcs,
    ...uppers,
    crystals.group,
    ...plates.map(({ mesh }) => mesh),
    ...nodes.map(({ group }) => group),
    mark.group,
    patch,
  );

  const labels = {
    request: stage.pin("request", "right", new Vector3(0, 3.62, 0), 0.16),
    coordinator: stage.pin("coordinator", "right", new Vector3(0, CORE.y + 0.5, 0), 0.98),
    memory: stage.pin("memory", "left", new Vector3(0, BASE.y + 0.3, 0), -0.85),
  };
  for (const { name, at } of nodes) labels[name] = stage.pin(name, "below", at.clone());
  for (const { name, at, half, open } of plates) {
    labels[name] = stage.pin(name, "right", at, half * open.scale + 0.2);
  }

  let relabel = false;
  function tag(name, state) {
    const { dataset } = labels[name].element;
    if (dataset.state === state) return;
    dataset.state = state;
    relabel = true;
  }

  /**
   * 奥のノードは名前を画面の上に、手前のノードは下に置き、隣の画面と重ならないようにする。
   * 検証モードでは下に層の名前が並ぶため、すべて上に置く。
   */
  function sideLabels() {
    for (const { name, angle } of nodes) {
      const label = labels[name];
      const depth = Math.sin(angle + stage.yaw);
      if (mode === "prove") label.side = "above";
      else if (Math.abs(depth) > 0.12) label.side = depth > 0 ? "below" : "above";
      label.at.y = label.side === "below" ? -TERMINAL[1] / 2 - 0.08 : TERMINAL[1] / 2 + 0.2;
    }
  }

  function paintNode(index, { work = 0, pass = 0, block = 0, lit = 0 }) {
    const { sheets, halo, tint } = nodes[index];
    for (const { material } of sheets) {
      material.uniforms.uWork.value = work;
      material.uniforms.uPass.value = pass;
      material.uniforms.uBlock.value = block;
      material.uniforms.uLit.value = lit;
    }
    halo.material.uniforms.uColor.value =
      block > 0.5 ? COLORS.block : pass > 0.5 ? COLORS.pass : tint;
    halo.material.uniforms.uPower.value = 0.26 + lit * 0.4 + block * 0.35 + pass * 0.12;
  }

  function movePatch(y, color, power) {
    patch.visible = power > 0;
    patch.position.set(0, y, 0);
    gem.material.uniforms.uTint.value = color;
    gem.material.uniforms.uGlow.value = 1;
    spark.material.uniforms.uColor.value = color;
    spark.material.uniforms.uPower.value = power;
  }

  // パッチは板に着く時刻を等間隔に決め、その間を直線で落ちる。板の間隔が変わっても時刻はずれない。
  const FALL = 0.5;
  const arrival = (start, layer) => start + 0.6 + FALL * layer;
  const fallHeight = (t, start) => {
    const steps = (t - start - 0.6) / FALL;
    const last = plates.length - 1;
    if (steps <= 0) return plates[0].at.y * ease(span(t, start, start + 0.6));
    const i = Math.min(Math.floor(steps), last);
    const below = i < last ? plates[i + 1].at.y : plates[last].at.y * 2 - plates[last - 1].at.y;
    return plates[i].at.y + (below - plates[i].at.y) * Math.min(steps - i, 1);
  };

  const stories = {
    team: {
      length: 13,
      still: 6.6,
      phases: [0, 1.05, 4.1, 5.9, 9.4],
      play(t) {
        const passAt = [8.95, 7.05, 6.75, 7.75];
        send(request, t, [[0.05, 1, COLORS.light]]);
        for (const [i, { tint }] of nodes.entries()) {
          send(uppers[i], t, [[1 + i * 0.08, 2 + i * 0.08, tint]]);
          const firstDraft = ease(span(t, 1.8 + i * 0.12, 3.9 + i * 0.1));
          const pass = ease(span(t, passAt[i], passAt[i] + 0.3));
          const block = i === 0 ? within(t, 6.45, 7.35) : 0;
          const redo = i === 0 && t > 7.2 ? 0.45 + 0.55 * ease(span(t, 7.2, 7.9)) : 1;
          const auditing = within(t, 4.9, 6 + (i === 1 ? 0.2 : 0), 0.2);
          paintNode(i, {
            work: firstDraft * redo,
            pass,
            block,
            lit: Math.max(auditing, flash(t, 2 + i * 0.08)),
          });
          tag(
            ENGINES[i],
            pass > 0.5
              ? "pass"
              : block > 0.5
                ? "block"
                : i === 0 && t > 7.2
                  ? "fix"
                  : t > 4.9
                    ? "audit"
                    : t > 1.9
                      ? "work"
                      : "idle",
          );
        }
        send(arcs[0], t, [
          [4.15, 5, COLORS.claude],
          [5.85, 6.7, COLORS.block, true],
          [7.75, 8.35, COLORS.claude],
          [8.45, 9.05, COLORS.pass, true],
        ]);
        send(arcs[1], t, [
          [4.25, 5.1, COLORS.codex],
          [6.4, 7.15, COLORS.pass, true],
        ]);
        send(arcs[2], t, [
          [4.2, 5.05, COLORS.gemini],
          [6.1, 6.85, COLORS.pass, true],
        ]);
        send(arcs[3], t, [
          [4.3, 5.15, COLORS.grok],
          [7.1, 7.85, COLORS.pass, true],
        ]);
        for (const spoke of spokes) send(spoke, t, [[9.45, 10.05, COLORS.pass]]);
        const landed = arrival(9.95, 3) + 0.25;
        for (const [i, { uniforms }] of plates.entries()) {
          uniforms.uPass.value = Math.max(
            flash(t, arrival(9.95, i), 1.4),
            0.35 * ease(span(t, arrival(9.95, i), arrival(9.95, i) + 0.2)),
          );
        }
        movePatch(fallHeight(t, 9.95), COLORS.pass, within(t, 9.95, landed, 0.15));
        send(shaft, t, [[landed, landed + 0.75, COLORS.pass]]);
        return {
          core: flash(t, 0.95) + flash(t, landed + 0.65, 0.9),
          proven: t > landed + 0.6,
          memory: 0.2,
        };
      },
    },
    learn: {
      length: 9.6,
      still: 5.1,
      phases: [0, 1.3, 2.7, 4.2],
      play(t) {
        const finder = round % nodes.length;
        for (const [i, { tint }] of nodes.entries()) {
          const found = i === finder ? within(t, 0.3, 1.9) : 0;
          const synced = flash(t, 5.15, 1.6);
          send(lowers[i], t, [
            ...(i === finder ? [[1.35, 2.5, tint]] : []),
            [4.25, 5.3, COLORS.memory, true],
          ]);
          paintNode(i, {
            work: 0.55 + 0.45 * ease(span(t, 5.3, 7.5)),
            lit: Math.max(found, synced),
          });
          tag(ENGINES[i], found > 0.5 ? "found" : t > 5.2 ? "synced" : "work");
        }
        send(shaft, t, [[4.25, 5.55, COLORS.memory]]);
        return {
          core: flash(t, 5.45, 0.9),
          memory: 0.25 + flash(t, 2.45, 0.7) + flash(t, 3.3, 1.2),
          shard: span(t, 2.75, 3.9),
        };
      },
    },
    prove: {
      length: 12.4,
      still: 7.75,
      phases: [0, 1.9, 3.6, 5.2],
      play(t) {
        // 止める層を周回ごとに変え、層ごとに見つける不具合が違うことを示す。
        const stop = still ? 2 : [2, 0, 3, 1][round % 4];
        const hit = 1.95;
        const start = hit - arrival(0, stop);
        const again = 5.2;
        const landed = arrival(again, 3) + 0.3;
        for (const [i, { uniforms, name }] of plates.entries()) {
          const first = i < stop ? flash(t, arrival(start, i), 0.6) : 0;
          const settled = ease(span(t, arrival(again, i), arrival(again, i) + 0.25));
          const blocked = i === stop ? within(t, hit - 0.05, 3.5, 0.12) : 0;
          uniforms.uPass.value = Math.max(
            first,
            settled * (0.72 + 0.28 * flash(t, arrival(again, i), 0.7)),
          );
          uniforms.uBlock.value = blocked;
          tag(name, blocked > 0.5 ? "block" : settled > 0.5 ? "pass" : "idle");
        }
        let height = fallHeight(t, start);
        let color = COLORS.light;
        let power = within(t, Math.max(0.05, start), landed, 0.18);
        if (t > hit && t < again) {
          const above = plates[stop].at.y + 0.15;
          color = t < 4.4 ? COLORS.block : COLORS.light;
          height = above + (0 - above) * ease(span(t, 2.7, 3.6));
          height += Math.sin((t - hit) * 34) * 0.05 * flash(t, hit, 0.18);
        } else if (t >= again) {
          height = fallHeight(t, again);
          color = t > arrival(again, 3) ? COLORS.pass : COLORS.light;
        }
        power *= 1 + flash(t, hit, 0.4) * 1.4 * (t < again ? 1 : 0);
        movePatch(height, color, power);
        for (const [i, { tint }] of nodes.entries()) {
          const fixing = i === round % 4 ? within(t, 3.6, 4.6) : 0;
          paintNode(i, {
            work: i === round % 4 ? 0.6 + 0.4 * ease(span(t, 3.7, 4.6)) : 1,
            lit: fixing,
          });
          send(
            spokes[i],
            t,
            i === round % 4
              ? [
                  [0, 0.5, tint],
                  [3.15, 3.8, COLORS.block, true],
                  [4.4, 5.05, tint],
                ]
              : [],
          );
          tag(ENGINES[i], fixing > 0.5 ? "fix" : "idle");
        }
        send(shaft, t, [[landed, landed + 0.9, COLORS.pass]]);
        return { core: flash(t, landed + 0.8, 1.2), proven: t > landed + 0.75, memory: 0.15 };
      },
    },
  };

  const lamps = {
    mark: [...mark.group.children, request, ...uppers],
    node: [...arcs, ...nodes.flatMap(({ group }) => group.children)],
    plate: plates.map(({ mesh }) => mesh),
    memory: [crystals.mesh, crystals.halo, ...lowers],
  };

  /** モードごとの明るさと板の間隔へ近づける。 */
  function setDims(dt) {
    let rest = 0;
    for (const key of Object.keys(dims)) {
      const target = DIMS[mode][key];
      dims[key] += (target - dims[key]) * (still ? 1 : 1 - Math.exp(-dt * 4));
      rest = Math.max(rest, Math.abs(target - dims[key]));
    }
    for (const [key, meshes] of Object.entries(lamps)) {
      for (const { material } of meshes) material.uniforms.uDim.value = dims[key];
    }
    for (const { material } of spokes)
      material.uniforms.uDim.value = Math.max(dims.node, dims.plate);
    for (const { material } of lowers) material.uniforms.uBase.value = 0.14 + 0.3 * dims.memory;
    shell.upper.material.uniforms.uPower.value = 0.085 * dims.mark;
    shell.lower.material.uniforms.uPower.value = 0.06 * Math.max(dims.memory, dims.plate * 0.7);
    for (const { at, y, open, mesh } of plates) {
      at.y = y + (open.y - y) * dims.spread;
      mesh.position.y = at.y;
      mesh.scale.x = 1 + (open.scale - 1) * dims.spread;
      mesh.scale.z = mesh.scale.x;
    }
    // 広げた板の一番下に、結晶の先端が刺さらない位置まで下げる。
    crystals.group.position.y = BASE.y - 0.5 * dims.spread;
    crystals.group.scale.setScalar(1 + 0.5 * dims.grow);
    return rest;
  }

  function update(dt, playing) {
    const story = stories[mode];
    if (playing) {
      clock += dt;
      if (clock >= story.length) {
        clock -= story.length;
        round += 1;
        onEnd?.();
      }
    }
    const t = still ? story.still : clock;
    const rest = setDims(dt);
    // 停止中は clock も止まるため、視点の揺れも同時に止まる。
    goal.yaw = VIEWS[mode].yaw + Math.sin(clock * 0.45) * 0.1;
    for (const mesh of [request, shaft, ...uppers, ...lowers, ...spokes, ...arcs])
      mesh.material.uniforms.uPulse.value = 0;
    for (const { uniforms } of plates) {
      uniforms.uPass.value = 0;
      uniforms.uBlock.value = 0;
      uniforms.uLit.value = 0.22 * dims.spread;
    }
    patch.visible = false;
    const { core, proven = false, memory, shard } = story.play(t);

    // 学習で伸びた結晶は次の周回にも残し、最後まで伸びたら初めの数へ戻す。
    const spare = crystals.total - crystals.initial;
    const grown = mode === "learn" ? round % spare : 0;
    for (let i = 0; i < spare; i += 1) {
      crystals.grow(crystals.initial + i, i < grown ? 1 : i === grown && shard ? ease(shard) : 0);
    }
    crystals.mesh.material.uniforms.uGlow.value = memory;
    crystals.halo.material.uniforms.uPower.value = 0.34 + memory * 0.75;

    const tone = proven ? COLORS.pass : COLORS.light;
    mark.parts[2].material.uniforms.uTint.value = tone;
    mark.parts[2].material.uniforms.uGlow.value = 0.5 + core * 0.8;
    mark.halo.material.uniforms.uColor.value = tone;
    mark.halo.material.uniforms.uPower.value = 0.42 + core * 0.7;
    // ロゴと画面は、回しても読める向きを保つ。
    mark.group.rotation.y = stage.yaw * 0.78;
    for (const { group } of nodes) group.rotation.y = stage.yaw * 0.94;
    sideLabels();
    gem.rotation.y += dt * 1.6;

    tag("coordinator", proven ? "pass" : "idle");
    const reached = story.phases.findLastIndex((from) => t >= from);
    if (reached !== phase) {
      phase = reached;
      onPhase?.(mode, phase);
    }
    if (playing) onProgress?.(clock / story.length);
    if (relabel) {
      relabel = false;
      stage.measureLabels();
    }
    return rest > 0.004;
  }

  function setMode(next) {
    mode = next;
    clock = 0;
    round = 0;
    phase = -1;
    Object.assign(goal, VIEWS[next]);
    stage.resetDrag();
    stage.request();
  }
  setMode(mode);

  return { setMode, setPlaying: stage.setPlaying };
}
