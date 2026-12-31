import { ALL_ENGINE_IDS, type SharedContextDocName } from "@anyprojects/contracts";
import type {
  AppliedEngineConfig,
  EngineModelDraft,
  SwitchEngineInput,
} from "./components/ChatTimeline.js";
import type { PullRequestDraftState } from "./components/DiffViewer.js";
import type { RightPaneTab } from "./components/RightInspector.js";
import type {
  ArchEditSectionDraftState,
  ArchNewSectionDraftState,
  ContextEntryDraftState,
  GoalDraftState,
  RuleDraftState,
} from "./components/SharedContextPanel.js";
import type { TaskBoardViewMode } from "./components/TaskBoard.js";
import { isMobileShell } from "./mobile-bridge.js";
import type { ModelChoice } from "./model-options.js";

export const UI_SESSION_STORAGE_KEY = "anyprojects.ui.session.v1";
export const MOBILE_MODEL_PREFERENCES_KEY_PREFIX = "anyprojects.mobile.models.v1:";

export interface PersistedUiSessionState {
  readonly selectedProjectId?: string;
  readonly selectedThreadId?: string;
  readonly rightTab?: RightPaneTab;
  readonly selectedContextDoc?: SharedContextDocName;
  readonly taskViewMode?: TaskBoardViewMode;
  readonly taskShowCancelled?: boolean;
  readonly learnByThread?: Record<string, boolean>;
  readonly draftsByThread?: Record<string, string>;
  readonly recentModels?: readonly ModelChoice[];
  readonly chatOptions?: Record<string, SwitchEngineInput>;
  readonly goalDraftsByProject?: Record<string, GoalDraftState>;
  readonly prDraftsByKey?: Record<string, PullRequestDraftState>;
  readonly archNewByProject?: Record<string, ArchNewSectionDraftState>;
  readonly archEditByProject?: Record<string, ArchEditSectionDraftState>;
  readonly entryDraftsByKey?: Record<string, ContextEntryDraftState>;
  readonly ruleDraftsByProject?: Record<string, RuleDraftState>;
  readonly setupScriptDraftsByProject?: Record<string, string>;
  readonly modelDraftsByKey?: Record<string, EngineModelDraft>;
  readonly appliedConfigByKey?: Record<string, AppliedEngineConfig>;
}

const VALID_RIGHT_TABS = new Set<string>([
  "inspector",
  "tasks",
  "context",
  "diff",
  "verify",
  "subs",
  "remote",
  "settings",
]);
const VALID_CONTEXT_DOCS = new Set<string>(["goal", "architecture", "decisions", "discoveries"]);
const VALID_TASK_VIEWS = new Set<string>(["kanban", "list"]);
const VALID_ENGINE_IDS = new Set<string>(ALL_ENGINE_IDS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function setOwnProperty<T>(target: Record<string, T>, key: string, value: T): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function filterRecord<T>(
  raw: unknown,
  validate: (entry: unknown) => entry is T,
): Record<string, T> | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  const out: Record<string, T> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (validate(value)) {
      setOwnProperty(out, key, value);
    }
  }
  return out;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isGoalDraftState(value: unknown): value is GoalDraftState {
  return (
    isPlainRecord(value) &&
    typeof value["editing"] === "boolean" &&
    typeof value["heading"] === "string" &&
    typeof value["body"] === "string"
  );
}

function isPrDraftState(value: unknown): value is PullRequestDraftState {
  return (
    isPlainRecord(value) &&
    typeof value["title"] === "string" &&
    typeof value["body"] === "string" &&
    typeof value["baseBranch"] === "string" &&
    typeof value["draft"] === "boolean"
  );
}

function isArchNewSectionDraftState(value: unknown): value is ArchNewSectionDraftState {
  return (
    isPlainRecord(value) &&
    typeof value["open"] === "boolean" &&
    typeof value["sectionId"] === "string" &&
    typeof value["heading"] === "string" &&
    typeof value["body"] === "string"
  );
}

function isArchEditSectionDraftState(value: unknown): value is ArchEditSectionDraftState {
  return (
    isPlainRecord(value) &&
    typeof value["sectionId"] === "string" &&
    typeof value["heading"] === "string" &&
    typeof value["body"] === "string"
  );
}

function isContextEntryDraftState(value: unknown): value is ContextEntryDraftState {
  return (
    isPlainRecord(value) && typeof value["title"] === "string" && typeof value["body"] === "string"
  );
}

function isRuleDraftState(value: unknown): value is RuleDraftState {
  return (
    isPlainRecord(value) &&
    (value["destination"] === "decisions" || value["destination"] === "architecture") &&
    typeof value["sectionId"] === "string" &&
    typeof value["title"] === "string" &&
    typeof value["body"] === "string" &&
    (value["sourceThreadId"] === null || typeof value["sourceThreadId"] === "string")
  );
}

function isEngineModelDraft(value: unknown): value is EngineModelDraft {
  return (
    isPlainRecord(value) &&
    typeof value["model"] === "string" &&
    typeof value["effort"] === "string"
  );
}

function isChatOptions(value: unknown): value is SwitchEngineInput {
  return (
    isPlainRecord(value) &&
    typeof value["engine"] === "string" &&
    VALID_ENGINE_IDS.has(value["engine"]) &&
    (value["model"] == null || typeof value["model"] === "string") &&
    (value["effort"] == null || typeof value["effort"] === "string")
  );
}

function recentChoices(raw: unknown): ModelChoice[] | undefined {
  if (!Array.isArray(raw)) return;
  const out: ModelChoice[] = [];
  for (let i = 0; i < raw.length && out.length < 6; i += 1) {
    const entry: unknown = raw[i];
    if (isChatOptions(entry) && typeof entry.model === "string" && entry.effort !== undefined) {
      out.push({ engine: entry.engine, model: entry.model, effort: entry.effort });
    }
  }
  return out;
}

// デスクトップ版の新規チャット用。リモート端末や他のブラウザーセッションとは共有しない。
const MODEL_PREFERENCES_KEY = "anyprojects.desktop.models.v1";
type ModelPreferences = Pick<PersistedUiSessionState, "chatOptions" | "recentModels">;

function desktopOptions(raw: unknown): Record<string, ModelChoice> {
  const out: Record<string, ModelChoice> = {};
  if (!isPlainRecord(raw)) return out;
  for (const key in raw) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = raw[key];
    if (isChatOptions(value)) {
      setOwnProperty(out, key, {
        engine: value.engine,
        model: value.model ?? null,
        effort: value.effort ?? null,
      });
    }
  }
  return out;
}

export function loadDesktopModelPreferences(hostId: string): ModelPreferences {
  if (globalThis.location?.protocol !== "file:" || !hostId) return {};
  try {
    const scoped = globalThis.localStorage.getItem(`${MODEL_PREFERENCES_KEY}:${hostId}`);
    // 旧版へ戻せるよう、共通キーは local への初回コピー後も残す。
    const legacy =
      scoped === null && hostId === "local"
        ? globalThis.localStorage.getItem(MODEL_PREFERENCES_KEY)
        : null;
    const data: unknown = JSON.parse(scoped ?? legacy ?? "null");
    if (!isPlainRecord(data)) return {};
    const preferences = {
      chatOptions: desktopOptions(data["chatOptions"]),
      recentModels: recentChoices(data["recentModels"]) ?? [],
    };
    if (legacy !== null) saveDesktopModelPreferences(hostId, preferences);
    return preferences;
  } catch {
    return {};
  }
}

export function saveDesktopModelPreferences(hostId: string, state: ModelPreferences) {
  if (globalThis.location?.protocol !== "file:" || !hostId) return;
  try {
    // 入力中の文章や未確定のモデル ID は永続化しない。
    globalThis.localStorage.setItem(
      `${MODEL_PREFERENCES_KEY}:${hostId}`,
      JSON.stringify({
        chatOptions: desktopOptions(state.chatOptions),
        recentModels: recentChoices(state.recentModels) ?? [],
      }),
    );
  } catch {
    // 保存できない環境では、従来どおり画面セッション内でのみ保持する。
  }
}

export function clearDesktopModelPreferences(hostId: string): void {
  if (globalThis.location?.protocol !== "file:" || !hostId) return;
  try {
    globalThis.localStorage.removeItem(`${MODEL_PREFERENCES_KEY}:${hostId}`);
  } catch {
    // ストレージを利用できない場合もホストの削除は完了させる。
  }
}

function resolveDefaultLocalStorage(): Storage | null {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

type MobilePreferences = ModelPreferences & Pick<PersistedUiSessionState, "learnByThread">;
function learnSettings(raw: unknown) {
  return filterRecord(raw, (value): value is boolean => typeof value === "boolean");
}

export function loadMobileModelPreferences(
  hostId: string,
  storage?: Storage | null,
): MobilePreferences {
  const normalizedHostId = hostId.trim();
  if (!normalizedHostId) {
    return {};
  }
  const target = storage === undefined ? resolveDefaultLocalStorage() : storage;
  if (!target) {
    return {};
  }
  try {
    const raw = target.getItem(`${MOBILE_MODEL_PREFERENCES_KEY_PREFIX}${normalizedHostId}`);
    if (!raw) {
      return {};
    }
    const data: unknown = JSON.parse(raw);
    if (!isPlainRecord(data)) {
      return {};
    }
    return {
      learnByThread: learnSettings(data["learnByThread"]) ?? {},
      chatOptions: desktopOptions(data["chatOptions"]),
      recentModels: recentChoices(data["recentModels"]) ?? [],
    };
  } catch {
    return {};
  }
}

export function saveMobileModelPreferences(
  hostId: string,
  state: MobilePreferences,
  storage?: Storage | null,
): void {
  const normalizedHostId = hostId.trim();
  if (!normalizedHostId) {
    return;
  }
  const target = storage === undefined ? resolveDefaultLocalStorage() : storage;
  if (!target) {
    return;
  }
  try {
    // モバイルではモデル設定と学習モードの真偽値だけを保存し、下書き・引用・トークンは保存しない。
    target.setItem(
      `${MOBILE_MODEL_PREFERENCES_KEY_PREFIX}${normalizedHostId}`,
      JSON.stringify({
        learnByThread: learnSettings(state.learnByThread),
        chatOptions: desktopOptions(state.chatOptions),
        recentModels: recentChoices(state.recentModels) ?? [],
      }),
    );
  } catch {
    // Ignore quota or private-mode storage errors
  }
}

function isAppliedEngineConfig(value: unknown): value is AppliedEngineConfig {
  return (
    isPlainRecord(value) &&
    (value["model"] === null || typeof value["model"] === "string") &&
    (value["effort"] === null || typeof value["effort"] === "string")
  );
}

export type SpaceMotionMode = "live" | "eco";
const SPACE_MOTION_KEY = "anyprojects.ui.space.motion:";
export function loadSpaceMotion(hostId: string): SpaceMotionMode {
  try {
    const saved = resolveDefaultStorage()?.getItem(SPACE_MOTION_KEY + hostId);
    if (saved === "live" || saved === "eco") return saved;
  } catch {
    // 保存先を利用できない場合も OS の設定に従う。
  }
  return typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches
    ? "eco"
    : "live";
}

export function saveSpaceMotion(hostId: string, mode: SpaceMotionMode) {
  try {
    resolveDefaultStorage()?.setItem(SPACE_MOTION_KEY + hostId, mode);
  } catch {
    // ストレージが使えない場合も現在の表示には反映する。
  }
}

export type SpaceRendererMode = "3d" | "2d";
const SPACE_RENDERER_KEY = "anyprojects.ui.space.renderer:";
export function loadSpaceRenderer(hostId: string): SpaceRendererMode {
  try {
    return resolveDefaultStorage()?.getItem(SPACE_RENDERER_KEY + hostId) === "2d" ? "2d" : "3d";
  } catch {
    return "3d";
  }
}

export function saveSpaceRenderer(hostId: string, mode: SpaceRendererMode) {
  try {
    resolveDefaultStorage()?.setItem(SPACE_RENDERER_KEY + hostId, mode);
  } catch {
    // ストレージが使えない場合も現在の表示には反映する。
  }
}

function resolveDefaultStorage(): Storage | null {
  try {
    return typeof globalThis.sessionStorage !== "undefined" ? globalThis.sessionStorage : null;
  } catch {
    return null;
  }
}

export function loadPersistedUiSession(storage?: Storage | null): PersistedUiSessionState {
  if (isMobileShell()) {
    return {};
  }
  const target = storage === undefined ? resolveDefaultStorage() : storage;
  if (!target) {
    return {};
  }
  try {
    const raw = target.getItem(UI_SESSION_STORAGE_KEY);
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) {
      return {};
    }

    const learnByThread = learnSettings(parsed["learnByThread"]);
    const draftsByThread = filterRecord(parsed["draftsByThread"], isString);
    const chatOptions = filterRecord(parsed["chatOptions"], isChatOptions);
    const goalDraftsByProject = filterRecord(parsed["goalDraftsByProject"], isGoalDraftState);
    const prDraftsByKey = filterRecord(parsed["prDraftsByKey"], isPrDraftState);
    const archNewByProject = filterRecord(parsed["archNewByProject"], isArchNewSectionDraftState);
    const archEditByProject = filterRecord(
      parsed["archEditByProject"],
      isArchEditSectionDraftState,
    );
    const entryDraftsByKey = filterRecord(parsed["entryDraftsByKey"], isContextEntryDraftState);
    const ruleDraftsByProject = filterRecord(parsed["ruleDraftsByProject"], isRuleDraftState);
    const setupScriptDraftsByProject = filterRecord(parsed["setupScriptDraftsByProject"], isString);
    const recentModels = recentChoices(parsed["recentModels"]);
    const modelDraftsByKey = filterRecord(parsed["modelDraftsByKey"], isEngineModelDraft);
    const appliedConfigByKey = filterRecord(parsed["appliedConfigByKey"], isAppliedEngineConfig);

    return {
      ...(typeof parsed["selectedProjectId"] === "string"
        ? { selectedProjectId: parsed["selectedProjectId"] }
        : {}),
      ...(typeof parsed["selectedThreadId"] === "string"
        ? { selectedThreadId: parsed["selectedThreadId"] }
        : {}),
      ...(typeof parsed["rightTab"] === "string" && VALID_RIGHT_TABS.has(parsed["rightTab"])
        ? { rightTab: parsed["rightTab"] as RightPaneTab }
        : {}),
      ...(typeof parsed["selectedContextDoc"] === "string" &&
      VALID_CONTEXT_DOCS.has(parsed["selectedContextDoc"])
        ? { selectedContextDoc: parsed["selectedContextDoc"] as SharedContextDocName }
        : {}),
      ...(typeof parsed["taskViewMode"] === "string" && VALID_TASK_VIEWS.has(parsed["taskViewMode"])
        ? { taskViewMode: parsed["taskViewMode"] as TaskBoardViewMode }
        : {}),
      ...(typeof parsed["taskShowCancelled"] === "boolean"
        ? { taskShowCancelled: parsed["taskShowCancelled"] }
        : {}),
      ...(learnByThread !== undefined ? { learnByThread } : {}),
      ...(draftsByThread !== undefined ? { draftsByThread } : {}),
      ...(chatOptions !== undefined ? { chatOptions } : {}),
      ...(goalDraftsByProject !== undefined ? { goalDraftsByProject } : {}),
      ...(prDraftsByKey !== undefined ? { prDraftsByKey } : {}),
      ...(archNewByProject !== undefined ? { archNewByProject } : {}),
      ...(archEditByProject !== undefined ? { archEditByProject } : {}),
      ...(entryDraftsByKey !== undefined ? { entryDraftsByKey } : {}),
      ...(ruleDraftsByProject !== undefined ? { ruleDraftsByProject } : {}),
      ...(setupScriptDraftsByProject !== undefined ? { setupScriptDraftsByProject } : {}),
      ...(recentModels ? { recentModels } : {}),
      ...(modelDraftsByKey !== undefined ? { modelDraftsByKey } : {}),
      ...(appliedConfigByKey !== undefined ? { appliedConfigByKey } : {}),
    };
  } catch {
    return {};
  }
}

export function savePersistedUiSession(
  state: PersistedUiSessionState,
  storage?: Storage | null,
): void {
  if (isMobileShell()) {
    return;
  }
  const target = storage === undefined ? resolveDefaultStorage() : storage;
  if (!target) {
    return;
  }
  try {
    target.setItem(UI_SESSION_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore quota or private-mode storage errors
  }
}
