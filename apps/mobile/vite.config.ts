import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { PluginOption, UserConfig } from "vite";

const mobileDir = dirname(fileURLToPath(import.meta.url));
const contractsEntry = resolve(mobileDir, "../../packages/contracts/src/index.ts");
const webDir = resolve(mobileDir, "../web");
const webSrcDir = resolve(webDir, "src");
const webPublicDir = resolve(webDir, "public");

const mobileReq = createRequire(import.meta.url);
const webReq = createRequire(resolve(webDir, "package.json"));

function resolvePackageDir(pkgName: string): string {
  for (const req of [mobileReq, webReq]) {
    try {
      return dirname(req.resolve(`${pkgName}/package.json`));
    } catch {
      // try next resolver
    }
  }
  return resolve(webDir, "node_modules", pkgName);
}

async function importPluginFactory<T>(pkgName: string): Promise<T> {
  for (const req of [mobileReq, webReq]) {
    try {
      const entry = req.resolve(pkgName);
      const mod = (await import(pathToFileURL(entry).href)) as { readonly default?: T };
      return (mod.default ?? mod) as T;
    } catch {
      // try next resolver
    }
  }
  throw new Error(`Unable to resolve Vite plugin package: ${pkgName}`);
}

export default async function createMobileViteConfig(): Promise<UserConfig> {
  const tailwindcss = await importPluginFactory<() => PluginOption>("@tailwindcss/vite");
  const solidPlugin = await importPluginFactory<() => PluginOption>("vite-plugin-solid");
  const solidJsDir = resolvePackageDir("solid-js");
  const ulidDir = resolvePackageDir("ulid");

  const hasLocalMobileNodeModules = existsSync(resolve(mobileDir, "node_modules/solid-js"));

  return {
    base: "./",
    publicDir: webPublicDir,
    plugins: [tailwindcss(), solidPlugin()],
    resolve: {
      alias: [
        { find: /^@anyprojects\/contracts$/, replacement: contractsEntry },
        { find: /^@anyprojects\/web$/, replacement: resolve(webSrcDir, "index.ts") },
        { find: /^@anyprojects\/web\/(.+)$/, replacement: `${webSrcDir}/$1` },
        ...(!hasLocalMobileNodeModules
          ? [
              { find: /^solid-js$/, replacement: solidJsDir },
              { find: /^solid-js\/(.+)$/, replacement: `${solidJsDir}/$1` },
              { find: /^ulid$/, replacement: ulidDir },
            ]
          : []),
      ],
      dedupe: ["solid-js", "@anyprojects/contracts"],
    },
    server: {
      host: "127.0.0.1",
      port: 5174,
      strictPort: true,
    },
    worker: {
      format: "es",
    },
    build: {
      target: "esnext",
      outDir: "dist",
      sourcemap: true,
      assetsInlineLimit: 0,
    },
  };
}
