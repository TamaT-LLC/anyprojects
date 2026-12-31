// 明るい部分の光のにじみ。画面の 1/4 の大きさで描いた図を縮めながらぼかし、元の図に足す。
import {
  HalfFloatType,
  Mesh,
  OrthographicCamera,
  PlaneGeometry,
  ShaderMaterial,
  UnsignedByteType,
  Vector2,
  WebGLRenderTarget,
} from "three";

const SCALES = [4, 8, 16, 32, 64];
/** HalfFloatType の描画先に描き込むための拡張。どちらかがあればよい。 */
const WIDE = ["EXT_color_buffer_half_float", "EXT_color_buffer_float"];

const pass = (fragmentShader, uniforms, options = {}) =>
  new ShaderMaterial({
    vertexShader: `
varying vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`,
    fragmentShader: `
uniform sampler2D uMap;
uniform vec2 uStep;
varying vec2 vUv;
vec3 near(float x, float y) { return texture2D(uMap, vUv + uStep * vec2(x, y)).rgb; }
${fragmentShader}`,
    uniforms: { uMap: { value: null }, uStep: { value: new Vector2() }, ...uniforms },
    depthTest: false,
    depthWrite: false,
    transparent: true,
    premultipliedAlpha: true,
    ...options,
  });

export function createBloom(renderer) {
  let targets = [];
  const camera = new OrthographicCamera();
  const screen = new Mesh(new PlaneGeometry(2, 2));
  screen.frustumCulled = false;

  // 縮めるときに暗い部分を除く。にじませるのは光っているものだけにし、文字の背景を白ませない。
  const shrink = pass(
    `
uniform float uFloor;
void main() {
  vec3 c = near(0.0, 0.0) * 0.5
    + (near(-1.0, -1.0) + near(1.0, -1.0) + near(-1.0, 1.0) + near(1.0, 1.0)) * 0.125;
  float peak = max(c.r, max(c.g, c.b));
  gl_FragColor = vec4(c * max(peak - uFloor, 0.0) / max(peak, 0.0001), 0.0);
}`,
    { uFloor: { value: 0 } },
    { transparent: false },
  );
  const spread = pass(
    `
uniform float uPower;
void main() {
  vec3 c = (near(-1.0, 0.0) + near(1.0, 0.0) + near(0.0, -1.0) + near(0.0, 1.0)) * 0.125
    + (near(-0.5, -0.5) + near(0.5, -0.5) + near(-0.5, 0.5) + near(0.5, 0.5)) * 0.125;
  gl_FragColor = vec4(c * uPower, 0.0);
}`,
    { uPower: { value: 1 } },
  );

  function draw(material, from, to) {
    material.uniforms.uMap.value = from.texture;
    material.uniforms.uStep.value.set(1 / from.width, 1 / from.height);
    screen.material = material;
    renderer.setRenderTarget(to);
    renderer.render(screen, camera);
  }

  function resize() {
    const { width, height } = renderer.domElement;
    for (const [i, target] of targets.entries()) {
      target.setSize(Math.ceil(width / SCALES[i]), Math.ceil(height / SCALES[i]));
    }
  }

  /** type の描画先に、GPU が実際に描き込めるかを確かめる。 */
  function writable(type) {
    if (type === HalfFloatType && !WIDE.some((name) => renderer.extensions.has(name))) return false;
    const gl = renderer.getContext();
    const target = new WebGLRenderTarget(1, 1, { type });
    renderer.setRenderTarget(target);
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    renderer.setRenderTarget(null);
    target.dispose();
    return complete;
  }

  /**
   * 描画先を用意する。1 より明るい光を残せる形式を優先し、描き込めなければ 8 ビットの形式にする。
   * どちらも使えなければ描画先を持たず、にじみを付けない。
   */
  function prepare() {
    const type = [HalfFloatType, UnsignedByteType].find(writable);
    targets = type
      ? SCALES.map((_, i) => new WebGLRenderTarget(1, 1, { type, depthBuffer: i === 0 }))
      : [];
    resize();
  }
  prepare();

  return {
    prepare,
    resize,
    /** 直前に描いた画面の上に、にじみだけを足す。 */
    render(scene, view) {
      if (targets.length === 0) return;
      renderer.setRenderTarget(targets[0]);
      renderer.render(scene, view);
      for (let i = 1; i < targets.length; i += 1) {
        shrink.uniforms.uFloor.value = i === 1 ? 0.42 : 0;
        draw(shrink, targets[i - 1], targets[i]);
      }
      renderer.autoClear = false;
      for (let i = targets.length - 1; i > 1; i -= 1) {
        spread.uniforms.uPower.value = 1.05;
        draw(spread, targets[i], targets[i - 1]);
      }
      spread.uniforms.uPower.value = 0.36;
      draw(spread, targets[1], null);
      renderer.autoClear = true;
    },
  };
}
