import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import test from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { bundlePath, bundleScene } from "./build-site.mjs";

const root = resolve(import.meta.dirname, "..");
const read = (path) => readFileSync(resolve(root, "site", path), "utf8");
const landings = ["index.html", "en/index.html"];
const pages = [
  ...landings,
  "support/index.html",
  "privacy/index.html",
  "en/support/index.html",
  "en/privacy/index.html",
];

/** 開始タグを [要素名, 属性] にする。属性値を二重引用符で囲んだ手書きの HTML だけを対象にする。 */
const tags = (html) =>
  [...html.matchAll(/<([a-z][\w-]*)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*\/?>/gi)].map(
    ([, name, attributes]) => [
      name,
      Object.fromEntries(
        [...attributes.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)].map(([, key, value = ""]) => [
          key,
          value,
        ]),
      ),
    ],
  );
const idsIn = (page) => new Set(tags(read(page)).map(([, { id }]) => id));

test("コミット済みのバンドルは site/src と three から作り直したものと一致する", async () => {
  const committed = readFileSync(bundlePath, "utf8");
  assert.ok(committed === (await bundleScene()), "node tools/build-site.mjs で作り直してください");
});

test("3D バンドルは未使用の組み込みシェーダーやサブシステムを巻き込まずサイズ上限とライセンス表記を守る", () => {
  const committed = readFileSync(bundlePath, "utf8");
  const rawKiB = Buffer.byteLength(committed) / 1024;
  const gzipKiB = gzipSync(committed, { level: 9 }).length / 1024;
  assert.ok(rawKiB < 420, `lp-scene.js raw size regressed: ${rawKiB.toFixed(1)} KiB`);
  assert.ok(gzipKiB < 125, `lp-scene.js gzip size regressed: ${gzipKiB.toFixed(1)} KiB`);
  const license = readFileSync(resolve(root, "apps/web/node_modules/three/LICENSE"), "utf8").trim();
  for (const line of license.split("\n").filter(Boolean)) {
    assert.ok(committed.includes(line), `Three.js LICENSE line missing from bundle: ${line}`);
  }
  for (const forbidden of [
    "PMREMGenerator",
    "BackgroundBlurGenerator",
    "WebXRManager",
    "lights_physical_pars_fragment",
    "shadowmap_pars_fragment",
  ]) {
    assert.ok(!committed.includes(forbidden), `unused Three.js symbol bundled: ${forbidden}`);
  }
});

async function load(file) {
  const code = await bundleScene(`site/src/${file}`);
  return import(`data:text/javascript,${encodeURIComponent(code)}`);
}

/** 予約の番号が first から始まる環境で、描画の予約が常に 1 つまでであることを確かめる。 */
async function keepsOneFrame(first) {
  const { createLoop } = await load("stage.js");
  const queue = new Map();
  globalThis.requestAnimationFrame = (callback) => {
    let id = first;
    while (queue.has(id)) id += 1;
    queue.set(id, callback);
    return id;
  };
  // ブラウザは番号を数に直して受け取るため、null は 0 とみなされる。
  globalThis.cancelAnimationFrame = (id) => queue.delete(Number(id));
  /** 予約された分だけを、同じ時刻でまとめて呼ぶ。 */
  const paint = (now = performance.now()) => {
    const callbacks = [...queue.values()];
    queue.clear();
    for (const callback of callbacks) callback(now);
  };

  let ready = true;
  let asking = true;
  let moving = true;
  const steps = [];
  const loop = createLoop(
    () => ready,
    (dt) => {
      steps.push(dt);
      if (asking) loop.request();
      return moving;
    },
  );
  loop.request();
  loop.request();
  assert.equal(queue.size, 1);
  for (let frame = 1; frame <= 10; frame += 1) {
    paint();
    assert.equal(queue.size, 1);
    assert.equal(steps.length, frame);
  }

  // 動きが終わっていても、途中で頼まれた 1 枚は描く。頼まれなければ止まる。
  moving = false;
  paint();
  assert.equal(queue.size, 1);
  asking = false;
  paint();
  assert.equal(queue.size, 0);

  // フレームの時刻が頼んだ時刻より前でも、長く止まったあとでも、一度に進める時間を限る。
  loop.request();
  paint(performance.now() - 8);
  assert.equal(steps.at(-1), 0);
  loop.request();
  paint(performance.now() + 5000);
  assert.equal(steps.at(-1), 0.05);

  loop.request();
  loop.halt();
  assert.equal(queue.size, 0);
  // 予約がないときに止めても、ほかの場所の予約は取り消さない。
  globalThis.requestAnimationFrame(() => {});
  loop.halt();
  assert.equal(queue.size, 1);
  queue.clear();

  // 止めたあとも、頼めばまた予約する。描けない状態なら予約しない。
  loop.request();
  assert.equal(queue.size, 1);
  loop.halt();
  ready = false;
  loop.request();
  assert.equal(queue.size, 0);
}

test("描画の予約は、描画の途中で頼まれても 1 つに保つ", () => keepsOneFrame(1));

test("描画の予約は、番号が 0 の環境でも 1 つに保つ", () => keepsOneFrame(0));

test("描画が間に合わないときだけ画素を減らし、減らしても速くならなければ戻す", async () => {
  const { createPacer } = await load("stage.js");
  /** share 倍の画素を描くのにかかる時間を cost で決め、seconds 秒のあいだ描き続けた後の倍率を返す。 */
  const settle = (cost, seconds = 20) => {
    const pace = createPacer();
    let share = 1;
    let frame = 0;
    for (let now = 0; now < seconds * 1000; now += cost(share, frame)) {
      share = pace(now);
      frame += 1;
    }
    return share;
  };
  assert.equal(
    settle(() => 1000 / 60),
    1,
  );
  // 読み込み中の引っかかりや、描画を止めていた時間は数えない。
  assert.equal(
    settle((_, frame) => (frame % 12 === 3 ? 400 : 1000 / 60)),
    1,
  );
  // 画素の数に比例して遅いときは、間に合うまで減らす。
  assert.equal(
    settle((share) => Math.max(1000 / 60, 40 * share * share)),
    0.75,
  );
  assert.equal(
    settle((share) => Math.max(1000 / 60, 60 * share * share)),
    0.75 ** 2,
  );
  // どれだけ遅くても、減らし続けはしない。
  assert.equal(
    settle((share) => 600 * share * share, 60),
    0.75 ** 3,
  );
  // 省電力で 1 秒 30 回に抑えられているときは、画素を減らさない。
  assert.equal(
    settle(() => 1000 / 30),
    1,
  );
  // 操作のたびに 1 枚だけ描くときは、間隔が空いていても遅いとはみなさない。
  const pace = createPacer();
  for (let now = 2000; now < 60_000; now += 2000) assert.equal(pace(now, false), 1);
});

test("描画の間隔を測り続けても、使うメモリーは増えない", async () => {
  const { createPacer } = await load("stage.js");
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc");
  const used = () => {
    collect();
    const { heapUsed, arrayBuffers } = process.memoryUsage();
    return heapUsed + arrayBuffers;
  };
  // 間に合っているとき、省電力で抑えられて倍率が元に戻ったとき、下限まで減らしたとき。
  for (const cost of [() => 1000 / 60, () => 1000 / 30, (share) => 600 * share * share]) {
    const pace = createPacer();
    let now = 0;
    const draw = (times) => {
      for (let i = 0; i < times; i += 1) now += cost(pace(now));
    };
    draw(1000);
    const before = used();
    draw(1_000_000);
    assert.ok(used() - before < 500_000);
  }
});

test("ロゴと画面は、視点を何周回しても読める向きに戻る", async () => {
  const { trail } = await load("stage.js");
  const lap = Math.PI * 2;
  const apart = (yaw) => trail(yaw, 0.24) - yaw;
  for (let yaw = -3 * lap; yaw < 3 * lap; yaw += 0.01) {
    assert.ok(Math.abs(apart(yaw)) < 0.241);
    assert.ok(Math.abs(apart(yaw + lap) - apart(yaw)) < 1e-9);
    // 周回の境目でも、向きは急に変わらない。
    assert.ok(Math.abs(apart(yaw + 0.01) - apart(yaw)) < 0.003);
  }
  // 視点の角度に係数を掛けて向きを決めると、1 周ごとにずれが増えていく。
  assert.doesNotMatch(read("src/hero.js"), /stage\.yaw \*/);
});

test("光のにじみは GPU が描き込める形式に描き、どれにも描き込めなければ付けない", async () => {
  const { createBloom } = await load("bloom.js");
  // three の HalfFloatType と UnsignedByteType。
  const half = 1016;
  const byte = 1009;
  /** 使える拡張と描き込める形式を決めてにじみを付け、描いた先の形式を順に返す。 */
  const drawnTo = (extensions, writable) => {
    const drawn = new Set();
    let target = null;
    const renderer = {
      domElement: { width: 1440, height: 830 },
      extensions: { has: (name) => extensions.includes(name) },
      getContext: () => ({
        FRAMEBUFFER_COMPLETE: true,
        checkFramebufferStatus: () => writable.includes(target.texture.type),
      }),
      setRenderTarget(next) {
        target = next;
      },
      render() {
        drawn.add(target?.texture.type ?? "canvas");
      },
    };
    createBloom(renderer).render();
    return [...drawn];
  };
  for (const name of ["EXT_color_buffer_half_float", "EXT_color_buffer_float"]) {
    assert.deepEqual(drawnTo([name], [half, byte]), [half, "canvas"]);
    // 拡張があっても、実際には描き込めないことがある。
    assert.deepEqual(drawnTo([name], [byte]), [byte, "canvas"]);
  }
  assert.deepEqual(drawnTo([], [half, byte]), [byte, "canvas"]);
  assert.deepEqual(drawnTo([], []), []);
});

test("光のにじみは MSAA オフスクリーン対応時にシーンを 1 回だけ描き、MAX_SAMPLES・実寸 FBO 失敗・リサイズ超過時は安全に退避する", async () => {
  const { createBloom } = await load("bloom.js");
  const half = 1016;
  const byte = 1009;
  const sceneMarker = { isScene: true };
  const MAX_SAMPLES = 0x8d57;
  const MAX_TEXTURE_SIZE = 0x0d33;
  const MAX_RENDERBUFFER_SIZE = 0x84e8;
  const makeCase = ({
    width = 1440,
    height = 830,
    maxSamples = 4,
    maxTextureSize = 16384,
    maxRenderbufferSize = 16384,
    writable = [half, byte],
    completeAt = () => true,
  } = {}) => {
    let target = null;
    let sceneDraws = 0;
    let totalDraws = 0;
    let sceneTargetSamples = null;
    const domElement = { width, height };
    const renderer = {
      domElement,
      extensions: { has: (name) => name === "EXT_color_buffer_half_float" },
      getContext: () => ({
        MAX_SAMPLES,
        MAX_TEXTURE_SIZE,
        MAX_RENDERBUFFER_SIZE,
        FRAMEBUFFER_COMPLETE: true,
        getParameter: (pname) => {
          if (pname === MAX_SAMPLES) return maxSamples;
          if (pname === MAX_TEXTURE_SIZE) return maxTextureSize;
          if (pname === MAX_RENDERBUFFER_SIZE) return maxRenderbufferSize;
          return 0;
        },
        checkFramebufferStatus: () => {
          assert.ok(
            target.samples <= maxSamples,
            `samples (${target.samples}) exceeds MAX_SAMPLES (${maxSamples})`,
          );
          return writable.includes(target.texture.type) && completeAt(target);
        },
      }),
      setRenderTarget(next) {
        target = next;
      },
      render(what) {
        totalDraws += 1;
        if (what === sceneMarker) {
          sceneDraws += 1;
          if (sceneTargetSamples === null) sceneTargetSamples = target?.samples ?? 0;
        }
      },
    };
    const bloom = createBloom(renderer);
    return {
      domElement,
      bloom,
      run(ok = () => true) {
        sceneDraws = 0;
        totalDraws = 0;
        sceneTargetSamples = null;
        const rendered = bloom.render(sceneMarker, {}, ok);
        return { rendered, sceneDraws, totalDraws, sceneTargetSamples, finalTarget: target };
      },
    };
  };
  // MSAA 対応時は MAX_SAMPLES に応じてクランプしつつシーン描画を 1 回に抑え、合成パスで画面へ出す。
  const single8 = makeCase({ maxSamples: 8 }).run();
  assert.equal(single8.rendered, true);
  assert.equal(single8.sceneDraws, 1);
  assert.equal(single8.sceneTargetSamples, 4);
  assert.equal(single8.finalTarget, null);
  // モバイル GPU (MAX_SAMPLES === 2) でも 4 を要求せず 2 にクランプする。
  const single2 = makeCase({ maxSamples: 2 }).run();
  assert.equal(single2.rendered, true);
  assert.equal(single2.sceneDraws, 1);
  assert.equal(single2.sceneTargetSamples, 2);
  assert.equal(single2.finalTarget, null);
  // MSAA オフスクリーン非対応時は既存 2 パスへフォールバックしてアンチエイリアスを保つ。
  const fallback = makeCase({ maxSamples: 0 }).run();
  assert.equal(fallback.rendered, true);
  assert.equal(fallback.sceneDraws, 2);
  assert.equal(fallback.sceneTargetSamples, 0);
  assert.equal(fallback.finalTarget, null);
  // 1x1 検証は通っても実寸の MSAA FBO が不完全なら 1/4 解像度の 2 パスへ安全に退避する。
  const realSizeMsaaFail = makeCase({
    completeAt: (t) => !(t.samples > 0 && t.width > 1),
  }).run();
  assert.equal(realSizeMsaaFail.rendered, true);
  assert.equal(realSizeMsaaFail.sceneDraws, 2);
  assert.equal(realSizeMsaaFail.sceneTargetSamples, 0);
  assert.equal(realSizeMsaaFail.finalTarget, null);
  // 1x1 は通るが実寸も縮小 FBO も不完全なときは全解放し、false を返して通常描画へ委ねる。
  const realSizeAllFail = makeCase({
    completeAt: (t) => t.width <= 1 && t.height <= 1,
  }).run();
  assert.equal(realSizeAllFail.rendered, false);
  assert.equal(realSizeAllFail.totalDraws, 0);
  // リサイズで幅が MAX_RENDERBUFFER_SIZE を超えた場合、1/4 解像度が収まれば 2 パスへ退避する。
  const ultrawide = makeCase({ width: 1440, height: 830, maxRenderbufferSize: 4096 });
  assert.equal(ultrawide.run().sceneDraws, 1);
  ultrawide.domElement.width = 8192;
  ultrawide.domElement.height = 400;
  ultrawide.bloom.resize();
  const afterResize = ultrawide.run();
  assert.equal(afterResize.rendered, true);
  assert.equal(afterResize.sceneDraws, 2);
  assert.equal(afterResize.sceneTargetSamples, 0);
  // シェーダーエラー時はシーン描画直後に中断し、不要なにじみパスを走らせない。
  const aborted = makeCase({ maxSamples: 4 }).run(() => false);
  assert.equal(aborted.rendered, true);
  assert.equal(aborted.sceneDraws, 1);
  assert.equal(aborted.totalDraws, 1);
  assert.equal(aborted.finalTarget, null);
  // 描き込める形式がなければ false を返して通常描画へ委ねる。
  const none = makeCase({ writable: [] }).run();
  assert.equal(none.rendered, false);
  assert.equal(none.totalDraws, 0);
});

test("bloom: false のステージ（#layers / createHarness）は例外なく直接描画して live 状態になる", async () => {
  // WebGLRenderer だけを最小モックに差し替え、stage.js の draw() を bloom: false で実際に実行する。
  const renderCalls = [];
  const { outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: [resolve(root, "site/src/stage.js")],
    bundle: true,
    format: "esm",
    target: "es2022",
    plugins: [
      {
        name: "mock-three-renderer",
        setup({ onResolve, onLoad }) {
          onResolve({ filter: /^three$/ }, () => ({ path: "mock-three", namespace: "test" }));
          onLoad({ filter: /^mock-three$/, namespace: "test" }, () => ({
            loader: "js",
            contents: `
              export class Vector2 { constructor(x=0,y=0){this.x=x;this.y=y;} set(x,y){this.x=x;this.y=y;return this;} }
              export class Vector3 {
                constructor(x=0,y=0,z=0){this.x=x;this.y=y;this.z=z;}
                set(x,y,z){this.x=x;this.y=y;this.z=z;return this;}
                copy(v){this.x=v.x;this.y=v.y;this.z=v.z;return this;}
                addScaledVector(v,s){this.x+=v.x*s;this.y+=v.y*s;this.z+=v.z*s;return this;}
                setFromMatrixColumn(){return this;}
                project(){return this;}
              }
              export class Scene {}
              export class PerspectiveCamera {
                constructor(){this.aspect=1;this.position=new Vector3();this.matrixWorld={};}
                lookAt(){}
                updateMatrixWorld(){}
                setViewOffset(){}
              }
              export class Raycaster { setFromCamera(){} intersectObjects(){return [];} }
              export class WebGLRenderer {
                constructor({ canvas }){this.domElement=canvas;this.debug={};}
                setPixelRatio(){}
                setSize(){}
                render(scene, camera){globalThis.__stageTestRenders.push([scene, camera]);}
              }
              export class BufferGeometry { setAttribute(){return this;} }
              export class Float32BufferAttribute {}
              export class Mesh {}
              export class PlaneGeometry { translate(){return this;} }
              export class ShaderMaterial {}
              export class OrthographicCamera {}
              export class WebGLRenderTarget { setSize(){} dispose(){} }
              export const DoubleSide = 2, FrontSide = 0, HalfFloatType = 1016, UnsignedByteType = 1009;
            `,
          }));
        },
      },
    ],
    write: false,
  });
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    ResizeObserver: globalThis.ResizeObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    matchMedia: globalThis.matchMedia,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    __stageTestRenders: globalThis.__stageTestRenders,
  };
  try {
    let rafCb = null;
    let resizeCb = null;
    let ioCb = null;
    const fakeCanvas = {
      setAttribute() {},
      addEventListener() {},
      setPointerCapture() {},
      getContext: (type) => (type === "webgl2" ? {} : null),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 480 }),
    };
    globalThis.__stageTestRenders = renderCalls;
    globalThis.document = {
      hidden: false,
      createElement: () => fakeCanvas,
      addEventListener() {},
    };
    globalThis.window = { devicePixelRatio: 2, addEventListener() {} };
    globalThis.matchMedia = () => ({ addEventListener() {} });
    globalThis.ResizeObserver = class {
      constructor(cb) {
        resizeCb = cb;
      }
      observe() {}
    };
    globalThis.IntersectionObserver = class {
      constructor(cb) {
        ioCb = cb;
      }
      observe() {}
    };
    globalThis.requestAnimationFrame = (cb) => {
      rafCb = cb;
      return 1;
    };
    globalThis.cancelAnimationFrame = () => {
      rafCb = null;
    };
    const { createStage } = await import(
      `data:text/javascript,${encodeURIComponent(outputFiles[0].text)}`
    );
    const host = {
      dataset: {},
      append() {},
      querySelector: () => null,
    };
    const stage = createStage(host, { still: true, bloom: false, update: () => false });
    assert.ok(stage);
    resizeCb();
    ioCb([{ isIntersecting: true }]);
    assert.ok(rafCb, "rAF が予約されていること");
    rafCb(performance.now());
    assert.equal(renderCalls.length, 1);
    assert.equal(host.dataset.live, "true");
  } finally {
    Object.assign(globalThis, saved);
  }
});

test("トップページは 3D バンドルを modulepreload し、ホログラムは毎フレーム転送しない", () => {
  for (const page of landings) {
    const preloads = tags(read(page)).filter(
      ([name, { rel }]) => name === "link" && rel === "modulepreload",
    );
    assert.deepEqual(
      preloads.map(([, { href }]) => href),
      [page === "index.html" ? "dist/lp-scene.js" : "../dist/lp-scene.js"],
      page,
    );
  }
  const blade = read("src/blade.js");
  const floatBody = blade.slice(blade.lastIndexOf("float("));
  assert.doesNotMatch(
    floatBody,
    /instanceMatrix\.needsUpdate/,
    "blade.js float() が毎フレーム転送している",
  );
  assert.match(read("src/hero.js"), /const amounts = new Float64Array\(/);
});

/** GLSL の関数呼び出しから引数を取り出す。かっこの中のカンマでは分けない。 */
function callsOf(name, source) {
  return [...source.matchAll(new RegExp(`\\b${name}\\(`, "g"))].map(({ index }) => {
    const values = [""];
    let depth = 0;
    for (const letter of source.slice(index + name.length + 1)) {
      if (letter === ")" && depth === 0) break;
      if (letter === "(") depth += 1;
      if (letter === ")") depth -= 1;
      if (letter === "," && depth === 0) values.push("");
      else values[values.length - 1] += letter;
    }
    return values.map((value) => value.trim());
  });
}

test("シェーダーは、GLSL が結果を定めない引数を smoothstep と pow に渡さない", () => {
  /** 変数をすべて 1 とみなした式の値。 */
  const valueOf = (text) =>
    runInNewContext(text.replace(/\$\{[^}]*\}/g, "1").replace(/[a-z_][\w.]*/gi, "1"));
  let checked = 0;
  for (const file of readdirSync(resolve(root, "site/src"))) {
    const source = read(`src/${file}`);
    for (const [low, high] of callsOf("smoothstep", source)) {
      assert.ok(valueOf(low) < valueOf(high), `${file}: smoothstep(${low}, ${high}, …)`);
      checked += 1;
    }
    for (const [base] of callsOf("pow", source)) {
      assert.match(base, /^(?:(?:clamp|fract|max)\(|1\.0 - clamp\()/, `${file}: pow(${base}, …)`);
      checked += 1;
    }
    // 画素の幅は 0 になりうるため、下限を付けて上下の境界を分ける。
    assert.doesNotMatch(source, /(?<!max\()fwidth\(/, file);
  }
  assert.ok(checked > 0);
});

test("トップページは外部の資源を読み込まず、CSP が拒む書き方もしない", () => {
  for (const page of landings) {
    const html = read(page);
    assert.match(html, /"Content-Security-Policy" content="default-src 'none'; script-src 'self';/);
    assert.doesNotMatch(html, /<style|\sstyle="|\son[a-z]+="|<script(?![^>]*\ssrc=)/i, page);
    for (const [name, { src, rel, href }] of tags(html)) {
      const loaded = src ?? (name === "link" && /^(?:icon|stylesheet)$/.test(rel) ? href : "");
      assert.doesNotMatch(loaded, /^(?:[a-z]+:|\/\/)/i, page);
    }
  }
  for (const file of ["lp.css", "lp.js", "dist/lp-scene.js"]) {
    assert.doesNotMatch(read(file), /@import|unpkg|jsdelivr|googleapis|gstatic/, file);
  }
});

test("共有したときに出る画像があり、伝えている大きさと一致する", () => {
  const image = readFileSync(resolve(root, "site/ogp.png"));
  assert.equal(image.toString("latin1", 1, 4), "PNG");
  for (const page of landings) {
    const meta = new Map(
      tags(read(page)).map(([, { property, name, content }]) => [property ?? name, content]),
    );
    assert.equal(meta.get("og:image"), "https://tamat-llc.github.io/anyprojects/ogp.png", page);
    assert.equal(meta.get("og:image:width"), String(image.readUInt32BE(16)), page);
    assert.equal(meta.get("og:image:height"), String(image.readUInt32BE(20)), page);
    assert.equal(meta.get("twitter:card"), "summary_large_image", page);
    assert.equal(meta.get("twitter:image"), meta.get("og:image"), page);
    assert.ok(meta.get("og:image:alt"), page);
    assert.equal(meta.get("twitter:image:alt"), meta.get("og:image:alt"), page);
  }
});

test("リンクとページ内の参照は、サブパスで公開しても解決する", () => {
  for (const page of pages) {
    const ids = idsIn(page);
    for (const [, attributes] of tags(read(page))) {
      for (const key of ["for", "popovertarget"]) {
        if (key in attributes) assert.ok(ids.has(attributes[key]), `${page}: ${attributes[key]}`);
      }
      for (const url of [attributes.href, attributes.src]) {
        if (url === undefined || /^(?:https|mailto):/.test(url)) continue;
        assert.ok(!url.startsWith("/"), `${page}: ${url}`);
        const [path, hash] = url.split("#");
        const target = path ? posix.join(posix.dirname(page), path) : page;
        const file = /\/$/.test(target) ? `${target}index.html` : target;
        assert.ok(existsSync(resolve(root, "site", file)), `${page}: ${url}`);
        if (hash) assert.ok(idsIn(file).has(hash), `${page}: ${url}`);
      }
    }
  }
});

test("モバイル版の各言語のバッジから両ストアへ、その下のリンクから導入ガイドへ移動できる", () => {
  for (const page of landings) {
    const download = read(page).match(/<section [^>]*id="download"[^>]*>[^]*?<div class="faq">/);
    const mobile = download?.[0].match(/<section data-for="mobile">[^]*?<\/section>/);
    assert.ok(mobile, page);
    const elements = tags(mobile[0]);
    const links = elements.filter(([name]) => name === "a");
    const ja = page === "index.html";
    assert.deepEqual(
      links.map(([, { href }]) => href.replaceAll("&amp;", "&")),
      [
        ja ? "https://apps.apple.com/jp/app/id6850744093" : "https://apps.apple.com/app/id6850744093",
        `https://play.google.com/store/apps/details?id=com.tamat.anyprojects.mobile${ja ? "&hl=ja" : ""}`,
        "./support/",
      ],
      page,
    );
    const base = ja ? "./badges" : "../badges";
    const lang = ja ? "ja" : "en";
    assert.deepEqual(
      elements.filter(([name]) => name === "img").map(([, attributes]) => attributes),
      [
        {
          src: `${base}/app-store-${lang}.svg`,
          alt: ja ? "App Store からダウンロード" : "Download on the App Store",
          width: ja ? "109" : "120",
          height: "40",
        },
        {
          src: `${base}/google-play-${lang}.svg`,
          alt: ja ? "Google Play で手に入れよう" : "Get it on Google Play",
          width: "135",
          height: "40",
        },
      ],
      page,
    );
  }
});

test("ストア審査用ページへ、ヘッダーとフッターの両方から移動できる", () => {
  for (const page of landings) {
    for (const area of ["header", "footer"]) {
      const [html] = read(page).match(new RegExp(`<${area}>[^]*</${area}>`));
      const links = tags(html).map(([, { href }]) => href);
      assert.ok(links.includes("./support/") && links.includes("./privacy/"), `${page}: ${area}`);
    }
  }
});

test("サイトの HTML では「罠」や「trap」を使わない", () => {
  for (const page of readdirSync(resolve(root, "site"), { recursive: true })) {
    if (page.endsWith(".html")) assert.doesNotMatch(read(page), /罠|\btraps?\b/i, page);
  }
});

test("日本語版と英語版は同じ構成で、違うのは文言とリンク先だけ", () => {
  const localized = /^(?:lang|hreflang|href|src|alt|content|aria-label)$/;
  const outline = (page) =>
    tags(read(page))
      // 改行位置の調整は言語ごとに違ってよい。
      .filter(([name, attributes]) => name !== "wbr" && attributes.class !== "keep")
      .map(([name, attributes]) => [
        name,
        Object.entries(attributes).filter(([key]) => {
          // App Store 公式バッジの幅は言語ごとに異なる。寸法は上のテストで確認する。
          if (name === "img" && key === "width" && attributes.src?.includes("/badges/app-store-")) {
            return false;
          }
          return !localized.test(key);
        }),
      ]);
  assert.deepEqual(outline("en/index.html"), outline("index.html"));
});

test("アプリ画面の見本は、アプリと同じ色を使う", () => {
  const colors = (css) =>
    [...css.matchAll(/(--[\w-]+):\s*(#[\da-f]+);/gi)].map(([, name, value]) => [name, value]);
  const tokens = new Map(colors(readFileSync(resolve(root, "apps/web/src/tokens.css"), "utf8")));
  const sample = colors(read("lp.css").match(/^\.window \{[^}]*\}/m)[0]);
  assert.ok(sample.length > 0);
  for (const [name, value] of sample) assert.equal(value, tokens.get(name), name);
});

test("見本の場面とボタンには、切り替えた先の表示がある", () => {
  for (const page of landings) {
    const elements = tags(read(page)).map(([, attributes]) => attributes);
    const scenes = elements.filter(({ name }) => name === "scene").map(({ value }) => value);
    const shown = elements.flatMap((element) => element["data-scene"]?.split(" ") ?? []);
    assert.deepEqual(new Set(shown), new Set(scenes), page);

    const results = elements.filter((element) => "data-when" in element);
    const states = new Set(results.map((result) => result["data-when"]));
    for (const { "data-decide": decision } of elements) {
      if (decision) assert.ok(states.has(decision), `${page}: ${decision}`);
    }
    // 最初に見せるのは、まだ答えていない状態だけ。
    for (const { "data-when": state, hidden } of results) {
      assert.equal(hidden === undefined, /(?:^|:)ask$/.test(state), `${page}: ${state}`);
    }
  }
});

test("トップページの版の表記は、リリースする版と一致する", () => {
  const { version } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  for (const page of landings) {
    const shown = read(page).match(/v\d+\.\d+\.\d+/g);
    assert.deepEqual(
      [...new Set(shown)],
      [`v${version}`],
      `site/${page} の版の表記を v${version} に直してください`,
    );
  }
});
