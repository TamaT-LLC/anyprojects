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

const FADE = `
uniform float uFocus;
float depthFade(float z) { return clamp(1.0 + (uFocus + z) * 0.12, 0.4, 1.15); }`;

const SURFACE_VERTEX = `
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

// 撮影用の照明を式で作る。環境マップの画像を使わず、面取りに硬い反射を入れる。
const STUDIO = `
float studio(vec3 r) {
  float key = smoothstep(0.3, 0.98, dot(r, normalize(vec3(-0.45, 0.78, 0.42))));
  float strip = smoothstep(0.1, 0.0, abs(r.x - 0.42)) * smoothstep(-0.25, 0.55, r.y);
  float low = smoothstep(0.55, 1.0, dot(r, normalize(vec3(0.7, -0.6, 0.35))));
  return key + strip * 0.8 + low * 0.45;
}`;

const ROUNDED = `
float roundedBox(vec2 p, vec2 half_, float r) {
  vec2 q = abs(p) - half_ + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}`;

function material(vertexShader, fragmentShader, uniforms, options = {}) {
  return new ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms: { uFocus: focus, uDim: { value: 1 }, ...uniforms },
    transparent: true,
    premultipliedAlpha: true,
    depthWrite: false,
    side: DoubleSide,
    ...options,
  });
}

/** 縁で色が分かれるガラス。 */
export function glass(tint, { body = 0.5, glow = 0 } = {}) {
  return material(
    SURFACE_VERTEX,
    `
uniform vec3 uTint;
uniform float uBody;
uniform float uGlow;
uniform float uDim;
varying vec3 vNormal;
varying vec3 vView;
varying float vFade;
${STUDIO}
void main() {
  vec3 v = normalize(vView);
  vec3 n = normalize(vNormal);
  if (dot(n, v) < 0.0) n = -n;
  float rim = pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 2.4);
  vec3 split = vec3(
    studio(reflect(-v, normalize(n + vec3(0.07, 0.02, 0.0)))),
    studio(reflect(-v, n)),
    studio(reflect(-v, normalize(n - vec3(0.07, 0.02, 0.0))))
  );
  vec3 color = uTint * uBody * (0.3 + 0.7 * rim);
  color += split * (0.16 + 0.5 * rim) * mix(vec3(1.0), uTint, 0.55);
  color += uTint * uGlow * (0.7 + 0.6 * rim);
  float k = uDim * vFade;
  gl_FragColor = vec4(color * k, clamp(uBody * (0.5 + 0.5 * rim), 0.0, 1.0) * min(k, 1.0));
}`,
    { uTint: { value: tint }, uBody: { value: body }, uGlow: { value: glow } },
  );
}

/** 結晶。面の境界を重心座標から描くため、線用の描画を増やさない。 */
export function crystal(tint) {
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
  vec3 w = fwidth(vCorner);
  vec3 e = smoothstep(w * 1.3, w * 0.3, vCorner);
  float edge = max(max(e.x, e.y), e.z);
  // 根元の光が先端へ抜けるように見せ、面ごとの明暗で形を伝える。
  float root = smoothstep(1.05, -0.15, vLocal.y);
  float facet = clamp(dot(n, normalize(vec3(-0.55, 0.6, 0.58))), 0.0, 1.0);
  vec3 deep = uTint * uTint * uTint;
  vec3 color = deep * (0.16 + 0.55 * facet) + uTint * (0.18 * rim + facet * facet * 0.2);
  color += mix(deep, uTint, root) * root * (0.22 + uGlow * 0.7);
  color += studio(reflect(-v, n)) * 0.3 * mix(vec3(1.0), uTint, 0.5);
  color += uTint * edge * (0.24 + uGlow * 0.16);
  float k = uDim * vFade;
  gl_FragColor = vec4(color * k, 0.86 * min(k * 1.4, 1.0));
}`,
    { uTint: { value: tint }, uGlow: { value: 0 } },
    // 奥の面と稜線を隠し、線画ではなく立体に見せる。
    { defines: { BARYCENTRIC: "" }, side: FrontSide, depthWrite: true },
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
  if (abs(vFacing.y) < 0.5) {
    gl_FragColor = vec4(frame * min(0.34 + 0.5 * uLit + 0.3 * uPass + 0.3 * uBlock, 0.95) * k, 0.35 * min(k, 1.0));
    return;
  }
  vec2 p = vLocal.xz;
  float d = -roundedBox(p, vec2(uHalf), uRadius);
  float px = fwidth(d);
  float line = smoothstep(uHalf * 0.018 + px, uHalf * 0.018, d);
  float falloff = smoothstep(uHalf * 0.5, 0.0, d);
  vec2 uv = vec2(p.x, -p.y) / uHalf * 0.5 + 0.5;
  // 模様は上の面だけに描く。下の面にも描くと厚みの分だけずれて二重に見える。
  vec3 mask = texture2D(uArt, uv).rgb * step(0.5, vFacing.y);
  float swept = smoothstep(0.0, 0.06, uScan - uv.x);
  float beam = exp(-pow((uv.x - uScan) * 26.0, 2.0)) * step(0.001, uScan) * step(uScan, 1.0);
  vec3 color = frame * line * 0.7 + mix(state, frame, falloff) * falloff * (0.1 + 0.12 * uLit);
  color += state * (0.03 + 0.03 * uLit);
  color += mix(uTint, vec3(1.0), 0.3 * uLit) * mask.r * (0.36 + 0.5 * uLit);
  color += mix(uTint, uPassColor, max(uPass, swept * uLit)) * mask.b * (0.34 + 0.56 * max(uLit, uPass));
  color += uBlockColor * mask.g * max(uBug * swept, uBlock) * 1.15;
  color += state * beam * 0.55;
  color += state * (uPass * 0.08 + uBlock * 0.14);
  float glare = pow(1.0 - abs(dot(normalize(vNormal), normalize(vView))), 3.0);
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
    },
  );
}

/** Worktree で書き進むコードを表す小さな画面。行は書いた量と判定に応じて色を変える。 */
export function terminal(tint, seed, size) {
  return material(
    `
varying vec2 vUv;
varying float vFade;
${FADE}
void main() {
  vUv = uv;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vFade = depthFade(mv.z);
  gl_Position = projectionMatrix * mv;
}`,
    `
uniform vec2 uSize;
uniform vec3 uTint;
uniform vec3 uPassColor;
uniform vec3 uBlockColor;
uniform float uSeed;
uniform float uWork;
uniform float uPass;
uniform float uBlock;
uniform float uLit;
uniform float uGhost;
uniform float uDim;
varying vec2 vUv;
varying float vFade;
${ROUNDED}
float hash(float n) { return fract(sin(n * 127.1 + uSeed * 31.7) * 43758.5453); }
void main() {
  vec2 p = (vUv - 0.5) * uSize;
  float px = fwidth(p.y);
  float d = roundedBox(p, uSize * 0.5, 0.08);
  float mask = smoothstep(px, -px, d);
  float edge = smoothstep(0.011 + px, 0.011, abs(d + 0.011));
  vec3 state = mix(mix(uTint, uPassColor, uPass), uBlockColor, uBlock);
  float k = uDim * vFade;
  if (uGhost > 0.5) {
    gl_FragColor = vec4(state * edge * 0.4, 0.0) * mask * k + vec4(0.02, 0.045, 0.085, 0.5) * mask * min(k, 1.0) * 0.6;
    return;
  }
  vec3 color = vec3(0.035, 0.062, 0.108) + state * (0.05 + 0.13 * (vUv.y - 0.2)) * (0.6 + uLit);
  float left = -uSize.x * 0.5 + 0.11;
  float headY = uSize.y * 0.5 - 0.105;
  float mark = smoothstep(px, -px, length(p - vec2(left + 0.02, headY)) - 0.03);
  float title = smoothstep(px, -px, roundedBox(p - vec2(left + 0.24, headY), vec2(0.14, 0.014), 0.014));
  color = mix(color, state, mark);
  color = mix(color, vec3(0.55, 0.66, 0.8), title * 0.8);
  float rows = 6.0;
  float height = (uSize.y - 0.29) / rows;
  float y = uSize.y * 0.5 - 0.2 - p.y;
  float row = floor(y / height);
  if (row >= 0.0 && row < rows) {
    float cell = (fract(y / height) - 0.5) * height;
    float indent = floor(hash(row) * 3.0) * 0.075;
    float len = 0.22 + hash(row + 9.0) * (uSize.x - 0.62);
    float grown = clamp(uWork * (rows + 0.6) - row, 0.0, 1.0) * len;
    float ink = smoothstep(px, -px, roundedBox(vec2(p.x - left - indent - grown * 0.5, cell), vec2(grown * 0.5, 0.0155), 0.0155));
    float changed = step(0.45, hash(row + 21.0));
    float broken = step(0.62, hash(row + 40.0));
    vec3 tone = mix(vec3(0.33, 0.43, 0.57), mix(uTint, uPassColor, uPass), changed);
    tone = mix(tone, uBlockColor, uBlock * max(broken, step(2.5, row) * step(row, 3.5)));
    color = mix(color, tone, ink * step(0.004, grown));
  }
  color = mix(color, state, edge * (0.62 + 0.38 * max(uLit, max(uPass, uBlock))));
  // 明るさを落としても地は透かさず、奥の光の帯が文字に重ならないようにする。
  float alpha = 0.92 * mask * min(k * 1.6, 1.0);
  gl_FragColor = vec4(color * mask * k, alpha);
}`,
    {
      uSize: { value: new Vector2(...size) },
      uTint: { value: tint },
      uPassColor: { value: COLORS.pass },
      uBlockColor: { value: COLORS.block },
      uSeed: { value: seed },
      uWork: { value: 0 },
      uPass: { value: 0 },
      uBlock: { value: 0 },
      uLit: { value: 0 },
      uGhost: { value: 0 },
    },
  );
}

const ribbonGeometry = (segments) => new PlaneGeometry(1, 2, segments, 1).translate(0.5, 0, 0);
const straight = ribbonGeometry(1);
const curved = ribbonGeometry(48);

/**
 * 常に正面を向く光の帯。from と to を結ぶ直線か、半径と角度で決まる水平の円弧を描く。
 * head を 0 から 1 へ動かすと、その位置を光の粒が流れる。
 */
export function ray({ from, to, arc, color, base = 0.4, width = 0.09, fade = [0.02, 0.02] }) {
  const mesh = new Mesh(
    arc ? curved : straight,
    material(
      `
uniform vec3 uFrom;
uniform vec3 uTo;
uniform vec4 uArc;
uniform float uWidth;
varying vec2 vPoint;
varying float vFade;
${FADE}
vec3 along(float t) {
  #ifdef ARC
  float a = mix(uArc.x, uArc.y, t);
  return vec3(cos(a) * uArc.z, uArc.w, sin(a) * uArc.z);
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
  gl_Position = projectionMatrix * vec4(p + side * position.y * uWidth, 1.0);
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
  float trail = smoothstep(uHead - uTail, uHead, x) * smoothstep(uHead + 0.012, uHead, x);
  vec3 color = uColor * uBase * (core + halo * 0.16);
  float head = exp(-pow((uHead - x) * 16.0, 2.0));
  color += uPulseColor * uPulse * (trail * trail * (core * 1.5 + halo * 0.6) + head * halo * 0.75);
  gl_FragColor = vec4(color * ends * uDim * vFade, 0.0);
}`,
      {
        uFrom: { value: from ?? new Vector3() },
        uTo: { value: to ?? new Vector3() },
        uArc: { value: arc ?? [0, 0, 0, 0] },
        uWidth: { value: width },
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

/** 光源のにじみ。後処理のブルームの代わりに使う。 */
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
  gl_FragColor = vec4(uColor * g * smoothstep(1.0, 0.7, r) * uPower * uDim * vFade, 0.0);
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
