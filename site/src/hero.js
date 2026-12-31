// ヒーローの立体図。1 本の依頼が Coordinator で 4 色に分かれ、4 層の検証を通って戻る流れを、
// 上の核（Coordinator）、水平の軌道（4 つの Worktree）、床の結晶（Shared Context）で組み立てる。
import {
  ExtrudeGeometry,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  Quaternion,
  Shape,
  Vector3,
} from "three";
import { createBlades, HEIGHT } from "./blade.js";
import { createBand, createDeck, createFloor, createReticle } from "./dial.js";
import { COLORS, crystal, faceted, glow, plate, ray, sheet, time } from "./gl.js";
import { createPlateArt } from "./plate-art.js";
import { createPrism, HEART } from "./prism.js";
import { clamp, createStage, trail } from "./stage.js";
import { createStream } from "./stream.js";

const RADIUS = 3;
const PRISM = 2.06;
const CORE = new Vector3(0, PRISM + HEART, 0);
const BASE = new Vector3(0, -2.95, 0);
const ORIGIN = new Vector3();
const GATE = new Vector3(0, -0.2, 0);
const STAND = 0.6;
const PERCH = STAND + HEIGHT / 2;
const ARCH = [0.62, 0.3];
const ENGINES = ["claude", "codex", "gemini", "grok"];
// open は検証モードで板の間隔を広げたときの高さと倍率。
const LAYERS = [
  { name: "depgraph", y: -0.74, half: 1.22, open: { y: -0.5, scale: 1.02 } },
  { name: "tla", y: -1.14, half: 1.05, open: { y: -1.14, scale: 1.0 } },
  { name: "lean", y: -1.54, half: 0.88, open: { y: -1.78, scale: 0.98 } },
  { name: "bombadil", y: -1.94, half: 0.71, open: { y: -2.42, scale: 0.98 } },
];

/** 検証モードで、軌道と核を持ち上げて板を見せる高さ。 */
const LIFT = 1.45;
/** これより枠が狭いと、図に対してラベルが大きくなる。 */
const NARROW = 560;

const VIEWS = {
  team: { yaw: 0.6, pitch: 0.28, x: 0, y: 0.1, width: 7.9, height: 6.6 },
  learn: { yaw: -0.785, pitch: 0.17, x: 0, y: -1.1, width: 7.1, height: 5.3 },
  prove: { yaw: 0.785, pitch: 0.42, x: 0, y: -0.98, width: 6, height: 5 },
};
const DIMS = {
  team: { mark: 1, node: 1, plate: 0.8, memory: 0.85, spread: 0, grow: 0 },
  learn: { mark: 0.7, node: 0.9, plate: 0.1, memory: 1, spread: 0, grow: 1 },
  prove: { mark: 0.3, node: 0.5, plate: 1, memory: 0.5, spread: 1, grow: 0 },
};

const span = (t, from, to) => clamp((t - from) / (to - from));
const ease = (x) => x * x * (3 - 2 * x);
const within = (t, from, to, soft = 0.25) =>
  ease(span(t, from, from + soft)) * (1 - ease(span(t, to, to + soft)));
const flash = (t, at, length = 0.5) => (t < at ? 0 : Math.exp(-(t - at) / length));
/** at から length 秒のあいだだけ 0 から 1 へ進む。 */
const once = (t, at, length) => (t < at + length ? span(t, at, at + length) : 0);

/** 光の粒を流す。update() 先頭で全 ray の uPulse を 0 に戻した後に呼ぶ。 */
function pulse(mesh, t, from, to, color, back = false) {
  if (t <= from || t >= to) return;
  const { uPulse, uHead, uTail, uPulseColor, uBack } = mesh.material.uniforms;
  uHead.value = span(t, from, to) * (1 + uTail.value * 0.6);
  uPulse.value = 1;
  uPulseColor.value = color;
  uBack.value = back ? 1 : 0;
}

/** 移動・回転・拡大縮小が起きない静止オブジェクトの毎フレーム行列再計算を止める。 */
function freeze(object) {
  object.updateMatrix();
  object.matrixAutoUpdate = false;
  return object;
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
      depth: 0.06,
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
  mesh.matrixAutoUpdate = false;
  const mirror = new InstancedMesh(mesh.geometry, crystal(COLORS.memory, true), shards.length);
  mirror.frustumCulled = false;
  mirror.instanceMatrix = mesh.instanceMatrix;
  mirror.scale.y = -1;
  freeze(mirror);
  const matrix = new Matrix4();
  const turn = new Quaternion();
  const up = new Vector3(0, 1, 0);
  const lean = new Vector3();
  const size = new Vector3();
  const amounts = new Float64Array(shards.length).fill(-1);
  const grow = (index, amount) => {
    if (amounts[index] === amount) return;
    amounts[index] = amount;
    const [around, tilt, length, girth] = shards[index];
    lean.set(Math.cos(around) * Math.sin(tilt), Math.cos(tilt), Math.sin(around) * Math.sin(tilt));
    turn.setFromUnitVectors(up, lean);
    const s = Math.max(amount, 0.0001);
    size.set(girth * Math.min(1, s * 1.6), length * s, girth * Math.min(1, s * 1.6));
    mesh.setMatrixAt(index, matrix.compose(ORIGIN, turn, size));
    mesh.instanceMatrix.needsUpdate = true;
  };
  for (const i of shards.keys()) grow(i, 1);
  const group = new Group();
  group.position.copy(BASE);
  const halo = glow(COLORS.memory, 3.4);
  halo.position.y = 0.35;
  halo.renderOrder = -1;
  freeze(halo);
  // 根元を受ける台座。
  const seat = createBand({
    inner: 0.3,
    outer: 0.52,
    height: 0.2,
    cut: 0.05,
    tints: { value: ENGINES.map(() => COLORS.memory) },
    count: 60,
    segments: 12,
    spin: 0.5,
  });
  seat.position.y = 0.1;
  freeze(seat);
  group.add(halo, seat, mirror, mesh);
  return { group, mesh, mirror, halo, seat, grow, initial: 9, total: shards.length };
}

/** 核から 4 つの Worktree へ広がる光の面。外側ほど各エンジンの色になる。 */
function createShell(nodes) {
  const positions = [];
  const colors = [];
  for (const [i, node] of nodes.entries()) {
    const next = nodes[(i + 1) % nodes.length];
    for (const [at, color, power] of [
      [CORE, COLORS.light, 0.34],
      [node.perch, node.tint, 1],
      [next.perch, next.tint, 1],
    ]) {
      positions.push(...at);
      colors.push(color.x * power, color.y * power, color.z * power);
    }
  }
  return sheet(positions, colors);
}

/** 軌道の輪に載せた 4 つの Worktree。perch は光を受け渡す上端の位置。 */
function createNodes() {
  return createBlades(ENGINES).map((blade, i) => {
    const angle = (i * Math.PI) / 2;
    const at = blade.group.position.set(Math.cos(angle) * RADIUS, STAND, Math.sin(angle) * RADIUS);
    return { ...blade, angle, at, perch: new Vector3(at.x, PERCH, at.z) };
  });
}

export function createHero(host, { still = false, onPhase, onProgress, onEnd, onFail } = {}) {
  let mode = "team";
  let clock = 0;
  let round = 0;
  let phase = -1;
  const dims = { ...DIMS.team };

  const stage = createStage(host, {
    still,
    update,
    onFail: rewind,
    lowest: 0.06,
    bloom: true,
    tracker: host.closest(".hero"),
  });
  if (!stage) return null;
  const { scene, goal } = stage;

  // 各 Worktree の状態の色。輪と床にも同じ色が映る。
  const tints = { value: ENGINES.map((name) => COLORS[name].clone()) };
  const floor = createFloor(RADIUS, tints);
  floor.position.y = BASE.y;
  floor.renderOrder = -4;
  freeze(floor);
  const deck = createDeck(RADIUS);
  deck.renderOrder = -2;
  freeze(deck);
  const reticle = createReticle(3.1);
  reticle.position.copy(CORE);
  reticle.renderOrder = -3;
  freeze(reticle);
  const orbit = freeze(
    createBand({
      inner: RADIUS - 0.17,
      outer: RADIUS + 0.17,
      height: 0.14,
      cut: 0.035,
      tints,
      count: 240,
      segments: 48,
      spin: 0.6,
    }),
  );
  const gimbals = [
    {
      inner: 1.5,
      outer: 1.62,
      height: 0.1,
      cut: 0.025,
      tints,
      count: 120,
      segments: 12,
      spin: -0.9,
    },
    { inner: 1.84, outer: 1.9, height: 0.07, cut: 0.018, tints, count: 90, segments: 6, spin: 0.7 },
  ].map(createBand);
  for (const gimbal of gimbals) gimbal.position.copy(CORE);

  const prism = createPrism();
  prism.group.position.y = PRISM;
  const nodes = createNodes();
  const plates = createPlates();
  const crystals = createCrystals();
  const shell = freeze(createShell(nodes));
  const stream = freeze(
    createStream(
      {
        core: CORE.y,
        radius: RADIUS,
        perch: PERCH,
        arch: ARCH,
        gate: GATE.y,
        floor: BASE.y + 0.5,
      },
      tints,
    ),
  );
  const request = freeze(
    ray({
      from: new Vector3(0, 8.6, 0),
      to: CORE,
      color: COLORS.light,
      base: 0.3,
      fade: [0.55, 0.01],
    }),
  );
  const uppers = nodes.map(({ perch, tint }) =>
    freeze(ray({ from: CORE, to: perch, color: tint, base: 0.5, width: 0.08, spread: 2.4 })),
  );
  const feet = nodes.map(({ at }) => new Vector3(at.x, 0, at.z));
  const lowers = feet.map((from) =>
    freeze(ray({ from, to: BASE, color: COLORS.memory, base: 0.24 })),
  );
  const spokes = nodes.map(({ at, tint }) =>
    freeze(
      ray({
        from: new Vector3(at.x, 0.1, at.z),
        to: GATE,
        color: tint,
        base: 0.1,
        fade: [0.1, 0.1],
      }),
    ),
  );
  const arcs = nodes.map(({ angle, tint }) =>
    freeze(
      ray({
        arc: [angle, angle + Math.PI / 2, RADIUS, PERCH],
        arch: ARCH,
        color: tint,
        base: 0.42,
        width: 0.17,
        fade: [0.1, 0.1],
      }),
    ),
  );
  const peak = CORE.clone();
  const shaft = freeze(
    ray({ from: BASE, to: peak, color: COLORS.memory, base: 0.12, fade: [0.04, 0.04] }),
  );
  const rays = [request, shaft, ...uppers, ...lowers, ...spokes, ...arcs];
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
  const spark = freeze(glow(COLORS.light, 1.3));
  patch.add(gem, spark);

  // 核から軌道までは 1 つの塊として上下に動かす。
  const crown = new Group();
  crown.add(
    reticle,
    deck,
    orbit,
    ...gimbals,
    shell,
    request,
    ...spokes,
    ...arcs,
    ...uppers,
    ...nodes.map(({ group }) => group),
    prism.group,
  );
  scene.add(
    floor,
    shaft,
    ...lowers,
    crystals.group,
    ...plates.map(({ mesh }) => mesh),
    crown,
    patch,
    stream,
  );

  const labels = {};
  for (const { name, at } of nodes) labels[name] = stage.pin(name, "below", at.clone());
  for (const { name, at } of plates) labels[name] = stage.pin(name, "right", at);
  labels.memory = stage.pin("memory", "left", new Vector3(0, BASE.y + 0.35, 0), -0.95);
  labels.coordinator = stage.pin("coordinator", "right", new Vector3(0, PRISM + 0.5, 0), 1.1);
  labels.request = stage.pin("request", "left", new Vector3(0, PRISM + 1.2, 0), -0.14);

  let relabel = false;
  function tag(name, state) {
    const label = labels[name];
    const { dataset } = label.element;
    if (dataset.state === state) return;
    label.drawn ??= dataset.state;
    dataset.state = state;
    relabel = true;
  }

  /** 静止画に戻ったとき、ラベルを静止画に描いてある状態に戻す。復帰したら、いまの段階を伝え直す。 */
  function rewind() {
    for (const [name, { drawn }] of Object.entries(labels)) if (drawn) tag(name, drawn);
    phase = -1;
    onFail?.();
  }

  /** モードごとに見せるラベルと、その向きを決める。 */
  function arrangeLabels() {
    const proving = mode === "prove";
    const narrow = stage.box.width < NARROW;
    labels.memory.shown = !proving;
    labels.coordinator.shown = mode === "team";
    labels.request.shown = mode === "team";
    for (const { name, angle, at } of nodes) {
      const label = labels[name];
      label.shown = !proving || label.element.dataset.state === "fix";
      // 奥の Worktree は名前を上に、手前は下に置く。検証モードでは下に層の名前が並ぶため、すべて上に置く。
      const depth = Math.sin(angle + stage.yaw);
      if (proving) label.side = "above";
      else if (Math.abs(depth) > 0.12) label.side = depth > 0 ? "below" : "above";
      const below = label.side === "below";
      const gap = below ? -0.16 : narrow ? 0.55 : 0.14;
      label.at.y = crown.position.y + at.y + (below ? -HEIGHT : HEIGHT) / 2 + gap;
      // 上に置く名前は外側へ寄せ、核に重ねない。
      label.reach = below ? 0 : Math.cos(angle + stage.yaw) * 0.42;
    }
    for (const [i, { name, half, open }] of plates.entries()) {
      const label = labels[name];
      // 狭い画面では左右へ交互に振り分け、上下の間隔を空ける。
      const left = narrow && i % 2 === 1;
      label.shown = proving;
      label.side = left ? "left" : "right";
      label.reach = (half * open.scale + 0.2) * (left ? -1 : 1);
    }
  }

  function paintNode(index, work = 0, pass = 0, block = 0, lit = 0) {
    const { uniforms, halo, tint } = nodes[index];
    uniforms.uWork.value = work;
    uniforms.uPass.value = pass;
    uniforms.uBlock.value = block;
    uniforms.uLit.value = lit;
    const tone = block > 0.5 ? COLORS.block : pass > 0.5 ? COLORS.pass : tint;
    halo.material.uniforms.uColor.value = tone;
    halo.material.uniforms.uPower.value = 0.2 + lit * 0.34 + block * 0.3 + pass * 0.1;
    tints.value[index].copy(tone).multiplyScalar(0.7 + lit * 0.45 + block * 0.5 + pass * 0.15);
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
  const gate = () => GATE.y + crown.position.y;
  const fallHeight = (t, start) => {
    const steps = (t - start - 0.6) / FALL;
    const last = plates.length - 1;
    if (steps <= 0) return gate() + (plates[0].at.y - gate()) * ease(span(t, start, start + 0.6));
    const i = Math.min(Math.floor(steps), last);
    const below = i < last ? plates[i + 1].at.y : plates[last].at.y * 2 - plates[last - 1].at.y;
    return plates[i].at.y + (below - plates[i].at.y) * Math.min(steps - i, 1);
  };

  /** パッチが触れた板に、波紋と走査の光を走らせる。 */
  function touch(uniforms, t, at) {
    uniforms.uWave.value = once(t, at, 1);
    uniforms.uScan.value = once(t, at, 0.6);
  }

  const PASS_AT = [8.95, 7.05, 6.75, 7.75];
  const PROVE_STOPS = [2, 0, 3, 1];
  const beat = { core: 0, proven: false, memory: 0, shard: 0, wave: 0, waveColor: COLORS.pass };

  const stories = {
    team: {
      length: 13,
      still: 6.6,
      phases: [0, 1.05, 4.1, 5.9, 9.4],
      play(t) {
        pulse(request, t, 0.05, 1, COLORS.light);
        for (let i = 0; i < nodes.length; i += 1) {
          const { tint } = nodes[i];
          pulse(uppers[i], t, 1 + i * 0.08, 2 + i * 0.08, tint);
          const firstDraft = ease(span(t, 1.8 + i * 0.12, 3.9 + i * 0.1));
          const pass = ease(span(t, PASS_AT[i], PASS_AT[i] + 0.3));
          const block = i === 0 ? within(t, 6.45, 7.35) : 0;
          const redo = i === 0 && t > 7.2 ? 0.45 + 0.55 * ease(span(t, 7.2, 7.9)) : 1;
          const auditing = within(t, 4.9, 6 + (i === 1 ? 0.2 : 0), 0.2);
          paintNode(i, firstDraft * redo, pass, block, Math.max(auditing, flash(t, 2 + i * 0.08)));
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
        pulse(arcs[0], t, 4.15, 5, COLORS.claude);
        pulse(arcs[0], t, 5.85, 6.7, COLORS.block, true);
        pulse(arcs[0], t, 7.75, 8.35, COLORS.claude);
        pulse(arcs[0], t, 8.45, 9.05, COLORS.pass, true);
        pulse(arcs[1], t, 4.25, 5.1, COLORS.codex);
        pulse(arcs[1], t, 6.4, 7.15, COLORS.pass, true);
        pulse(arcs[2], t, 4.2, 5.05, COLORS.gemini);
        pulse(arcs[2], t, 6.1, 6.85, COLORS.pass, true);
        pulse(arcs[3], t, 4.3, 5.15, COLORS.grok);
        pulse(arcs[3], t, 7.1, 7.85, COLORS.pass, true);
        for (const spoke of spokes) pulse(spoke, t, 9.45, 10.05, COLORS.pass);
        const landed = arrival(9.95, 3) + 0.25;
        for (let i = 0; i < plates.length; i += 1) {
          const { uniforms } = plates[i];
          const at = arrival(9.95, i);
          uniforms.uPass.value = Math.max(flash(t, at, 1.4), 0.35 * ease(span(t, at, at + 0.2)));
          touch(uniforms, t, at);
        }
        movePatch(fallHeight(t, 9.95), COLORS.pass, within(t, 9.95, landed, 0.15));
        pulse(shaft, t, landed, landed + 0.75, COLORS.pass);
        beat.core = flash(t, 0.95) + flash(t, landed + 0.65, 0.9);
        beat.proven = t > landed + 0.6;
        beat.memory = 0.2;
        beat.shard = 0;
        beat.wave = once(t, landed, 1.8);
        beat.waveColor = COLORS.pass;
        return beat;
      },
    },
    learn: {
      length: 9.6,
      still: 5.1,
      phases: [0, 1.3, 2.7, 4.2],
      play(t) {
        // 手前に見える Worktree から順に発見する。
        const finder = (round + 1) % nodes.length;
        const synced = flash(t, 5.15, 1.6);
        const work = 0.55 + 0.45 * ease(span(t, 5.3, 7.5));
        for (let i = 0; i < nodes.length; i += 1) {
          const found = i === finder ? within(t, 0.3, 1.9) : 0;
          if (i === finder) pulse(lowers[i], t, 1.35, 2.5, nodes[i].tint);
          pulse(lowers[i], t, 4.25, 5.3, COLORS.memory, true);
          paintNode(i, work, 0, 0, Math.max(found, synced));
          tag(ENGINES[i], found > 0.5 ? "found" : t > 5.2 ? "synced" : "work");
        }
        pulse(shaft, t, 4.25, 5.55, COLORS.memory);
        beat.core = flash(t, 5.45, 0.9);
        beat.proven = false;
        beat.memory = 0.25 + flash(t, 2.45, 0.7) + flash(t, 3.3, 1.2);
        beat.shard = span(t, 2.75, 3.9);
        beat.wave = once(t, 4.2, 2);
        beat.waveColor = COLORS.memory;
        return beat;
      },
    },
    prove: {
      length: 12.4,
      still: 7.75,
      phases: [0, 1.9, 3.6, 5.2],
      play(t) {
        // 止める層を周回ごとに変え、層ごとに見つける不具合が違うことを示す。
        const stop = still ? 2 : PROVE_STOPS[round % 4];
        const hit = 1.95;
        const start = hit - arrival(0, stop);
        const again = 5.2;
        const landed = arrival(again, 3) + 0.3;
        for (let i = 0; i < plates.length; i += 1) {
          const { uniforms, name } = plates[i];
          const at = arrival(again, i);
          const first = i < stop ? flash(t, arrival(start, i), 0.6) : 0;
          const settled = ease(span(t, at, at + 0.25));
          const blocked = i === stop ? within(t, hit - 0.05, 3.5, 0.12) : 0;
          uniforms.uPass.value = Math.max(first, settled * (0.72 + 0.28 * flash(t, at, 0.7)));
          uniforms.uBlock.value = blocked;
          if (t >= again) touch(uniforms, t, at);
          else if (i <= stop) touch(uniforms, t, arrival(start, i));
          tag(name, blocked > 0.5 ? "block" : settled > 0.5 ? "pass" : "idle");
        }
        let height = fallHeight(t, start);
        let color = COLORS.light;
        let power = within(t, Math.max(0.05, start), landed, 0.18);
        if (t > hit && t < again) {
          const above = plates[stop].at.y + 0.15;
          color = t < 4.4 ? COLORS.block : COLORS.light;
          height = above + (gate() - above) * ease(span(t, 2.7, 3.6));
          height += Math.sin((t - hit) * 34) * 0.05 * flash(t, hit, 0.18);
        } else if (t >= again) {
          height = fallHeight(t, again);
          color = t > arrival(again, 3) ? COLORS.pass : COLORS.light;
        }
        power *= 1 + flash(t, hit, 0.4) * 1.4 * (t < again ? 1 : 0);
        movePatch(height, color, power);
        const active = round % 4;
        for (let i = 0; i < nodes.length; i += 1) {
          const isFixer = i === active;
          const fixing = isFixer ? within(t, 3.6, 4.6) : 0;
          paintNode(i, isFixer ? 0.6 + 0.4 * ease(span(t, 3.7, 4.6)) : 1, 0, 0, fixing);
          if (isFixer) {
            const { tint } = nodes[i];
            pulse(spokes[i], t, 0, 0.5, tint);
            pulse(spokes[i], t, 3.15, 3.8, COLORS.block, true);
            pulse(spokes[i], t, 4.4, 5.05, tint);
          }
          tag(ENGINES[i], fixing > 0.5 ? "fix" : "idle");
        }
        pulse(shaft, t, landed, landed + 0.9, COLORS.pass);
        beat.core = flash(t, landed + 0.8, 1.2);
        beat.proven = t > landed + 0.75;
        beat.memory = 0.15;
        beat.shard = 0;
        beat.wave = once(t, landed, 1.8);
        beat.waveColor = COLORS.pass;
        return beat;
      },
    },
  };

  const lamps = {
    mark: [...prism.group.children, ...gimbals, reticle, request, ...uppers],
    node: [...arcs, orbit, deck, ...nodes.flatMap(({ group }) => group.children)],
    plate: plates.map(({ mesh }) => mesh),
    memory: [crystals.mesh, crystals.mirror, crystals.halo, crystals.seat, ...lowers],
  };
  const dimKeys = Object.keys(dims);
  const lampEntries = Object.entries(lamps);
  let dimsSettled = false;

  /** モードごとの明るさと板の間隔へ近づける。 */
  function setDims(dt) {
    if (dimsSettled) return 0;
    let rest = 0;
    const targetDims = DIMS[mode];
    const blend = still ? 1 : 1 - Math.exp(-dt * 4);
    for (const key of dimKeys) {
      const target = targetDims[key];
      dims[key] += (target - dims[key]) * blend;
      const diff = Math.abs(target - dims[key]);
      if (diff < 1e-5) dims[key] = target;
      else rest = Math.max(rest, diff);
    }
    if (rest === 0) dimsSettled = true;
    for (const [key, meshes] of lampEntries) {
      const value = dims[key];
      for (const { material } of meshes) material.uniforms.uDim.value = value;
    }
    const spokeDim = Math.max(dims.node, dims.plate);
    for (const { material } of spokes) material.uniforms.uDim.value = spokeDim;
    const lowerBase = 0.14 + 0.3 * dims.memory;
    for (const { material } of lowers) material.uniforms.uBase.value = lowerBase;
    shell.material.uniforms.uPower.value = 0.06 * dims.mark * dims.node;
    for (const { at, y, open, mesh } of plates) {
      at.y = y + (open.y - y) * dims.spread;
      mesh.position.y = at.y;
      mesh.scale.x = 1 + (open.scale - 1) * dims.spread;
      mesh.scale.z = mesh.scale.x;
    }
    const lift = LIFT * dims.spread;
    crown.position.y = lift;
    peak.y = CORE.y + lift;
    for (const foot of feet) foot.y = lift;
    stream.material.uniforms.uLift.value = lift;
    // 広げた板の一番下に、結晶の先端が刺さらないようにする。
    crystals.group.scale.setScalar(1.12 + 0.42 * dims.grow - 0.42 * dims.spread);
    return rest;
  }

  function update(dt, playing) {
    const story = stories[mode];
    if (playing) {
      clock += dt;
      time.value += dt;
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
    for (const mesh of rays) mesh.material.uniforms.uPulse.value = 0;
    for (const { uniforms } of plates) {
      uniforms.uPass.value = 0;
      uniforms.uBlock.value = 0;
      uniforms.uWave.value = 0;
      uniforms.uScan.value = 0;
      uniforms.uLit.value = 0.22 * dims.spread;
    }
    patch.visible = false;
    const { core, proven, memory, shard, wave, waveColor } = story.play(t);

    // 学習で伸びた結晶は次の周回にも残し、最後まで伸びたら初めの数へ戻す。
    const spare = crystals.total - crystals.initial;
    const grown = mode === "learn" ? round % spare : 0;
    for (let i = 0; i < spare; i += 1) {
      crystals.grow(crystals.initial + i, i < grown ? 1 : i === grown && shard ? ease(shard) : 0);
    }
    crystals.mesh.material.uniforms.uGlow.value = memory;
    crystals.mirror.material.uniforms.uGlow.value = memory;
    crystals.halo.material.uniforms.uPower.value = 0.3 + memory * 0.6;
    floor.material.uniforms.uMemory.value = memory * dims.memory;
    floor.material.uniforms.uCore.value = core;
    floor.material.uniforms.uWave.value = wave && 0.4 + 8.6 * wave;
    floor.material.uniforms.uWaveColor.value = waveColor;
    deck.material.uniforms.uCore.value = core;
    reticle.material.uniforms.uCore.value = core;

    const tone = proven ? COLORS.pass : COLORS.light;
    prism.heart.material.uniforms.uTint.value = tone;
    prism.heart.material.uniforms.uGlow.value = 0.5 + core * 0.8;
    for (const { material } of prism.legs) {
      material.uniforms.uLight.value = tone;
      material.uniforms.uGlow.value = 0.4 + core * 0.6;
    }
    prism.halo.material.uniforms.uColor.value = tone;
    prism.halo.material.uniforms.uPower.value = 0.32 + core * 0.6;
    // ロゴと画面は、回しても読める向きを保つ。少しだけ斜めに向け、厚みを見せる。
    prism.group.rotation.y = trail(stage.yaw, 0.24) - 0.3;
    for (const { group, angle, float } of nodes) {
      const side = Math.cos(angle + stage.yaw);
      group.rotation.y = trail(stage.yaw, 0.065) - side * 0.3;
      float(side < 0 ? -1 : 1);
    }
    // 低い位置から見る学習モードでは輪を水平に近づけ、核の前で交差させない。
    const tilt = 1 - 0.75 * dims.grow;
    gimbals[0].rotation.set(0.1 * tilt, time.value * 0.09, -0.1 * tilt);
    gimbals[1].rotation.set(-0.22 * tilt, -time.value * 0.07, 0.24 * tilt);
    arrangeLabels();
    gem.rotation.y += dt * 1.6;

    tag("coordinator", proven ? "pass" : "idle");
    let reached = -1;
    for (let i = story.phases.length - 1; i >= 0; i -= 1) {
      if (t >= story.phases[i]) {
        reached = i;
        break;
      }
    }
    if (reached !== phase) {
      phase = reached;
      onPhase?.(mode, phase);
    }
    if (!still) onProgress?.(clock / story.length);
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
    dimsSettled = false;
    Object.assign(goal, VIEWS[next]);
    stage.resetDrag();
    stage.request();
  }
  setMode(mode);

  return { setMode, setPlaying: stage.setPlaying };
}
