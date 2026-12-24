import type { EngineId } from "@anyprojects/contracts";
export interface NewThreadEngineConfig {
  readonly model: string;
  readonly effort: string;
}

export interface NewThreadDraft {
  readonly repoId?: string | null | undefined;
  readonly open: boolean;
  readonly title: string;
  readonly engine: EngineId;
  readonly model: string;
  readonly effort: string;
  readonly modelByEngine?: Readonly<Partial<Record<EngineId, NewThreadEngineConfig>>> | undefined;
  readonly createWorktree: boolean;
}

export const DEFAULT_NEW_THREAD_DRAFT: NewThreadDraft = {
  open: false,
  title: "",
  engine: "codex",
  model: "",
  effort: "",
  createWorktree: true,
};

export function getNewThreadDraftFromMap(
  map: Readonly<Record<string, NewThreadDraft>>,
  projectId: string,
  defaultWorkerEngine: EngineId = "codex",
): NewThreadDraft {
  return (
    map[projectId] ?? {
      ...DEFAULT_NEW_THREAD_DRAFT,
      engine: defaultWorkerEngine,
    }
  );
}

export function patchNewThreadDraftMap(
  map: Readonly<Record<string, NewThreadDraft>>,
  projectId: string,
  patch: Partial<NewThreadDraft>,
  defaultWorkerEngine: EngineId = "codex",
): Record<string, NewThreadDraft> {
  const prev = map[projectId] ?? {
    ...DEFAULT_NEW_THREAD_DRAFT,
    engine: defaultWorkerEngine,
  };
  const nextByEngine: Partial<Record<EngineId, NewThreadEngineConfig>> = {
    ...(prev.modelByEngine ?? {}),
    [prev.engine]: { model: prev.model, effort: prev.effort },
  };
  const nextEngine = patch.engine ?? prev.engine;
  const switchingEngine = patch.engine !== undefined && patch.engine !== prev.engine;
  const restoredForNext = nextByEngine[nextEngine] ?? { model: "", effort: "" };
  const nextModel =
    patch.model !== undefined ? patch.model : switchingEngine ? restoredForNext.model : prev.model;
  const nextEffort =
    patch.effort !== undefined
      ? patch.effort
      : switchingEngine
        ? restoredForNext.effort
        : prev.effort;
  nextByEngine[nextEngine] = { model: nextModel, effort: nextEffort };

  return {
    ...map,
    [projectId]: {
      ...prev,
      ...patch,
      engine: nextEngine,
      model: nextModel,
      effort: nextEffort,
      modelByEngine: patch.modelByEngine ?? nextByEngine,
    },
  };
}

export function resetNewThreadDraftInMap(
  map: Readonly<Record<string, NewThreadDraft>>,
  projectId: string,
  defaultWorkerEngine: EngineId = "codex",
): Record<string, NewThreadDraft> {
  return patchNewThreadDraftMap(
    map,
    projectId,
    {
      open: false,
      title: "",
      engine: defaultWorkerEngine,
      model: "",
      effort: "",
      modelByEngine: {},
      repoId: undefined,
      createWorktree: true,
    },
    defaultWorkerEngine,
  );
}

export function hasWorkerInput(
  drafts: Readonly<Record<string, NewThreadDraft>>,
  defaultEngine: (id: string) => EngineId,
) {
  return Object.entries(drafts).some(
    ([id, d]) =>
      d.title !== "" ||
      d.engine !== defaultEngine(id) ||
      d.repoId !== undefined ||
      !d.createWorktree ||
      d.model !== "" ||
      d.effort !== "" ||
      Object.values(d.modelByEngine ?? {}).some((m) => m.model || m.effort),
  );
}
