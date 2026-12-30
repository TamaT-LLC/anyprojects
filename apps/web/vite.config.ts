import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite";
import solidPlugin from "vite-plugin-solid";

const LUCIDE_IMPORT_RE = /(^|\n)([ \t]*)import\s*\{([^}]+)\}\s*from\s*["']lucide["']\s*;?/g;
const LUCIDE_REEXPORT_RE = /export\s*\{([^}]+)\}\s*from\s*["'](\.[^"']+)["']\s*;/g;
const JS_TS_MODULE_RE = /\.[cm]?[jt]sx?(?:\?|$)/;

const CONTRACTS_SRC_PREFIXES: readonly string[] = (() => {
  const logical = resolve(dirname(fileURLToPath(import.meta.url)), "../../packages/contracts/src");
  const normalizedLogical = `${logical.replaceAll("\\", "/")}/`;
  try {
    const normalizedReal = `${realpathSync(logical).replaceAll("\\", "/")}/`;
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
  try {
    const req = createRequire(import.meta.url);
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
  } catch {
    // Fall back gracefully to standard lucide barrel resolution if package layout changes.
  }
  return map;
}

/**
 * Rewrites `import { Foo, Bar } from "lucide"` in app source to direct icon ESM files
 * so Vite/Rollup skips transforming all ~2,200 unused Lucide icon modules during dev & build.
 */
function directLucideImports(): Plugin {
  let exportMap: ReadonlyMap<string, string> | null = null;

  return {
    name: "anyprojects-direct-lucide-imports",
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

const LOCAL_WS_TOKEN_RE = /^apl_\S+$/;

function readDevLocalWsTokenFromDisk(): string | null {
  const candidates: string[] = [];
  const envDataDir = process.env["ANYPROJECTS_DATA_DIR"]?.trim();
  if (envDataDir) {
    candidates.push(resolve(envDataDir, "local-ws.token"));
  }
  const home = homedir();
  candidates.push(
    resolve(home, ".anyprojects", "local-ws.token"),
    resolve(home, "Library", "Application Support", "anyprojects", "local-ws.token"),
  );
  for (const tokenPath of candidates) {
    try {
      if (!existsSync(tokenPath)) {
        continue;
      }
      const token = readFileSync(tokenPath, "utf8").trim();
      if (LOCAL_WS_TOKEN_RE.test(token)) {
        return token;
      }
    } catch {
      // Ignore unreadable candidate paths during dev server startup.
    }
  }
  return null;
}

/**
 * Dev-only (`apply: "serve"`) plugin that reads `<dataDir>/local-ws.token` when present on disk
 * and injects `window.__ANYPROJECTS_DEV_LOCAL_TOKEN__` so local Vite dev connects seamlessly
 * without touching production bundles.
 */
function devLocalWsTokenPlugin(): Plugin {
  return {
    name: "anyprojects-dev-local-ws-token",
    apply: "serve",
    transformIndexHtml(html) {
      const token = readDevLocalWsTokenFromDisk();
      if (!token) {
        return html;
      }
      return {
        html,
        tags: [
          {
            tag: "script",
            injectTo: "head-prepend",
            children: `window.__ANYPROJECTS_DEV_LOCAL_TOKEN__ = ${JSON.stringify(token)};`,
          },
        ],
      };
    },
  };
}

export default defineConfig({
  // Electron opens the same bundle from file:///…/web/index.html.
  base: "./",
  plugins: [tailwindcss(), solidPlugin(), directLucideImports(), devLocalWsTokenPlugin()],
  server: {
    host: "127.0.0.1",
    port: 5173,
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
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.endsWith("/three/build/three.core.js")) return "three-core";
          if (isPureContractsModule(id)) return "contracts";
          if (id.endsWith("/i18n/messages.ts")) return "translations";
          if (id.endsWith("/src/components/ChatTimeline.tsx")) return "chat";
          return undefined;
        },
      },
      treeshake: {
        // `@anyprojects/contracts` is a pure types/constants/helpers barrel with no module side effects;
        // marking it pure lets Rollup keep routing-only exports (`routing.ts`) inside lazy Settings chunks.
        moduleSideEffects(id) {
          return !isPureContractsModule(id);
        },
      },
    },
  },
});
