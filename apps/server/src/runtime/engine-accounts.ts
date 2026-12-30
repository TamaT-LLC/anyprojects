import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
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
      typeof account?.id !== "string" ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(account.id) ||
      ids.has(account.id) ||
      !isEngineAccountLabel(account.label)
    )
      return false;
    ids.add(account.id);
  }
  return ids.has(value.activeAccountId);
}

function readRegistry(path: string) {
  const registry: Partial<Record<EngineId, Registry>> = {};
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return registry;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536)
    throw new Error("Unsafe account registry");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = fstatSync(fd);
    if (current.ino !== stat.ino || current.dev !== stat.dev)
      throw new Error("Changed account registry");
    const data: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new Error("Invalid account registry");
    for (const engine of ALL_ENGINE_IDS) {
      const entry: unknown = Reflect.get(data, engine);
      if (entry === undefined) continue;
      if (engine === "antigravity" || !validRegistry(entry))
        throw new Error("Invalid account profiles");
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
  constructor(private readonly dataDir: string) {
    this.file = join(dataDir, "engine-accounts.json");
    this.registry = readRegistry(this.file);
  }

  generation(engine: EngineId) {
    return this.revisions.get(engine) ?? 0;
  }
  activeId(engine: EngineId) {
    return this.registry[engine]?.activeAccountId ?? "default";
  }

  remember(engine: EngineId, state: EngineAuthState) {
    this.states.set(`${engine}:${this.activeId(engine)}`, state);
  }
  lastState(engine: EngineId, id = this.activeId(engine)) {
    return this.states.get(`${engine}:${id}`);
  }

  private directory(engine: EngineId, id: string, creating = false) {
    let path = this.dataDir;
    for (const part of ["engine-accounts", engine, id]) {
      path = join(path, part);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat && creating) continue;
      if (!stat?.isDirectory()) throw new Error("Unsafe account directory");
    }
    return path;
  }

  async prepare(engine: EngineId, id = this.activeId(engine)) {
    if (id === "default") return;
    if (!this.registry[engine]?.accounts.some((a) => a.id === id))
      throw new Error("Unknown account");
    await ensurePrivateDir(this.directory(engine, id, true));
    this.directory(engine, id);
  }

  resolveProfile(engine: EngineId, env: NodeJS.ProcessEnv, accountId = this.activeId(engine)) {
    if (accountId === "default") return { ...engineProfile(engine, env), env, accountId };
    if (!this.registry[engine]?.accounts.some((a) => a.id === accountId))
      throw new Error("Unknown account");
    const path = this.directory(engine, accountId);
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

  private save(engine: EngineId, next: Registry) {
    const temp = `${this.file}.${randomUUID()}`;
    writeFileSync(temp, JSON.stringify({ ...this.registry, [engine]: next }), {
      flag: "wx",
      mode: 0o600,
    });
    try {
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
  ): Promise<EngineAuthFailure | undefined> {
    const { engine, kind } = action;
    if (engine === "antigravity") return "unsupported";
    if ("label" in action && !isEngineAccountLabel(action.label)) return "invalid_account_label";
    const previous = this.registry[engine] ?? initial;
    let { activeAccountId, accounts } = previous;
    const id = kind === "create_account" ? randomUUID() : action.accountId;
    if (kind === "create_account") {
      if (accounts.length + 1 >= ENGINE_ACCOUNT_LIMIT) return "account_limit_reached";
      const path = this.directory(engine, id, true);
      await ensurePrivateDir(path);
      this.directory(engine, id);
      const base = engineProfile(engine, env).path;
      if (lstatSync(base, { throwIfNoEntry: false })?.isDirectory()) {
        for (const name of customizations[engine]) {
          const source = join(base, name);
          const stat = lstatSync(source, { throwIfNoEntry: false });
          if (
            stat &&
            (name.endsWith(".md") ? stat.isFile() && stat.nlink === 1 : stat.isDirectory())
          ) {
            symlinkSync(source, join(path, name), stat.isFile() ? "file" : "dir");
          }
        }
      }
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
      this.directory(engine, id);
      accounts = accounts.filter((a) => a.id !== id);
      if (id === activeAccountId) activeAccountId = "default";
    }
    const switched = activeAccountId !== previous.activeAccountId;
    if (switched) await beforeSwitch();
    if (activeAccountId !== "default" && switched) this.directory(engine, activeAccountId);
    // 登録簿の書き込みに失敗しても、使用中の認証ファイルを消さない。
    const source = kind === "delete_account" ? this.directory(engine, id) : undefined;
    const staged = source && `${source}.${randomUUID()}`;
    if (source && staged) renameSync(source, staged);
    try {
      this.save(engine, { activeAccountId, accounts });
    } catch (error) {
      if (source && staged) renameSync(staged, source);
      throw error;
    }
    if (switched) this.revisions.set(engine, this.generation(engine) + 1);
    if (staged) {
      this.states.delete(`${engine}:${id}`);
      try {
        rmSync(staged, { recursive: true });
      } catch {
        return "account_update_failed";
      }
    }
  }
}
