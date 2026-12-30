import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  ALL_ENGINE_IDS,
  ENGINE_ACCOUNT_LIMIT,
  type EngineAccountAction,
  type EngineAccountsState,
  type EngineAuthFailure,
  type EngineAuthState,
  type EngineAuthStatus,
  type EngineId,
  isEngineAccountId,
  isEngineAccountLabel,
} from "@anyprojects/contracts";
import { ensurePrivateDir } from "../security/private-dir.js";
import { engineProfile } from "./engine-launch.js";

interface Account {
  readonly id: string;
  readonly label: string;
}
interface Registry {
  readonly activeAccountId: string;
  readonly accounts: readonly Account[];
}
const initial: Registry = { activeAccountId: "default", accounts: [] };
const customizations: Record<EngineId, readonly string[]> = {
  claude: ["CLAUDE.md", "skills", "commands", "agents", "rules", "hooks", "plugins"],
  codex: ["AGENTS.md", "skills", "prompts", "rules", "plugins"],
  grok: [],
  antigravity: [],
};

function validRegistry(value: unknown): value is Registry {
  if (
    !value ||
    typeof value !== "object" ||
    !("accounts" in value) ||
    !Array.isArray(value.accounts) ||
    !("activeAccountId" in value) ||
    typeof value.activeAccountId !== "string" ||
    value.accounts.length >= ENGINE_ACCOUNT_LIMIT
  )
    return false;
  const ids = new Set(["default"]);
  for (const account of value.accounts) {
    if (
      !isEngineAccountId(account?.id) ||
      ids.has(account.id) ||
      !isEngineAccountLabel(account.label)
    )
      return false;
    ids.add(account.id);
  }
  return ids.has(value.activeAccountId);
}

function registryStat(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Unsafe account registry");
  return stat;
}

function readRegistry(path: string): Partial<Record<EngineId, Registry>> {
  const registry: Partial<Record<EngineId, Registry>> = {};
  const stat = registryStat(path);
  if (!stat || stat.size > 65536) return registry;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = fstatSync(fd);
    if (current.ino !== stat.ino || current.dev !== stat.dev || current.nlink !== 1)
      throw new Error("Changed account registry");
    // 破損した登録簿は起動時に書き換えず、全エンジンを既定で開始する。
    const raw = readFileSync(fd, "utf8");
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return {};
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) return {};
    for (const engine of ALL_ENGINE_IDS) {
      const entry: unknown = Reflect.get(data, engine);
      if (entry === undefined) continue;
      if (engine === "antigravity" || !validRegistry(entry)) return {};
      registry[engine] = {
        activeAccountId: entry.activeAccountId,
        accounts: entry.accounts.map(({ id, label }) => ({ id, label })),
      };
    }
    return registry;
  } finally {
    closeSync(fd);
  }
}

export class EngineAccountService {
  private readonly file: string;
  private readonly registry: Partial<Record<EngineId, Registry>>;
  private readonly revisions = new Map<EngineId, number>();
  private readonly states = new Map<string, EngineAuthState>();
  constructor(
    private readonly dataDir: string,
    private readonly retireInactive?: (engine: EngineId, id: string) => Promise<void>,
  ) {
    this.file = join(dataDir, "engine-accounts.json");
    this.registry = readRegistry(this.file);
    for (const engine of ALL_ENGINE_IDS) {
      if (engine !== "antigravity") this.sweepStaged(engine);
    }
  }

  generation(engine: EngineId) {
    return this.revisions.get(engine) ?? 0;
  }
  activeId(engine: EngineId) {
    return this.registry[engine]?.activeAccountId ?? "default";
  }

  hasAccount(engine: EngineId, id: string): boolean {
    return (
      id === "default" || !!this.registry[engine]?.accounts.some((account) => account.id === id)
    );
  }

  effectiveId(engine: EngineId, pinnedId?: string | null): string {
    return pinnedId && this.hasAccount(engine, pinnedId) ? pinnedId : this.activeId(engine);
  }

  remember(engine: EngineId, state: EngineAuthState, id = this.activeId(engine)) {
    this.states.set(`${engine}:${id}`, state);
  }
  lastState(engine: EngineId, id = this.activeId(engine)) {
    return this.states.get(`${engine}:${id}`);
  }

  private directory(engine: EngineId, id: string, mode: "check" | "prepare" | "restore" = "check") {
    let path = this.dataDir;
    for (const part of ["engine-accounts", engine, id]) {
      path = join(path, part);
      let stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat && mode === "prepare") continue;
      if (!stat && mode === "restore") {
        mkdirSync(path, { mode: 0o700 });
        stat = lstatSync(path);
      }
      if (!stat?.isDirectory()) throw new Error("Unsafe account directory");
    }
    return path;
  }

  private sweepStaged(engine: EngineId) {
    // 削除の途中で停止した場合だけ残る名前に限定し、親や末尾のリンクを辿らない。
    const root = join(this.dataDir, "engine-accounts");
    const parent = join(root, engine);
    try {
      if (
        !lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ||
        !lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()
      )
        return;
      for (const name of readdirSync(parent)) {
        const parts = name.split(".");
        if (parts.length !== 2 || !parts.every(isEngineAccountId)) continue;
        try {
          rmSync(this.directory(engine, name), { recursive: true, force: true });
        } catch {
          // リンクや削除できない項目は残し、他の項目を処理する。
        }
      }
    } catch {
      // 一時領域を読めなくてもデーモンの起動は継続する。
    }
  }

  async prepare(engine: EngineId, id = this.activeId(engine)) {
    if (id === "default") return;
    if (!this.hasAccount(engine, id)) throw new Error("Unknown account");
    await ensurePrivateDir(this.directory(engine, id, "prepare"));
    this.directory(engine, id);
  }

  resolveProfile(engine: EngineId, env: NodeJS.ProcessEnv, accountId = this.activeId(engine)) {
    if (accountId === "default") return { ...engineProfile(engine, env), env, accountId };
    if (!this.hasAccount(engine, accountId)) throw new Error("Unknown account");
    const path = this.directory(engine, accountId, "restore");
    const key =
      engine === "claude" ? "CLAUDE_CONFIG_DIR" : engine === "codex" ? "CODEX_HOME" : "GROK_HOME";
    return {
      path,
      displayPath: `engine-accounts/${engine}/${accountId}`,
      overrides: { [key]: path },
      env: { ...env, [key]: path },
      accountId,
    };
  }

  snapshot(env: NodeJS.ProcessEnv, auth: Readonly<Record<EngineId, EngineAuthStatus>>) {
    const result = {} as Record<EngineId, EngineAccountsState>;
    for (const engine of ALL_ENGINE_IDS) {
      const { activeAccountId, accounts } = this.registry[engine] ?? initial;
      const base =
        engine === "antigravity"
          ? auth[engine].profilePath
          : engineProfile(engine, env).displayPath;
      result[engine] = {
        supportsMultiple: engine !== "antigravity",
        activeAccountId,
        accounts: [{ id: "default", label: "Default" }, ...accounts].map(({ id, label }) => {
          const authState =
            id === activeAccountId ? auth[engine].state : this.lastState(engine, id);
          return {
            id,
            label,
            isDefault: id === "default",
            profilePath: id === "default" ? base : `engine-accounts/${engine}/${id}`,
            ...(authState ? { authState } : {}),
          };
        }),
      };
    }
    return result;
  }

  private linkCustomizations(engine: EngineId, env: NodeJS.ProcessEnv, path: string) {
    const base = engineProfile(engine, env).path;
    if (!lstatSync(base, { throwIfNoEntry: false })?.isDirectory()) return;
    for (const name of customizations[engine]) {
      try {
        const source = join(base, name);
        const stat = lstatSync(source, { throwIfNoEntry: false });
        if (
          stat &&
          (name.endsWith(".md") ? stat.isFile() && stat.nlink === 1 : stat.isDirectory())
        ) {
          symlinkSync(
            source,
            join(path, name),
            stat.isFile() ? "file" : process.platform === "win32" ? "junction" : "dir",
          );
        }
      } catch {
        // リンク作成権限がない環境でも、独立した認証先は作成できる。
      }
    }
  }

  private save(engine: EngineId, next: Registry) {
    const temp = `${this.file}.${randomUUID()}`;
    const fd = openSync(temp, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, JSON.stringify({ ...this.registry, [engine]: next }));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      registryStat(this.file);
      renameSync(temp, this.file);
    } catch (err) {
      unlinkSync(temp);
      throw err;
    }
    this.registry[engine] = next;
  }

  // 呼び出し元がエンジン単位の排他を保持し、保存前に旧セッションを無効化する。
  async update(
    action: EngineAccountAction,
    env: NodeJS.ProcessEnv,
    beforeSwitch: () => void | Promise<void>,
    beforeDelete?: (accountId: string) => Promise<void>,
  ): Promise<EngineAuthFailure | undefined> {
    const { engine, kind } = action;
    if (engine === "antigravity") return "unsupported";
    if ("label" in action && !isEngineAccountLabel(action.label)) return "invalid_account_label";
    const previous = this.registry[engine] ?? initial;
    let { activeAccountId, accounts } = previous;
    const id = kind === "create_account" ? randomUUID() : action.accountId;
    if (kind === "create_account") {
      if (accounts.length + 1 >= ENGINE_ACCOUNT_LIMIT) return "account_limit_reached";
      accounts = [...accounts, { id, label: action.label }];
      activeAccountId = id;
    } else if (id === "default" ? kind !== "select_account" : !accounts.some((a) => a.id === id)) {
      return "account_not_found";
    } else if (kind === "rename_account") {
      accounts = accounts.map((a) => (a.id === id ? { id, label: action.label } : a));
    } else if (kind === "select_account") {
      await this.prepare(engine, id);
      activeAccountId = id;
    } else {
      await this.prepare(engine, id);
      accounts = accounts.filter((a) => a.id !== id);
      if (id === activeAccountId) activeAccountId = "default";
    }
    const switched = activeAccountId !== previous.activeAccountId;
    registryStat(this.file);
    if (kind === "create_account") await ensurePrivateDir(this.directory(engine, id, "prepare"));
    let staged: string | undefined;
    try {
      if (kind === "create_account")
        this.linkCustomizations(engine, env, this.directory(engine, id));
      if (switched) await beforeSwitch();
      else if (kind === "delete_account") await this.retireInactive?.(engine, id);
      if (activeAccountId !== "default" && switched) this.directory(engine, activeAccountId);
      if (kind === "delete_account") {
        await beforeDelete?.(id);
        const source = this.directory(engine, id);
        const target = `${source}.${randomUUID()}`;
        renameSync(source, target);
        staged = target;
      }
      this.save(engine, { activeAccountId, accounts });
    } catch (error) {
      if (kind === "create_account")
        rmSync(this.directory(engine, id), { recursive: true, force: true });
      if (staged) renameSync(staged, join(this.dataDir, "engine-accounts", engine, id));
      throw error;
    }
    if (switched) this.revisions.set(engine, this.generation(engine) + 1);
    if (staged) {
      this.states.delete(`${engine}:${id}`);
      try {
        rmSync(staged, { recursive: true, force: true });
      } catch {
        return "account_update_failed";
      }
    }
  }
}
