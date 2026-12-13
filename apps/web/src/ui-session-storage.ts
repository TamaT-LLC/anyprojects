import type { SharedContextDocName } from "@anyprojects/contracts";
import type { AppliedEngineConfig, EngineModelDraft } from "./components/ChatTimeline.js";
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
  readonly goalDraftsByProject?: Record<string, GoalDraftState>;
  readonly prDraftsByKey?: Record<string, PullRequestDraftState>;
  readonly archNewByProject?: Record<string, ArchNewSectionDraftState>;
  readonly archEditByProject?: Record<string, ArchEditSectionDraftState>;
  readonly entryDraftsByKey?: Record<string, ContextEntryDraftState>;
  readonly setupScriptDraftsByProject?: Record<string, string>;
  readonly modelDraftsByKey?: Record<string, EngineModelDraft>;
  readonly appliedConfigByKey?: Record<string, AppliedEngineConfig>;
}

const VALID_RIGHT_TABS = new Set<string>(["inspector", "tasks", "context", "diff"]);
const VALID_CONTEXT_DOCS = new Set<string>(["goal", "architecture", "decisions", "discoveries"]);
const VALID_TASK_VIEWS = new Set<string>(["kanban", "list"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
      ...(isPlainRecord(parsed["draftsByThread"])
        ? { draftsByThread: parsed["draftsByThread"] as Record<string, string> }
        : {}),
      ...(isPlainRecord(parsed["goalDraftsByProject"])
        ? { goalDraftsByProject: parsed["goalDraftsByProject"] as Record<string, GoalDraftState> }
        : {}),
      ...(isPlainRecord(parsed["prDraftsByKey"])
        ? { prDraftsByKey: parsed["prDraftsByKey"] as Record<string, PullRequestDraftState> }
        : {}),
      ...(isPlainRecord(parsed["archNewByProject"])
        ? {
            archNewByProject: parsed["archNewByProject"] as Record<
              string,
              ArchNewSectionDraftState
            >,
          }
        : {}),
      ...(isPlainRecord(parsed["archEditByProject"])
        ? {
            archEditByProject: parsed["archEditByProject"] as Record<
              string,
              ArchEditSectionDraftState
            >,
          }
        : {}),
      ...(isPlainRecord(parsed["entryDraftsByKey"])
        ? {
            entryDraftsByKey: parsed["entryDraftsByKey"] as Record<string, ContextEntryDraftState>,
          }
        : {}),
      ...(isPlainRecord(parsed["setupScriptDraftsByProject"])
        ? {
            setupScriptDraftsByProject: parsed["setupScriptDraftsByProject"] as Record<
              string,
              string
            >,
          }
        : {}),
      ...(isPlainRecord(parsed["modelDraftsByKey"])
        ? { modelDraftsByKey: parsed["modelDraftsByKey"] as Record<string, EngineModelDraft> }
        : {}),
      ...(isPlainRecord(parsed["appliedConfigByKey"])
        ? {
            appliedConfigByKey: parsed["appliedConfigByKey"] as Record<string, AppliedEngineConfig>,
          }
        : {}),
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
