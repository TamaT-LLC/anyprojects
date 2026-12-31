// 空間の土台になる計器。床の座標、軌道面の目盛り、金属の輪、背後の照準を、画像を使わず式で描く。
import { BufferGeometry, Float32BufferAttribute, Mesh, PlaneGeometry } from "three";
import { COLORS, DIAL, FADE, material, STUDIO } from "./gl.js";

const PLANE_VERTEX = `
varying vec2 vPlane;
varying float vFade;
${FADE}
void main() {
  vPlane = position.xz;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vFade = depthFade(mv.z);
  gl_Position = projectionMatrix * mv;
}`;

const flat = (size) => new PlaneGeometry(size, size).rotateX(-Math.PI / 2);

/**
 * 床。直交する座標線と同心円を引き、上にあるものの光を受ける。
 * tints は 4 つの Worktree の真下に落ちる光の色で、ほかの部品と共有する。
 */
export function createFloor(radius, tints) {
  return new Mesh(
    flat(80),
    material(
      PLANE_VERTEX,
      `
uniform vec3 uTints[4];
uniform vec3 uLight;
uniform vec3 uWaveColor;
uniform float uRadius;
uniform float uCore;
uniform float uMemory;
uniform float uWave;
uniform float uDim;
uniform float uTime;
varying vec2 vPlane;
${DIAL}
float lattice(vec2 p, float w) {
  vec2 px = max(vec2(length(vec2(dFdx(p.x), dFdy(p.x))), length(vec2(dFdx(p.y), dFdy(p.y)))), 0.0001);
  vec2 d = 0.5 - abs(fract(p) - 0.5);
  vec2 wide = max(vec2(w), px * 0.6);
  vec2 line = (1.0 - smoothstep(wide - px * 0.6, wide + px * 0.6, d)) * w / wide;
  line = mix(line, vec2(2.0 * w), smoothstep(0.25, 0.6, px));
  return max(line.x, line.y);
}
float ripple(vec2 p) {
  float t = uTime * 0.35;
  vec2 q = p;
  float sum = 0.0;
  for (int i = 0; i < 4; i++) {
    float k = float(i);
    q += vec2(sin(q.y * 1.7 + t + k), cos(q.x * 1.9 - t * 1.2 + k * 1.7)) * 0.42;
    sum += abs(sin(q.x + q.y * 0.7 + t * 0.6));
  }
  return pow(clamp(1.0 - sum * 0.25, 0.0, 1.0), 3.0) * 4.0;
}
float noise(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main() {
  Polar q = polar(vPlane);
  float far = exp(-q.r * 0.115);
  float close = exp(-q.r * 0.34);
  vec3 line = uLight * (0.05 + 0.22 * close);
  vec3 color = line * lattice(vPlane, 0.010) * 0.55;
  color += line * lattice(vPlane / 4.0, 0.005) * 1.5;
  // 主線の交点に、測量図のような十字を置く。
  vec2 cell = abs(fract(vPlane / 4.0 + 0.5) - 0.5) * 4.0;
  float cross_ = max(step(cell.y, 0.03) * step(cell.x, 0.22), step(cell.x, 0.03) * step(cell.y, 0.22));
  color += uLight * cross_ * 0.34 * far;
  float rings = hoop(q, 1.25, 0.012) + hoop(q, 2.05, 0.008) * 0.7 + hoop(q, 4.4, 0.012) * 0.8;
  rings += hoop(q, 6.6, 0.010) * 0.55 + hoop(q, 9.6, 0.012) * 0.4;
  rings += ticks(q, 72.0, 1.25, 1.36, 0.008) + ticks(q, 180.0, 4.4, 4.52, 0.007) * 0.7;
  rings += ticks(q, 36.0, 4.4, 4.68, 0.010) * 0.7 + ticks(q, 120.0, 6.6, 6.78, 0.010) * 0.45;
  rings += arc(q, 1.62, 0.030, uTime * 0.02, 0.21) + arc(q, 1.62, 0.030, 0.5 + uTime * 0.02, 0.12);
  rings += arc(q, 5.2, 0.045, -uTime * 0.008, 0.10) * 0.7 + arc(q, 5.2, 0.045, 0.4 - uTime * 0.008, 0.17) * 0.7;
  color += uLight * rings * 0.36 * (0.35 + 0.65 * far);
  // 結晶の光が床で揺らぐ。中心の近くだけで計算する。
  if (q.r < 4.2) {
    float pool = exp(-q.r * q.r * 0.55);
    color += uLight * pool * (0.16 + 0.42 * uMemory);
    color += uLight * ripple(vPlane * 2.1) * exp(-q.r * q.r * 0.34) * (0.10 + 0.30 * uMemory);
  }
  for (int i = 0; i < 4; i++) {
    float a = float(i) * TAU / 4.0;
    vec2 d = vPlane - vec2(cos(a), sin(a)) * uRadius;
    color += uTints[i] * exp(-dot(d, d) * 0.9) * 0.26;
  }
  float front = (q.r - uWave) * 3.2;
  color += uWaveColor * exp(-front * front) * (1.0 - smoothstep(1.0, 9.0, uWave)) * step(0.001, uWave) * 0.6;
  color += uLight * (0.020 + 0.05 * uCore) * close;
  color *= far * uDim * (1.0 - smoothstep(12.0, 38.0, q.r));
  color += (noise(gl_FragCoord.xy) - 0.5) / 255.0;
  gl_FragColor = vec4(max(color, 0.0), 0.0);
}`,
      {
        uTints: tints,
        uLight: { value: COLORS.sky },
        uWaveColor: { value: COLORS.pass },
        uRadius: { value: radius },
        uCore: { value: 0 },
        uMemory: { value: 0 },
        uWave: { value: 0 },
      },
    ),
  );
}

/** 4 つの Worktree が載る軌道面の目盛り。 */
export function createDeck(radius) {
  return new Mesh(
    flat(radius * 4),
    material(
      PLANE_VERTEX,
      `
uniform vec3 uLight;
uniform float uUnit;
uniform float uCore;
uniform float uDim;
uniform float uTime;
varying vec2 vPlane;
varying float vFade;
${DIAL}
void main() {
  Polar q = polar(vPlane / uUnit);
  float t = uTime;
  float fine = hoop(q, 0.34, 0.0025) + hoop(q, 0.60, 0.0022) + hoop(q, 0.845, 0.0025);
  fine += hoop(q, 1.17, 0.0030) + hoop(q, 1.42, 0.0022) * 0.7 + hoop(q, 1.78, 0.0024) * 0.5;
  fine += ticks(q, 72.0, 0.60, 0.632, 0.0018) + ticks(q, 24.0, 0.34, 0.375, 0.0022);
  fine += ticks(q, 240.0, 1.17, 1.20, 0.0016) + ticks(q, 48.0, 1.17, 1.235, 0.0024);
  fine += ticks(q, 96.0, 1.745, 1.78, 0.0022) * 0.5;
  float bold = arc(q, 0.735, 0.011, t * 0.030, 0.16) + arc(q, 0.735, 0.011, 0.36 + t * 0.030, 0.07);
  bold += arc(q, 0.735, 0.011, 0.62 + t * 0.030, 0.22);
  bold += arc(q, 1.31, 0.014, -t * 0.018, 0.12) + arc(q, 1.31, 0.014, 0.34 - t * 0.018, 0.21);
  bold += arc(q, 1.31, 0.014, 0.71 - t * 0.018, 0.05);
  bold += (arc(q, 1.60, 0.007, t * 0.012, 0.31) + arc(q, 1.60, 0.007, 0.56 + t * 0.012, 0.18)) * 0.6;
  // 監視している向きへゆっくり回る、淡い扇形の光。
  float sweep = pow(fract(q.a + t * 0.05), 5.0) * (1.0 - smoothstep(0.5, 1.17, q.r)) * smoothstep(0.34, 0.36, q.r);
  vec3 color = uLight * (fine * 0.30 + bold * 0.42 + sweep * 0.10);
  color += uLight * exp(-q.r * q.r * 9.0) * (0.10 + 0.25 * uCore);
  color *= (1.0 - smoothstep(1.2, 2.0, q.r)) * uDim * vFade;
  gl_FragColor = vec4(color, 0.0);
}`,
      { uLight: { value: COLORS.sky }, uUnit: { value: radius }, uCore: { value: 0 } },
    ),
  );
}

/** 核の背後で、常に正面を向く照準。 */
export function createReticle(size) {
  const mesh = new Mesh(
    new PlaneGeometry(2, 2),
    material(
      `
uniform float uSize;
varying vec2 vPlane;
void main() {
  vPlane = position.xy;
  vec4 mv = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
  mv.xy += position.xy * uSize;
  mv.z -= 1.6;
  gl_Position = projectionMatrix * mv;
}`,
      `
uniform vec3 uLight;
uniform vec3 uShade;
uniform float uCore;
uniform float uDim;
uniform float uTime;
varying vec2 vPlane;
${DIAL}
void main() {
  Polar q = polar(vPlane);
  float t = uTime;
  float fine = hoop(q, 0.46, 0.0016) + hoop(q, 0.66, 0.0016) + hoop(q, 0.93, 0.0016) * 0.7;
  fine += ticks(q, 180.0, 0.66, 0.68, 0.0010) + ticks(q, 36.0, 0.66, 0.70, 0.0016);
  fine += ticks(q, 72.0, 0.905, 0.93, 0.0014) * 0.7;
  fine += ticks(q, 4.0, 0.50, 0.62, 0.0016) + ticks(q, 4.0, 0.72, 0.90, 0.0014) * 0.6;
  float bold = arc(q, 0.56, 0.007, 0.05 - t * 0.012, 0.17) + arc(q, 0.56, 0.007, 0.55 - t * 0.012, 0.17);
  bold += arc(q, 0.80, 0.005, 0.30 + t * 0.008, 0.26) + arc(q, 0.80, 0.005, 0.86 + t * 0.008, 0.09);
  vec3 tone = mix(uLight, uShade, smoothstep(-0.5, 0.6, vPlane.x));
  vec3 color = tone * (fine * 0.20 + bold * 0.34) * (1.0 + uCore * 0.6);
  color += tone * exp(-q.r * q.r * 4.5) * (0.13 + 0.20 * uCore);
  gl_FragColor = vec4(color * uDim * (1.0 - smoothstep(0.9, 1.0, q.r)), 0.0);
}`,
      {
        uSize: { value: size },
        uLight: { value: COLORS.sky },
        uShade: { value: COLORS.indigo },
        uCore: { value: 0 },
      },
    ),
  );
  mesh.frustumCulled = false;
  return mesh;
}

/** 断面が八角形の輪。面ごとに平らな法線を持たせ、角に鋭い光を入れる。 */
function hoopGeometry(inner, outer, height, cut, segments = 160) {
  const h = height / 2;
  const profile = [
    [inner + cut, -h],
    [outer - cut, -h],
    [outer, cut - h],
    [outer, h - cut],
    [outer - cut, h],
    [inner + cut, h],
    [inner, h - cut],
    [inner, cut - h],
  ];
  const position = [];
  const normal = [];
  const turn = [];
  const index = [];
  for (const [face, [r0, y0]] of profile.entries()) {
    const [r1, y1] = profile[(face + 1) % profile.length];
    const length = Math.hypot(r1 - r0, y1 - y0);
    const out = (y1 - y0) / length;
    const up = (r0 - r1) / length;
    for (let i = 0; i <= segments; i += 1) {
      const c = Math.cos((i / segments) * Math.PI * 2);
      const s = Math.sin((i / segments) * Math.PI * 2);
      const first = position.length / 3;
      position.push(r0 * c, y0, r0 * s, r1 * c, y1, r1 * s);
      normal.push(out * c, up, out * s, out * c, up, out * s);
      turn.push(i / segments, 0, face, i / segments, 1, face);
      if (i < segments) index.push(first, first + 1, first + 2, first + 2, first + 1, first + 3);
    }
  }
  const geometry = new BufferGeometry()
    .setAttribute("position", new Float32BufferAttribute(position, 3))
    .setAttribute("normal", new Float32BufferAttribute(normal, 3))
    .setAttribute("turn", new Float32BufferAttribute(turn, 3));
  geometry.setIndex(index);
  return geometry;
}

/**
 * 目盛りを刻んだ金属の輪。外側の溝を光が流れる。
 * tints の 4 色は、輪を 4 等分した位置の近くにだけ出る。
 */
export function createBand({ inner, outer, height, cut, tints, count, segments, spin }) {
  return new Mesh(
    hoopGeometry(inner, outer, height, cut),
    material(
      `
attribute vec3 turn;
varying vec3 vNormal;
varying vec3 vView;
varying vec3 vTurn;
varying float vFade;
${FADE}
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vNormal = normalize(normalMatrix * normal);
  vView = normalize(-mv.xyz);
  vTurn = turn;
  vFade = depthFade(mv.z);
  gl_Position = projectionMatrix * mv;
}`,
      `
uniform vec3 uTints[4];
uniform float uCount;
uniform float uSegments;
uniform float uSpin;
uniform float uDim;
uniform float uTime;
varying vec3 vNormal;
varying vec3 vView;
varying vec3 vTurn;
varying float vFade;
${STUDIO}
float notch(float count, float share, float width) {
  float px = width * count;
  float d = 0.5 - abs(fract(vTurn.x * count) - 0.5);
  return mix(1.0 - smoothstep(share - px, share + px, d), share * 2.0, smoothstep(0.3, 0.7, px));
}
void main() {
  vec3 v = normalize(vView);
  vec3 n = normalize(vNormal);
  int face = int(vTurn.z + 0.5);
  float q = vTurn.x * 4.0;
  int i = int(q) % 4;
  float f = fract(q);
  vec3 tint = mix(uTints[i], uTints[(i + 1) % 4], smoothstep(0.3, 0.7, f));
  float apart = min(f, 1.0 - f) * 4.2;
  float close = exp(-apart * apart);
  float graze = pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 3.0);
  vec3 color = studio(reflect(-v, n)) * vec3(0.44, 0.55, 0.70) * (0.6 + graze) + vec3(0.010, 0.020, 0.036);
  float y = vTurn.y;
  // 隣の画素との差は、分岐の中では結果が決まらないため、面で分ける前に求める。
  float width = max(fwidth(vTurn.x), 0.000001);
  if (face == 4) {
    float tall = notch(uCount / 5.0, 0.05, width);
    float mark = max(tall * step(y, 0.62), notch(uCount, 0.16, width) * step(y, 0.34));
    color = mix(color, tint * 0.9 + 0.06, mark * (0.35 + 0.5 * close));
  } else if (face == 2 || face == 6) {
    float groove = 1.0 - smoothstep(0.18, 0.24, abs(y - 0.5));
    float dash = smoothstep(0.02, 0.05, fract(vTurn.x * uSegments - uTime * uSpin * 0.1));
    float run = 0.45 + 0.55 * pow(fract(vTurn.x * 4.0 - uTime * uSpin * 0.12), 3.0);
    color *= 1.0 - groove * 0.8;
    color += tint * groove * dash * run * (0.32 + 1.0 * close);
  } else {
    color = color * 1.6 + vec3(0.05, 0.085, 0.13) + tint * 0.10;
  }
  gl_FragColor = vec4(color * uDim * vFade, 1.0);
}`,
      {
        uTints: tints,
        uCount: { value: count },
        uSegments: { value: segments },
        uSpin: { value: spin },
      },
      { transparent: false, depthWrite: true },
    ),
  );
}
