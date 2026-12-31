// 明るい部分の光のにじみ。1 回の描画結果を 1/4 へ縮小しながらぼかし、元の図と合成する。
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
const MSAA_SAMPLES = 4;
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
  let sceneTarget = null;
  let targets = [];
  let activeType = null;
  let verified = false;
  const camera = new OrthographicCamera();
  const screen = new Mesh(new PlaneGeometry(2, 2));
  screen.frustumCulled = false;
  screen.matrixAutoUpdate = false;

  // フル解像度の描画結果を 4x4 ボックス平均（バイリニア 4 タップ）で 1/4 解像度へ落とす。
  const downsample = pass(
    `
void main() {
  vec3 c = (near(-1.0, -1.0) + near(1.0, -1.0) + near(-1.0, 1.0) + near(1.0, 1.0)) * 0.25;
  gl_FragColor = vec4(max(c, 0.0), 0.0);
}`,
    {},
    { transparent: false },
  );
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
  // 元の図と最上段のにじみを 1 パスで画面へ書き出す（透過背景と乗算済みアルファを保つ）。
  const composite = pass(
    `
uniform sampler2D uScene;
uniform float uPower;
void main() {
  vec4 base = texture2D(uScene, vUv);
  vec3 c = (near(-1.0, 0.0) + near(1.0, 0.0) + near(0.0, -1.0) + near(0.0, 1.0)) * 0.125
    + (near(-0.5, -0.5) + near(0.5, -0.5) + near(-0.5, 0.5) + near(0.5, 0.5)) * 0.125;
  gl_FragColor = vec4(clamp(base.rgb, 0.0, 1.0) + c * uPower, clamp(base.a, 0.0, 1.0));
}`,
    { uScene: { value: null }, uPower: { value: 0.36 } },
    { transparent: false },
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
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    if (sceneTarget) sceneTarget.setSize(w, h);
    for (const [i, target] of targets.entries()) {
      target.setSize(Math.max(1, Math.ceil(w / SCALES[i])), Math.max(1, Math.ceil(h / SCALES[i])));
    }
    verified = false;
  }

  /** GPU がオフスクリーン MSAA で使えるサンプル数（2 未満なら 0）。 */
  function msaaSamples() {
    const gl = renderer.getContext();
    const maxSamples =
      typeof gl.getParameter === "function" && gl.MAX_SAMPLES !== undefined
        ? gl.getParameter(gl.MAX_SAMPLES)
        : 0;
    return maxSamples >= 2 ? Math.min(MSAA_SAMPLES, maxSamples) : 0;
  }

  /** 指定寸法が GPU のテクスチャ・レンダーバッファ上限に収まるかを確かめる。 */
  function fits(width, height) {
    const gl = renderer.getContext();
    if (typeof gl.getParameter !== "function") return true;
    const maxTex =
      gl.MAX_TEXTURE_SIZE !== undefined ? gl.getParameter(gl.MAX_TEXTURE_SIZE) : Infinity;
    const maxRb =
      gl.MAX_RENDERBUFFER_SIZE !== undefined ? gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) : Infinity;
    const limit = Math.min(maxTex > 0 ? maxTex : Infinity, maxRb > 0 ? maxRb : Infinity);
    return width <= limit && height <= limit;
  }

  /** 実際の描画先サイズで FBO が完全かを確かめる。 */
  function checkComplete(target) {
    if (!fits(target.width, target.height)) return false;
    const gl = renderer.getContext();
    renderer.setRenderTarget(target);
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    renderer.setRenderTarget(null);
    return complete;
  }

  /** type（および指定サンプル数の MSAA）の描画先に、GPU が実際に描き込めるかを確かめる。 */
  function writable(type, samples = 0) {
    if (type === HalfFloatType && !WIDE.some((name) => renderer.extensions.has(name))) return false;
    const target = new WebGLRenderTarget(1, 1, { type, samples, stencilBuffer: false });
    const complete = checkComplete(target);
    target.dispose();
    return complete;
  }

  function disposeTargets() {
    sceneTarget?.dispose();
    sceneTarget = null;
    for (const target of targets) target.dispose();
    targets = [];
    activeType = null;
  }

  /**
   * 初回描画やリサイズ後の実寸で描画先のサイズ上限・FBO 完全性を検証する。
   * 実寸 MSAA 描画先が使えない場合は解放して 1/4 解像度の 2 パスへ退避し、
   * 縮小描画先も使えなければ全解放して通常描画へ戻す。
   */
  function ensureReady() {
    if (verified) return targets.length > 0;
    verified = true;
    if (targets.length === 0) return false;
    if (sceneTarget && !checkComplete(sceneTarget)) {
      sceneTarget.dispose();
      sceneTarget = null;
      const prev = targets[0];
      const next = new WebGLRenderTarget(prev.width, prev.height, {
        type: activeType,
        depthBuffer: true,
        stencilBuffer: false,
      });
      prev.dispose();
      targets[0] = next;
    }
    for (const target of targets) {
      if (!checkComplete(target)) {
        disposeTargets();
        return false;
      }
    }
    return true;
  }

  /**
   * 描画先を用意する。MSAA 付きオフスクリーン 1 パス描画を優先し（1 より明るい光を残せる形式を優先）、
   * MSAA オフスクリーン非対応環境では 2 パスへフォールバックする。どちらも使えなければにじみを付けない。
   */
  function prepare() {
    disposeTargets();
    const samples = msaaSamples();
    const singleType =
      samples >= 2 ? [HalfFloatType, UnsignedByteType].find((t) => writable(t, samples)) : null;
    if (singleType) {
      activeType = singleType;
      sceneTarget = new WebGLRenderTarget(1, 1, {
        type: singleType,
        samples,
        depthBuffer: true,
        stencilBuffer: false,
      });
      targets = SCALES.map(
        () =>
          new WebGLRenderTarget(1, 1, {
            type: singleType,
            depthBuffer: false,
            stencilBuffer: false,
          }),
      );
    } else {
      const type = [HalfFloatType, UnsignedByteType].find((t) => writable(t, 0));
      activeType = type ?? null;
      targets = type
        ? SCALES.map(
            (_, i) =>
              new WebGLRenderTarget(1, 1, {
                type,
                depthBuffer: i === 0,
                stencilBuffer: false,
              }),
          )
        : [];
    }
    resize();
  }
  prepare();

  return {
    prepare,
    resize,
    /**
     * シーンとにじみを描く。にじみ用の描画先がなければ false を返し、呼び出し側の通常描画に任せる。
     * @param {import("three").Scene} scene
     * @param {import("three").Camera} view
     * @param {() => boolean} [ok] 描画続行可能か（シェーダーエラー時は false）
     */
    render(scene, view, ok) {
      if (!ensureReady()) return false;
      if (sceneTarget) {
        renderer.setRenderTarget(sceneTarget);
        renderer.render(scene, view);
        if (ok && !ok()) {
          renderer.setRenderTarget(null);
          return true;
        }
        draw(downsample, sceneTarget, targets[0]);
      } else {
        renderer.setRenderTarget(targets[0]);
        renderer.render(scene, view);
        if (ok && !ok()) {
          renderer.setRenderTarget(null);
          return true;
        }
      }
      for (let i = 1; i < targets.length; i += 1) {
        shrink.uniforms.uFloor.value = i === 1 ? 0.42 : 0;
        draw(shrink, targets[i - 1], targets[i]);
      }
      renderer.autoClear = false;
      for (let i = targets.length - 1; i > 1; i -= 1) {
        spread.uniforms.uPower.value = 1.05;
        draw(spread, targets[i], targets[i - 1]);
      }
      if (sceneTarget) {
        composite.uniforms.uScene.value = sceneTarget.texture;
        composite.uniforms.uPower.value = 0.36;
        draw(composite, targets[1], null);
      } else {
        renderer.autoClear = true;
        renderer.setRenderTarget(null);
        renderer.render(scene, view);
        renderer.autoClear = false;
        spread.uniforms.uPower.value = 0.36;
        draw(spread, targets[1], null);
      }
      renderer.autoClear = true;
      return true;
    },
  };
}
