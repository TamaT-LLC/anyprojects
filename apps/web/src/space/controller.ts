import {
  buildSpaceFloorViewModel,
  canExecuteSpaceDrawerAction,
  type ProjectThreadSummary,
} from "@anyprojects/contracts";
import { batch, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import type { HostRuntime } from "../host-runtime.js";
import type { WorkspaceStore } from "../store.js";
import { loadSpaceMotion, type SpaceMotionMode, saveSpaceMotion } from "../ui-session-storage.js";
import type { WorkspaceWsClient } from "../ws-client.js";

interface Selection {
  hostId: string;
  projectId: string;
  threadId: string | null;
  generation: number;
}

function isActiveThread(
  thread: Pick<ProjectThreadSummary, "projectId" | "status" | "library"> | undefined,
  projectId: string,
) {
  return (
    thread?.projectId === projectId &&
    thread.status !== "archived" &&
    (!thread.library || thread.library.status === "active")
  );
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
  function onNavigate<Args extends unknown[]>(navigate: (...args: Args) => void) {
    return (...args: Args) => {
      if (open()) close();
      navigate(...args);
    };
  }
  function attachView(runtime: HostRuntime, view: Parameters<HostRuntime["attachView"]>[0]) {
    // MoveChat はダイアログを常に閉じる。移動先に追従するときだけ closePanels が呼ばれる。
    return runtime.attachView({
      ...view,
      focusThread: onNavigate(view.focusThread),
      closePanels: onNavigate(view.closePanels),
      openInbox: onNavigate(view.openInbox),
      projectCreated: onNavigate(view.projectCreated),
    });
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
  // 外部からの選択と、Space が要求した購読で既定のスレッドが決まる場合を区別する。
  createEffect(
    on(
      () => ({
        open: open(),
        generation: latestReqGen(),
        project: state.projectId,
        thread: state.selectedThreadId,
        composing: state.composingChat,
        arena: state.selectedArenaId,
        surface: store.surfaceTarget(),
        pending: ws.spaceRequest(),
      }),
      (next, prev) => {
        if (!next.open || !prev?.open || next.generation !== prev.generation) return;
        const settling = prev.pending && !next.pending && next.project === targetProjectId();
        if (
          next.project !== prev.project ||
          (next.thread !== prev.thread && !settling) ||
          (next.composing && !prev.composing) ||
          (next.arena !== null && next.arena !== prev.arena) ||
          (next.surface && next.surface !== prev.surface)
        )
          close();
      },
    ),
  );
  const unavailable = createMemo(() => {
    const item = selection();
    if (!item) return null;
    const project = state.projects[item.projectId];
    if (!project || (project.library && project.library.status !== "active")) return "project";
    if (!item.threadId) return null;
    if (!isActiveThread(state.threadSummaries[item.threadId], item.projectId)) return "thread";
    // 切替中の threads は別の Project のものなので、同期後にだけ照合する。
    if (activeSubGen() !== null && !isActiveThread(state.threads[item.threadId], item.projectId))
      return "thread";
    return null;
  });
  createEffect(() => {
    const item = selection();
    const missing = unavailable();
    if (!item || !missing) return;
    setSelection(missing === "project" ? undefined : { ...item, threadId: null });
  });
  const stamp = createMemo(() => {
    const item = selection();
    const itemGen = activeSubGen();
    if (
      !item?.threadId ||
      itemGen === null ||
      state.selectedThreadId !== item.threadId ||
      unavailable()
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
    attachView,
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
