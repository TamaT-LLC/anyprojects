import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { execCliUsageCommand } from "@anyprojects/acp-adapters";
import type { EngineId, ModelCatalog, ModelOption } from "@anyprojects/contracts";

const LIMIT = 128;
const MODEL_ID_RE = /^[a-z0-9][a-z0-9_./:+@[\]-]{0,159}$/i;
const CONTROL_CHAR_RE = /\p{C}/u;
const GROK_LINE_RE = /^\s*[-*]\s+(\S+)(?: \(default\))?\s*$/;
// SDK 0.3.353 は明示 ID を受け付けるが、未掲載のモデルでは effort を受け付けない。
const OPUS_56: ModelOption = { id: "claude-opus-5-6", label: "Claude Opus 5.6", efforts: [] };
// セッションを起動せずに選べる候補。会話ごとの ACP の一覧を優先する。
const CLAUDE_CATALOG = Promise.resolve<ModelCatalog>({
  claude: {
    models: [
      OPUS_56,
      { id: "opus", label: "Opus" },
      { id: "sonnet", label: "Sonnet" },
      { id: "haiku", label: "Haiku" },
      { id: "fable", label: "Fable" },
    ],
    efforts: ["low", "medium", "high", "xhigh", "max"],
  },
});

let cachedCodexFile:
  | {
      readonly path: string;
      readonly dev: bigint;
      readonly ino: bigint;
      readonly size: bigint;
      readonly mtimeNs: bigint;
      readonly ctimeNs: bigint;
      readonly models: ModelOption[];
    }
  | undefined;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 候補に限定し、ログイン状態、パス、説明文、CLI の診断内容は転送しない。
function option(id: unknown, label: unknown): ModelOption | undefined {
  if (typeof id !== "string" || !MODEL_ID_RE.test(id)) return;
  if (typeof label === "string") {
    const name = label.trim();
    if (name && name.length <= 160 && !CONTROL_CHAR_RE.test(name)) {
      return { id, label: name };
    }
  }
  return { id, label: id };
}

export function cliModels(engine: "antigravity" | "grok", text: string): ModelOption[] {
  const seen = new Set<string>();
  const result: ModelOption[] = [];
  const len = text.length;
  let start = 0;
  while (start <= len && result.length < LIMIT) {
    let end = text.indexOf("\n", start);
    if (end === -1) end = len;
    const lineEnd = end > start && text.charCodeAt(end - 1) === 0x0d ? end - 1 : end;
    if (lineEnd > start) {
      const line = text.slice(start, lineEnd);
      let entry: ModelOption | undefined;
      if (engine === "antigravity") {
        const tab = line.indexOf("\t");
        if (tab > 0) {
          const id = line.slice(0, tab);
          if (!seen.has(id)) {
            const nameEnd = line.indexOf("\t", tab + 1);
            const name = nameEnd === -1 ? line.slice(tab + 1) : line.slice(tab + 1, nameEnd);
            if (name) {
              entry = option(id, name);
            }
          }
        }
      } else {
        const id = GROK_LINE_RE.exec(line)?.[1];
        if (id && id !== "default" && !seen.has(id)) {
          entry = option(id, id);
        }
      }
      if (entry) {
        seen.add(entry.id);
        result.push(entry);
      }
    }
    if (end === len) break;
    start = end + 1;
  }
  return result;
}

export function codexModels(cache: unknown): ModelOption[] {
  if (!record(cache) || !Array.isArray(cache["models"])) return [];
  const seen = new Set<string>();
  const result: ModelOption[] = [];
  for (const model of cache["models"]) {
    if (result.length >= LIMIT) break;
    if (!record(model) || model["visibility"] !== "list") continue;
    const slug = model["slug"];
    if (typeof slug !== "string" || seen.has(slug)) continue;
    const entry = option(slug, model["display_name"]);
    if (!entry) continue;
    seen.add(entry.id);
    const levels = model["supported_reasoning_levels"];
    if (!Array.isArray(levels)) {
      result.push(entry);
      continue;
    }
    const seenEfforts = new Set<string>();
    const efforts: string[] = [];
    for (const level of levels) {
      if (efforts.length >= LIMIT) break;
      if (!record(level)) continue;
      const effort = level["effort"];
      if (typeof effort === "string" && !seenEfforts.has(effort) && MODEL_ID_RE.test(effort)) {
        seenEfforts.add(effort);
        efforts.push(effort);
      }
    }
    result.push({ ...entry, efforts });
  }
  return result;
}

function forEachAcpItem(raw: unknown, visit: (item: Record<string, unknown>) => boolean): void {
  if (!Array.isArray(raw)) return;
  for (const item of raw) {
    if (!record(item)) continue;
    const nested = item["options"];
    if (Array.isArray(nested)) {
      for (const child of nested) {
        if (record(child) && !visit(child)) return;
      }
    } else if (!visit(item)) {
      return;
    }
  }
}

function acpModelOptions(raw: unknown): ModelOption[] {
  const seen = new Set<string>();
  const result: ModelOption[] = [];
  forEachAcpItem(raw, (item) => {
    const id = item["value"] ?? item["modelId"];
    if (typeof id !== "string" || seen.has(id)) return true;
    const entry = option(id, item["name"]);
    if (!entry) return true;
    seen.add(entry.id);
    if (entry.id !== "default") {
      result.push(entry);
    }
    return seen.size < LIMIT;
  });
  return result;
}

function acpEffortIds(raw: unknown): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  forEachAcpItem(raw, (item) => {
    const id = item["value"] ?? item["modelId"];
    if (typeof id !== "string" || seen.has(id) || !MODEL_ID_RE.test(id)) return true;
    seen.add(id);
    if (id !== "default") {
      result.push(id);
    }
    return seen.size < LIMIT;
  });
  return result;
}

export function withSessionModels(
  base: ModelCatalog,
  session?: { engine: EngineId; models: unknown; efforts: unknown; currentModel?: unknown },
): ModelCatalog {
  if (!session) return base;
  const { engine } = session;
  const models = acpModelOptions(session.models);
  const efforts = acpEffortIds(session.efforts);
  if (!models.length && !efforts.length) return base;

  const baseModels = base[engine]?.models;
  if (
    engine === "claude" &&
    models.some((item) => item.id === "opus" && item.label === "Opus 5.5")
  ) {
    // 旧 SDK は選択後にだけ明示 ID をそのまま表示名にして返す。
    const index = models.findIndex((model) => model.id === OPUS_56.id);
    if (index >= 0 && models[index]?.label === OPUS_56.id) {
      models[index] = OPUS_56;
    } else if (index < 0 && models.length < LIMIT) {
      models.unshift(OPUS_56);
    }
  }
  const hasCodexCurrentEfforts =
    engine === "codex" && efforts.length > 0 && typeof session.currentModel === "string";

  let mergedModels: readonly ModelOption[];
  if (models.length === 0) {
    if (!baseModels || baseModels.length === 0) {
      mergedModels = [];
    } else if (!hasCodexCurrentEfforts) {
      mergedModels = baseModels;
    } else {
      let updated: ModelOption[] | undefined;
      for (let i = 0; i < baseModels.length; i += 1) {
        const item = baseModels[i] as ModelOption;
        if (item.id === session.currentModel) {
          updated ??= baseModels.slice();
          updated[i] = { ...item, efforts };
        }
      }
      mergedModels = updated ?? baseModels;
    }
  } else {
    let baseEffortsById: Map<string, readonly string[]> | undefined;
    if (engine !== "claude" && baseModels && baseModels.length > 0) {
      for (const other of baseModels) {
        if (other.efforts) {
          baseEffortsById ??= new Map();
          if (!baseEffortsById.has(other.id)) {
            baseEffortsById.set(other.id, other.efforts);
          }
        }
      }
    }
    mergedModels = models.map((item) => {
      const levels =
        hasCodexCurrentEfforts && item.id === session.currentModel
          ? efforts
          : baseEffortsById?.get(item.id);
      return levels ? { ...item, efforts: levels } : item;
    });
  }

  return {
    ...base,
    [engine]: {
      models: mergedModels,
      ...(efforts.length ? { efforts } : {}),
    },
  };
}

async function readCodexCacheFile(cachePath: string): Promise<ModelOption[]> {
  try {
    const info = await stat(cachePath, { bigint: true });
    if (
      cachedCodexFile &&
      cachedCodexFile.path === cachePath &&
      cachedCodexFile.dev === info.dev &&
      cachedCodexFile.ino === info.ino &&
      cachedCodexFile.size === info.size &&
      cachedCodexFile.mtimeNs === info.mtimeNs &&
      cachedCodexFile.ctimeNs === info.ctimeNs
    ) {
      return cachedCodexFile.models;
    }
    const handle = await open(cachePath, "r");
    let before: Awaited<ReturnType<typeof handle.stat>>;
    let after: Awaited<ReturnType<typeof handle.stat>>;
    let text: string;
    try {
      before = await handle.stat({ bigint: true });
      text = await handle.readFile("utf8");
      after = await handle.stat({ bigint: true });
    } finally {
      await handle.close();
    }
    const models = codexModels(JSON.parse(text));
    if (
      models.length > 0 &&
      before.dev === after.dev &&
      before.ino === after.ino &&
      before.size === after.size &&
      before.mtimeNs === after.mtimeNs &&
      before.ctimeNs === after.ctimeNs
    ) {
      cachedCodexFile = {
        path: cachePath,
        dev: after.dev,
        ino: after.ino,
        size: after.size,
        mtimeNs: after.mtimeNs,
        ctimeNs: after.ctimeNs,
        models,
      };
    } else if (cachedCodexFile?.path === cachePath) {
      cachedCodexFile = undefined;
    }
    return models;
  } catch {
    if (cachedCodexFile?.path === cachePath) {
      cachedCodexFile = undefined;
    }
    return [];
  }
}

class BusyCliDeferredError extends Error {
  constructor() {
    super("CLI model probe deferred while engine is busy");
  }
}

async function readCliModels(
  engine: "codex" | "antigravity" | "grok",
  runCli: typeof execCliUsageCommand = execCliUsageCommand,
) {
  try {
    if (engine === "codex") {
      const { stdout } = await runCli("codex", ["debug", "models", "--bundled"], {
        cwd: homedir(),
        timeoutMs: 4_000,
        maxBuffer: 4 * 1024 * 1024,
        sigkillGraceMs: 500,
      });
      return codexModels(JSON.parse(stdout));
    }
    const { stdout } = await runCli(engine === "antigravity" ? "agy" : "grok", ["models"], {
      cwd: homedir(),
      // Keep strictly below apps/web ws-client loadModels 8,000ms deadline.
      timeoutMs: 6_500,
      maxBuffer: 128 * 1024,
      sigkillGraceMs: 500,
    });
    return cliModels(engine, stdout);
  } catch {
    // CLI がない場合や未ログインでも、他のエンジンの選択を妨げない。
    return [];
  }
}

export interface CreateModelCatalogOptions {
  readonly isEngineBusy?: (engine: EngineId) => boolean;
  readonly ttlMs?: number;
  readonly runCli?: typeof execCliUsageCommand;
}

/** 一覧を開いたときだけ取得する。同時要求をまとめ、会話ごとの候補はキャッシュしない。 */
export function createModelCatalog(
  load?: (engine: "codex" | "antigravity" | "grok") => Promise<ModelOption[]>,
  options?: CreateModelCatalogOptions,
) {
  const ttlMs = options?.ttlMs ?? 60_000;
  const isEngineBusy = options?.isEngineBusy;
  const runCli = options?.runCli ?? execCliUsageCommand;
  const cache = new Map<EngineId, { expires: number; pending: Promise<ModelCatalog> }>();
  const lastNonEmpty = new Map<EngineId, ModelCatalog>();
  return (engine: EngineId): Promise<ModelCatalog> => {
    if (engine === "claude") return CLAUDE_CATALOG;
    const now = Date.now();
    const cached = cache.get(engine);
    if (cached && cached.expires > now) return cached.pending;

    const pending = (async (): Promise<ModelOption[]> => {
      if (load === undefined && engine === "codex") {
        const home = process.env["CODEX_HOME"] || join(homedir(), ".codex");
        const cachedModels = await readCodexCacheFile(join(home, "models_cache.json"));
        if (cachedModels.length > 0) {
          return cachedModels;
        }
      }
      if (isEngineBusy?.(engine)) {
        throw new BusyCliDeferredError();
      }
      return load ? load(engine) : readCliModels(engine, runCli);
    })().then(
      (models) => {
        const result: ModelCatalog = { [engine]: { models } };
        if (models.length > 0) {
          lastNonEmpty.set(engine, result);
        }
        return result;
      },
      (err) => {
        if (cache.get(engine)?.pending === pending) {
          cache.delete(engine);
        }
        if (err instanceof BusyCliDeferredError) {
          return lastNonEmpty.get(engine) ?? { [engine]: { models: [] } };
        }
        throw err;
      },
    );
    cache.set(engine, { expires: now + ttlMs, pending });
    return pending;
  };
}
