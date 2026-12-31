// シーン共通のマテリアルとジオメトリ。
// すべてのシェーダーは乗算済みアルファを返す。alpha を 0 にした色は加算の光になるため、
// ガラスと光を 1 つのブレンド設定で重ねられる。色は sRGB の値をそのまま画面へ出す。
import {
  BufferGeometry,
  DoubleSide,
  Float32BufferAttribute,
  FrontSide,
  Mesh,
  PlaneGeometry,
  ShaderMaterial,
  Vector2,
  Vector3,
} from "three";

const rgb = (hex) => new Vector3((hex >> 16) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255);

export const COLORS = {
  light: rgb(0xeaf6ff),
  sky: rgb(0x38bdf8),
  indigo: rgb(0x818cf8),
  memory: rgb(0x8fdcff),
  claude: rgb(0xffa27a),
  codex: rgb(0xf5d06c),
  gemini: rgb(0x62a8ff),
  grok: rgb(0xc3a2ff),
  pass: rgb(0x5ef2b4),
  block: rgb(0xff5a6e),
};

/** 視点から注視点までの距離。奥の要素を暗くする基準として全マテリアルで共有する。 */
export const focus = { value: 10 };
/** 回転や流れに使う時刻（秒）。一時停止中は進まない。 */
export const time = { value: 0 };

export const FADE = `
uniform float uFocus;
float depthFade(float z) { return clamp(1.0 + (uFocus + z) * 0.12, 0.4, 1.15); }`;

export const SURFACE_VERTEX = `
varying vec3 vNormal;
varying vec3 vView;
varying vec3 vLocal;
varying vec3 vFacing;
varying float vFade;
${FADE}
#ifdef BARYCENTRIC
attribute vec3 corner;
varying vec3 vCorner;
#endif
void main() {
  vec4 p = vec4(position, 1.0);
  vec3 n = normal;
  #ifdef USE_INSTANCING
  p = instanceMatrix * p;
  n = mat3(instanceMatrix) * n;
  #endif
  #ifdef BARYCENTRIC
  vCorner = corner;
  #endif
  vec4 mv = modelViewMatrix * p;
  vNormal = normalize(normalMatrix * n);
  vView = normalize(-mv.xyz);
  vLocal = position;
  vFacing = normal;
  vFade = depthFade(mv.z);
  gl_Position = projectionMatrix * mv;
}`;

// 撮影用の照明を式で作る。環境マップの画像を使わず、面光源・帯光・地平線の映り込みを置く。
// r は視点から見た向き（x: 右、y: 上、z: 手前）。
export const STUDIO = `
vec3 studio(vec3 r) {
  vec3 c = mix(vec3(0.010, 0.022, 0.046), vec3(0.034, 0.074, 0.140), r.y * 0.5 + 0.5);
  float key = dot(r, normalize(vec3(-0.50, 0.74, 0.45)));
  c += vec3(0.80, 0.93, 1.00) * (smoothstep(0.70, 0.97, key) * 0.7 + smoothstep(0.95, 0.985, key) * 1.2);
  c += vec3(0.66, 0.70, 1.00) * (1.0 - smoothstep(0.035, 0.080, abs(r.x - 0.55))) * smoothstep(-0.45, 0.25, r.y);
  c += vec3(0.40, 0.86, 1.00) * (1.0 - smoothstep(0.010, 0.034, abs(r.x + 0.78))) * smoothstep(-0.6, 0.1, r.y) * 0.8;
  c += vec3(0.16, 0.50, 0.78) * exp(-r.y * r.y * 90.0) * 0.4;
  c += vec3(0.05, 0.24, 0.40) * (1.0 - smoothstep(-0.95, -0.15, r.y));
  return c;
}`;

// 円盤に描く目盛りと弧。px は半径方向と円周方向での 1 画素の幅で、細い線を画素の幅で薄める。
// 角度は 1 周を 1 とする。中心では向きも幅も決まらないため、角度を 0 とし、幅に下限を付ける。
export const DIAL = `
const float TAU = 6.2831853;
struct Polar { float r; float a; vec2 px; };
Polar polar(vec2 p) {
  float r = max(length(p), 0.0001);
  vec2 e = p / r;
  vec2 u = dFdx(p);
  vec2 v = dFdy(p);
  vec2 px = vec2(length(vec2(dot(u, e), dot(v, e))), length(vec2(dot(u, vec2(-e.y, e.x)), dot(v, vec2(-e.y, e.x)))));
  return Polar(r, dot(p, p) > 0.0 ? fract(atan(p.y, p.x) / TAU) : 0.0, max(px, 0.0001));
}
float stroke(float d, float w, float px) {
  float wide = max(w, px * 0.6);
  return (1.0 - smoothstep(wide - px * 0.6, wide + px * 0.6, abs(d))) * (w / wide);
}
float hoop(Polar q, float at, float w) { return stroke(q.r - at, w, q.px.x); }
float ticks(Polar q, float count, float from, float to, float w) {
  float gap = TAU * q.r / count;
  float line = stroke((abs(fract(q.a * count) - 0.5) - 0.5) * gap, w, q.px.y);
  float band = smoothstep(from - q.px.x, from, q.r) * (1.0 - smoothstep(to, to + q.px.x, q.r));
  // 1 画素より細かい目盛りは、ちらつかないよう平均の明るさにする。
  return band * mix(line, 2.0 * w / gap, smoothstep(0.25, 0.6, q.px.y / gap));
}
float arc(Polar q, float at, float w, float start, float size) {
  float s = fract(q.a - start);
  float soft = q.px.y / (TAU * q.r);
  return stroke(q.r - at, w, q.px.x) * smoothstep(0.0, soft, s) * (1.0 - smoothstep(size - soft, size, s));
}`;

export const ROUNDED = `
float roundedBox(vec2 p, vec2 half_, float r) {
  vec2 q = abs(p) - half_ + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}`;

export function material(vertexShader, fragmentShader, uniforms, options = {}) {
  return new ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms: { uFocus: focus, uTime: time, uDim: { value: 1 }, ...uniforms },
    transparent: true,
    premultipliedAlpha: true,
    depthWrite: false,
    side: DoubleSide,
    ...options,
  });
}

/** 結晶。面の境界を重心座標から描くため、線用の描画を増やさない。mirrored は床に映る像。 */
export function crystal(tint, mirrored = false) {
  return material(
    SURFACE_VERTEX,
    `
uniform vec3 uTint;
uniform float uGlow;
uniform float uDim;
varying vec3 vNormal;
varying vec3 vView;
varying vec3 vCorner;
varying vec3 vLocal;
varying float vFade;
${STUDIO}
void main() {
  vec3 v = normalize(vView);
  vec3 n = normalize(vNormal);
  if (dot(n, v) < 0.0) n = -n;
  float rim = pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 2.0);
  // 四角形の対角線の成分は変化しないため、幅に下限を付ける。
  vec3 w = max(fwidth(vCorner), 0.0001);
  vec3 e = 1.0 - smoothstep(w * 0.2, w * 1.2, vCorner);
  float edge = max(max(e.x, e.y), e.z);
  // 根元の光が先端へ抜けるように見せ、面ごとの明暗と中を通る光で形を伝える。
  float root = 1.0 - smoothstep(-0.1, 1.0, vLocal.y);
  float facet = clamp(dot(n, normalize(vec3(-0.55, 0.6, 0.58))), 0.0, 1.0);
  vec3 deep = uTint * uTint * uTint;
  vec3 through = vec3(
    studio(refract(-v, n, 0.700)).r, studio(refract(-v, n, 0.680)).g, studio(refract(-v, n, 0.660)).b);
  vec3 color = deep * (0.07 + 0.34 * facet * facet) + uTint * 0.20 * rim;
  color += through * (deep + 0.25) * 0.75;
  color += mix(deep, uTint, root) * root * root * (0.08 + uGlow * 0.30);
  color += studio(reflect(-v, n)) * (0.22 + 0.5 * rim);
  color += uTint * edge * (0.34 + uGlow * 0.26);
  float k = uDim * vFade;
  #ifdef MIRRORED
  gl_FragColor = vec4(color * k * 0.30 * (1.0 - smoothstep(0.0, 0.75, vLocal.y)), 0.0);
  #else
  gl_FragColor = vec4(color * k, 0.86 * min(k * 1.4, 1.0));
  #endif
}`,
    { uTint: { value: tint }, uGlow: { value: 0 } },
    // 奥の面と稜線を隠し、線画ではなく立体に見せる。
    {
      defines: { BARYCENTRIC: "", ...(mirrored && { MIRRORED: "" }) },
      side: FrontSide,
      depthWrite: !mirrored,
    },
  );
}

/**
 * 検証レイヤーの板。模様は 3 色のマスク（R: 図、G: 検出する不具合、B: 証明済みの部分）で受け取り、
 * 状態に応じて色を決める。
 */
export function plate(art, half, radius) {
  return material(
    SURFACE_VERTEX,
    `
uniform sampler2D uArt;
uniform float uHalf;
uniform float uRadius;
uniform vec3 uTint;
uniform vec3 uPassColor;
uniform vec3 uBlockColor;
uniform float uLit;
uniform float uPass;
uniform float uBlock;
uniform float uBug;
uniform float uScan;
uniform float uWave;
uniform float uDim;
varying vec3 vNormal;
varying vec3 vView;
varying vec3 vLocal;
varying vec3 vFacing;
varying float vFade;
${ROUNDED}
void main() {
  float k = uDim * vFade;
  vec3 state = mix(mix(uTint, uPassColor, uPass), uBlockColor, uBlock);
  // 縁は面より早く判定の色に変え、面の模様を読めるまま止まったことを伝える。
  vec3 frame = mix(state, uBlockColor, min(uBlock * 8.0, 1.0));
  // 隣の画素との差を使う計算は、分岐の中では結果が決まらないため、面で分ける前に済ませる。
  vec2 p = vLocal.xz;
  float d = -roundedBox(p, vec2(uHalf), uRadius);
  float px = max(fwidth(d), 0.0001);
  vec2 uv = vec2(p.x, -p.y) / uHalf * 0.5 + 0.5;
  // 模様は上の面だけに描く。下の面にも描くと厚みの分だけずれて二重に見える。
  vec3 mask = texture2D(uArt, uv).rgb * step(0.5, vFacing.y);
  if (abs(vFacing.y) < 0.5) {
    gl_FragColor = vec4(frame * min(0.34 + 0.5 * uLit + 0.3 * uPass + 0.3 * uBlock, 0.95) * k, 0.35 * min(k, 1.0));
    return;
  }
  float line = 1.0 - smoothstep(uHalf * 0.018, uHalf * 0.018 + px, d);
  float falloff = 1.0 - smoothstep(0.0, uHalf * 0.5, d);
  float swept = smoothstep(0.0, 0.06, uScan - uv.x);
  float off = (uv.x - uScan) * 26.0;
  float beam = exp(-off * off) * step(0.001, uScan) * step(uScan, 1.0);
  vec3 color = frame * line * 0.7 + mix(state, frame, falloff) * falloff * (0.1 + 0.12 * uLit);
  color += state * (0.03 + 0.03 * uLit);
  color += mix(uTint, vec3(1.0), 0.3 * uLit) * mask.r * (0.36 + 0.5 * uLit);
  color += mix(uTint, uPassColor, max(uPass, swept * uLit)) * mask.b * (0.34 + 0.56 * max(uLit, uPass));
  color += uBlockColor * mask.g * max(uBug * swept, uBlock) * 1.15;
  color += state * beam * 0.55;
  color += state * (uPass * 0.08 + uBlock * 0.14);
  // 差分が触れた点から広がる波紋。
  float swell = length(p) / uHalf - uWave * 1.6;
  float echo = swell + 0.16;
  float ripple = exp(-swell * swell * 700.0) + 0.35 * exp(-echo * echo * 900.0);
  color += frame * ripple * step(0.001, uWave) * (1.0 - uWave) * 0.6;
  float glare = pow(max(1.0 - abs(dot(normalize(vNormal), normalize(vView))), 0.0), 3.0);
  color += state * glare * 0.12;
  float body = 0.16 + 0.42 * uLit;
  vec3 ground = vec3(0.024, 0.05, 0.09);
  gl_FragColor = vec4((color + ground * body) * k, body * min(k, 1.0));
}`,
    {
      uArt: { value: art },
      uHalf: { value: half },
      uRadius: { value: radius },
      uTint: { value: COLORS.memory },
      uPassColor: { value: COLORS.pass },
      uBlockColor: { value: COLORS.block },
      uLit: { value: 0 },
      uPass: { value: 0 },
      uBlock: { value: 0 },
      uBug: { value: 0 },
      uScan: { value: 0 },
      uWave: { value: 0 },
    },
  );
}

const ribbonGeometry = (segments) => new PlaneGeometry(1, 2, segments, 1).translate(0.5, 0, 0);
const straight = ribbonGeometry(1);
const curved = ribbonGeometry(48);

/**
 * 常に正面を向く光の帯。from と to を結ぶ直線か、半径と角度で決まる円弧を描く。
 * arch は円弧の中ほどを持ち上げる高さと、中心へ寄せる割合。spread は終わりの幅の倍率。
 * head を 0 から 1 へ動かすと、その位置を光の粒が流れる。
 */
export function ray({
  from,
  to,
  arc,
  arch = [0, 0],
  color,
  base = 0.4,
  width = 0.09,
  spread = 1,
  fade = [0.02, 0.02],
}) {
  const mesh = new Mesh(
    arc ? curved : straight,
    material(
      `
uniform vec3 uFrom;
uniform vec3 uTo;
uniform vec4 uArc;
uniform vec2 uArch;
uniform vec2 uWidth;
varying vec2 vPoint;
varying float vFade;
${FADE}
vec3 along(float t) {
  #ifdef ARC
  float a = mix(uArc.x, uArc.y, t);
  float rise = sin(t * 3.14159265);
  float r = uArc.z * (1.0 - uArch.y * rise);
  return vec3(cos(a) * r, uArc.w + uArch.x * rise, sin(a) * r);
  #else
  return mix(uFrom, uTo, t);
  #endif
}
void main() {
  vec3 p = (modelViewMatrix * vec4(along(position.x), 1.0)).xyz;
  vec3 q = (modelViewMatrix * vec4(along(position.x + 0.01), 1.0)).xyz;
  vec3 side = normalize(cross(normalize(q - p), normalize(-p)));
  vPoint = position.xy;
  vFade = depthFade(p.z);
  float wide = mix(uWidth.x, uWidth.y, position.x);
  gl_Position = projectionMatrix * vec4(p + side * position.y * wide, 1.0);
}`,
      `
uniform vec3 uColor;
uniform vec3 uPulseColor;
uniform float uBase;
uniform float uHead;
uniform float uTail;
uniform float uPulse;
uniform float uBack;
uniform vec2 uEnds;
uniform float uDim;
varying vec2 vPoint;
varying float vFade;
void main() {
  float s = vPoint.y * vPoint.y;
  float core = exp(-s * 160.0);
  float halo = exp(-s * 9.0) * (1.0 - s);
  float ends = smoothstep(0.0, uEnds.x, vPoint.x) * smoothstep(0.0, uEnds.y, 1.0 - vPoint.x);
  float x = mix(vPoint.x, 1.0 - vPoint.x, uBack);
  float trail = smoothstep(uHead - uTail, uHead, x) * (1.0 - smoothstep(uHead, uHead + 0.012, x));
  vec3 color = uColor * uBase * (core + halo * 0.16);
  float off = (uHead - x) * 16.0;
  float head = exp(-off * off);
  color += uPulseColor * uPulse * (trail * trail * (core * 1.5 + halo * 0.6) + head * halo * 0.75);
  gl_FragColor = vec4(color * ends * uDim * vFade, 0.0);
}`,
      {
        uFrom: { value: from ?? new Vector3() },
        uTo: { value: to ?? new Vector3() },
        uArc: { value: arc ?? [0, 0, 0, 0] },
        uArch: { value: arch },
        uWidth: { value: [width, width * spread] },
        uColor: { value: color },
        uPulseColor: { value: color },
        uBase: { value: base },
        uHead: { value: 0 },
        uTail: { value: 0.34 },
        uPulse: { value: 0 },
        uBack: { value: 0 },
        uEnds: { value: new Vector2(...fade) },
      },
      arc ? { defines: { ARC: "" } } : {},
    ),
  );
  // 頂点はシェーダーで決まるため、元の形による画面外判定は使えない。
  mesh.frustumCulled = false;
  return mesh;
}

const quad = new PlaneGeometry(1, 1);

/** 光源のまわりの淡い光。常に正面を向く。 */
export function glow(color, size) {
  const mesh = new Mesh(
    quad,
    material(
      `
uniform float uSize;
varying vec2 vPoint;
varying float vFade;
${FADE}
void main() {
  vPoint = position.xy * 2.0;
  vec4 mv = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
  mv.xy += position.xy * uSize;
  vFade = depthFade(mv.z);
  gl_Position = projectionMatrix * mv;
}`,
      `
uniform vec3 uColor;
uniform float uPower;
uniform float uDim;
varying vec2 vPoint;
varying float vFade;
void main() {
  float r = length(vPoint);
  float g = exp(-r * r * 5.0) * 0.55 + exp(-r * r * 60.0) * 0.9;
  gl_FragColor = vec4(uColor * g * (1.0 - smoothstep(0.7, 1.0, r)) * uPower * uDim * vFade, 0.0);
}`,
      { uColor: { value: color }, uSize: { value: size }, uPower: { value: 1 } },
    ),
  );
  mesh.frustumCulled = false;
  return mesh;
}

/** 頂点色の薄い光の面。 */
export function sheet(positions, colors) {
  const geometry = new BufferGeometry()
    .setAttribute("position", new Float32BufferAttribute(positions, 3))
    .setAttribute("tone", new Float32BufferAttribute(colors, 3));
  return new Mesh(
    geometry,
    material(
      `
attribute vec3 tone;
varying vec3 vTone;
varying float vFade;
${FADE}
void main() {
  vTone = tone;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vFade = depthFade(mv.z);
  gl_Position = projectionMatrix * mv;
}`,
      `
uniform float uPower;
uniform float uDim;
varying vec3 vTone;
varying float vFade;
void main() { gl_FragColor = vec4(vTone * uPower * uDim * vFade, 0.0); }`,
      { uPower: { value: 1 } },
    ),
  );
}

/** 輪郭線。 */
export function outline(color, power = 0.6) {
  return material(
    `
varying float vFade;
${FADE}
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vFade = depthFade(mv.z);
  gl_Position = projectionMatrix * mv;
}`,
    `
uniform vec3 uColor;
uniform float uPower;
uniform float uDim;
varying float vFade;
void main() { gl_FragColor = vec4(uColor * uPower * uDim * vFade, 0.0); }`,
    { uColor: { value: color }, uPower: { value: power } },
  );
}

/** 面の一覧から、面ごとの法線と辺の位置を持つジオメトリを作る。四角形の対角線は辺として描かない。 */
export function faceted(faces) {
  const position = [];
  const normal = [];
  const corner = [];
  const a = new Vector3();
  const b = new Vector3();
  const n = new Vector3();
  const add = (p, q, r, marks) => {
    a.fromArray(q).sub(n.fromArray(p));
    b.fromArray(r).sub(n);
    n.crossVectors(a, b).normalize();
    for (const [i, v] of [p, q, r].entries()) {
      position.push(...v);
      normal.push(n.x, n.y, n.z);
      corner.push(...marks[i]);
    }
  };
  for (const [p, q, r, s] of faces) {
    if (s) {
      // 対角線 p-r に向かう成分を常に 1 とし、辺の判定から外す。
      add(p, q, r, [
        [1, 1, 0],
        [0, 1, 0],
        [0, 1, 1],
      ]);
      add(p, r, s, [
        [1, 1, 0],
        [0, 1, 1],
        [0, 1, 0],
      ]);
    } else {
      add(p, q, r, [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ]);
    }
  }
  return new BufferGeometry()
    .setAttribute("position", new Float32BufferAttribute(position, 3))
    .setAttribute("normal", new Float32BufferAttribute(normal, 3))
    .setAttribute("corner", new Float32BufferAttribute(corner, 3));
}
