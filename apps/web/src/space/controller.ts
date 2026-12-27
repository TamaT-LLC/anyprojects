import {
  buildSpaceFloorViewModel,
  canAccessLocalSpaceAvatars,
  canExecuteSpaceDrawerAction,
  type ProjectThreadSummary,
} from "@anyprojects/contracts";
import { batch, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { buildSpaceAttentionQueue, cycleAttention } from "../components/space/space-meta.js";
import type { HostRuntime } from "../host-runtime.js";
import type { WorkspaceStore } from "../store.js";
import {
  loadSpaceMotion,
  loadSpaceRenderer,
  type SpaceMotionMode,
  type SpaceRendererMode,
  saveSpaceMotion,
  saveSpaceRenderer,
} from "../ui-session-storage.js";
import type { WorkspaceWsClient } from "../ws-client.js";
import type { SpaceAvatarState } from "./vrm-stage-runtime.js";

interface LastView {
  selectionVersion: number;
  hostId: string;
  projectId: string;
  threadId: string | null;
  arenaId: string | null;
  drawerOpen: boolean;
  activeFilter: boolean;
  openShelves2d: string[];
  closedShelves2d: string[];
  scrollTop2d: number;
  stageView?: { youX: number; youZ: number; goalX: number; goalY: number; zoom: number } | null;
}
interface Selection {
  arenaId?: string | null;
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
  ws: Pick<
    WorkspaceWsClient,
    "getSpaceAvatarsHttpTarget" | "setSpaceActive" | "spaceRequest" | "setSubscription"
  >,
  currentHostId: () => string | null,
  isWorkspaceCurrent: () => boolean,
  resetTab: () => void,
  isMobileCompanion: boolean,
) {
  const { state } = store;
  const [open, setOpen] = createSignal(false);
  const [selection, setSelection] = createSignal<Selection>();
  const [motion, setMotion] = createSignal(loadSpaceMotion(currentHostId() ?? ""));
  const [renderer, setRenderer] = createSignal(loadSpaceRenderer(currentHostId() ?? ""));
  const [webGlFallbackReason, setFallback] = createSignal<string>();
  const [dismissed, setDismissed] = createSignal(false);
  const effectiveRenderer = (): SpaceRendererMode =>
    isMobileCompanion || webGlFallbackReason() ? "2d" : renderer();
  function changeRenderer(mode: SpaceRendererMode) {
    if (isMobileCompanion) return;
    // 子の破棄で棚の参照が消える前に、表示中の状態を読み取る。
    if (mode === "3d" && readFloor) Object.assign(view, readFloor());
    setFallback(undefined);
    setRenderer(mode);
    const id = currentHostId();
    if (id) saveSpaceRenderer(id, mode);
  }
  function onWebGlFallback(reason: string) {
    setDismissed(false);
    setFallback(reason);
  }
  const [dialogHost, setDialogHost] = createSignal<string | null>(null);
  const avatarsOpen = () => dialogHost() !== null && dialogHost() === currentHostId();
  const setAvatarsOpen = (value: boolean) => setDialogHost(value ? currentHostId() : null);
  const authContext = () => state.authContext;
  const connection = createMemo(
    () => {
      const id = currentHostId();
      if (!id || isMobileCompanion || !open() || !canAccessLocalSpaceAvatars(authContext()))
        return null;
      const target = ws.getSpaceAvatarsHttpTarget();
      return target ? { id, target } : null;
    },
    null,
    {
      equals: (a, b) =>
        a?.id === b?.id &&
        a?.target.url === b?.target.url &&
        JSON.stringify(a?.target.headers) === JSON.stringify(b?.target.headers),
    },
  );
  const [loadingSource, setLoadingSource] = createSignal<ReturnType<typeof connection>>(null);
  const [avatars, setAvatars] = createSignal<{
    source: NonNullable<ReturnType<typeof connection>>;
    state: SpaceAvatarState;
  }>();
  const avatarState = () => {
    const value = avatars();
    return value && value.source === connection() ? value.state : null;
  };
  function updateAvatars(state: SpaceAvatarState) {
    const source = connection();
    if (source) setAvatars({ source, state });
  }
  createEffect(() => {
    const source = connection();
    setAvatars(undefined);
    setLoadingSource(source);
    if (!source) return;
    const controller = new AbortController();
    const { signal } = controller;
    onCleanup(() => controller.abort());
    void fetch(source.target.url, {
      headers: source.target.headers,
      signal,
      cache: "no-store",
      redirect: "error",
    })
      .then(async (response) => {
        if (!response.ok) return;
        const data = await response.json();
        if (
          data.ok &&
          Array.isArray(data.assets) &&
          data.slots &&
          data.variants &&
          !signal.aborted &&
          source === connection() &&
          !avatarState()
        )
          updateAvatars(data);
      })
      .catch(() => {
        /* 取得できない場合は同梱の素体を使う。 */
      })
      .finally(() => {
        if (!signal.aborted) setLoadingSource(null);
      });
  });
  let generation = 0;
  const targetProjectId = () => selection()?.projectId ?? null;
  const selectedThreadId = () => selection()?.threadId ?? null;
  const [overviewGeneration, setOverviewGeneration] = createSignal(0);
  const latestReqGen = () => selection()?.generation ?? overviewGeneration();
  const projection = createMemo(
    (
      previous:
        | { hostId: string | null; floor: ReturnType<typeof buildSpaceFloorViewModel> }
        | undefined,
    ) => {
      const hostId = currentHostId();
      const floor = buildSpaceFloorViewModel({
        variants: avatarState()?.variants ?? {},
        projects: Object.values(state.projects),
        threadSummaries: Object.values(state.threadSummaries).map((summary) => {
          const model = summary.executionModel?.trim();
          if (model === undefined || model === summary.executionModel) return summary;
          return { ...summary, executionModel: model };
        }),
        repositorySummaries: state.spaceRepositorySummaries,
        arenaSummaries: state.spaceArenaSummaries,
        folderLocksByRepoId: state.spaceFolderLocksByRepoId,
        focusedProjectId: targetProjectId(),
        selectedThreadId: selectedThreadId(),
        ...(previous?.hostId === hostId
          ? { previousSlots: previous.floor.slots, previousShelvedIds: previous.floor.shelvedIds }
          : {}),
      });
      return { hostId, floor };
    },
  );
  const floor = () => projection().floor;
  const queue = createMemo(() => buildSpaceAttentionQueue(floor(), state.threadSummaries));
  const readyArenas = createMemo(
    () => new Set(state.spaceArenaSummaries.filter((a) => a.status === "ready").map((a) => a.id)),
  );
  const [jump, setJump] = createSignal<{
    threadId: string | null;
    projectId: string;
    arenaId?: string | null;
    focusFloor: boolean;
  }>();
  let cursor: string | null = null;
  let cursorIndex = 0;
  let selectionIndex = 0;
  const position = (id: string | null) => queue().findIndex((a) => a.threadId === id);
  createEffect(() => {
    const i = position(cursor);
    if (i >= 0) cursorIndex = i;
    const k = position(selectedThreadId());
    if (k >= 0) selectionIndex = k;
  });
  const [lastView, setLastView] = createSignal<LastView>();
  const selectedArenaId = () => selection()?.arenaId ?? null;
  let view: Pick<
    LastView,
    "scrollTop2d" | "stageView" | "activeFilter" | "openShelves2d" | "closedShelves2d"
  > = {
    scrollTop2d: 0,
    activeFilter: false,
    openShelves2d: [],
    closedShelves2d: [],
  };
  let restoring = false;
  let readFloor:
    | (() => Pick<LastView, "activeFilter" | "openShelves2d" | "closedShelves2d">)
    | undefined;
  let readStageView: (() => NonNullable<LastView["stageView"]>) | undefined;
  function canReturn() {
    const v = lastView();
    return (
      !!v &&
      !open() &&
      v.hostId === currentHostId() &&
      v.projectId === state.projectId &&
      !state.composingChat &&
      state.selectedArenaId === v.arenaId &&
      (!v.threadId ||
        state.selectedThreadId === v.threadId ||
        // 自動選択による部屋への復帰は、次の明示的な選択まで許可する。
        (v.selectionVersion === store.getSelectionVersion() &&
          !isActiveThread(state.threadSummaries[v.threadId], v.projectId)))
    );
  }
  createEffect(() => {
    if (lastView() && !canReturn()) setLastView(undefined);
  });
  function leaveForDetail(navigate: () => void, arenaId: string | null = null, drawerOpen = true) {
    const item = selection();
    if (!item) return;
    batch(() => {
      if (readFloor) Object.assign(view, readFloor());
      const saved = { ...view, stageView: readStageView?.() ?? null };
      close();
      navigate();
      setLastView({
        ...saved,
        selectionVersion: store.getSelectionVersion(),
        hostId: item.hostId,
        projectId: item.projectId,
        threadId: item.threadId,
        arenaId,
        drawerOpen,
      });
    });
  }
  function returnToSpace(openDrawer: () => void) {
    const v = lastView();
    if (!v || !canReturn()) return;
    batch(() => {
      const room = floor().rooms.find((r) => r.projectId === v.projectId);
      const tid =
        v.threadId && isActiveThread(state.threadSummaries[v.threadId], v.projectId)
          ? v.threadId
          : null;
      const arena = room?.booths.find((b) => b.id === v.arenaId);
      enter(room?.projectId, tid, arena?.id);
      if (!room) setOverviewGeneration(++generation);
      view = {
        activeFilter: v.activeFilter,
        openShelves2d: v.openShelves2d,
        closedShelves2d: v.closedShelves2d,
        scrollTop2d: v.scrollTop2d,
        stageView: v.stageView ?? null,
      };
      restoring = true;
      if (room && v.drawerOpen) openDrawer();
    });
  }
  function nextAttention(step: 1 | -1 = 1, openThread = false) {
    const target = cycleAttention(
      queue(),
      openThread ? selectedThreadId() : cursor,
      step,
      openThread ? selectionIndex : cursorIndex,
    );
    if (!target || (openThread && ws.spaceRequest())) return;
    cursor = target.threadId;
    cursorIndex = position(cursor);
    batch(() => {
      if (openThread) select(target.projectId, target.threadId);
      setJump({ ...target, focusFloor: !openThread });
    });
  }
  const attention = createMemo(() => floor().rooms.filter((room) => room.beacon).length);

  function close() {
    view = { scrollTop2d: 0, activeFilter: false, openShelves2d: [], closedShelves2d: [] };
    restoring = false;
    cursor = null;
    setOverviewGeneration(0);
    setJump(undefined);
    setAvatarsOpen(false);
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
        setLastView(undefined);
        setAvatarsOpen(false);
        setSelection(undefined);
        resetTab();
        setFallback(undefined);
        setRenderer(loadSpaceRenderer(hostId ?? ""));
        generation = 0;
        setOverviewGeneration(0);
        view = { scrollTop2d: 0, activeFilter: false, openShelves2d: [], closedShelves2d: [] };
        restoring = false;
        setMotion(loadSpaceMotion(hostId ?? ""));
      },
      { defer: true },
    ),
  );
  onCleanup(close);

  function select(projectId: string, threadId: string | null, arenaId: string | null = null) {
    selectionIndex = cursorIndex = Math.max(0, position(threadId));
    cursor = threadId;
    setJump(undefined);
    const hostId = currentHostId();
    if (!hostId) return;
    const switching = state.projectId !== projectId || state.loadedProjectId !== projectId;
    batch(() => {
      setSelection({ hostId, projectId, threadId, arenaId, generation: ++generation });
      if (threadId) store.selectProjectThread(projectId, threadId);
      else store.selectProject(projectId);
      // A → B → A の場合も HostRuntime の購読と同じキーで一度だけ全量を要求する。
      if (switching)
        ws.setSubscription(projectId, state.selectedThreadId ? [state.selectedThreadId] : [], true);
    });
  }
  function enter(
    projectId?: string,
    threadId: string | null = null,
    arenaId: string | null = null,
  ) {
    setLastView(undefined);
    view = { scrollTop2d: 0, activeFilter: false, openShelves2d: [], closedShelves2d: [] };
    restoring = false;
    selectionIndex = cursorIndex = 0;
    cursor = threadId;
    setJump(undefined);
    batch(() => {
      ws.setSpaceActive(true);
      setOpen(true);
      const hostId = currentHostId();
      if (!projectId || !hostId) setSelection(undefined);
      else if (state.composingChat && state.projectId === projectId && !threadId)
        setSelection({ hostId, projectId, threadId: null, generation: ++generation });
      else select(projectId, threadId, arenaId);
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
      !state.composingChat &&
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
    selectedArenaId,
    canReturn,
    leaveForDetail,
    returnToSpace,
    bindFloor: (read: typeof readFloor) => {
      readFloor = read;
    },
    saveScroll: (top: number) => {
      view.scrollTop2d = top;
    },
    bindStageView: (read: typeof readStageView) => {
      readStageView = read;
    },
    takeStageView: () => {
      if (!restoring) return;
      restoring = false;
      return view.stageView;
    },
    floorView: () => view,
    restoredView: () => (restoring ? view : null),
    select,
    queue,
    jump,
    nextAttention,
    readyArenas,
    syncing: () => !!ws.spaceRequest(),
    motion,
    changeMotion,
    currentHostId,
    isMobileCompanion,
    changeRenderer,
    effectiveRenderer,
    onWebGlFallback,
    showFallback: () => !!webGlFallbackReason() && !dismissed(),
    dismissFallback: () => setDismissed(true),
    avatarsOpen,
    avatarsLoading: () => !!connection() && loadingSource() === connection(),
    setAvatarsOpen,
    authContext,
    avatarTarget: () => connection()?.target ?? null,
    avatarState,
    updateAvatars,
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
