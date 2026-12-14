import {
  ALL_ENGINE_IDS,
  type EngineId,
  type ModelCatalog,
  type ModelOption,
} from "@anyprojects/contracts";
import { ENGINE_META } from "./components/EngineBadge.js";

export type LoadModels = (engine: EngineId, threadId?: string) => Promise<ModelCatalog>;
export interface ModelChoice {
  readonly engine: EngineId;
  readonly model: string | null;
  readonly effort: string | null;
}

export interface ModelHistory {
  readonly connected: boolean;
  readonly recent: readonly ModelChoice[];
  readonly load: LoadModels;
}

export const SHORT_NAMES = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  grok: "Grok",
};
const aliases: readonly ModelOption[] = ["Opus", "Sonnet", "Haiku", "Fable"].map((label) => ({
  id: label.toLowerCase(),
  label,
}));
const commonEfforts = ["low", "medium", "high", "xhigh"];

function validEfforts(value: unknown) {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length <= 128 &&
      value.every((v) => typeof v === "string" && v.length <= 160))
  );
}

export function isModelCatalog(value: unknown): value is ModelCatalog {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(
    ([key, group]) =>
      ALL_ENGINE_IDS.includes(key as EngineId) &&
      group &&
      Array.isArray(group.models) &&
      group.models.length <= 128 &&
      validEfforts(group.efforts) &&
      group.models.every(
        (m: ModelOption) =>
          m &&
          typeof m.id === "string" &&
          m.id.length > 0 &&
          m.id.length <= 160 &&
          typeof m.label === "string" &&
          m.label.length <= 160 &&
          validEfforts(m.efforts),
      ),
  );
}

// Antigravity の一部では強度もモデル ID の一部になっている。
export function modelVariant(engine: EngineId, id: string | null) {
  if (engine !== "antigravity" || !id) return;
  const match = /^(.+)-(none|low|medium|high|xhigh|max)$/.exec(id);
  if (match?.[1] && match[2]) return { base: match[1], effort: match[2] };
}

function modelKey(engine: EngineId, id: string | null) {
  const variant = modelVariant(engine, id);
  return JSON.stringify([engine, variant ? [variant.base] : id]);
}

export function rememberModel(history: readonly ModelChoice[], choice: ModelChoice) {
  if (!choice.model) return history;
  const key = modelKey(choice.engine, choice.model);
  return [choice, ...history.filter((prev) => modelKey(prev.engine, prev.model) !== key)].slice(
    0,
    6,
  );
}

export function choicesFor(catalog: ModelCatalog, engine: EngineId) {
  const available = catalog[engine]?.models;
  return available?.length ? available : engine === "claude" ? aliases : [];
}

export function effortName(id: string | null) {
  if (!id) return "Default";
  if (id === "xhigh") return "Extra high";
  return id.charAt(0).toUpperCase() + id.slice(1);
}

export function effortsFor(catalog: ModelCatalog, engine: EngineId, model: string | null) {
  const option = choicesFor(catalog, engine).find((item) => item.id === model);
  return (
    option?.efforts ??
    catalog[engine]?.efforts ??
    (engine === "claude" ? [...commonEfforts, "max"] : commonEfforts)
  );
}

// Antigravity は強度別の ID を提示する。実在する組合せだけを表示する。
export function variantsFor(catalog: ModelCatalog, choice: ModelChoice) {
  const variant = modelVariant(choice.engine, choice.model);
  if (!variant || choice.effort) return [];
  const items = choicesFor(catalog, choice.engine);
  if (!items.some((item) => item.id === choice.model)) return [];
  const result = [];
  for (const effort of ["none", ...commonEfforts, "max"]) {
    const model = items.find((item) => item.id === `${variant.base}-${effort}`);
    if (model) result.push({ effort, model });
  }
  return result;
}

export function modelChoice(
  catalog: ModelCatalog,
  engine: EngineId,
  model: string | null,
  effort: string | null,
): ModelChoice {
  const next = { engine, model, effort: null };
  if (!model || modelVariant(engine, model)) return next;
  return {
    ...next,
    effort:
      effort && (!catalog[engine] || effortsFor(catalog, engine, model).includes(effort))
        ? effort
        : null,
  };
}

export interface ModelRow {
  engine: EngineId;
  id: string | null;
  label: string;
  recent?: ModelChoice;
}

export function modelRows(
  catalog: ModelCatalog,
  engine: EngineId,
  query: string,
  current: ModelChoice,
  history: readonly ModelChoice[],
  remembered?: string | null,
): ModelRow[] {
  const term = query.trim().toLowerCase();
  const tokens = term
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => ({
      token,
      compact: token.replace(/[-_.]/g, ""),
    }));
  const rows: ModelRow[] = [];
  const keys = new Set<string>();
  const add = (row: ModelRow) => {
    const key = modelKey(row.engine, row.id);
    if (keys.has(key)) return;
    const text = [row.id, row.label, ENGINE_META[row.engine].label, row.engine]
      .join(" ")
      .toLowerCase();
    const compact = text.replace(/[-_.\s]/g, "");
    if (!tokens.every((t) => text.includes(t.token) || (t.compact && compact.includes(t.compact))))
      return;
    keys.add(key);
    rows.push(row);
  };
  const known = (e: EngineId, id: string) =>
    choicesFor(catalog, e).find((m) => m.id === id)?.label ?? id;
  const currentKey = modelKey(current.engine, current.model);
  for (const recent of history) {
    if (!term && engine !== current.engine && recent.engine !== engine) continue;
    if (!recent.model || modelKey(recent.engine, recent.model) === currentKey) continue;
    if (!tokens.length && rows.length >= 2) break;
    add({
      engine: recent.engine,
      id: recent.model,
      label: known(recent.engine, recent.model),
      recent,
    });
  }
  for (const e of tokens.length ? ALL_ENGINE_IDS : [engine]) {
    add({ engine: e, id: null, label: `${SHORT_NAMES[e]} default` });
    const selected = current.engine === e ? current.model : e === engine ? remembered : null;
    if (selected) add({ engine: e, id: selected, label: known(e, selected) });
    const choices = choicesFor(catalog, e);
    // 同系統は現在の強度を優先する。検索に一致しない場合は別の強度も探す。
    const level = modelVariant(e, selected ?? null)?.effort;
    if (level) {
      for (const item of choices) {
        if (modelVariant(e, item.id)?.effort === level) add({ engine: e, ...item });
      }
    }
    for (const item of choices) add({ engine: e, ...item });
  }
  if (term) {
    const exact = (row: ModelRow) =>
      row.id?.toLowerCase() === term || row.label.toLowerCase() === term;
    rows.sort((a, b) => Number(exact(b)) - Number(exact(a)));
  }
  return rows;
}
