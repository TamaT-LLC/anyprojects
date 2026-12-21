import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isClientFrameAllowedForAuthContext } from "@anyprojects/contracts";
import { expect, it } from "vitest";
import { readArtifact, scanCatalog, verificationRoot } from "../src/verification/catalog.js";

it("実リポジトリの4層と生成物を対応付ける", async () => {
  const root = resolve(import.meta.dirname, "../../..");
  const cat = await scanCatalog({ root, repoId: "r" });
  expect(cat.hasHarness).toBe(true);
  expect(cat.boundaries.find((m) => m.id === ".depgraph.toml")?.ruleCount).toBeGreaterThan(0);
  expect(cat.tla.find((m) => m.id === "turn-outbox-recovery")).toMatchObject({
    states: 289,
    steps: 690,
    invariants: expect.arrayContaining(["TypeOK"]),
    specPath: expect.stringMatching(/Recovery.tla$/),
    cfgPath: expect.stringMatching(/Recovery.cfg$/),
  });
  expect(cat.lean.find((m) => m.id === "turn-contract")).toMatchObject({
    clean: true,
    sourcePath: "verification/lean/TurnContractAndSafety.lean",
    axioms: expect.arrayContaining(["propext"]),
  });
  expect(cat.ui.some((m) => m.properties?.includes("workspaceActions"))).toBe(true);
  expect(cat.ui.some((m) => m.id.startsWith("verification/feature-map/"))).toBe(true);
});
it("購読中のリポジトリと管理下の Worker のみを解決する", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "catalog-"));
  try {
    const worktreePath = join(root, "p", "w");
    await mkdir(worktreePath, { recursive: true });
    await writeFile(join(worktreePath, "biome.json"), "{}");
    const alias = join(root, "alias");
    await symlink(root, alias);
    const state = {
      projects: { p: { id: "p" } },
      repositories: {
        r: { id: "r", projectId: "p", rootPath: root, isPrimary: true },
        other: { id: "other", projectId: "q" },
        ref: { id: "ref", kind: "reference", projectId: "p", rootPath: root },
      },
      threads: {
        w: { projectId: "p", repoId: "r", role: "worker" },
        bad: { projectId: "q", repoId: "r", role: "worker" },
      },
      worktrees: {
        w: { repoId: "r", threadId: "w", worktreePath: join(alias, "p", "w") },
        bad: { repoId: "r", threadId: "bad", worktreePath: join(root, "p", "bad") },
      },
    } as unknown as Parameters<typeof verificationRoot>[0];
    expect((await verificationRoot(state, "p", {}))?.root).toBe(root);
    const target = await verificationRoot(state, "p", { threadId: "w" });
    expect(target?.root).toBe(worktreePath);
    if (target)
      expect(await scanCatalog(target)).toMatchObject({ source: "worker", hasHarness: true });
    await rm(worktreePath, { recursive: true });
    await symlink(root, worktreePath);
    expect(await verificationRoot(state, "p", { threadId: "w" })).toBeNull();
    expect(await verificationRoot(state, "p", { repoId: "ref" })).toBeNull();
    expect(await verificationRoot(state, "p", { repoId: "other" })).toBeNull();
    expect(await verificationRoot(state, "p", { threadId: "bad" })).toBeNull();
    expect(await verificationRoot(state, "p", { threadId: "missing" })).toBeNull();
    expect((await scanCatalog({ root, repoId: "r" })).hasHarness).toBe(false);
    const dir = join(root, "verification/tla");
    await mkdir(dir, { recursive: true });
    await writeFile(join(root, "package.json"), "private");
    await writeFile(join(dir, ".env.md"), "secret");
    await writeFile(join(dir, "large.md"), Buffer.alloc(512 * 1024 + 1));
    await symlink(join(root, "package.json"), join(dir, "link.md"));
    await symlink(root, join(dir, "escape"));
    for (const path of [
      ".env",
      "package.json",
      "../biome.json",
      "verification/tla/../../package.json",
      "verification/tla/.git/config.md",
      "verification/tla/.env.md",
      "verification/tla/large.md",
      "verification/tla/link.md",
      "verification/tla/escape/package.json",
      "verification/lean/source.ts",
    ])
      expect(await readArtifact(root, path)).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("リモートの full と supervisor で検証の読み取りを許可する", () => {
  for (const scope of ["full", "supervisor"] as const) {
    const auth = { mode: "remote" as const, scope, deviceId: "test", deviceName: "test" };
    expect(
      isClientFrameAllowedForAuthContext({ t: "requestVerificationCatalog", requestId: "1" }, auth),
    ).toBe(true);
    expect(
      isClientFrameAllowedForAuthContext(
        { t: "requestVerificationArtifact", requestId: "2", path: "biome.json" },
        auth,
      ),
    ).toBe(true);
  }
});
