import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Plugin, PluginOption, UserConfig } from "vite";

const mobileDir = dirname(fileURLToPath(import.meta.url));
const contractsSrcDir = resolve(mobileDir, "../../packages/contracts/src");
const contractsEntry = resolve(contractsSrcDir, "index.ts");
const webDir = resolve(mobileDir, "../web");
const webSrcDir = resolve(webDir, "src");
const webPublicDir = resolve(webDir, "public");

const LUCIDE_IMPORT_RE = /(^|\n)([ \t]*)import\s*\{([^}]+)\}\s*from\s*["']lucide["']\s*;?/g;
const LUCIDE_REEXPORT_RE = /export\s*\{([^}]+)\}\s*from\s*["'](\.[^"']+)["']\s*;/g;
const JS_TS_MODULE_RE = /\.[cm]?[jt]sx?(?:\?|$)/;

const mobileReq = createRequire(import.meta.url);
const webReq = createRequire(resolve(webDir, "package.json"));

const CONTRACTS_SRC_PREFIXES: readonly string[] = (() => {
  const normalizedLogical = `${contractsSrcDir.replaceAll("\\", "/")}/`;
  try {
    const normalizedReal = `${realpathSync(contractsSrcDir).replaceAll("\\", "/")}/`;
    return normalizedReal === normalizedLogical
      ? [normalizedLogical]
      : [normalizedLogical, normalizedReal];
  } catch {
    return [normalizedLogical];
  }
})();

function isPureContractsModule(id: string): boolean {
  const normalized = id.replaceAll("\\", "/");
  return CONTRACTS_SRC_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function buildLucideExportMap(): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const req of [mobileReq, webReq]) {
    try {
      const pkgPath = req.resolve("lucide/package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        readonly module?: string;
      };
      const esmEntry = resolve(dirname(pkgPath), pkg.module ?? "dist/esm/lucide.mjs");
      const esmDir = dirname(esmEntry);
      const source = readFileSync(esmEntry, "utf8");
      for (const match of source.matchAll(LUCIDE_REEXPORT_RE)) {
        const specifiers = match[1];
        const relPath = match[2];
        if (!specifiers || !relPath) continue;
        const absTarget = resolve(esmDir, relPath);
        for (const part of specifiers.split(",")) {
          const trimmed = part.trim();
          const asMatch = /^default\s+as\s+([A-Za-z_$][\w$]*)$/.exec(trimmed);
          if (asMatch?.[1]) {
            map.set(asMatch[1], absTarget);
          }
        }
      }
      if (map.size > 0) {
        return map;
      }
    } catch {
      // try next resolver
    }
  }
  return map;
}

/**
 * Rewrites `import { Foo, Bar } from "lucide"` to direct icon ESM files so Vite/Rollup
 * skips transforming all ~2,200 unused Lucide icon modules during mobile dev & build.
 */
function directLucideImports(): Plugin {
  let exportMap: ReadonlyMap<string, string> | null = null;

  return {
    name: "anyprojects-mobile-direct-lucide-imports",
    buildStart() {
      exportMap = buildLucideExportMap();
    },
    transform(code, id) {
      if (
        !exportMap ||
        exportMap.size === 0 ||
        id.includes("node_modules") ||
        !JS_TS_MODULE_RE.test(id) ||
        !code.includes("lucide")
      ) {
        return null;
      }

      let changed = false;
      const next = code.replace(
        LUCIDE_IMPORT_RE,
        (fullMatch, lineBreak: string, indent: string, rawSpecifiers: string) => {
          const directLines: string[] = [];
          const fallbackSpecs: string[] = [];

          for (const entry of rawSpecifiers.split(",")) {
            const spec = entry.trim();
            if (!spec) continue;
            if (/^type\s+/.test(spec)) {
              fallbackSpecs.push(spec);
              continue;
            }
            const parts = spec.split(/\s+as\s+/);
            const imported = parts[0]?.trim();
            const local = (parts[1] ?? imported)?.trim();
            if (!imported || !local) {
              fallbackSpecs.push(spec);
              continue;
            }
            const target = exportMap?.get(imported);
            if (target) {
              directLines.push(
                `${indent}import ${local} from ${JSON.stringify(target.replaceAll("\\", "/"))};`,
              );
            } else {
              fallbackSpecs.push(spec);
            }
          }

          if (directLines.length === 0) {
            return fullMatch;
          }
          changed = true;
          if (fallbackSpecs.length > 0) {
            directLines.push(`${indent}import { ${fallbackSpecs.join(", ")} } from "lucide";`);
          }
          return `${lineBreak}${directLines.join("\n")}`;
        },
      );

      return changed ? { code: next, map: null } : null;
    },
  };
}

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
    plugins: [tailwindcss(), solidPlugin(), directLucideImports()],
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
      sourcemap: process.env["MOBILE_SOURCEMAP"] === "true",
      assetsInlineLimit: 0,
      rollupOptions: {
        treeshake: {
          moduleSideEffects(id) {
            return !isPureContractsModule(id);
          },
        },
      },
    },
  };
}
