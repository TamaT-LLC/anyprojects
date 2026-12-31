// 明るい部分の光のにじみ。画面の 1/4 の大きさで描いた図を縮めながらぼかし、元の図に足す。
import {
  HalfFloatType,
  Mesh,
  OrthographicCamera,
  PlaneGeometry,
  ShaderMaterial,
  Vector2,
  WebGLRenderTarget,
} from "three";

const SCALES = [4, 8, 16, 32, 64];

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
  const targets = SCALES.map(
    (_, i) => new WebGLRenderTarget(1, 1, { type: HalfFloatType, depthBuffer: i === 0 }),
  );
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

  return {
    resize() {
      const { width, height } = renderer.domElement;
      for (const [i, target] of targets.entries()) {
        target.setSize(Math.ceil(width / SCALES[i]), Math.ceil(height / SCALES[i]));
      }
    },
    /** 直前に描いた画面の上に、にじみだけを足す。 */
    render(scene, view) {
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
