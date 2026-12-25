import { open, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { execCliUsageCommand } from "@anyprojects/acp-adapters";
import type {
  AdvertisedModels,
  EngineId,
  EngineModels,
  ModelCatalog,
  ModelOption,
} from "@anyprojects/contracts";
import type { BinaryLease, EngineBinaryResolver } from "./engine-binary-resolver.js";

const LIMIT = 128;
const MODEL_ID_RE = /^[a-z0-9][a-z0-9_./:+@[\]-]{0,159}$/i;
const CONTROL_CHAR_RE = /\p{C}/u;
const GROK_LINE_RE = /^\s*[-*]\s+(\S+)(?: \(default\))?\s*$/;

export function resolvedModel(value: unknown): string | null {
  return typeof value === "string" &&
    !/^(?:default|auto|none|null)$/i.test(value) &&
    MODEL_ID_RE.test(value)
    ? value
    : null;
}

export function configuredModel(engine: "codex" | "claude", text: string): string | null {
  if (engine === "claude") {
    const settings: unknown = JSON.parse(text);
    return record(settings) ? resolvedModel(settings["model"]) : null;
  }
  // テーブルや複数行文字列の中の model は採用しない。
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[") || trimmed.includes('"""') || trimmed.includes("'".repeat(3)))
      break;
    const match = /^model\s*=\s*(["'])([^"']+)\1\s*(?:#.*)?$/.exec(trimmed);
    if (match) return resolvedModel(match[2]);
  }
  return null;
}

async function readConfiguredModel(engine: "codex" | "claude") {
  const path =
    engine === "codex"
      ? join(process.env["CODEX_HOME"] || join(homedir(), ".codex"), "config.toml")
      : join(process.env["CLAUDE_CONFIG_DIR"] || join(homedir(), ".claude"), "settings.json");
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > 1024 * 1024) return null;
    return configuredModel(engine, await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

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
  session?: {
    engine: EngineId;
    models: unknown;
    efforts: unknown;
    currentModel?: unknown;
    sessionDefaultModel?: string | null;
  },
): ModelCatalog {
  if (!session) return base;
  const { engine } = session;
  const models = acpModelOptions(session.models);
  const efforts = acpEffortIds(session.efforts);
  const defaultModel = base[engine]?.defaultModel ?? resolvedModel(session.sessionDefaultModel);
  if (!models.length && !efforts.length && !defaultModel) return base;

  const baseModels = base[engine]?.models;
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
    if (baseModels && baseModels.length > 0) {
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
      ...(defaultModel || base[engine]?.defaultModel === null ? { defaultModel } : {}),
      ...(!mergedModels.length && base[engine]?.fetchFailed ? { fetchFailed: true } : {}),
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
  binary?: BinaryLease,
) {
  try {
    if (binary?.source === "unresolved") return { models: [], fetchFailed: true };
    binary?.assertCurrent?.();
    if (engine === "codex") {
      const { stdout } = await runCli(
        binary?.executablePath ?? "codex",
        ["debug", "models", "--bundled"],
        {
          cwd: homedir(),
          ...(binary ? { envOverrides: binary.envOverrides } : {}),
          timeoutMs: 4_000,
          maxBuffer: 4 * 1024 * 1024,
          sigkillGraceMs: 500,
        },
      );
      return { models: codexModels(JSON.parse(stdout)) };
    }
    const { stdout } = await runCli(
      binary?.commandOverride ?? (engine === "antigravity" ? "agy" : "grok"),
      [...(binary?.commandArgs ?? []), "models"],
      {
        cwd: homedir(),
        // Keep strictly below apps/web ws-client loadModels 8,000ms deadline.
        ...(binary ? { envOverrides: binary.envOverrides } : {}),
        timeoutMs: 6_500,
        maxBuffer: 128 * 1024,
        sigkillGraceMs: 500,
      },
    );
    const models = cliModels(engine, stdout);
    const defaultModel =
      engine === "grok"
        ? resolvedModel(
            /^\s*Default model:\s*([^\s]+)\s*$/m.exec(stdout)?.[1] ??
              /^\s*[*-]\s+(\S+)\s+\(default\)\s*$/m.exec(stdout)?.[1],
          )
        : null;
    return { models, defaultModel };
  } catch {
    // CLI がない場合や未ログインでも、他のエンジンの選択を妨げない。
    return { models: [], fetchFailed: true };
  }
}

export interface CreateModelCatalogOptions {
  readonly binaryResolver?: EngineBinaryResolver;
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
  const cache = new Map<
    EngineId,
    { key: string | undefined; expires: number; result: ModelCatalog }
  >();
  const inflight = new Map<string, Promise<ModelCatalog>>();
  const generation = new Map<EngineId, string | undefined>();
  function lookup(
    engine: EngineId,
    binary?: BinaryLease,
    forceRefresh = false,
  ): Promise<ModelCatalog> {
    if (engine === "claude")
      return readConfiguredModel(engine).then((defaultModel) => ({
        claude: { models: [], defaultModel },
      }));
    const now = Date.now();
    const cached = cache.get(engine);
    const key = binary?.generationKey;
    const requestKey = JSON.stringify([engine, key]);
    generation.set(engine, key);
    const active = inflight.get(requestKey);
    if (active) return active;
    if (!forceRefresh && cached && cached.key === key && cached.expires > now)
      return Promise.resolve(cached.result);
    const previous = cached?.key === key ? cached?.result : undefined;
    if (cached) cache.delete(engine);
    let cacheable = true;

    const pending = (async (): Promise<EngineModels> => {
      if (load === undefined && engine === "codex") {
        const home = process.env["CODEX_HOME"] || join(homedir(), ".codex");
        const cachedModels = await readCodexCacheFile(join(home, "models_cache.json"));
        if (cachedModels.length > 0) {
          if (!binary && !forceRefresh) return { models: cachedModels };
          if (isEngineBusy?.(engine)) {
            cacheable = false;
            return { models: cachedModels };
          }
          // ローカルキャッシュには旧版由来の候補やアカウント固有の候補が混在する。
          const fresh = await readCliModels(engine, runCli, binary);
          const merged = new Map(fresh.models.map((model) => [model.id, model]));
          for (const model of cachedModels) if (!merged.has(model.id)) merged.set(model.id, model);
          return { models: [...merged.values()].slice(0, LIMIT) };
        }
      }
      if (isEngineBusy?.(engine)) {
        throw new BusyCliDeferredError();
      }
      return load ? { models: await load(engine) } : readCliModels(engine, runCli, binary);
    })()
      .then(
        async (group) => {
          const result: ModelCatalog = {
            [engine]:
              engine === "codex"
                ? { ...group, defaultModel: await readConfiguredModel(engine) }
                : group,
          };
          if (
            cacheable &&
            generation.get(engine) === key &&
            group.models.length &&
            !group.fetchFailed
          ) {
            cache.set(engine, { key, expires: Date.now() + ttlMs, result });
          }
          return result;
        },
        async (err) => {
          if (err instanceof BusyCliDeferredError) {
            if (previous) {
              if (generation.get(engine) === key)
                cache.set(engine, { key, expires: 0, result: previous });
              return previous;
            }
            if (engine === "codex")
              return { codex: { models: [], defaultModel: await readConfiguredModel(engine) } };
            return { [engine]: { models: [] } };
          }
          throw err;
        },
      )
      .finally(() => inflight.delete(requestKey));
    inflight.set(requestKey, pending);
    return pending;
  }
  const loadCatalog = (engine: EngineId, binary?: BinaryLease, forceRefresh?: boolean) => {
    if (!options?.binaryResolver || binary || engine === "claude")
      return lookup(engine, binary, forceRefresh);
    return options.binaryResolver
      .resolveForSession(engine)
      .then((lease) => lookup(engine, lease, forceRefresh).finally(lease.release));
  };
  return Object.assign(loadCatalog, {
    /**
     * 最後に取得できた一覧を同期的に返す。取得は始めず、期限切れでも直近の結果を使う。
     * 上限まで埋まった一覧は途中で切れている可能性があるため含めない。
     */
    getCachedAdvertisedModels(): AdvertisedModels {
      const out: Partial<Record<EngineId, readonly string[]>> = {};
      for (const [engine, { result }] of cache) {
        const models = result[engine]?.models ?? [];
        if (models.length > 0 && models.length < LIMIT) out[engine] = models.map(({ id }) => id);
      }
      return out;
    },
  });
}
