import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  type AntigravityMcpProfileStatus,
  type AntigravityMcpSourceServer,
  type AntigravityMcpUpdate,
  isMcpProfileName,
} from "@anyprojects/contracts";
import { ensurePrivateDir } from "../security/private-dir.js";

interface State extends Omit<AntigravityMcpUpdate, "action"> {
  readonly version: 1;
  readonly lastGeneratedSha256?: string;
  readonly pendingGeneratedSha256?: string;
}
const initial: State = { version: 1, mode: "default_user", inheritedServerNames: [] };
const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const reserved = (name: string) => name.toLowerCase() === "anyprojects";
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function read(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024)
    throw new Error("Unsafe MCP file");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = fstatSync(fd);
    if (current.ino !== stat.ino || current.dev !== stat.dev) throw new Error("Changed MCP file");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
function write(path: string, data: string, validate?: () => void) {
  const tmp = `${path}.${randomUUID()}`;
  writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
  try {
    validate?.();
    renameSync(tmp, path);
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
}
function config(path: string, profile = false) {
  try {
    const bytes = read(path);
    if (!bytes) return { kind: "missing" } as const;
    if (!bytes.toString().trim()) return { kind: "empty_zero_bytes", size: bytes.length } as const;
    const json: unknown = JSON.parse(bytes.toString());
    if (profile)
      return {
        kind: "available" as const,
        hash: digest(bytes),
        entries: new Map<string, Record<string, unknown>>(),
        servers: [],
      };
    if (!record(json) || !record(json.mcpServers)) return { kind: "invalid" } as const;
    const entries = new Map<string, Record<string, unknown>>();
    const servers: AntigravityMcpSourceServer[] = [];
    for (const [name, item] of Object.entries(json.mcpServers)) {
      if (!isMcpProfileName(name) || !record(item)) continue;
      entries.set(name, item);
      servers.push({
        name,
        transport:
          typeof item.command === "string"
            ? "stdio"
            : typeof item.httpUrl === "string" || typeof item.serverUrl === "string"
              ? "http"
              : typeof item.url === "string"
                ? "sse"
                : "unknown",
        ...(reserved(name) ? { reserved: true } : {}),
        ...(item.disabled === true ? { disabled: true } : {}),
      });
    }
    return { kind: "available", hash: digest(bytes), entries, servers } as const;
  } catch {
    return { kind: "invalid" } as const;
  }
}
export class AntigravityMcpProfileService {
  private readonly profile: string;
  private readonly file: string;
  private readonly metadata: string;
  private readonly source: string;
  private queue = Promise.resolve();
  private authOperations = 0;
  private revision = 0;
  get generation() {
    return this.revision;
  }
  get managedForDisplay() {
    // メタデータ破損でデーモン全体の起動を止めない。認証操作は必ず state() で再検証する。
    try {
      return this.state().mode === "managed_profile";
    } catch {
      return false;
    }
  }
  captureAuthTarget() {
    const geminiDir = this.state().mode === "managed_profile" ? this.profile : undefined;
    this.authOperations++;
    return {
      geminiDir,
      release: () => {
        this.authOperations--;
      },
    };
  }
  constructor(
    dataDir: string,
    home = homedir(),
    private readonly modeChanged?: (managed: boolean) => void,
  ) {
    this.profile = resolve(dataDir, "antigravity-profile");
    this.file = join(this.profile, "config", "mcp_config.json");
    this.metadata = join(dataDir, "antigravity-mcp-state.json");
    this.source = join(home, ".gemini", "config", "mcp_config.json");
  }
  private state(): State {
    const bytes = read(this.metadata);
    if (!bytes) return initial;
    const raw: unknown = JSON.parse(bytes.toString());
    if (
      !record(raw) ||
      raw.version !== 1 ||
      (raw.mode !== "managed_profile" && raw.mode !== "default_user") ||
      !Array.isArray(raw.inheritedServerNames) ||
      !raw.inheritedServerNames.every((n) => isMcpProfileName(n) && !reserved(n))
    )
      throw new Error("Invalid MCP state");
    return {
      version: 1,
      mode: raw.mode,
      inheritedServerNames: raw.inheritedServerNames,
      ...(typeof raw.pendingGeneratedSha256 === "string"
        ? { pendingGeneratedSha256: raw.pendingGeneratedSha256 }
        : {}),
      ...(typeof raw.lastGeneratedSha256 === "string"
        ? { lastGeneratedSha256: raw.lastGeneratedSha256 }
        : {}),
    };
  }
  private serial<T>(fn: () => Promise<T>) {
    const result = this.queue.then(fn);
    this.queue = result.then(
      () => {},
      () => {},
    );
    return result.catch(() => {
      throw new Error("MCP profile unavailable");
    });
  }
  private async ensureProfile() {
    for (const dir of [this.profile, join(this.profile, "config")]) {
      if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error("Unsafe directory");
      await ensurePrivateDir(dir);
    }
  }
  // 認証・使用量確認ではホストの MCP 設定を読み込まず、生成もしない。
  probeDirectory() {
    return this.serial(async () => {
      if (this.state().mode === "default_user") return;
      await this.ensureProfile();
      if (config(this.file, true).kind === "invalid") throw new Error("Unsafe profile");
      return this.profile;
    });
  }
  private async inspect(input: State) {
    let safe = true;
    try {
      await this.ensureProfile();
    } catch {
      safe = false;
    }
    const target = safe ? config(this.file, true) : { kind: "invalid" as const };
    // rename 前なら旧指紋、rename 後なら新指紋を確定する。未知の内容は保護する。
    let state = input;
    if (safe && input.pendingGeneratedSha256) {
      const { pendingGeneratedSha256, ...previous } = input;
      state =
        target.kind === "available" && target.hash === pendingGeneratedSha256
          ? { ...previous, lastGeneratedSha256: pendingGeneratedSha256 }
          : previous;
      write(this.metadata, JSON.stringify(state));
    }
    const source = config(this.source);
    const profileState =
      target.kind === "available"
        ? target.hash === state.lastGeneratedSha256
          ? "managed"
          : "custom"
        : target.kind;
    const status: AntigravityMcpProfileStatus = {
      mode: state.mode,
      inheritedServerNames: state.inheritedServerNames,
      profileState,
      sourceState: source.kind,
      sourceServers: source.kind === "available" ? source.servers : [],
      customConfigProtected: profileState === "custom" || profileState === "invalid",
      canUnlink: state.mode === "managed_profile",
    };
    return { state, status, source, target, safe };
  }
  private checkTarget(state: State, allowWhitespace: boolean) {
    for (const dir of [this.profile, join(this.profile, "config")]) {
      if (!lstatSync(dir).isDirectory()) throw new Error("Unsafe directory");
    }
    const current = config(this.file, true);
    if (
      current.kind === "missing" ||
      (current.kind === "empty_zero_bytes" && (allowWhitespace || current.size === 0)) ||
      (current.kind === "available" && current.hash === state.lastGeneratedSha256)
    )
      return;
    throw new Error("Changed profile");
  }
  request(update?: AntigravityMcpUpdate) {
    return this.serial(async () => {
      const { state, status, source, target } = await this.inspect(this.state());
      if (!update) return status;
      const unlink = update.action === "unlink" || update.mode === "default_user";
      const changed = state.mode !== (unlink ? "default_user" : "managed_profile");
      if (changed && this.authOperations > 0) throw new Error("Authentication in progress");
      let next = initial;
      if (unlink) {
        if (
          status.profileState === "managed" ||
          (target.kind === "empty_zero_bytes" && target.size === 0)
        ) {
          this.checkTarget(state, false);
          unlinkSync(this.file);
        }
      } else {
        if (status.customConfigProtected || source.kind !== "available")
          throw new Error("Configuration unavailable");
        const names = [...new Set(update.inheritedServerNames)].filter(
          (name) => isMcpProfileName(name) && !reserved(name) && source.entries.has(name),
        );
        next = { ...state, mode: "managed_profile", inheritedServerNames: names };
      }
      write(this.metadata, JSON.stringify(next));
      if (changed) {
        this.revision++;
        this.modeChanged?.(!unlink);
      }
      return (await this.inspect(next)).status;
    });
  }
  prepareAntigravityMcpProfileForSpawn(
    onTargets?: (targets: readonly import("./mcp-readiness.js").Target[]) => void,
  ) {
    return this.serial(async () => {
      const input = this.state();
      if (input.mode === "default_user") return;
      const { state, status, source, safe } = await this.inspect(input);
      if (!safe || status.customConfigProtected) throw new Error("Protected profile");
      const entries = source.kind === "available" ? source.entries : new Map<string, unknown>();
      const names = state.inheritedServerNames.filter(
        (name) => !reserved(name) && entries.has(name),
      );
      const data = JSON.stringify({
        mcpServers: Object.fromEntries(names.map((name) => [name, entries.get(name)])),
      });
      const hash = digest(data);
      write(this.metadata, JSON.stringify({ ...state, pendingGeneratedSha256: hash }));
      write(this.file, data, () => this.checkTarget(state, true));
      write(this.metadata, JSON.stringify({ ...state, lastGeneratedSha256: hash }));
      onTargets?.(
        status.sourceServers
          .filter((server) => names.includes(server.name))
          .map((server) => {
            const entry = source.kind === "available" ? source.entries.get(server.name) : undefined;
            const env = record(entry?.env) ? entry.env : undefined;
            return {
              path: typeof env?.PATH === "string" ? env.PATH : undefined,
              pathExt: typeof env?.PATHEXT === "string" ? env.PATHEXT : undefined,
              server,
              address: entry?.command ?? entry?.httpUrl ?? entry?.serverUrl ?? entry?.url,
            };
          }),
      );
      return { geminiDir: this.profile, materializedServerNames: names };
    });
  }
}
