// 4 層ハーネスの分解図。選んだ板を手前へ引き出し、走査して不具合を赤く示したら止まる。
import { ExtrudeGeometry, Mesh, Shape, Vector3 } from "three";
import { glow, plate, ray } from "./gl.js";
import { createPlateArt } from "./plate-art.js";
import { clamp, createPicker, createStage, follow, spring } from "./stage.js";

const HALF = 1.5;
const RADIUS = 0.2;
const GAP = 0.62;
const SCAN = { from: 0.45, to: 1.9 };
// 選んだ層を引き出しても、4 枚すべてが収まる注視点と範囲。
const VIEWS = [
  { x: 0.67, y: -0.47, width: 5.52, height: 4.63 },
  { x: 0.53, y: -0.38, width: 5.54, height: 4.69 },
  { x: 0.48, y: -0.45, width: 5.44, height: 4.87 },
  { x: 0.43, y: -0.71, width: 5.35, height: 5.43 },
];

function slab() {
  const h = HALF;
  const r = RADIUS;
  const shape = new Shape().moveTo(-h + r, -h).lineTo(h - r, -h);
  shape.quadraticCurveTo(h, -h, h, -h + r).lineTo(h, h - r);
  shape.quadraticCurveTo(h, h, h - r, h).lineTo(-h + r, h);
  shape.quadraticCurveTo(-h, h, -h, h - r).lineTo(-h, -h + r);
  shape.quadraticCurveTo(-h, -h, -h + r, -h);
  return new ExtrudeGeometry(shape, { depth: 0.06, bevelEnabled: false, curveSegments: 8 }).rotateX(
    -Math.PI / 2,
  );
}

export function createHarness(host, { still = false, onPick } = {}) {
  let selected = 0;
  let hovered = -1;
  let clock = 0;

  const stage = createStage(host, { still, update, onPoint });
  if (!stage) return null;
  Object.assign(stage.goal, { yaw: -0.5, pitch: 0.5 });
  // 選んだときに一度だけ動かし、動き終わったら描画を止める。
  stage.setPlaying(false);

  const geometry = slab();
  const layers = createPlateArt().map((art, i) => {
    const mesh = new Mesh(geometry, plate(art, HALF, RADIUS));
    mesh.renderOrder = 4 - i;
    return {
      mesh,
      uniforms: mesh.material.uniforms,
      y: spring(),
      out: spring(),
      lit: spring(),
      pass: spring(),
    };
  });
  const post = ray({
    from: new Vector3(0, 1.9, 0),
    to: new Vector3(0, -2, 0),
    color: layers[0].uniforms.uTint.value,
    base: 0.35,
    fade: [0.2, 0.2],
  });
  post.matrixAutoUpdate = false;
  const halo = glow(layers[0].uniforms.uTint.value, 4.2);
  halo.renderOrder = -1;
  halo.material.uniforms.uPower.value = 0.22;
  stage.scene.add(halo, post, ...layers.map(({ mesh }) => mesh));
  const pick = createPicker(
    stage.camera,
    layers.map(({ mesh }) => mesh),
  );

  function stepSpring(state, goal, stiffness, dt, rest) {
    if (still) {
      state.value = goal;
      return rest;
    }
    return Math.max(rest, follow(state, goal, stiffness, dt));
  }

  function update(dt) {
    clock = still ? SCAN.to + 1 : clock + dt;
    const scan = clamp((clock - SCAN.from) / (SCAN.to - SCAN.from));
    const found = clamp((clock - SCAN.to) / 0.3);
    let rest = clock < SCAN.to + 0.4 ? 1 : 0;
    for (const [i, { mesh, uniforms, y, out, lit, pass }] of layers.entries()) {
      const chosen = i === selected;
      // 選んだ層の上下を開け、引き出す板が隣とぶつからないようにする。
      const rise = i < selected ? 0.34 : i > selected ? -0.3 : 0;
      rest = stepSpring(y, (1.5 - i) * GAP + rise, 7, dt, rest);
      rest = stepSpring(out, chosen ? 1 : 0, 7, dt, rest);
      rest = stepSpring(lit, chosen ? 1 : i === hovered ? 0.5 : 0.06, 9, dt, rest);
      rest = stepSpring(pass, i < selected ? 0.6 : 0, 6, dt, rest);
      mesh.position.set(out.value * 0.1, y.value + out.value * 0.1, out.value * 1.15);
      mesh.rotation.x = out.value * 0.3;
      mesh.renderOrder = chosen ? 9 : 4 - i;
      uniforms.uLit.value = lit.value;
      uniforms.uPass.value = pass.value;
      uniforms.uDim.value = 0.62 + 0.38 * Math.max(lit.value, pass.value);
      uniforms.uBug.value = chosen ? 1 : 0;
      uniforms.uScan.value = chosen ? scan * 1.06 : 0;
      uniforms.uBlock.value = chosen ? found * 0.14 : 0;
    }
    halo.position.set(0.1, layers[selected].y.value, 0.8);
    return rest > 0.003;
  }

  let timer = 0;
  function onPoint(at, clicked) {
    const mesh = at ? pick(at) : undefined;
    const next = layers.findIndex((layer) => layer.mesh === mesh);
    if (clicked && next >= 0) {
      clearTimeout(timer);
      onPick?.(next);
      return;
    }
    if (next === hovered) return;
    hovered = next;
    stage.canvas.style.cursor = next >= 0 ? "pointer" : "";
    stage.request();
    clearTimeout(timer);
    // 板が動いて別の板が指の下に来ても切り替わり続けないよう、少し留まったときだけ選ぶ。
    if (next >= 0 && next !== selected) timer = setTimeout(() => onPick?.(next), 180);
  }

  const select = (index) => {
    selected = index;
    clock = 0;
    Object.assign(stage.goal, VIEWS[index]);
    stage.request();
  };
  select(0);
  return { select };
}
