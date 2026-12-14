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
} from "./components/SharedContextPanel.js";
import type { TaskBoardViewMode } from "./components/TaskBoard.js";

export const UI_SESSION_STORAGE_KEY = "anyprojects.ui.session.v1";

export interface PersistedUiSessionState {
  readonly selectedProjectId?: string;
  readonly selectedThreadId?: string;
  readonly rightTab?: RightPaneTab;
  readonly selectedContextDoc?: SharedContextDocName;
  readonly taskViewMode?: TaskBoardViewMode;
  readonly taskShowCancelled?: boolean;
  readonly draftsByThread?: Record<string, string>;
  readonly chatOptions?: Record<string, SwitchEngineInput>;
  readonly goalDraftsByProject?: Record<string, GoalDraftState>;
  readonly prDraftsByKey?: Record<string, PullRequestDraftState>;
  readonly archNewByProject?: Record<string, ArchNewSectionDraftState>;
  readonly archEditByProject?: Record<string, ArchEditSectionDraftState>;
  readonly entryDraftsByKey?: Record<string, ContextEntryDraftState>;
  readonly setupScriptDraftsByProject?: Record<string, string>;
  readonly modelDraftsByKey?: Record<string, EngineModelDraft>;
  readonly appliedConfigByKey?: Record<string, AppliedEngineConfig>;
}

const VALID_RIGHT_TABS = new Set<string>([
  "inspector",
  "tasks",
  "context",
  "diff",
  "subs",
  "remote",
  "settings",
]);
const VALID_CONTEXT_DOCS = new Set<string>(["goal", "architecture", "decisions", "discoveries"]);
const VALID_TASK_VIEWS = new Set<string>(["kanban", "list"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
      out[key] = value;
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
    ALL_ENGINE_IDS.some((engine) => engine === value["engine"]) &&
    (value["model"] == null || typeof value["model"] === "string") &&
    (value["effort"] == null || typeof value["effort"] === "string")
  );
}

function isAppliedEngineConfig(value: unknown): value is AppliedEngineConfig {
  return (
    isPlainRecord(value) &&
    (value["model"] === null || typeof value["model"] === "string") &&
    (value["effort"] === null || typeof value["effort"] === "string")
  );
}

function resolveDefaultStorage(): Storage | null {
  try {
    return typeof globalThis.sessionStorage !== "undefined" ? globalThis.sessionStorage : null;
  } catch {
    return null;
  }
}

export function loadPersistedUiSession(storage?: Storage | null): PersistedUiSessionState {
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
    const setupScriptDraftsByProject = filterRecord(parsed["setupScriptDraftsByProject"], isString);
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
      ...(draftsByThread !== undefined ? { draftsByThread } : {}),
      ...(chatOptions !== undefined ? { chatOptions } : {}),
      ...(goalDraftsByProject !== undefined ? { goalDraftsByProject } : {}),
      ...(prDraftsByKey !== undefined ? { prDraftsByKey } : {}),
      ...(archNewByProject !== undefined ? { archNewByProject } : {}),
      ...(archEditByProject !== undefined ? { archEditByProject } : {}),
      ...(entryDraftsByKey !== undefined ? { entryDraftsByKey } : {}),
      ...(setupScriptDraftsByProject !== undefined ? { setupScriptDraftsByProject } : {}),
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
