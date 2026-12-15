import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const mobileDir = dirname(fileURLToPath(import.meta.url));
const contractsEntry = resolve(mobileDir, "../../packages/contracts/src/index.ts");
const webDir = resolve(mobileDir, "../web");
const webSrcDir = resolve(webDir, "src");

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

const hasLocalMobileNodeModules = existsSync(resolve(mobileDir, "node_modules/ulid"));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@anyprojects\/contracts$/, replacement: contractsEntry },
      { find: /^@anyprojects\/web$/, replacement: resolve(webSrcDir, "index.ts") },
      { find: /^@anyprojects\/web\/(.+)$/, replacement: `${webSrcDir}/$1` },
      ...(!hasLocalMobileNodeModules
        ? [
            { find: /^solid-js$/, replacement: resolvePackageDir("solid-js") },
            { find: /^solid-js\/(.+)$/, replacement: `${resolvePackageDir("solid-js")}/$1` },
            { find: /^ulid$/, replacement: resolvePackageDir("ulid") },
          ]
        : []),
    ],
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts", "apps/mobile/test/**/*.test.ts"],
  },
});
