import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEmptyEngineUsageSnapshot,
  type EngineAccountAction,
  isEngineAuthAction,
} from "@anyprojects/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EngineAccountService } from "../src/runtime/engine-accounts.js";
import { EngineAuthTracker } from "../src/runtime/engine-auth.js";
import { engineProfile, missingCodexProfile } from "../src/runtime/engine-launch.js";
import { createModelCatalog } from "../src/runtime/model-catalog.js";

let dir: string;
let env: NodeJS.ProcessEnv;
let service: EngineAccountService;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ap-accounts-")));
  env = { HOME: dir, USERPROFILE: dir };
  service = new EngineAccountService(dir);
});
afterEach(() => rmSync(dir, { force: true, recursive: true }));
const update = (action: EngineAccountAction) => service.update(action, env, () => {});
const create = { kind: "create_account", engine: "codex", label: "仕事" } as const;

it("厳密なフレーム形式と既定の不変性、エンジンごとの上限", async () => {
  expect(isEngineAuthAction(create)).toBe(true);
  for (const label of [
    "",
    "  ",
    " a",
    "a\nb",
    "a\u007fb",
    "x".repeat(49),
    "a@example.org",
    "/Users/test",
  ]) {
    expect(isEngineAuthAction({ ...create, label })).toBe(false);
  }
  for (const action of [
    { ...create, path: dir },
    { ...create, engine: "unknown" },
    { ...create, kind: "rename_account" },
    { kind: "select_account", engine: "codex", accountId: "../x" },
  ]) {
    expect(isEngineAuthAction(action)).toBe(false);
  }
  for (const action of [
    { kind: "rename_account", label: "変更" },
    { kind: "delete_account" },
  ] as const) {
    const request = { ...action, engine: "codex", accountId: "default" } as const;
    expect(isEngineAuthAction(request)).toBe(false);
    expect(await update(request)).toBe("account_not_found");
  }
  expect(await update({ ...create, engine: "antigravity" })).toBe("unsupported");
  expect(await update({ ...create, label: "" })).toBe("invalid_account_label");
  for (let i = 0; i < 7; i++) expect(await update({ ...create, label: String(i) })).toBeUndefined();
  expect(await update(create)).toBe("account_limit_reached");
  await update({ ...create, engine: "grok" });
  const grok = service.resolveProfile("grok", env);
  expect(grok.env.GROK_HOME).toBe(grok.path);
  expect(grok.env.HOME).toBe(dir);
  expect(engineProfile("grok", grok.env).path).toBe(grok.path);
});

it.skipIf(process.platform === "win32").each(["claude", "codex"] as const)(
  "%s の限定リンク、権限、再起動、削除",
  async (engine) => {
    const base = join(dir, `.${engine}`);
    mkdirSync(base);
    const file = engine === "claude" ? "CLAUDE.md" : "AGENTS.md";
    const dirs =
      engine === "claude"
        ? ["commands", "agents", "rules", "hooks", "plugins"]
        : ["prompts", "rules", "plugins"];
    for (const name of [...dirs, "sessions", "projects", "todos", "statsig"])
      mkdirSync(join(base, name));
    for (const name of [
      file,
      "auth.json",
      "config.toml",
      "history.jsonl",
      ".codex-global-state.json",
      ".credentials.json",
      ".claude.json",
      "settings.json",
      "settings.local.json",
    ])
      writeFileSync(join(base, name), "private");
    symlinkSync(join(base, "sessions"), join(base, "skills"));
    await update({ ...create, engine });
    const { accountId, path, env: profile } = service.resolveProfile(engine, env);
    expect(await missingCodexProfile(engine, profile)).toBe(false);
    expect(profile[engine === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"]).toBe(path);
    expect(lstatSync(path).mode & 0o777).toBe(0o700);
    expect(readdirSync(path).sort()).toEqual([...dirs, file].sort());
    for (const name of [...dirs, file])
      expect(realpathSync(join(path, name))).toBe(join(base, name));
    await update({ engine, kind: "rename_account", accountId, label: "開発" });
    const registry = join(dir, "engine-accounts.json");
    expect(lstatSync(registry).mode & 0o777).toBe(0o600);
    expect(readFileSync(registry, "utf8")).not.toContain(dir);
    service = new EngineAccountService(dir);
    expect(service.activeId(engine)).toBe(accountId);
    expect(service.resolveProfile(engine, env, "default").path).toBe(base);
    await update({ engine, kind: "delete_account", accountId });
    expect(service.activeId(engine)).toBe("default");
    expect(existsSync(path)).toBe(false);
    expect(existsSync(join(base, file))).toBe(true);
    expect(() => service.resolveProfile(engine, env, accountId)).toThrow();
  },
);

it.skipIf(process.platform === "win32").each(["root", "engine", "leaf"])(
  "削除前に %s のリンクへの差し替えを拒否する",
  async (level) => {
    await update(create);
    const { accountId, path } = service.resolveProfile("codex", env);
    writeFileSync(join(path, "marker"), "keep");
    const target =
      level === "root"
        ? join(dir, "engine-accounts")
        : level === "engine"
          ? join(dir, "engine-accounts/codex")
          : path;
    renameSync(target, join(dir, "other"));
    symlinkSync(join(dir, "other"), target);
    await expect(update({ kind: "delete_account", engine: "codex", accountId })).rejects.toThrow();
    expect(existsSync(join(path, "marker"))).toBe(true);
    expect(service.activeId("codex")).toBe(accountId);
    symlinkSync(join(dir, "engine-accounts.json"), join(dir, "other", "engine-accounts.json"));
    expect(() => new EngineAccountService(join(dir, "other"))).toThrow();
  },
);

it("プローブの完了順が逆転しても旧アカウントの認証状態を混ぜない", async () => {
  let finish!: () => void;
  const pending = new Promise<"status_authenticated">((resolve) => {
    finish = () => resolve("status_authenticated");
  });
  const probe = vi
    .fn<() => Promise<"status_authenticated" | "status_logged_out">>()
    .mockReturnValueOnce(pending)
    .mockResolvedValue("status_logged_out");
  const tracker = new EngineAuthTracker(env, probe, () => {}, false, service);
  tracker.record("codex", "turn_completed");
  const oldGeneration = service.generation("codex");
  const old = tracker.recheck("codex");
  await service.update(create, env, () => tracker.remember("codex"));
  tracker.changeAccount("codex");
  finish();
  await old;
  const snapshot = () => tracker.snapshot(createEmptyEngineUsageSnapshot());
  await vi.waitFor(() => expect(snapshot().auth?.codex.state).toBe("login_required"));
  tracker.record("codex", "turn_completed", oldGeneration);
  expect(snapshot().accounts?.codex.accounts.map((a) => a.authState)).toEqual([
    "authenticated",
    "login_required",
  ]);
  expect(snapshot().accounts?.antigravity.supportsMultiple).toBe(false);
  expect(JSON.stringify(snapshot())).not.toContain(dir);
  expect(engineProfile("codex", { ...env, CODEX_HOME: "/Users/other/profile" }).displayPath).toBe(
    "custom-profile",
  );
});

it("モデル一覧は選択したホームで取得し旧キャッシュを破棄する", async () => {
  const catalog = createModelCatalog(undefined, {
    accounts: service,
    runCli: async (_cli, _args, options) => {
      const id = options?.envOverrides?.GROK_HOME ? "work" : "personal";
      return { stdout: `- ${id}`, stderr: "" };
    },
  });
  const binary = {
    source: "local_cli",
    generationKey: "same",
    envOverrides: {},
    release() {},
  } as const;
  expect((await catalog("grok", binary)).grok?.models[0]?.id).toBe("personal");
  await update({ ...create, engine: "grok" });
  catalog.invalidate("grok");
  expect(catalog.getCachedCatalog().grok).toBeUndefined();
  expect((await catalog("grok", binary)).grok?.models[0]?.id).toBe("work");
});
