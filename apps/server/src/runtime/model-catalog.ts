import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { EngineId, ModelCatalog, ModelOption } from "@anyprojects/contracts";

const run = promisify(execFile);
const LIMIT = 128;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 候補に限定し、ログイン状態、パス、説明文、CLI の診断内容は転送しない。
function option(id: unknown, label: unknown): ModelOption | undefined {
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9_./:+@[\]-]{0,159}$/i.test(id)) return;
  const name = typeof label === "string" ? label.trim() : "";
  return { id, label: name && name.length <= 160 && !/\p{C}/u.test(name) ? name : id };
}

function distinct(options: (ModelOption | undefined)[]): ModelOption[] {
  const result = new Map<string, ModelOption>();
  for (const entry of options) {
    if (entry && !result.has(entry.id)) result.set(entry.id, entry);
    if (result.size >= LIMIT) break;
  }
  return [...result.values()];
}

export function cliModels(engine: "antigravity" | "grok", text: string) {
  return distinct(
    text.split(/\r?\n/).map((line) => {
      if (engine === "antigravity") {
        const [id, name] = line.split("\t");
        return name ? option(id, name) : undefined;
      }
      const id = /^\s*[-*]\s+(\S+)(?: \(default\))?\s*$/.exec(line)?.[1];
      return id !== "default" ? option(id, id) : undefined;
    }),
  );
}

export function codexModels(cache: unknown) {
  if (!record(cache) || !Array.isArray(cache["models"])) return [];
  return distinct(
    cache["models"].map((model: unknown) => {
      if (!record(model) || model["visibility"] !== "list") return undefined;
      const entry = option(model["slug"], model["display_name"]);
      if (!entry) return undefined;
      const levels = model["supported_reasoning_levels"];
      if (!Array.isArray(levels)) return entry;
      const efforts = distinct(
        levels.map((level: unknown) => (record(level) ? option(level["effort"], null) : undefined)),
      );
      return { ...entry, efforts: efforts.map((item) => item.id) };
    }),
  );
}

function acpOptions(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  const items = raw.flatMap((item: unknown) =>
    record(item) && Array.isArray(item["options"]) ? item["options"] : [item],
  );
  return distinct(
    items.map((item: unknown) =>
      record(item) ? option(item["value"] ?? item["modelId"], item["name"]) : undefined,
    ),
  );
}

export function withSessionModels(
  base: ModelCatalog,
  session?: { engine: EngineId; models: unknown; efforts: unknown; currentModel?: unknown },
): ModelCatalog {
  if (!session) return base;
  const { engine } = session;
  const models = acpOptions(session.models).filter((item) => item.id !== "default");
  const efforts = acpOptions(session.efforts)
    .map((item) => item.id)
    .filter((id) => id !== "default");
  if (!models.length && !efforts.length) return base;
  return {
    ...base,
    [engine]: {
      models: (models.length ? models : (base[engine]?.models ?? [])).map((item) => {
        const levels =
          engine === "codex" && efforts.length && item.id === session.currentModel
            ? efforts
            : base[engine]?.models.find((other) => other.id === item.id)?.efforts;
        return levels ? { ...item, efforts: levels } : item;
      }),
      ...(efforts.length ? { efforts } : {}),
    },
  };
}

async function readModels(engine: "codex" | "antigravity" | "grok") {
  try {
    if (engine === "codex") {
      const home = process.env["CODEX_HOME"] || join(homedir(), ".codex");
      const cached = await readFile(join(home, "models_cache.json"), "utf8")
        .then((text) => codexModels(JSON.parse(text)))
        .catch(() => []);
      if (cached.length) return cached;
      const { stdout } = await run("codex", ["debug", "models", "--bundled"], {
        cwd: homedir(),
        timeout: 4000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
      });
      return codexModels(JSON.parse(stdout));
    }
    const { stdout } = await run(engine === "antigravity" ? "agy" : "grok", ["models"], {
      cwd: homedir(),
      timeout: 6500,
      maxBuffer: 128 * 1024,
      encoding: "utf8",
    });
    return cliModels(engine, stdout);
  } catch {
    // CLI がない場合や未ログインでも、他のエンジンの選択を妨げない。
    return [];
  }
}

/** 一覧を開いたときだけ取得する。同時要求をまとめ、会話ごとの候補はキャッシュしない。 */
export function createModelCatalog(load = readModels) {
  const cache = new Map<EngineId, { expires: number; pending: Promise<ModelCatalog> }>();
  return (engine: EngineId): Promise<ModelCatalog> => {
    if (engine === "claude") return Promise.resolve({});
    const cached = cache.get(engine);
    if (cached && cached.expires > Date.now()) return cached.pending;
    const pending = load(engine).then((models) => ({ [engine]: { models } }));
    cache.set(engine, { expires: Date.now() + 60_000, pending });
    return pending;
  };
}
