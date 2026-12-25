import {
  ALL_ENGINE_IDS,
  type EngineId,
  type ModelCatalog,
  type ModelOption,
} from "@anyprojects/contracts";
import { ENGINE_META } from "./components/EngineBadge.js";
import { t as tr } from "./i18n/index.js";

export type LoadModels = (
  engine: EngineId,
  threadId?: string,
  forceRefresh?: boolean,
) => Promise<ModelCatalog>;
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
const opus56: ModelOption = Object.freeze({ id: "claude-opus-5-6", label: "Claude Opus 5.6" });
const OPUS_56_LABEL = /\bopus[\s-]*5[.-]6\b/i;
const claudeDefaultModels: readonly ModelOption[] = Object.freeze([
  opus56,
  ...["Opus", "Sonnet", "Haiku", "Fable"].map((label) =>
    Object.freeze({ id: label.toLowerCase(), label }),
  ),
]);
const commonEfforts = Object.freeze(["low", "medium", "high", "xhigh"]);
const claudeCommonEfforts = Object.freeze([...commonEfforts, "max"]);
const VARIANT_EFFORTS = Object.freeze(["none", ...claudeCommonEfforts]);
const VARIANT_EFFORT_INDEX = new Map<string, number>(
  VARIANT_EFFORTS.map((effort, index) => [effort, index]),
);
const VALID_ENGINE_IDS = new Set<string>(ALL_ENGINE_IDS);
const COMPACT_STRIP_RE = /[-_.\s]/g;
const TOKEN_COMPACT_RE = /[-_.]/g;
const SPLIT_WS_RE = /\s+/;
const ENGINE_SEARCH_SUFFIX: Record<EngineId, string> = {
  claude: `${ENGINE_META.claude.label.toLowerCase()} claude`,
  codex: `${ENGINE_META.codex.label.toLowerCase()} codex`,
  antigravity: `${ENGINE_META.antigravity.label.toLowerCase()} antigravity`,
  grok: `${ENGINE_META.grok.label.toLowerCase()} grok`,
};

interface OptionSearchEntry {
  readonly engine: EngineId;
  readonly id: string;
  readonly label: string;
  readonly lowerId: string;
  readonly lowerLabel: string;
  readonly text: string;
  compact: string | undefined;
  readonly key: string;
  readonly variantEffort: string | undefined;
}

const optionSearchCache = new WeakMap<ModelOption, OptionSearchEntry>();

// ACP は明示 ID を opus に解決する。表示名が一致する場合だけ検索と重複判定で同一視する。
function pickerModelId(engine: EngineId, id: string | null, label: string) {
  return engine === "claude" && id === "opus" && OPUS_56_LABEL.test(label) ? opus56.id : id;
}

function getOptionSearchEntry(engine: EngineId, item: ModelOption): OptionSearchEntry {
  const cached = optionSearchCache.get(item);
  if (cached && cached.engine === engine && cached.id === item.id && cached.label === item.label) {
    return cached;
  }
  const pickerId = pickerModelId(engine, item.id, item.label);
  const lowerId = item.id.toLowerCase();
  const lowerLabel = item.label.toLowerCase();
  const variant = modelVariant(engine, item.id);
  const entry: OptionSearchEntry = {
    engine,
    id: item.id,
    label: item.label,
    lowerId,
    lowerLabel,
    text: `${pickerId === item.id ? lowerId : pickerId} ${lowerLabel} ${ENGINE_SEARCH_SUFFIX[engine]}`,
    compact: undefined,
    key: variant ? `${engine}:1:${variant.base}` : `${engine}:2:${pickerId}`,
    variantEffort: variant?.effort,
  };
  optionSearchCache.set(item, entry);
  return entry;
}

function validEfforts(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > 128) return false;
  for (let i = 0; i < value.length; i += 1) {
    const v = value[i];
    if (typeof v !== "string" || v.length > 160) return false;
  }
  return true;
}

export function isModelCatalog(value: unknown): value is ModelCatalog {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    if (!VALID_ENGINE_IDS.has(key)) return false;
    const group = record[key] as
      | {
          models?: unknown;
          efforts?: unknown;
          defaultModel?: unknown;
          fetchFailed?: unknown;
          routingAuthoritative?: unknown;
        }
      | null
      | undefined;
    if (!group || !Array.isArray(group.models) || group.models.length > 128) return false;
    if (group.fetchFailed !== undefined && typeof group.fetchFailed !== "boolean") return false;
    if (group.routingAuthoritative !== undefined && typeof group.routingAuthoritative !== "boolean")
      return false;
    if (
      group.defaultModel != null &&
      (typeof group.defaultModel !== "string" ||
        !/^[a-z0-9][a-z0-9_./:+@[\]-]{0,159}$/i.test(group.defaultModel))
    )
      return false;
    if (!validEfforts(group.efforts)) return false;
    const models = group.models as ModelOption[];
    for (let i = 0; i < models.length; i += 1) {
      const m = models[i];
      if (
        !m ||
        typeof m.id !== "string" ||
        m.id.length === 0 ||
        m.id.length > 160 ||
        typeof m.label !== "string" ||
        m.label.length > 160 ||
        !validEfforts(m.efforts)
      ) {
        return false;
      }
    }
  }
  return true;
}

// Antigravity の一部では強度もモデル ID の一部になっている。
export function modelVariant(engine: EngineId, id: string | null) {
  if (engine !== "antigravity" || !id) return;
  const dash = id.lastIndexOf("-");
  if (dash <= 0) return;
  const effort = id.slice(dash + 1);
  if (!VARIANT_EFFORT_INDEX.has(effort)) return;
  for (let i = 0; i < dash; i += 1) {
    const code = id.charCodeAt(i);
    if (code === 10 || code === 13 || code === 0x2028 || code === 0x2029) {
      return;
    }
  }
  return { base: id.slice(0, dash), effort };
}

function modelKey(engine: EngineId, id: string | null): string {
  if (id === null) return `${engine}:0`;
  const variant = modelVariant(engine, id);
  return variant ? `${engine}:1:${variant.base}` : `${engine}:2:${id}`;
}

export function rememberModel(history: readonly ModelChoice[], choice: ModelChoice) {
  if (!choice.model) return history;
  const key = modelKey(choice.engine, choice.model);
  const next: ModelChoice[] = [choice];
  for (let i = 0; i < history.length && next.length < 6; i += 1) {
    const prev = history[i];
    if (prev && modelKey(prev.engine, prev.model) !== key) {
      next.push(prev);
    }
  }
  return next;
}

export function mergeModelCatalog(
  previous: ModelCatalog,
  engine: EngineId,
  response: ModelCatalog,
): ModelCatalog {
  const group = response[engine];
  // 旧サーバーの Claude は空の応答で組み込み候補を使う。
  if (!group && engine === "claude") return { ...previous, claude: { models: [] } };
  const prior = previous[engine];
  if (
    !group ||
    (!group.models.length && (group.fetchFailed || (engine !== "claude" && prior?.models.length)))
  ) {
    // 失敗後に残す候補は表示用。サーバーも経路判定に使わないため、印は引き継がない。
    const { routingAuthoritative: _, ...retained } = prior ?? { models: [] };
    return {
      ...previous,
      [engine]: {
        ...retained,
        ...(group?.defaultModel !== undefined ? { defaultModel: group.defaultModel } : {}),
        fetchFailed: true,
      },
    };
  }
  return { ...previous, [engine]: group };
}

export function choicesFor(catalog: ModelCatalog, engine: EngineId) {
  const available = catalog[engine]?.models;
  return available?.length ? available : engine === "claude" ? claudeDefaultModels : [];
}

export function defaultModelLabel(catalog: ModelCatalog, engine: EngineId) {
  const id = catalog[engine]?.defaultModel;
  return id
    ? tr("Default ({p0})", {
        p0: choicesFor(catalog, engine).find((m) => m.id === id)?.label ?? id,
      })
    : tr("Default (Auto-selected by CLI)");
}

export function effortName(id: string | null) {
  if (!id) return tr("Default");
  if (id === "xhigh") return tr("Extra high");
  if (id === "low") return tr("Low");
  if (id === "medium") return tr("Medium");
  if (id === "high") return tr("High");
  if (id === "minimal") return tr("Minimal");
  if (id === "max") return tr("Max");
  return id.charAt(0).toUpperCase() + id.slice(1);
}

export function effortsFor(catalog: ModelCatalog, engine: EngineId, model: string | null) {
  const choices = choicesFor(catalog, engine);
  let option: ModelOption | undefined;
  if (model !== null) {
    for (let i = 0; i < choices.length; i += 1) {
      const item = choices[i];
      if (item && item.id === model) {
        option = item;
        break;
      }
    }
  }
  return (
    option?.efforts ??
    catalog[engine]?.efforts ??
    (engine === "claude" ? claudeCommonEfforts : commonEfforts)
  );
}

// Antigravity は強度別の ID を提示する。実在する組合せだけを表示する。
export function variantsFor(catalog: ModelCatalog, choice: ModelChoice) {
  const variant = modelVariant(choice.engine, choice.model);
  if (!variant || choice.effort) return [];
  const items = choicesFor(catalog, choice.engine);
  const prefix = `${variant.base}-`;
  const prefixLen = prefix.length;
  let hasExact = false;
  const slots: Array<{ effort: string; model: ModelOption } | undefined> = new Array(
    VARIANT_EFFORTS.length,
  );
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item) continue;
    if (item.id === choice.model) hasExact = true;
    if (item.id.length > prefixLen && item.id.startsWith(prefix)) {
      const effort = item.id.slice(prefixLen);
      const slot = VARIANT_EFFORT_INDEX.get(effort);
      if (slot !== undefined && slots[slot] === undefined) {
        slots[slot] = { effort, model: item };
      }
    }
  }
  if (!hasExact) return [];
  const result: Array<{ effort: string; model: ModelOption }> = [];
  for (let i = 0; i < slots.length; i += 1) {
    const entry = slots[i];
    if (entry) result.push(entry);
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
  const validateEffort =
    catalog[engine] !== undefined || (engine === "claude" && model === opus56.id);
  return {
    ...next,
    effort:
      effort && (!validateEffort || effortsFor(catalog, engine, model).includes(effort))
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

interface SearchToken {
  readonly token: string;
  readonly compact: string;
}

function matchesSearchEntry(entry: OptionSearchEntry, tokens: readonly SearchToken[]): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (!t) continue;
    if (entry.text.includes(t.token)) continue;
    if (!t.compact) return false;
    if (entry.compact === undefined) {
      entry.compact = entry.text.replace(COMPACT_STRIP_RE, "");
    }
    if (!entry.compact.includes(t.compact)) return false;
  }
  return true;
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
  const hasTerm = term.length > 0;
  let tokens: SearchToken[] | undefined;
  if (hasTerm) {
    const rawTokens = term.split(SPLIT_WS_RE);
    tokens = [];
    for (let i = 0; i < rawTokens.length; i += 1) {
      const token = rawTokens[i];
      if (token) {
        tokens.push({ token, compact: token.replace(TOKEN_COMPACT_RE, "") });
      }
    }
  }
  const hasTokens = tokens !== undefined && tokens.length > 0;
  const rows: ModelRow[] = [];
  const exactRows: ModelRow[] | null = hasTerm ? [] : null;
  const keys = new Set<string>();

  const addRaw = (row: ModelRow) => {
    const pickerId = pickerModelId(row.engine, row.id, row.label);
    const key = modelKey(row.engine, pickerId);
    if (keys.has(key)) return;
    if (hasTokens && tokens) {
      const lowerId = row.id
        ? row.id.toLowerCase()
        : `default 既定 ${catalog[row.engine]?.defaultModel?.toLowerCase() ?? ""}`;
      const lowerLabel = row.label.toLowerCase();
      const text = `${pickerId === row.id ? lowerId : pickerId} ${lowerLabel} ${ENGINE_SEARCH_SUFFIX[row.engine]}`;
      let compact: string | undefined;
      for (let i = 0; i < tokens.length; i += 1) {
        const t = tokens[i];
        if (!t) continue;
        if (text.includes(t.token)) continue;
        if (!t.compact) return;
        if (compact === undefined) {
          compact = text.replace(COMPACT_STRIP_RE, "");
        }
        if (!compact.includes(t.compact)) return;
      }
      keys.add(key);
      if (exactRows && (lowerId === term || lowerLabel === term)) {
        exactRows.push(row);
      } else {
        rows.push(row);
      }
      return;
    }
    keys.add(key);
    rows.push(row);
  };

  const addOption = (e: EngineId, item: ModelOption, entry: OptionSearchEntry) => {
    if (keys.has(entry.key)) return;
    if (hasTokens && tokens) {
      if (!matchesSearchEntry(entry, tokens)) return;
      keys.add(entry.key);
      const row: ModelRow = { engine: e, ...item };
      if (exactRows && (entry.lowerId === term || entry.lowerLabel === term)) {
        exactRows.push(row);
      } else {
        rows.push(row);
      }
      return;
    }
    keys.add(entry.key);
    rows.push({ engine: e, ...item });
  };

  let labelMaps: Partial<Record<EngineId, Map<string, string>>> | undefined;
  const known = (e: EngineId, id: string): string => {
    const choices = choicesFor(catalog, e);
    const fallback = e === "claude" && id === opus56.id ? opus56.label : id;
    if (choices.length <= 8) {
      for (let i = 0; i < choices.length; i += 1) {
        const item = choices[i];
        if (item && item.id === id) return item.label;
      }
      return fallback;
    }
    if (!labelMaps) labelMaps = {};
    let map = labelMaps[e];
    if (!map) {
      map = new Map<string, string>();
      for (let i = 0; i < choices.length; i += 1) {
        const item = choices[i];
        if (item) map.set(item.id, item.label);
      }
      labelMaps[e] = map;
    }
    return map.get(id) ?? fallback;
  };

  const choiceKey = ({ engine, model }: ModelChoice) =>
    modelKey(engine, model === "opus" ? pickerModelId(engine, model, known(engine, model)) : model);
  const currentKey = choiceKey(current);
  for (let i = 0; i < history.length; i += 1) {
    const recent = history[i];
    if (!recent) continue;
    if (!hasTerm && engine !== current.engine && recent.engine !== engine) continue;
    if (!recent.model || choiceKey(recent) === currentKey) continue;
    if (!hasTokens && rows.length >= 2) break;
    addRaw({
      engine: recent.engine,
      id: recent.model,
      label: known(recent.engine, recent.model),
      recent,
    });
  }

  const engines = hasTokens ? ALL_ENGINE_IDS : [engine];
  for (let ei = 0; ei < engines.length; ei += 1) {
    const e = engines[ei];
    if (!e) continue;
    addRaw({ engine: e, id: null, label: defaultModelLabel(catalog, e) });
    const selected = current.engine === e ? current.model : e === engine ? remembered : null;
    if (selected) addRaw({ engine: e, id: selected, label: known(e, selected) });
    const choices = choicesFor(catalog, e);
    if (choices.length === 0) continue;
    // 同系統は現在の強度を優先する。検索に一致しない場合は別の強度も探す。
    const level = modelVariant(e, selected ?? null)?.effort;
    if (level) {
      for (let i = 0; i < choices.length; i += 1) {
        const item = choices[i];
        if (!item) continue;
        const entry = getOptionSearchEntry(e, item);
        if (entry.variantEffort === level) addOption(e, item, entry);
      }
    }
    for (let i = 0; i < choices.length; i += 1) {
      const item = choices[i];
      if (!item) continue;
      addOption(e, item, getOptionSearchEntry(e, item));
    }
  }
  if (exactRows && exactRows.length > 0) {
    return exactRows.concat(rows);
  }
  return rows;
}
