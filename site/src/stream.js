// 依頼から学習までの道筋を流れる光の粒と、空間に漂うちり。どちらも 1 回の描画で済ませる。
import {
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Mesh,
  PlaneGeometry,
  Vector2,
} from "three";
import { COLORS, FADE, material } from "./gl.js";

const FLOW = 190;
const DUST = 90;

/**
 * 粒は、依頼 → 核 → 各社の Worktree → 別の会社の監査 → 4 層の検証 → 学習の結晶 の順にたどる。
 *
 * @param {object} way 道筋の寸法
 * @param {number} way.core 核の高さ
 * @param {number} way.radius 軌道の半径
 * @param {number} way.perch 光を受ける Worktree の高さ
 * @param {number[]} way.arch 監査の弧を持ち上げる高さと、中心へ寄せる割合
 * @param {number} way.gate 合格した差分が集まる高さ
 * @param {number} way.floor 結晶の高さ
 */
export function createStream({ core, radius, perch, arch, gate, floor }, tints) {
  const geometry = new InstancedBufferGeometry();
  const quad = new PlaneGeometry(2, 2);
  geometry.index = quad.index;
  geometry.setAttribute("position", quad.getAttribute("position"));
  const seeds = new Float32Array((FLOW + DUST) * 4);
  // 毎回同じ並びになる乱数。開くたびに見た目が変わらないようにする。
  let state = 7;
  const random = () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
  for (let i = 0; i < FLOW + DUST; i += 1) {
    seeds.set([i < FLOW ? i / FLOW : random(), i < FLOW ? i % 4 : -1, random(), random()], i * 4);
  }
  geometry.setAttribute("seed", new InstancedBufferAttribute(seeds, 4));
  const mesh = new Mesh(
    geometry,
    material(
      `
attribute vec4 seed;
uniform vec3 uTints[4];
uniform vec3 uLight;
uniform vec3 uPassColor;
uniform vec3 uMemoryColor;
uniform float uCore;
uniform float uRadius;
uniform float uPerch;
uniform vec2 uArch;
uniform float uGate;
uniform float uFloor;
uniform float uLift;
uniform float uTime;
varying vec2 vPoint;
varying vec3 vColor;
${FADE}
const float QUARTER = 1.5707963;
vec3 perch(float a) { return vec3(cos(a) * uRadius, uPerch + uLift, sin(a) * uRadius); }
vec3 route(float t, float lane) {
  float a = lane * QUARTER;
  vec3 core = vec3(0.0, uCore + uLift, 0.0);
  if (t < 0.10) return core + vec3(0.0, 3.6 * (1.0 - t / 0.10), 0.0);
  if (t < 0.32) return mix(core, perch(a), (t - 0.10) / 0.22);
  if (t < 0.62) {
    float s = (t - 0.32) / 0.30;
    float rise = sin(s * 3.14159265);
    float r = uRadius * (1.0 - uArch.y * rise);
    a += s * QUARTER;
    return vec3(cos(a) * r, uPerch + uLift + uArch.x * rise, sin(a) * r);
  }
  vec3 gate = vec3(0.0, uGate + uLift, 0.0);
  if (t < 0.77) {
    float s = (t - 0.62) / 0.15;
    vec3 p = mix(perch(a + QUARTER), gate, s);
    p.y += sin(s * 3.14159265) * 0.18;
    return p;
  }
  return mix(gate, vec3(0.0, uFloor, 0.0), (t - 0.77) / 0.23);
}
vec3 paint(float t, float lane) {
  vec3 own = uTints[int(lane)];
  vec3 next = uTints[int(mod(lane + 1.0, 4.0))];
  vec3 c = mix(uLight, own, smoothstep(0.08, 0.2, t));
  c = mix(c, next, smoothstep(0.42, 0.56, t));
  c = mix(c, uPassColor, smoothstep(0.62, 0.72, t));
  return mix(c, uMemoryColor, smoothstep(0.86, 0.96, t));
}
void main() {
  vPoint = position.xy;
  vec4 mv;
  vec2 along = vec2(1.0, 0.0);
  float size;
  float stretch = 1.0;
  float power;
  if (seed.y < 0.0) {
    // ちり。手前のものほど大きくぼけて見せ、奥行きを出す。
    vec3 p = vec3(seed.x * 2.0 - 1.0, seed.z, seed.w * 2.0 - 1.0) * vec3(8.5, 7.6, 7.0) + vec3(0.0, uFloor + 0.2, 0.0);
    p += vec3(sin(uTime * 0.11 + seed.z * 40.0), sin(uTime * 0.09 + seed.w * 50.0), cos(uTime * 0.1 + seed.x * 60.0)) * 0.35;
    mv = modelViewMatrix * vec4(p, 1.0);
    float close = clamp((uFocus + mv.z) / 7.0, 0.0, 1.0);
    size = 0.012 + 0.016 * seed.w + close * close * 0.055;
    power = (0.20 + 0.55 * seed.x) * (0.6 + 0.4 * sin(uTime * (0.4 + seed.z) + seed.x * 30.0)) / (1.0 + close * close * 5.0);
    vColor = mix(uMemoryColor, uTints[int(seed.z * 3.99)], 0.35);
  } else {
    float t = fract(seed.x + uTime * 0.030);
    vec3 stray = (vec3(seed.z, seed.w, fract(seed.z * 7.3)) - 0.5) * 0.13;
    mv = modelViewMatrix * vec4(route(t, seed.y) + stray, 1.0);
    vec4 ahead = modelViewMatrix * vec4(route(t + 0.004, seed.y) + stray, 1.0);
    vec2 step_ = ahead.xy - mv.xy;
    float reach = length(step_);
    if (reach > 0.00001) along = step_ / reach;
    size = 0.011 + 0.012 * seed.w;
    stretch = 1.0 + min(reach * 95.0, 7.0);
    power = (0.45 + 0.75 * seed.z) * smoothstep(0.0, 0.03, t) * (1.0 - smoothstep(0.95, 1.0, t));
    vColor = paint(t, seed.y);
  }
  mv.xy += along * position.x * size * stretch + vec2(-along.y, along.x) * position.y * size;
  vColor *= power * depthFade(mv.z);
  gl_Position = projectionMatrix * mv;
}`,
      `
uniform float uDim;
varying vec2 vPoint;
varying vec3 vColor;
void main() {
  float g = exp(-dot(vPoint, vPoint) * 3.2) * (1.0 - smoothstep(0.6, 1.0, length(vPoint)));
  gl_FragColor = vec4(vColor * g * uDim, 0.0);
}`,
      {
        uTints: tints,
        uLight: { value: COLORS.light },
        uPassColor: { value: COLORS.pass },
        uMemoryColor: { value: COLORS.memory },
        uCore: { value: core },
        uRadius: { value: radius },
        uPerch: { value: perch },
        uArch: { value: new Vector2(...arch) },
        uGate: { value: gate },
        uFloor: { value: floor },
        uLift: { value: 0 },
      },
    ),
  );
  mesh.frustumCulled = false;
  mesh.renderOrder = 9;
  return mesh;
}
