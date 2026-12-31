// Coordinator の核。製品ロゴの A を、光を屈折させる厚いガラスと、内側で光る三角の心臓で組む。
import {
  EdgesGeometry,
  ExtrudeGeometry,
  FrontSide,
  Group,
  LineSegments,
  Mesh,
  Shape,
  Vector4,
} from "three";
import { COLORS, FADE, glow, material, outline, STUDIO, SURFACE_VERTEX } from "./gl.js";

const SCALE = 1.96 / 74;
const DEPTH = 0.44;
const CUT = 0.055;
const CURVE = 3;
const WALLS = 9;

// 製品ロゴ（anyprojects.svg）の 3 つの形。座標は 128 x 128 の元図のまま。
const MARK = {
  sky: [
    [17, 98],
    [53, 30],
    [56, 24, 63, 24],
    [75, 24],
    [36, 98],
  ],
  indigo: [
    [78, 32],
    [113, 98],
    [93, 98],
    [68, 51],
  ],
  heart: [
    [64, 66],
    [76, 88],
    [52, 88],
  ],
};
const at = (x, y) => [(x - 64) * SCALE, (61 - y) * SCALE];
/** 光の出どころ。A の中心から見た、三角の重心の高さ。 */
export const HEART = at(64, 80.7)[1];

function trace(points) {
  const shape = new Shape();
  shape.moveTo(...at(...points[0]));
  for (const p of points.slice(1)) {
    if (p.length === 4) shape.quadraticCurveTo(...at(p[0], p[1]), ...at(p[2], p[3]));
    else shape.lineTo(...at(...p));
  }
  return shape.closePath();
}

const extrude = (shape, depth, cut) =>
  new ExtrudeGeometry(shape, {
    depth,
    bevelThickness: cut,
    bevelSize: cut,
    bevelSegments: 1,
    curveSegments: CURVE,
  }).translate(0, 0, -depth / 2);

/** 形を囲む平面の一覧（外向きの法線と、原点からの距離）。ガラスの中の光を追うのに使う。 */
function wallsOf(shape) {
  const points = shape.getPoints(CURVE);
  const center = points.reduce((sum, p) => sum.add(p), points[0].clone().set(0, 0));
  center.divideScalar(points.length);
  const reach = DEPTH / 2 + CUT;
  const walls = [new Vector4(0, 0, 1, reach), new Vector4(0, 0, -1, reach)];
  for (const [i, p] of points.entries()) {
    const q = points[(i + 1) % points.length];
    const length = p.distanceTo(q);
    if (length < 1e-4) continue;
    const x = (q.y - p.y) / length;
    const y = (p.x - q.x) / length;
    const side = x * (center.x - p.x) + y * (center.y - p.y) > 0 ? -1 : 1;
    walls.push(new Vector4(x * side, y * side, 0, (x * p.x + y * p.y) * side + CUT));
  }
  while (walls.length < WALLS) walls.push(new Vector4(0, 0, 0, 1));
  return walls;
}

/** 光をガラスの中で実際に折り曲げ、赤・緑・青を少しずつ違う角度で出す。 */
function refractive(tint, walls) {
  return material(
    `
varying vec3 vPlace;
varying vec3 vFacing;
varying vec3 vEye;
varying float vFade;
${FADE}
void main() {
  vPlace = position;
  vFacing = normal;
  vEye = (inverse(modelViewMatrix) * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vFade = depthFade(mv.z);
  gl_Position = projectionMatrix * mv;
}`,
    `
uniform mat3 normalMatrix;
uniform vec4 uWalls[${WALLS}];
uniform vec3 uTint;
uniform vec3 uHeart;
uniform vec3 uLight;
uniform float uGlow;
uniform float uDim;
uniform float uTime;
varying vec3 vPlace;
varying vec3 vFacing;
varying vec3 vEye;
varying float vFade;
${STUDIO}
struct Exit { vec3 at; vec3 to; float path; float seam; };
Exit travel(vec3 p, vec3 d, float ior) {
  Exit e = Exit(p, d, 0.0, 1.0);
  for (int bounce = 0; bounce < 3; bounce++) {
    float near = 100.0;
    float next = 100.0;
    vec3 wall = vec3(0.0, 0.0, 1.0);
    for (int i = 0; i < ${WALLS}; i++) {
      float toward = dot(uWalls[i].xyz, d);
      if (toward < 0.0001) continue;
      float t = max((uWalls[i].w - dot(uWalls[i].xyz, p)) / toward, 0.0);
      if (t < near) {
        next = near;
        near = t;
        wall = uWalls[i].xyz;
      } else next = min(next, t);
    }
    p += d * near;
    e.at = p;
    e.path += near;
    e.seam = min(e.seam, next - near);
    e.to = refract(d, -wall, ior);
    if (dot(e.to, e.to) > 0.5) return e;
    d = reflect(d, -wall);
    e.to = d;
  }
  return e;
}
void main() {
  vec3 n = normalize(vFacing);
  vec3 d = normalize(vPlace - vEye);
  float fresnel = 0.05 + 0.95 * pow(1.0 - clamp(-dot(n, d), 0.0, 1.0), 5.0);
  vec3 inside;
  vec3 seams;
  vec3 warm;
  for (int i = 0; i < 3; i++) {
    float ior = 1.42 + 0.055 * float(i);
    Exit e = travel(vPlace, refract(d, n, 1.0 / ior), ior);
    float dye = exp(-e.path * (1.0 - uTint[i]) * 1.5);
    float gap = distance(e.at, uHeart);
    inside[i] = studio(normalize(normalMatrix * e.to))[i] * dye;
    seams[i] = (1.0 - smoothstep(0.004, 0.022, e.seam)) * dye;
    warm[i] = (0.05 + uGlow * 0.55) / (1.0 + gap * gap * 7.0);
  }
  vec3 color = inside * 1.15 + uTint * uTint * 0.11;
  color += (uTint * 0.55 + 0.25) * seams * 0.42;
  color += mix(uTint, uLight, 0.35) * warm;
  color = color * (1.0 - fresnel) + studio(normalize(normalMatrix * reflect(d, n))) * fresnel * 1.25;
  // 面取りは角度が急に変わる面なので、縁の光を足して輪郭をくっきり出す。
  float cut = 1.0 - smoothstep(0.86, 0.98, max(abs(n.z), length(n.xy)));
  color += (uTint * 0.7 + 0.18) * cut * (0.32 + 0.5 * uGlow);
  float k = uDim * vFade;
  gl_FragColor = vec4(color * k, (0.66 + 0.3 * fresnel) * min(k, 1.0));
}`,
    {
      uWalls: { value: walls },
      uTint: { value: tint },
      uHeart: { value: [0, HEART, 0] },
      uLight: { value: COLORS.light },
      uGlow: { value: 0.4 },
    },
    { side: FrontSide },
  );
}

/** 内側から光る三角。縁だけガラスの厚みを見せる。 */
function luminous(tint) {
  return material(
    SURFACE_VERTEX,
    `
uniform vec3 uTint;
uniform float uGlow;
uniform float uDim;
varying vec3 vNormal;
varying vec3 vView;
varying float vFade;
${STUDIO}
void main() {
  vec3 v = normalize(vView);
  vec3 n = normalize(vNormal);
  float facing = clamp(dot(n, v), 0.0, 1.0);
  vec3 color = uTint * (0.50 + 0.55 * uGlow) * (0.35 + 0.80 * facing * facing);
  color = color * mix(vec3(0.45, 0.80, 1.0), vec3(1.0), facing * facing) + studio(reflect(-v, n)) * 0.4;
  float k = uDim * vFade;
  gl_FragColor = vec4(color * k, min(k, 1.0));
}`,
    { uTint: { value: tint }, uGlow: { value: 0.5 } },
    { side: FrontSide },
  );
}

export function createPrism() {
  const group = new Group();
  const legs = ["sky", "indigo"].map((name) => {
    const shape = trace(MARK[name]);
    const geometry = extrude(shape, DEPTH, CUT);
    const mesh = new Mesh(geometry, refractive(COLORS[name], wallsOf(shape)));
    mesh.renderOrder = 2;
    mesh.matrixAutoUpdate = false;
    const edge = new LineSegments(new EdgesGeometry(geometry, 24), outline(COLORS[name], 0.34));
    edge.renderOrder = 3;
    edge.matrixAutoUpdate = false;
    group.add(mesh, edge);
    return mesh;
  });
  const heart = new Mesh(extrude(trace(MARK.heart), 0.2, 0.04), luminous(COLORS.light));
  heart.renderOrder = 4;
  heart.matrixAutoUpdate = false;
  const halo = glow(COLORS.light, 3.4);
  halo.position.y = HEART;
  halo.renderOrder = 1;
  halo.updateMatrix();
  halo.matrixAutoUpdate = false;
  group.add(halo, heart);
  return { group, legs, heart, halo };
}
