import { buildSpaceFloorViewModel, canExecuteSpaceDrawerAction } from "@anyprojects/contracts";
import { batch, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import type { WorkspaceStore } from "../store.js";
import { loadSpaceMotion, type SpaceMotionMode, saveSpaceMotion } from "../ui-session-storage.js";
import type { WorkspaceWsClient } from "../ws-client.js";

interface Selection {
  hostId: string;
  projectId: string;
  threadId: string | null;
  generation: number;
}

export function createSpaceController(
  store: WorkspaceStore,
  ws: Pick<WorkspaceWsClient, "setSpaceActive" | "spaceRequest" | "setSubscription">,
  currentHostId: () => string | null,
  isWorkspaceCurrent: () => boolean,
  resetTab: () => void,
) {
  const { state } = store;
  const [open, setOpen] = createSignal(false);
  const [selection, setSelection] = createSignal<Selection>();
  const [motion, setMotion] = createSignal(loadSpaceMotion(currentHostId() ?? ""));
  let generation = 0;
  const targetProjectId = () => selection()?.projectId ?? null;
  const selectedThreadId = () => selection()?.threadId ?? null;
  const latestReqGen = () => selection()?.generation ?? 0;
  const projection = createMemo(
    (
      previous:
        | { hostId: string | null; floor: ReturnType<typeof buildSpaceFloorViewModel> }
        | undefined,
    ) => {
      const hostId = currentHostId();
      const floor = buildSpaceFloorViewModel({
        projects: Object.values(state.projects),
        threadSummaries: Object.values(state.threadSummaries),
        repositorySummaries: state.spaceRepositorySummaries,
        arenaSummaries: state.spaceArenaSummaries,
        folderLocksByRepoId: state.spaceFolderLocksByRepoId,
        focusedProjectId: targetProjectId(),
        selectedThreadId: selectedThreadId(),
        ...(previous?.hostId === hostId ? { previousSlots: previous.floor.slots } : {}),
      });
      return { hostId, floor };
    },
  );
  const floor = () => projection().floor;
  const attention = createMemo(() => floor().rooms.filter((room) => room.beacon).length);

  function close() {
    setOpen(false);
    setSelection(undefined);
    ws.setSpaceActive(false);
    resetTab();
  }
  createEffect(
    on(
      currentHostId,
      (hostId) => {
        close();
        generation = 0;
        setMotion(loadSpaceMotion(hostId ?? ""));
      },
      { defer: true },
    ),
  );
  onCleanup(close);

  function select(projectId: string, threadId: string | null) {
    const hostId = currentHostId();
    if (!hostId) return;
    const switching = state.projectId !== projectId || state.loadedProjectId !== projectId;
    batch(() => {
      setSelection({ hostId, projectId, threadId, generation: ++generation });
      if (threadId) store.selectProjectThread(projectId, threadId);
      else store.selectProject(projectId);
      // A → B → A の場合も HostRuntime の購読と同じキーで一度だけ全量を要求する。
      if (switching)
        ws.setSubscription(projectId, state.selectedThreadId ? [state.selectedThreadId] : [], true);
    });
  }
  function enter(projectId?: string, threadId: string | null = null) {
    batch(() => {
      ws.setSpaceActive(true);
      setOpen(true);
      const hostId = currentHostId();
      if (!projectId || !hostId) setSelection(undefined);
      else if (state.composingChat && state.projectId === projectId && !threadId)
        setSelection({ hostId, projectId, threadId: null, generation: ++generation });
      else select(projectId, threadId);
    });
  }

  const activeSubGen = createMemo(() => {
    const item = selection();
    if (
      !open() ||
      !item ||
      item.hostId !== currentHostId() ||
      ws.spaceRequest() ||
      state.projectId !== item.projectId ||
      state.loadedProjectId !== item.projectId ||
      !isWorkspaceCurrent()
    )
      return null;
    return item.generation;
  });
  const available = createMemo(() => {
    const id = selectedThreadId();
    const thread = id && state.threads[id];
    const project = thread && state.projects[thread.projectId];
    return (
      !!thread &&
      !!project &&
      (!project.library || project.library.status === "active") &&
      thread.projectId === targetProjectId() &&
      thread.status !== "archived" &&
      (!thread.library || thread.library.status === "active")
    );
  });
  const stamp = createMemo(() => {
    const item = selection();
    const itemGen = activeSubGen();
    if (
      !item?.threadId ||
      itemGen === null ||
      state.selectedThreadId !== item.threadId ||
      !available()
    )
      return;
    return {
      itemHostId: item.hostId,
      itemProjectId: item.projectId,
      itemThreadId: item.threadId,
      itemGen,
    };
  });
  function canAct(item: NonNullable<ReturnType<typeof stamp>>) {
    const hostId = currentHostId();
    const projectId = targetProjectId();
    const threadId = selectedThreadId();
    const active = activeSubGen();
    return (
      !!hostId &&
      !!projectId &&
      !!threadId &&
      active !== null &&
      stamp() === item &&
      canExecuteSpaceDrawerAction({
        ...item,
        hostId,
        loadedProjectId: state.loadedProjectId,
        targetProjectId: projectId,
        selectedThreadId: threadId,
        activeSubGen: active,
        latestReqGen: latestReqGen(),
      })
    );
  }
  function changeMotion(mode: SpaceMotionMode) {
    setMotion(mode);
    const id = currentHostId();
    if (id) saveSpaceMotion(id, mode);
  }
  return {
    open,
    enter,
    close,
    select,
    motion,
    changeMotion,
    targetProjectId,
    selectedThreadId,
    floor,
    attention,
    stamp,
    canAct,
    latestReqGen,
    activeSubGen,
  };
}
export type SpaceController = ReturnType<typeof createSpaceController>;
