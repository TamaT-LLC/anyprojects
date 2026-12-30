#!/usr/bin/env node
// 公式サイト（site/）の Three.js シーンを site/dist/lp-scene.js に束ねる。
// GitHub Pages は site/ をそのまま配信するため、生成物もコミットする。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
const entry = resolve(root, "site/src/lp-scene.js");
export const bundlePath = resolve(root, "site/dist/lp-scene.js");

/** three に含まれる GLSL 文字列から、動作に関わらない字下げ・行末空白・行コメントを除く。 */
const trimShaders = {
  name: "trim-shaders",
  setup({ onLoad }) {
    onLoad({ filter: /[\\/]three\.module\.js$/ }, ({ path }) => ({
      loader: "js",
      contents: readFileSync(path, "utf8").replace(/"(?:[^"\\\n]|\\.)*"/g, (literal) =>
        literal.includes("\\n")
          ? literal
              .replace(/\/\/(?:(?!\\n|").)*/g, "")
              .replace(/(?:\\t| )*\\n(?:\\n|\\t| )*/g, "\\n")
          : literal,
      ),
    }));
  },
};

export async function bundleScene(path = entry) {
  const { outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: [path],
    bundle: true,
    format: "esm",
    minify: true,
    target: "es2022",
    legalComments: "eof",
    // three は apps/web の依存をそのまま使い、サイト専用のパッケージは増やさない。
    nodePaths: [resolve(root, "apps/web/node_modules")],
    plugins: [trimShaders],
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
