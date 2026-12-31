// 4 社の AI が働く Worktree。面取りした金属の筐体に画面を埋め込み、手前に差分の層を浮かせる。
import {
  ExtrudeGeometry,
  FrontSide,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  PlaneGeometry,
  Quaternion,
  Shape,
  Vector2,
  Vector3,
} from "three";
import { COLORS, FADE, glow, material, ROUNDED, STUDIO, SURFACE_VERTEX } from "./gl.js";

const WIDTH = 1.42;
export const HEIGHT = 0.94;
const DEPTH = 0.15;
const CUT = 0.032;
const CORNER = 0.1;
const BEZEL = 0.052;
/** 差分の層の [横, 縦, 前後, 倍率]。横は外側を正とする。 */
const LAYERS = [
  [0.36, 0.3, 0.3, 1],
  [0.52, 0.46, 0.5, 0.82],
];
const SHEET = new Vector2(0.86, 0.5);

const STATE = `
uniform vec3 uTint;
uniform vec3 uPassColor;
uniform vec3 uBlockColor;
uniform float uSeed;
uniform float uWork;
uniform float uPass;
uniform float uBlock;
uniform float uLit;
uniform float uDim;
uniform float uTime;
${ROUNDED}
vec3 stateColor() { return mix(mix(uTint, uPassColor, uPass), uBlockColor, uBlock); }
float hash(float n) { return fract(sin(n * 127.1 + uSeed * 31.7) * 43758.5453); }
float bar(vec2 p, vec2 from, vec2 to, float r, float px) {
  return 1.0 - smoothstep(-px, px, roundedBox(p - (from + to) * 0.5, (to - from) * 0.5, r));
}`;

function chassis(uniforms) {
  return material(
    SURFACE_VERTEX,
    `
varying vec3 vNormal;
varying vec3 vView;
varying vec3 vLocal;
varying vec3 vFacing;
varying float vFade;
uniform vec2 uSize;
${STATE}
${STUDIO}
// 左上を原点とし、右と下を正とした位置の画面の色。
vec3 display(vec2 p, vec2 size, vec3 tone, float px) {
  vec3 color = vec3(0.016, 0.032, 0.062) + tone * (0.030 + 0.075 * uLit) * (1.3 - p.y / size.y);
  color = mix(color, vec3(0.030, 0.056, 0.098), step(p.y, 0.135));
  color += tone * (1.0 - smoothstep(0.0, px, abs(p.y - 0.135))) * 0.35;
  color = mix(color, tone, 1.0 - smoothstep(-px, px, length(p - vec2(0.075, 0.068)) - 0.024));
  color = mix(color, vec3(0.62, 0.72, 0.86), bar(p, vec2(0.135, 0.054), vec2(0.40, 0.082), 0.014, px) * 0.85);
  for (int i = 0; i < 5; i++) {
    float k = float(i);
    float on = step(k + 0.5, uWork * 5.0);
    float cell = bar(p, vec2(size.x - 0.34 + k * 0.056, 0.048), vec2(size.x - 0.302 + k * 0.056, 0.088), 0.004, px);
    color = mix(color, mix(vec3(0.10, 0.15, 0.23), tone, on), cell);
  }
  float rows = 7.0;
  float gap = (size.y - 0.19) / rows;
  float row = floor((p.y - 0.158) / gap);
  if (row < 0.0 || row >= rows) return color;
  float y = (fract((p.y - 0.158) / gap) - 0.5) * gap;
  float shown = clamp(uWork * (rows + 0.6) - row, 0.0, 1.0);
  float added = step(0.42, hash(row + 21.0));
  float broken = max(step(0.62, hash(row + 40.0)), step(2.5, row) * step(row, 3.5));
  vec3 ink = mix(vec3(0.33, 0.43, 0.58), mix(uTint, uPassColor, uPass), added);
  ink = mix(ink, uBlockColor, uBlock * broken);
  // 変更した行は地にも色を敷き、左端に印を付ける。
  float band = max(added, uBlock * broken) * step(0.02, shown);
  color += ink * band * 0.13 * (1.0 - smoothstep(gap * 0.5 - px * 2.0, gap * 0.5, abs(y)));
  color = mix(color, ink, band * step(p.x, 0.018));
  color = mix(color, vec3(0.20, 0.27, 0.39), bar(vec2(p.x, y), vec2(0.045, -0.008), vec2(0.078, 0.008), 0.006, px));
  float x = 0.13 + floor(hash(row) * 3.0) * 0.07;
  float limit = x + shown * (size.x - 0.24 - x);
  for (int i = 0; i < 3; i++) {
    float size_ = 0.10 + hash(row * 3.0 + float(i) + 9.0) * 0.27;
    float end = min(x + size_, limit);
    if (end - x > 0.02) {
      float word = bar(vec2(p.x, y), vec2(x, -0.0145), vec2(end, 0.0145), 0.0145, px);
      color = mix(color, i == 1 ? mix(ink, vec3(0.80, 0.88, 0.97), 0.35) : ink, word);
    }
    x += size_ + 0.036;
  }
  // 書いている行の終わりで点滅するカーソル。
  float writing = step(0.02, shown) * step(shown, 0.98);
  color += tone * writing * bar(vec2(p.x, y), vec2(limit + 0.02, -0.028), vec2(limit + 0.034, 0.028), 0.001, px);
  return color;
}
void main() {
  vec3 v = normalize(vView);
  vec3 n = normalize(vNormal);
  vec3 tone = stateColor();
  float graze = pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 3.0);
  vec3 mirror = studio(reflect(-v, n));
  vec3 color = mirror * vec3(0.44, 0.54, 0.68) * (0.6 + graze) + vec3(0.012, 0.022, 0.038);
  float power = 0.5 + 0.5 * uLit + 0.35 * max(uPass, uBlock);
  // 隣の画素との差は、分岐の中では結果が決まらないため、面で分ける前に求める。
  float px = max(fwidth(vLocal.x), 0.0001);
  if (vFacing.z > 0.9) {
    float inset = -roundedBox(vLocal.xy, uSize * 0.5, ${CORNER.toFixed(3)});
    vec2 size = uSize - ${(BEZEL * 2).toFixed(3)};
    vec2 p = vec2(vLocal.x + size.x * 0.5, size.y * 0.5 - vLocal.y);
    vec3 screen = display(p, size, tone, px);
    // 画面のガラスに、斜めの淡い映り込みを入れる。
    float slant = vLocal.x * 0.55 + vLocal.y;
    float glare = smoothstep(0.0, 0.5, slant) * (1.0 - smoothstep(0.5, 0.62, slant));
    screen += mirror * 0.22 + vec3(0.5, 0.7, 1.0) * glare * 0.022;
    color = mix(color, screen, smoothstep(${BEZEL.toFixed(3)} - px, ${BEZEL.toFixed(3)} + px, inset));
    float seam = 1.0 - smoothstep(0.009, 0.009 + px, abs(inset - ${BEZEL.toFixed(3)}));
    color = mix(color, tone, seam * min(power, 1.0));
  } else if (abs(vFacing.x) > 0.9) {
    // 側面: 放熱の溝と、縦に走る導光。
    float slot = (1.0 - smoothstep(0.22, 0.30, abs(fract(vLocal.y * 17.0) - 0.5))) * step(abs(vLocal.y), uSize.y * 0.34);
    color *= 1.0 - slot * 0.75;
    color += tone * (1.0 - smoothstep(0.006, 0.016, abs(vLocal.z - 0.045))) * step(abs(vLocal.y), uSize.y * 0.38) * power;
  } else if (vFacing.y > 0.9) {
    // 上面: 離れて見ても状態がわかる光の帯。
    color += tone * (1.0 - smoothstep(0.018, 0.034, abs(vLocal.z))) * step(abs(vLocal.x), uSize.x * 0.32) * (power + 0.4);
  } else {
    color = color * 1.5 + tone * 0.10 * power;
  }
  gl_FragColor = vec4(color * uDim * vFade, 1.0);
}`,
    { ...uniforms, uSize: { value: new Vector2(WIDTH, HEIGHT) } },
    { transparent: false, depthWrite: true, side: FrontSide },
  );
}

/** 差分だけを抜き出した、半透明の薄い層。浮遊と左右反転は頂点シェーダーで行い毎フレーム転送を省く。 */
function hologram(uniforms) {
  return material(
    `
uniform float uTime;
uniform float uSeed;
uniform float uOutward;
varying vec2 vUv;
varying float vLayer;
varying float vFade;
${FADE}
void main() {
  vUv = uv;
  vLayer = float(gl_InstanceID);
  vec4 p = instanceMatrix * vec4(position, 1.0);
  p.x += instanceMatrix[3].x * (uOutward - 1.0);
  p.y += sin(uTime * 0.9 + (uSeed - 1.0) * 1.7 + vLayer * 1.1) * 0.012;
  vec4 mv = modelViewMatrix * p;
  vFade = depthFade(mv.z);
  gl_Position = projectionMatrix * mv;
}`,
    `
uniform vec2 uSheet;
varying vec2 vUv;
varying float vLayer;
varying float vFade;
${STATE}
void main() {
  vec2 p = vec2(vUv.x, 1.0 - vUv.y) * uSheet;
  float px = max(fwidth(p.x), 0.0001);
  float d = -roundedBox(p - uSheet * 0.5, uSheet * 0.5, 0.035);
  vec3 tone = stateColor();
  float inside = smoothstep(-px, px, d);
  float edge = 1.0 - smoothstep(0.004, 0.004 + px, abs(d - 0.005));
  vec2 corner = min(p, uSheet - p);
  float bracket = (1.0 - smoothstep(0.009, 0.009 + px, abs(d - 0.009))) * step(max(corner.x, corner.y), 0.12);
  vec3 color = tone * (0.045 + 0.05 * uLit + edge * 0.34 + bracket * 0.8);
  color += tone * 0.03 * step(0.5, fract(p.y * 46.0));
  float rows = 5.0;
  float gap = (uSheet.y - 0.10) / rows;
  float row = floor((p.y - 0.05) / gap);
  if (row >= 0.0 && row < rows) {
    float y = (fract((p.y - 0.05) / gap) - 0.5) * gap;
    float seed = row + vLayer * 11.0;
    float removed = step(0.66, hash(seed + 3.0)) * (1.0 - uPass);
    vec3 ink = mix(uPassColor, uBlockColor, max(removed, uBlock * step(0.4, hash(seed + 5.0))));
    float shown = clamp(uWork * (rows + 1.0) - row, 0.0, 1.0);
    float end = 0.16 + (0.18 + hash(seed) * 0.42) * shown;
    color += ink * 0.10 * step(0.03, p.x) * step(p.x, uSheet.x - 0.03) * step(abs(y), gap * 0.42) * step(0.02, shown);
    float sign_ = bar(vec2(p.x, y), vec2(0.055, -0.005), vec2(0.095, 0.005), 0.001, px);
    sign_ = max(sign_, bar(vec2(p.x, y), vec2(0.070, -0.020), vec2(0.080, 0.020), 0.001, px) * (1.0 - removed));
    color += ink * (sign_ + bar(vec2(p.x, y), vec2(0.14, -0.012), vec2(end, 0.012), 0.012, px) * 0.9) * step(0.02, shown);
  }
  float k = uDim * vFade * (0.72 + 0.28 * uLit) * inside;
  gl_FragColor = vec4(color * k, 0.34 * inside * min(uDim, 1.0));
}`,
    { ...uniforms, uSheet: { value: SHEET } },
  );
}

function housing() {
  const w = WIDTH / 2 - CUT;
  const h = HEIGHT / 2 - CUT;
  const r = CORNER - CUT;
  const shape = new Shape().moveTo(-w + r, -h).lineTo(w - r, -h);
  shape.quadraticCurveTo(w, -h, w, -h + r).lineTo(w, h - r);
  shape.quadraticCurveTo(w, h, w - r, h).lineTo(-w + r, h);
  shape.quadraticCurveTo(-w, h, -w, h - r).lineTo(-w, -h + r);
  shape.quadraticCurveTo(-w, -h, -w + r, -h);
  return new ExtrudeGeometry(shape, {
    depth: DEPTH,
    bevelThickness: CUT,
    bevelSize: CUT,
    bevelSegments: 2,
    curveSegments: 5,
  }).translate(0, 0, -DEPTH / 2);
}

export function createBlades(names) {
  const body = housing();
  const sheet = new PlaneGeometry(SHEET.x, SHEET.y);
  const matrix = new Matrix4();
  const spot = new Vector3();
  const turn = new Quaternion();
  const size = new Vector3();
  return names.map((name, i) => {
    const uniforms = {
      uTint: { value: COLORS[name] },
      uPassColor: { value: COLORS.pass },
      uBlockColor: { value: COLORS.block },
      uSeed: { value: i + 1 },
      uWork: { value: 0 },
      uPass: { value: 0 },
      uBlock: { value: 0 },
      uLit: { value: 0 },
      uDim: { value: 1 },
      uOutward: { value: 1 },
    };
    const group = new Group();
    const case_ = new Mesh(body, chassis(uniforms));
    case_.matrixAutoUpdate = false;
    const layers = new InstancedMesh(sheet, hologram(uniforms), LAYERS.length);
    layers.frustumCulled = false;
    layers.renderOrder = 7;
    layers.matrixAutoUpdate = false;
    for (const [k, [x, y, z, scale]] of LAYERS.entries()) {
      spot.set(x, y, z);
      layers.setMatrixAt(k, matrix.compose(spot, turn, size.setScalar(scale)));
    }
    layers.instanceMatrix.needsUpdate = true;
    const halo = glow(COLORS[name], 3);
    halo.position.z = -0.3;
    halo.updateMatrix();
    halo.matrixAutoUpdate = false;
    group.add(case_, layers, halo);
    return {
      name,
      tint: COLORS[name],
      group,
      halo,
      uniforms,
      /** 画面の外側へ向けて差分の層を並べる。outward は右なら 1、左なら -1。 */
      float(outward) {
        uniforms.uOutward.value = outward;
      },
    };
  });
}
