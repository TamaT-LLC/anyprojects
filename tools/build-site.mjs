#!/usr/bin/env node
// 公式サイト（site/）の Three.js シーンを site/dist/lp-scene.js に束ねる。
// GitHub Pages は site/ をそのまま配信するため、生成物もコミットする。
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
const entry = resolve(root, "site/src/lp-scene.js");
const threeDir = realpathSync(resolve(root, "apps/web/node_modules/three"));
const threeSrc = resolve(threeDir, "src");
const threeLicense = readFileSync(resolve(threeDir, "LICENSE"), "utf8").trim();
export const bundlePath = resolve(root, "site/dist/lp-scene.js");

/**
 * 公式サイトの 3D シーンは独自 ShaderMaterial のみを使い、組み込み PBR マテリアル・光源・
 * 影・環境マップ・クリップ面・モーフ・WebXR を使わない。
 * three/src の個別モジュール境界で未使用サブシステムを安全な最小実装に差し替え、
 * WebGLRenderer の初期化・ShaderMaterial 描画・onShaderError・context lost/restored を維持する。
 */
const THREE_STUBS = {
  "renderers/shaders/ShaderChunk.js": `import colorspace_pars_fragment from "./ShaderChunk/colorspace_pars_fragment.glsl.js";
export const ShaderChunk = { colorspace_pars_fragment };`,
  "renderers/shaders/ShaderLib.js": "export const ShaderLib = {};",
  "renderers/shaders/DFGLUTData.js": "export function getDFGLUT() { return null; }",
  "renderers/webgl/WebGLShadowMap.js": `export function WebGLShadowMap() {
  this.enabled = false;
  this.autoUpdate = true;
  this.needsUpdate = false;
  this.type = 1;
  this.render = () => {};
}`,
  "renderers/webgl/WebGLEnvironments.js":
    "export function WebGLEnvironments() { return { get() { return null; }, dispose() {} }; }",
  "renderers/webgl/WebGLMorphtargets.js":
    "export function WebGLMorphtargets() { return { update() {} }; }",
  "renderers/webgl/WebGLClipping.js": `export function WebGLClipping() {
  this.uniform = { value: null, needsUpdate: false };
  this.numPlanes = 0;
  this.numIntersection = 0;
  this.init = () => false;
  this.beginShadows = this.endShadows = this.setGlobalState = this.setState = () => {};
}`,
  "renderers/webgl/WebGLOutput.js": "export function WebGLOutput() {}",
  "renderers/webgl/WebGLUniformsGroups.js":
    "export function WebGLUniformsGroups() { return { bind() {}, update() {}, dispose() {} }; }",
  "renderers/webgl/WebGLMaterials.js": `export function WebGLMaterials() {
  return {
    refreshFogUniforms() {},
    refreshMaterialUniforms(_uniforms, material) {
      if (material.isShaderMaterial) material.uniformsNeedUpdate = false;
    },
  };
}`,
  "renderers/webxr/WebXRManager.js": `export class WebXRManager {
  constructor() {
    this.enabled = false;
    this.isPresenting = false;
    this.cameraAutoUpdate = true;
  }
  getEnvironmentBlendMode() { return null; }
  addEventListener() {}
  removeEventListener() {}
  setAnimationLoop() {}
  updateCamera() {}
  getCamera() { return null; }
  hasDepthSensing() { return false; }
  getDepthSensingMesh() { return null; }
  dispose() {}
}`,
  "renderers/webgl/WebGLLights.js": `const EMPTY = [];
export function WebGLLights() {
  const state = {
    version: 0,
    hash: {},
    ambient: [0, 0, 0],
    probe: EMPTY,
    sun: EMPTY,
    sunShadow: EMPTY,
    sunShadowMap: EMPTY,
    sunShadowMatrix: EMPTY,
    sunShadowCascade: EMPTY,
    directional: EMPTY,
    directionalShadow: EMPTY,
    directionalShadowMap: EMPTY,
    directionalShadowMatrix: EMPTY,
    spot: EMPTY,
    spotLightMap: EMPTY,
    spotShadow: EMPTY,
    spotShadowMap: EMPTY,
    spotLightMatrix: EMPTY,
    rectArea: EMPTY,
    rectAreaLTC1: null,
    rectAreaLTC2: null,
    point: EMPTY,
    pointShadow: EMPTY,
    pointShadowMap: EMPTY,
    pointShadowMatrix: EMPTY,
    hemi: EMPTY,
    numSpotLightShadowsWithMaps: 0,
    numLightProbes: 0,
  };
  return { setup() {}, setupView() {}, state };
}`,
  "renderers/webgl/WebGLBackground.js": `import { Color } from "../../math/Color.js";
import { getUnlitUniformColorSpace } from "../shaders/UniformsUtils.js";
const _rgb = { r: 0, g: 0, b: 0 };
export function WebGLBackground(renderer, _env, state, _objects, alpha, premultipliedAlpha) {
  const clearColor = new Color(0x000000);
  let clearAlpha = alpha === true ? 0 : 1;
  const setClear = (color, a) => {
    color.getRGB(_rgb, getUnlitUniformColorSpace(renderer));
    state.buffers.color.setClear(_rgb.r, _rgb.g, _rgb.b, a, premultipliedAlpha);
  };
  return {
    getClearColor: () => clearColor,
    setClearColor(color, a = 1) {
      clearColor.set(color);
      clearAlpha = a;
      setClear(clearColor, clearAlpha);
    },
    getClearAlpha: () => clearAlpha,
    setClearAlpha(a) {
      clearAlpha = a;
      setClear(clearColor, clearAlpha);
    },
    render() {
      setClear(clearColor, clearAlpha);
      if (renderer.autoClear) {
        state.buffers.depth.setTest(true);
        state.buffers.depth.setMask(true);
        state.buffers.color.setMask(true);
        renderer.clear(renderer.autoClearColor, renderer.autoClearDepth, renderer.autoClearStencil);
      }
    },
    addToRenderList() {},
    dispose() {},
  };
}`,
};

const GLSL_MARKER = /\b(?:void main\(|uniform |varying |gl_FragColor|gl_Position)\b/;

/** GLSL テキストから動作に関わらないコメント・字下げ・空行を除く。 */
function compactGlslText(text) {
  return text
    .replace(/\/\/[^\n]*/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/** テンプレートリテラル内の GLSL 文字列だけを安全に圧縮する（${...} 補間式は触らない）。 */
function compactSiteShaders(source) {
  return source.replace(/`(?:[^`\\]|\\.)*`/g, (literal) => {
    if (!literal.includes("\n") || !GLSL_MARKER.test(literal)) return literal;
    const body = literal.slice(1, -1);
    const parts = body.split(/(\$\{[^}]*\})/);
    const compacted = parts
      .map((part, i) =>
        i % 2 === 1
          ? part
          : part
              .replace(/\/\/[^\n]*/g, "")
              .replace(/[ \t]*\n[ \t]*/g, "\n")
              .replace(/\n{2,}/g, "\n"),
      )
      .join("")
      .trim();
    return `\`\n${compacted}\n\``;
  });
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const slimThree = {
  name: "slim-three",
  setup({ onResolve, onLoad }) {
    onResolve({ filter: /^three$/ }, () => ({ path: resolve(threeSrc, "Three.js") }));
    for (const [rel, contents] of Object.entries(THREE_STUBS)) {
      const target = resolve(threeSrc, rel);
      onLoad({ filter: new RegExp(`${escapeRegExp(target)}$`) }, () => ({
        loader: "js",
        contents,
        resolveDir: dirname(target),
      }));
    }
    const colorspaceChunk = resolve(
      threeSrc,
      "renderers/shaders/ShaderChunk/colorspace_pars_fragment.glsl.js",
    );
    onLoad({ filter: new RegExp(`${escapeRegExp(colorspaceChunk)}$`) }, ({ path }) => ({
      loader: "js",
      contents: readFileSync(path, "utf8").replace(
        /\/\* glsl \*\/`([\s\S]*?)`/,
        (_, glsl) => `\`${compactGlslText(glsl)}\``,
      ),
    }));
    const siteSrcDir = resolve(root, "site/src");
    onLoad({ filter: new RegExp(`^${escapeRegExp(siteSrcDir)}[\\\\/].*\\.js$`) }, ({ path }) => ({
      loader: "js",
      contents: compactSiteShaders(readFileSync(path, "utf8")),
    }));
  },
};

const licenseFooter = `/*!\n * Three.js\n *\n${threeLicense
  .replaceAll("*/", "*\\/")
  .split("\n")
  .map((line) => (line ? ` * ${line}` : " *"))
  .join("\n")}\n */`;

export async function bundleScene(path = entry) {
  const { outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: [path],
    bundle: true,
    format: "esm",
    minify: true,
    target: "es2022",
    legalComments: "eof",
    footer: { js: licenseFooter },
    plugins: [slimThree],
    write: false,
  });
  return outputFiles[0].text;
}

function printHelp() {
  console.log(`Usage: node tools/build-site.mjs [options]

Bundles site/src/lp-scene.js and three into site/dist/lp-scene.js.

Options:
  --check     Fail if the committed bundle differs from a fresh build
  --help, -h  Show this help message`);
}

async function main(argv) {
  const unknown = argv.filter((arg) => !["--check", "--help", "-h"].includes(arg));
  if (unknown.length > 0) {
    throw new Error(`Unknown option: ${unknown.join(" ")}`);
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    return;
  }

  const code = await bundleScene();
  const name = relative(root, bundlePath);
  if (argv.includes("--check")) {
    if (readFileSync(bundlePath, "utf8") !== code) {
      throw new Error(`${name} is out of date. Run: node tools/build-site.mjs`);
    }
    console.log(`${name} is up to date.`);
    return;
  }
  mkdirSync(dirname(bundlePath), { recursive: true });
  writeFileSync(bundlePath, code);
  const kib = (bytes) => `${(bytes / 1024).toFixed(1)} KiB`;
  console.log(
    `${name}: ${kib(Buffer.byteLength(code))} (gzip ${kib(gzipSync(code, { level: 9 }).length)})`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
