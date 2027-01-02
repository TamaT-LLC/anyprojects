import { resolve } from "node:path";
import {
  CHAT_SCOPE,
  type ClientFrame,
  type DesktopNavigateRequest,
  newConversation,
} from "@anyprojects/contracts";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { HostRuntime } from "../src/host-runtime.js";
import type { createHostSessionPool } from "../src/host-session-pool.js";
import type { SpaceController } from "../src/space/controller.js";
import type { WorkspaceStore } from "../src/store.js";
import { testComposerEnter } from "./composer-enter.js";
import {
  collectNodes,
  findOne,
  getText,
  type TestNode,
  universalRendererSource,
} from "./universal-renderer.js";

interface Harness {
  root: TestNode;
  space: SpaceController;
  store: WorkspaceStore;
  send: (data: unknown) => void;
  calls: string[][];
  subscriptions: Extract<ClientFrame, { t: "subscribe" }>[];
  reconnect: () => void;
  setHost: (id: string) => void;
  dispose: () => void;
}
let mount: (
  resolvePermission: (id: string, decision: string) => void,
  runtime?: HostRuntime,
  mobile?: boolean,
  target?: string,
) => Harness;
let createPool: typeof createHostSessionPool;
let pool: ReturnType<typeof createHostSessionPool> | undefined;
let ui: Harness | undefined;
beforeAll(async () => {
  const renderer = "virtual:space-renderer";
  const entry = "virtual:space-entry";
  const source = `
    import {createSignal,Show} from "solid-js";
    import {render,createElement,createComponent} from "${renderer}";
    import {createWorkspaceStore} from "/src/store.ts";
    import {createWorkspaceWsClient} from "/src/ws-client.ts";
    import {createSpaceController} from "/src/space/controller.ts";
    import {WorkspaceHeader} from "/src/components/WorkspaceHeader.tsx";
    import {SpaceStage} from "/src/components/space/SpaceStage.tsx";
    import {ResumeContext} from "/src/components/ProjectActivity.tsx";
    import {SpaceThreadDrawer} from "/src/components/space/SpaceThreadDrawer.tsx";
    import {setLocalePreference} from "/src/i18n/index.ts";
    export {createHostSessionPool as createPool} from "/src/host-session-pool.ts";
    export function mount(onResolvePermission,runtime,mobile=false,target){
      setLocalePreference("en");
      const root=createElement("div");
      const noop=()=>{};
      const [host,setHost]=createSignal("local");
      const [drawer,setDrawer]=createSignal(false);
const calls=[];
const [drafts,setDrafts]=createSignal({});
      const subscriptions=[];
      const socket={readyState:1,close:noop,send(raw){
        const frame=JSON.parse(raw);
        if(frame.t==="subscribe")subscriptions.push(frame);
      }};
      const store=runtime?.store??createWorkspaceStore({requestBody:noop,resubscribe:noop});
      const ws=runtime?.ws??createWorkspaceWsClient({store,initialProjectId:"A",surfaceHostId:host,...(target?{url:new URL("/ws",target).href.replace("http:","ws:"),localToken:"apl_test"}:{}),createSocket:()=>socket});
      if(!runtime)socket.onopen({});
      let space;
      const unmount=render(()=>{
        space=createSpaceController(store,ws,host,()=>ws.status()==="connected",()=>setDrawer(false),mobile);
        return [
          createComponent(WorkspaceHeader,{
            space,panels:{left:()=>true,right:drawer},get projectName(){return store.state.projects[store.state.projectId]?.name},connected:true,
            canEdit:true,get thread(){return store.state.threads[store.state.selectedThreadId]},
            get coordinator(){return Object.values(store.state.threads).find(t=>t.role==="coordinator")},
            get projects(){return Object.values(store.state.projects)},canHandoffChat:true,
            onHandoffChat:(dest)=>calls.push(["handoff",dest?.kind,dest?.projectId,dest?.name]),
            onFocusInSpace:()=>space.canReturn()?space.returnToSpace(()=>setDrawer(true)):space.enter(store.state.projectId,store.state.selectedThreadId),
            onExitSpace:space.close
          }),
          createComponent(Show,{get when(){return space.open()},get children(){
            return createComponent(SpaceStage,{space,groupName:id=>store.state.repoGroups[store.state.projects[id]?.repoGroupId]?.name,get summaries(){return store.state.threadSummaries},onOpenDrawer:()=>setDrawer(true)});
          }}),
          createComponent(Show,{get when(){return drawer()},get children(){
            const interrupted=id=>store.state.threads[id]?.role==="worker"&&store.state.threads[id]?.status==="idle"&&store.state.threadSummaries[id]?.interruptedByRestart;
return createComponent(ResumeContext.Provider,{value:{interrupted,canResume:interrupted,onResumeInterruptedThread:id=>calls.push(["resume",id])},get children(){
return createComponent(SpaceThreadDrawer,{space,store,onView:(id,away)=>globalThis.testSpaceView?.(id,away),privileged:ws.privileged,onResolvePermission,
getDraft:id=>drafts()[id]??"",setDraft:(id,value)=>setDrafts(d=>({...d,[id]:value})),hasAttachments:()=>false,
canSendPrompt:()=>true,onSendPrompt:(...args)=>!!calls.push(["send",...args]),onCancelTurn:(...args)=>calls.push(["stop",...args]),
onOpenCompare:id=>space.leaveForDetail(()=>store.selectArena(id),id),onOpenFull:()=>space.leaveForDetail(()=>store.selectArena(null))})}});
          }}),
        ];
      },root);
      return {root,space,store,calls,subscriptions,setHost,reconnect(){ws.switchEndpoint({url:"ws://localhost/ws",localToken:"apl_test",resetSubscription:true,initialProjectId:"A"});socket.onopen({})},send(frame){socket.onmessage({data:JSON.stringify(frame)})},dispose(){unmount();if(!runtime){ws.dispose();store.dispose()}}};
    }
  `;
  const result = await build({
    root: resolve(import.meta.dirname, ".."),
    worker: { format: "es" },
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser"] },
    plugins: [
      {
        name: "space-harness",
        enforce: "pre",
        resolveId(id) {
          if (id.endsWith("/Space3DStage.js")) return "\0stage";
          if (id.endsWith("/Icon.js")) return "\0icon";
          if (id.endsWith(entry)) return `\0${entry}`;
          return id === renderer ? `\0${renderer}` : null;
        },
        load(id) {
          if (id === "\0stage")
            return `
            import {createElement} from "${renderer}";
            import {createEffect} from "solid-js";
            export function Space3DStage(props){
              const el=createElement("canvas");
              createEffect(()=>{el.props.avatars=props.avatarState});
              el.props.onClick=()=>props.onWebGlFallback("webgl-unavailable");
              return el;
            }
          `;
          if (id === "\0icon") return "export const Icon=()=>null";
          if (id === `\0${entry}`) return source;
          return id === `\0${renderer}`
            ? universalRendererSource.replace(
                'kind: "element"',
                'showModal(){},closest(){return globalThis.testSpaceScroll},kind: "element"',
              )
            : null;
        },
      },
      solidPlugin({ solid: { generate: "universal", moduleName: renderer } }),
    ],
    build: {
      write: false,
      lib: { entry, formats: ["es"], fileName: "entry" },
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  });
  const output = Array.isArray(result) ? result[0] : result;
  const chunk = output && "output" in output ? output.output.find((o) => o.type === "chunk") : null;
  if (chunk?.type !== "chunk") throw new Error("Space のテスト用ビルドに失敗しました");
  ({ mount, createPool } = await import(
    `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`
  ));
}, 20000);

afterEach(() => {
  ui?.dispose();
  ui = undefined;
  pool?.dispose();
  pool = undefined;
  vi.unstubAllGlobals();
});

function snapshot(projectId: string, requestId?: string) {
  const id = projectId.toLowerCase();
  const threads = ["a", "b"].map((t) =>
    newConversation(
      {
        id: t,
        projectId: t.toUpperCase(),
        title: t,
        preferredEngine: "codex",
        role: "coordinator",
      },
      1,
    ),
  );
  return {
    t: "snapshot",
    epoch: "e",
    seq: 1,
    requestId,
    state: {
      projectId,
      projects: { A: { id: "A", name: "Alpha" }, B: { id: "B", name: "Beta" } },
      repositories: {},
      threads: { [id]: threads.find((t) => t.id === id) },
      turns: {},
      threadSummaries: Object.fromEntries(
        threads.map((t) => [
          t.id,
          { ...t, executionModel: "test-model", pendingPermissionCount: 1, conflictCount: 0 },
        ]),
      ),
      timeline: { [id]: ["msg"] },
      items: {
        msg: {
          kind: "message",
          id: "msg",
          threadId: id,
          role: "assistant",
          status: "streaming",
          text: id,
          turnId: "turn",
        },
      },
      permissions: {
        [id]: {
          id,
          threadId: id,
          turnId: "turn",
          status: "pending",
          toolKind: "execute",
          toolName: "shell",
          inputSummary: "pwd",
          createdAt: Date.now(),
        },
      },
      authContext: { mode: "local", scope: "local" },
      safeMode: { active: false },
    },
  };
}
const click = (node: TestNode) =>
  (node.props.onClick as (event: { detail: number }) => void)({ detail: 1 });
function setup(runtime?: HostRuntime, mode: "2d" | "3d" | "mobile" = "2d", target?: string) {
  const resolve = vi.fn();
  ui = mount(resolve, runtime, mode === "mobile", target);
  if (mode === "2d") ui.space.changeRenderer("2d");
  if (!runtime) ui.send(snapshot("A"));
  const { root } = ui;
  const by = (key: string, value = "true") => findOne(root, (n) => n.props[key] === value);
  const agent = (id: string) => click(by("data-space-thread-id", id));
  const decisions = (node: TestNode) =>
    collectNodes(node, (n) => n.tag === "button" && ["Approve", "Deny"].includes(getText(n)));
  const approve = () => findOne(root, (n) => n.tag === "button" && getText(n) === "Approve");
  return { ...ui, resolve, by, agent, approve, decisions };
}

it("グループの変更と表示順で Space の部屋と机の割り当てを変えない", () => {
  const { space, send, root } = setup();
  space.enter();
  const slots = () =>
    space
      .floor()
      .rooms.map((r) => [r.projectId, r.index, ...r.commandDesk.map((a) => [a.threadId, a.slot])]);
  const before = slots();
  expect(before).toHaveLength(2);
  const { projects } = snapshot("A").state;
  send({
    t: "threadSummaries",
    summaries: [],
    projects: [{ ...projects.B, repoGroupId: "g" }, projects.A],
    repoGroups: { g: { id: "g", name: "Studio" } },
  });
  expect(getText(findOne(root, (n) => n.props["data-space-group"] === ""))).toBe("Studio");
  expect(slots()).toEqual(before);
  send({ t: "threadSummaries", summaries: [], projects: [{ ...projects.B, repoGroupId: null }] });
  expect(collectNodes(root, (n) => n.props["data-space-group"] === "")).toHaveLength(0);
  expect(slots()).toEqual(before);
});

it("Chat の実行中と予約済みは無効にし、所属済みなら確認なしで引き継ぐ", () => {
  const { send, by, calls } = setup();
  const chat = newConversation(
    { id: "chat", projectId: "A", role: "chat", title: "Design", preferredEngine: "codex" },
    1,
  );
  const update = (status: string, queued: boolean) => {
    const frame = snapshot("A");
    send({
      ...frame,
      state: {
        ...frame.state,
        threads: {
          a: { ...frame.state.threads.a, queuedPrompt: queued ? { id: "q" } : null },
          chat: { ...chat, status },
        },
      },
    });
  };
  update("running", false);
  ui?.store.selectThread("chat");
  expect(by("data-handoff-chat").props.disabled).toBe(true);
  update("idle", true);
  expect(by("data-handoff-chat").props.title).toContain("queued");
  update("idle", false);
  click(by("data-handoff-chat"));
  expect(calls).toEqual([["handoff", undefined, undefined, undefined]]);
});

it("未所属の Chat は既存の行または新規作成の行から一度で送る", () => {
  const { store, by, calls, root } = setup();
  const chat = newConversation(
    { id: "chat", projectId: CHAT_SCOPE, role: "chat", title: "Design", preferredEngine: "codex" },
    1,
  );
  store.selectProject(CHAT_SCOPE);
  store.onSnapshot({
    t: "snapshot",
    epoch: "e",
    seq: 2,
    state: {
      projectId: CHAT_SCOPE,
      projects: store.state.projects,
      threads: { chat },
      items: {},
      turns: {},
      timeline: {},
      permissions: {},
      repositories: {},
    },
  });
  store.selectThread("chat");
  click(by("data-handoff-chat"));
  expect(calls).toEqual([]);
  click(by("data-handoff-target-project", "B"));
  expect(calls[0]).toEqual(["handoff", "project", "B", undefined]);
  expect(collectNodes(root, (n) => !!n.props["data-handoff-menu"])).toHaveLength(0);
  click(by("data-handoff-chat"));
  click(by("data-handoff-new-project"));
  expect(calls[1]).toEqual(["handoff", "new", expect.any(String), "Design"]);
});

async function desktop() {
  const noop = () => {};
  let notify!: (request: DesktopNavigateRequest) => void;
  let socket!: Socket;
  class Socket {
    readyState = 0;
    onopen?: () => void;
    onmessage?: (e: { data: string }) => void;
    send = noop;
    close = noop;
    constructor() {
      socket = this;
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), { documentElement: {}, hidden: false, hasFocus: () => true }),
  );
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      location: new URL("file:///index.html"),
      crypto: globalThis.crypto,
    }),
  );
  const endpoint = {
    hostId: "local",
    hostName: "Local",
    isLocal: true,
    connectionGen: 1,
    wsUrl: "ws://127.0.0.1:43120/ws",
    localToken: null,
    pairingToken: null,
    trustedWsOrigins: [],
    allowTailscaleWss: false,
    tunnelState: "not_applicable",
  } as const;
  pool = createPool({
    getHosts: async () => ({
      activeHostId: "local",
      endpoint,
      snapshotSeq: 1,
      hosts: [
        {
          id: "local",
          name: "Local",
          isLocal: true,
          authKind: "none",
          hasStoredToken: false,
          createdAt: 0,
          updatedAt: 0,
          transport: { kind: "local" },
        },
      ],
      connections: [{ hostId: "local", phase: "ready", connectionGen: 1 }],
    }),
    onNavigate: (listener) => {
      notify = listener;
      return noop;
    },
    selectConnectedHost: async () => ({ ok: true }),
    onHostsChanged: () => noop,
    onOpenHostsManager: () => noop,
    getLocalWsToken: vi.fn(),
    getHostEndpoint: vi.fn(),
    selectHost: vi.fn(),
    connectHost: vi.fn(),
    disconnectHost: vi.fn(),
    reconnectHost: vi.fn(),
    upsertHost: vi.fn(),
    removeHost: vi.fn(),
  });
  await Promise.resolve();
  const runtime = pool.activeRuntime();
  if (!runtime) throw new Error("HostRuntime の作成に失敗しました");
  runtime.store.selectProjectThread("A", "a");
  socket.readyState = 1;
  socket.onopen?.();
  const initial = snapshot("A");
  const worker = { ...initial.state.threads.a, role: "worker", id: "worker", title: "Worker" };
  const chat = { ...initial.state.threads.a, role: "chat", id: "chat", title: "Chat" };
  const send = (frame: unknown) => socket.onmessage?.({ data: JSON.stringify(frame) });
  send({
    ...initial,
    state: { ...initial.state, threads: { ...initial.state.threads, worker, chat } },
  });
  const view = setup(runtime);
  const { space, agent } = view;
  const focus = vi.fn();
  const projectCreated = vi.fn();
  const closeMoveDialog = vi.fn();
  const closed = () => false;
  space.attachView(runtime, {
    focusThread: focus,
    closePanels: noop,
    projectCreated,
    closeMoveDialog,
    openInbox: noop,
    settingsOpen: closed,
    hasPreview: closed,
    moveDialogOpen: closed,
    showMoveError: noop,
    showProjectError: noop,
    resetForHostSwitch: noop,
    mobileHostsOpen: closed,
    openMobileHosts: noop,
    setMobileScanError: noop,
  });
  space.enter();
  agent("a");
  expect(space.stamp()?.itemThreadId).toBe("a");
  return {
    ...view,
    send,
    notify,
    focus,
    projectCreated,
    closeMoveDialog,
    commands: runtime.commands,
  };
}

it.each(["a", "worker"])(
  "同じ Host の OS 通知でドロワーから %s の通常画面に移る",
  async (threadId) => {
    const { notify, focus, store, space, root } = await desktop();
    notify({ hostId: "local", projectId: "A", threadId, notificationId: "desktop" });
    await Promise.resolve();
    expect(space.open()).toBe(false);
    expect(store.state.selectedThreadId).toBe(threadId);
    expect(focus).toHaveBeenCalledWith(threadId);
    expect(collectNodes(root, (n) => !!n.props["data-space-thread-drawer"])).toHaveLength(0);
  },
);

it.each(["CreateProject", "MoveChat"] as const)(
  "%s の成功応答で Space を閉じて移動する",
  async (type) => {
    const { space, store, commands, projectCreated, closeMoveDialog, agent, send } =
      await desktop();
    if (type === "MoveChat") agent("chat");
    const commandId = "command";
    store.trackPendingCommand({ commandId, type });
    commands.pendingDraftSettlements.set(
      commandId,
      type === "CreateProject"
        ? {
            kind: "project",
            projectId: "B",
            primaryThreadId: "b",
            submittedName: "Beta",
            submittedPath: "/beta",
          }
        : {
            kind: "move",
            projectId: "B",
            threadId: "chat",
            followAtVersion: store.getSelectionVersion(),
          },
    );
    send({ t: "command.ack", commandId, ok: true, seq: 2 });
    expect(space.open()).toBe(false);
    expect(store.state.projectId).toBe("B");
    const destination = snapshot("B");
    const chat = { ...destination.state.threads.b, role: "chat", id: "chat" };
    send({
      ...destination,
      state: { ...destination.state, threads: { ...destination.state.threads, chat } },
    });
    expect(store.state.selectedThreadId).toBe(type === "CreateProject" ? "b" : "chat");
    expect(type === "CreateProject" ? projectCreated : closeMoveDialog).toHaveBeenCalledOnce();
  },
);

it.each([
  ["別のチャットを移動", false],
  ["応答前に選択を変更", true],
] as const)(
  "MoveChat の移動先に追従しないときは Space のドロワーを保つ（%s）",
  async (_, changeSelection) => {
    const { space, store, commands, closeMoveDialog, agent, send, by } = await desktop();
    if (changeSelection) agent("chat");
    const commandId = "move";
    store.trackPendingCommand({ commandId, type: "MoveChat" });
    commands.pendingDraftSettlements.set(commandId, {
      kind: "move",
      projectId: "B",
      threadId: "chat",
      followAtVersion: store.state.selectedThreadId === "chat" ? store.getSelectionVersion() : null,
    });
    if (changeSelection) agent("worker");
    const stamp = space.stamp();
    expect(stamp?.itemThreadId).toBe(changeSelection ? "worker" : "a");
    const drawer = by("data-space-thread-drawer");
    send({ t: "command.ack", commandId, ok: true, seq: 2 });
    expect(closeMoveDialog).toHaveBeenCalledOnce();
    expect(space.open()).toBe(true);
    expect(space.stamp()).toBe(stamp);
    expect(by("data-space-thread-drawer")).toBe(drawer);
    expect(store.state.projectId).toBe("A");
    expect(store.state.selectedThreadId).toBe(stamp?.itemThreadId);
  },
);

it("Spaceの過去ログ閲覧中に新着が届いても下端に戻るまで既読にしない", async () => {
  const scroll = Object.assign(new EventTarget(), {
    scrollTop: 0,
    scrollHeight: 800,
    clientHeight: 300,
  });
  const view = vi.fn();
  Object.assign(scroll, { style: { removeProperty: vi.fn() } });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("getComputedStyle", () => ({ paddingTop: "0px", paddingBottom: "0px" }));
  vi.stubGlobal("testSpaceScroll", scroll);
  vi.stubGlobal("testSpaceView", view);
  const { by, agent, store } = setup();
  click(by("data-focus-in-space"));
  agent("a");
  await Promise.resolve();
  scroll.scrollTop = 100;
  scroll.dispatchEvent(new Event("scroll"));
  expect(view).toHaveBeenLastCalledWith("a", true);
  view.mockClear();
  scroll.scrollHeight = 1000;
  const summary = store.state.threadSummaries.a;
  if (!summary) throw new Error("サマリーがありません");
  store.applyThreadSummaries([{ ...summary, latestReplyAt: 20, latestReplyTurnId: "turn" }]);
  await Promise.resolve();
  expect(view).not.toHaveBeenCalledWith("a", false);
  scroll.scrollTop = 700;
  scroll.dispatchEvent(new Event("scroll"));
  expect(view).toHaveBeenLastCalledWith("a", false);
});
it("Focus in Space、Host 別の Live / Eco、フロアの決裁禁止と全画面への復帰", () => {
  const values = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => values.get(key),
    setItem: (key: string, v: string) => values.set(key, v),
  });
  const { by, space, agent, decisions, setHost } = setup();
  click(by("data-focus-in-space"));
  expect(space.targetProjectId()).toBe("A");
  expect(space.selectedThreadId()).toBe("a");
  expect(space.motion()).toBe("live");
  click(by("data-space-motion-mode", "eco"));
  expect(space.motion()).toBe("eco");
  agent("a");
  expect(decisions(by("data-space-floor"))).toHaveLength(0);
  expect(decisions(by("data-space-thread-drawer"))).toHaveLength(2);
  click(by("data-space-open-full-thread"));
  expect(space.open()).toBe(false);
  setHost("second");
  expect(space.motion()).toBe("live");
  setHost("local");
  expect(space.motion()).toBe("eco");
  click(by("data-focus-in-space"));
  click(by("data-space-motion-mode", "live"));
  expect(space.motion()).toBe("live");
  click(by("data-exit-space"));
  expect(space.open()).toBe(false);
});

it("要対応の移動は購読を変えず、部屋の一覧から明示的に選ぶ", () => {
  const { space, agent, by, subscriptions } = setup();
  space.enter();
  agent("a");
  const gen = space.latestReqGen(),
    count = subscriptions.length;
  click(by("data-space-next-attention"));
  expect(space.latestReqGen()).toBe(gen);
  expect(subscriptions).toHaveLength(count);
  click(by("data-space-back-to-roster"));
  expect(by("data-space-room-roster")).toBeDefined();
  click(by("data-space-roster-thread", "a"));
  expect(space.selectedThreadId()).toBe("a");
});
it("送信済み操作画面の後で失敗した場合は直近のエラーを表示する", () => {
  const { space, agent, send, by, subscriptions } = setup();
  space.enter();
  agent("b");
  const frame = snapshot("B", subscriptions.at(-1)?.requestId);
  const surface = {
    id: "old",
    kind: "interactive",
    threadId: "b",
    projectId: "B",
    surfaceId: "form",
    revision: 2,
    submittedRevision: 2,
    title: "Old form",
  };
  send({
    ...frame,
    state: {
      ...frame.state,
      permissions: {},
      threads: { b: { ...frame.state.threads.b, status: "failed" } },
      threadSummaries: {
        ...frame.state.threadSummaries,
        b: {
          ...frame.state.threadSummaries.b,
          status: "failed",
          pendingInteractiveCount: 0,
          pendingPermissionCount: 0,
        },
      },
      timeline: { b: ["old"] },
      items: { old: surface },
      turns: {
        latest: {
          id: "latest",
          threadId: "b",
          status: "failed",
          startedAt: 10,
          errorDetail: "Build failed",
        },
      },
    },
  });
  const notice = getText(by("data-space-stop-reason"));
  expect(notice).toContain("Build failed");
  expect(notice).not.toMatch(/Old form|interactive surface/);
});
it.each(["failed", "interactive"])("停止理由を同期後に表示する %s", (kind) => {
  const { space, agent, send, by, subscriptions } = setup();
  space.enter();
  agent("b");
  const frame = snapshot("B", subscriptions.at(-1)?.requestId);
  if (!frame.state.threads.b || !frame.state.threadSummaries.b)
    throw new Error("テスト対象がありません");
  frame.state.permissions = {};
  Object.assign(frame.state.threadSummaries.b, {
    pendingPermissionCount: 0,
    status: kind === "failed" ? "failed" : "running",
    pendingInteractiveCount: kind === "interactive" ? 1 : 0,
  });
  Object.assign(frame.state.threads.b, {
    status: kind === "failed" ? "failed" : "running",
    finishNextSteps: "Retry build",
  });
  send(frame);
  expect(getText(by("data-space-stop-reason"))).toContain(
    kind === "failed" ? "Retry build" : "interactive surface",
  );
});
it("A₁ → B₂ → A₃ で解除済みの決裁を再実行せず、同期した A₃ の本文だけを更新する", () => {
  const { space, agent, by, send, approve, resolve, subscriptions, decisions, root } = setup();
  space.enter();
  agent("a");
  const staleSend = by("data-space-reply-send");
  const a1 = approve();
  expect(collectNodes(root, (n) => !!n.props["data-space-stop-reason"])).toHaveLength(0);
  expect(collectNodes(root, (n) => !!n.props["data-space-open-full-thread"])).toHaveLength(1);
  expect(
    collectNodes(
      root,
      (n) => !!n.props["data-space-timeline"] || !!n.props["data-space-decision-zone"],
    ),
  ).toEqual([by("data-space-timeline", "a"), by("data-space-decision-zone")]);
  const first = space.stamp();
  agent("b");
  const bReq = subscriptions.at(-1)?.requestId;
  expect(bReq).toBeTruthy();
  expect(getText(by("data-space-thread-drawer"))).toContain("test-model");
  expect(
    collectNodes(
      root,
      (n) => !!n.props["data-item-gen"] || !!n.props["data-space-open-full-thread"],
    ),
  ).toHaveLength(0);
  expect(by("data-space-reply-send").props.disabled).toBe(true);
  expect(
    collectNodes(
      root,
      (n) => !!n.props["data-space-reply-resume"] || !!n.props["data-space-reply-stop"],
    ),
  ).toHaveLength(0);
  expect(by("data-space-drawer-syncing")).toBeDefined();
  expect(decisions(root)).toHaveLength(0);
  send(snapshot("B", bReq));
  const b2 = approve();
  const second = space.stamp();
  agent("a");
  const aReq = subscriptions.at(-1)?.requestId;
  expect(aReq).not.toBe(bReq);
  send(snapshot("A", "space-old"));
  send(snapshot("B", bReq));
  expect(decisions(root)).toHaveLength(0);
  send(snapshot("A", aReq));
  expect(space.stamp()?.itemGen).toBe(3);
  expect(first && space.canAct(first)).toBe(false);
  expect(second && space.canAct(second)).toBe(false);
  (by("data-space-reply-input").props.onInput as (e: unknown) => void)({
    currentTarget: { value: "draft" },
  });
  click(staleSend);
  expect(by("data-space-reply-input").props.value).toBe("draft");
  click(a1);
  click(b2);
  expect(resolve).not.toHaveBeenCalled();
  send({ t: "stream", mid: "msg", off: 1, text: "!" });
  expect(getText(by("data-space-message", "msg"))).toContain("a!");
  click(approve());
  expect(resolve).toHaveBeenCalledExactlyOnceWith("a", "approved");
});

it("完了演出中だけ描画を予約し、非表示・期限切れ・離脱時には止める", () => {
  const { space, send } = setup();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", doc);
  const pending = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    pending.set(++id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (n: number) => pending.delete(n));
  const update = (status: string) =>
    send({
      t: "threadSummaries",
      summaries: [{ ...snapshot("A").state.threadSummaries.a, status }],
    });
  space.enter();
  expect(pending.size).toBe(0);
  update("completed");
  expect(pending.size).toBe(1);
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(pending.size).toBe(0);
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(pending.size).toBe(1);
  pending.get(id)?.(performance.now() + 1600);
  expect(pending.size).toBe(0);
  update("running");
  update("completed");
  expect(pending.size).toBe(1);
  space.close();
  expect(pending.size).toBe(0);
});

it("B の応答前に A に戻っても残存データでドロワーを開かない", () => {
  const { space, agent, send, subscriptions, decisions, root } = setup();
  space.enter();
  agent("a");
  agent("b");
  const b = subscriptions.at(-1);
  agent("a");
  const a = subscriptions.at(-1);
  expect(a?.requestId).toBeTruthy();
  expect(space.activeSubGen()).toBeNull();
  send(snapshot("B", b?.requestId));
  expect(decisions(root)).toHaveLength(0);
  send(snapshot("A", a?.requestId));
  expect(space.activeSubGen()).toBe(3);
  expect(decisions(root)).toHaveLength(2);
});

it.each(["newChat", "selectArena", "selectProject", "selectThread", "selectSurface"] as const)(
  "Space 外からの %s で通常画面に戻る",
  (action) => {
    const { store, space, agent } = setup();
    space.enter();
    agent("a");
    if (action === "selectSurface") store.selectSurface("A", "a", "surface");
    else store[action]("B");
    expect(space.open()).toBe(false);
  },
);

it.each([true, false])("A₁ → B₂ → A₃ の古い全量応答を採用しない（requestId あり %s）", (echo) => {
  const { space, agent, send, subscriptions, root, decisions, by } = setup();
  space.enter();
  agent("b");
  send(snapshot("B", echo ? subscriptions.at(-1)?.requestId : undefined));
  expect(space.stamp()?.itemThreadId).toBe("b");
  const select = (id: string) => {
    agent(id);
    const requestId = subscriptions.at(-1)?.requestId;
    expect(requestId).toBeTruthy();
    return snapshot(id.toUpperCase(), echo ? requestId : undefined);
  };
  const oldA = select("a");
  const b = select("b");
  const latest = select("a");
  oldA.state.items.msg.text = "old";
  send(oldA);
  expect(decisions(root)).toHaveLength(0);
  send(b);
  expect(by("data-space-drawer-syncing")).toBeDefined();
  expect(decisions(root)).toHaveLength(0);
  if (echo) {
    send(snapshot("A"));
    expect(decisions(root)).toHaveLength(0);
  }
  send(latest);
  expect(space.stamp()?.itemThreadId).toBe("a");
  expect(getText(by("data-space-message", "msg"))).not.toContain("old");
  expect(decisions(root)).toHaveLength(2);
});

it("旧デーモンの B の応答待ちに余分な A が届いても最後の A を待つ", () => {
  const { space, agent, send, root, decisions } = setup();
  space.enter();
  agent("a");
  agent("b");
  agent("a");
  send(snapshot("A"));
  expect(decisions(root)).toHaveLength(0);
  send(snapshot("B"));
  expect(decisions(root)).toHaveLength(0);
  send(snapshot("A"));
  expect(space.stamp()?.itemGen).toBe(3);
  expect(decisions(root)).toHaveLength(2);
});

it("選択中の Worker が横断一覧でアーカイブされたら古いカードと同期表示を外す", () => {
  const { space, agent, send, root, decisions, approve, resolve } = setup();
  const worker = { ...snapshot("A").state.threads.a, role: "worker" };
  const initial = snapshot("A");
  send({ ...initial, state: { ...initial.state, threads: { a: worker } } });
  space.enter();
  agent("a");
  const stale = approve();
  send({ t: "threadSummaries", summaries: [{ ...worker, status: "archived" }] });
  expect(space.open()).toBe(true);
  expect(space.selectedThreadId()).toBeNull();
  expect(decisions(root)).toHaveLength(0);
  expect(collectNodes(root, (n) => !!n.props["data-space-drawer-syncing"])).toHaveLength(0);
  click(stale);
  expect(resolve).not.toHaveBeenCalled();
});

it("購読先の snapshot で対象スレッドが消えていても同期表示を残さない", () => {
  const { space, agent, send, root, subscriptions } = setup();
  space.enter();
  agent("b");
  const next = snapshot("B", subscriptions.at(-1)?.requestId);
  send({ ...next, state: { ...next.state, threads: {} } });
  expect(space.open()).toBe(true);
  expect(space.targetProjectId()).toBe("B");
  expect(space.selectedThreadId()).toBeNull();
  expect(collectNodes(root, (n) => !!n.props["data-space-drawer-syncing"])).toHaveLength(0);
});

it("移動中の Project がゴミ箱に入ったら部屋と選択を解除する", () => {
  const { space, agent, send, root } = setup();
  space.enter();
  agent("b");
  send({
    t: "threadSummaries",
    projects: [{ id: "B", name: "Beta", library: { status: "trashed" } }],
    summaries: [],
  });
  expect(space.targetProjectId()).toBeNull();
  expect(space.selectedThreadId()).toBeNull();
  expect(collectNodes(root, (n) => !!n.props["data-space-drawer-syncing"])).toHaveLength(0);
});

it("3D が既定で Host 別に表示を保存し、WebGL 障害の通知を閉じて再試行できる", () => {
  const values = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => values.get(k),
    setItem: (k: string, v: string) => values.set(k, v),
  });
  const { space, by, setHost, root } = setup(undefined, "3d");
  space.enter();
  expect(space.effectiveRenderer()).toBe("3d");
  expect(by("data-space-open-avatars")).toBeTruthy();
  click(by("data-space-renderer-mode", "2d"));
  expect(collectNodes(root, (n) => !!n.props["data-space-open-avatars"])).toHaveLength(0);
  expect(space.effectiveRenderer()).toBe("2d");
  click(by("data-space-2d-filter", "active"));
  click(by("data-space-renderer-mode", "3d"));
  expect(space.effectiveRenderer()).toBe("3d");
  click(by("data-space-renderer-mode", "2d"));
  expect(by("data-space-2d-filter", "active").props["aria-pressed"]).toBe(true);
  setHost("second");
  expect(space.effectiveRenderer()).toBe("3d");
  setHost("local");
  expect(space.effectiveRenderer()).toBe("2d");
  click(by("data-space-renderer-mode", "3d"));
  click(findOne(root, (n) => n.tag === "canvas"));
  expect(space.effectiveRenderer()).toBe("2d");
  click(findOne(by("data-space-webgl-notice"), (n) => n.tag === "button"));
  expect(collectNodes(root, (n) => !!n.props["data-space-webgl-notice"])).toHaveLength(0);
  expect(space.effectiveRenderer()).toBe("2d");
  click(by("data-space-renderer-mode", "3d"));
  expect(space.effectiveRenderer()).toBe("3d");
});
it("Mobile Companion は 2D に固定し切替を表示しない", () => {
  const { space, root } = setup(undefined, "mobile");
  space.enter();
  space.changeRenderer("3d");
  expect(space.effectiveRenderer()).toBe("2d");
  expect(collectNodes(root, (n) => !!n.props["data-space-renderer-mode"])).toHaveLength(0);
});
it("ローカルのモデル割当を投影し、Host 切替で古い取得と設定を破棄する", async () => {
  const url = "http://localhost/api/space/avatars";
  const uuid = "a26a47fc-b82d-47a2-b83a-d7d65a127994";
  const data = { ok: true, assets: [], slots: {}, variants: { "test-model": "first" } };
  const get = vi.fn(async (_url: string, init: RequestInit) =>
    Response.json(
      init.method === "PUT"
        ? { ok: true, state: { ...data, variants: { "test-model": uuid } } }
        : data,
    ),
  );
  vi.stubGlobal("fetch", get);
  const { space, setHost, send, root, by } = setup(undefined, "3d", url);
  const padded = snapshot("A");
  const summary = padded.state.threadSummaries.b;
  if (!summary) throw Error("b");
  summary.executionModel = " test-model ";
  send(padded);
  space.enter();
  await vi.waitFor(() => expect(space.avatarState()?.variants).toEqual(data.variants));
  expect(space.floor().rooms[1]?.commandDesk[0]?.slot).toBe("first");
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith(
    url,
    expect.objectContaining({ headers: { "x-anyprojects-local-token": "apl_test" } }),
  );
  click(by("data-space-open-avatars"));
  expect(collectNodes(root, (n) => !!n.props["data-space-slot"])).toHaveLength(5);
  expect(get).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(by("data-space-variant", "test-model")).toBeDefined());
  const select = findOne(by("data-space-variant", "test-model"), (n) => n.tag === "select");
  (select.props.onChange as (event: { currentTarget: { value: string } }) => void)({
    currentTarget: { value: uuid },
  });
  await vi.waitFor(() =>
    expect(findOne(root, (n) => n.tag === "canvas").props.avatars).toMatchObject({
      variants: { "test-model": uuid },
    }),
  );
  expect(space.floor().rooms[1]?.commandDesk[0]?.slot).toBe(uuid);

  space.changeRenderer("2d");
  const agent = by("data-space-thread-id", "b");
  expect(getText(agent)).toContain("Codex");
  expect(getText(agent)).not.toContain(uuid);
  expect(agent.props["data-space-model-family"]).toBe("openai");
  setHost("second");
  expect(get).toHaveBeenCalledTimes(3);
  expect(space.avatarsOpen()).toBe(false);
  expect(space.avatarState()).toBeNull();
  expect(get.mock.calls[0]?.[1].signal?.aborted).toBe(true);
  const snap = snapshot("A");
  send({
    ...snap,
    state: { ...snap.state, authContext: { mode: "remote", scope: "full", deviceId: "other" } },
  });
  expect(space.avatarTarget()).toBeNull();
  space.close();
  space.enter();
  expect(get).toHaveBeenCalledTimes(3);
});

it("接続直後と認証情報を欠く snapshot、リモートへの切替時には VRM を取得しない", () => {
  const get = vi.fn(async () => Response.json({ ok: true, assets: [], variants: {}, slots: {} }));
  vi.stubGlobal("fetch", get);
  ui = mount(vi.fn(), undefined, false, "http://localhost/api/space/avatars");
  const { space, send, setHost } = ui;
  space.enter();
  expect(get).not.toHaveBeenCalled();
  const snap = snapshot("A");
  send({ ...snap, state: { ...snap.state, authContext: undefined } });
  space.enter();
  expect(get).not.toHaveBeenCalled();
  send(snap);
  expect(get).toHaveBeenCalledTimes(1);
  ui.reconnect();
  expect(space.avatarTarget()).toBeNull();
  expect(get).toHaveBeenCalledTimes(1);
  setHost("remote");
  expect(space.avatarTarget()).toBeNull();
  send({
    ...snap,
    state: { ...snap.state, authContext: { mode: "remote", scope: "full", deviceId: "remote" } },
  });
  space.setAvatarsOpen(true);
  expect(get).toHaveBeenCalledTimes(1);
});
it("初回取得失敗後も設定を開くたびに再取得し最新の割当を反映する", async () => {
  let version = 0;
  const get = vi.fn(async () => {
    if (++version === 1) throw new Error("offline");
    return Response.json({
      ok: true,
      assets: [],
      slots: {},
      variants: { "test-model": String(version) },
    });
  });
  vi.stubGlobal("fetch", get);
  const { space, by } = setup(undefined, "3d", "http://localhost/api/space/avatars");
  space.enter();
  await vi.waitFor(() => expect(space.avatarsLoading()).toBe(false));
  expect(space.avatarState()).toBeNull();
  for (const value of ["2", "3"]) {
    click(by("data-space-open-avatars"));
    await vi.waitFor(() => expect(space.avatarState()?.variants["test-model"]).toBe(value));
    space.setAvatarsOpen(false);
  }
  expect(get).toHaveBeenCalledTimes(3);
});

testComposerEnter("Space 短文返信", (mobile) => {
  const { space, agent, by, calls } = setup();
  space.enter();
  agent("a");
  const input = by("data-space-reply-input");
  expect(input.props.placeholder).toBe(
    mobile ? "Quick reply" : "Quick reply (Enter to send, Shift+Enter for newline)",
  );
  return {
    input,
    send: () => click(by("data-space-reply-send")),
    sent: () => calls.map((call) => call[3]),
  };
});

it("返信の宛先と下書きを維持し、コマンドと IME 確定では送信しない", () => {
  const { space, agent, by, calls } = setup();
  space.enter();
  agent("a");
  const input = by("data-space-reply-input");
  const type = (value: string) =>
    (input.props.onInput as (e: unknown) => void)({ currentTarget: { value } });
  const enter = (isComposing = false) =>
    (input.props.onKeyDown as (e: unknown) => void)({
      key: "Enter",
      isComposing,
      preventDefault: vi.fn(),
    });
  type(" /help");
  enter();
  expect(calls).toEqual([]);
  type("確認");
  enter(true);
  expect(calls).toEqual([]);
  space.select("A", "a");
  expect(by("data-space-reply-input")).toBe(input);
  click(by("data-space-open-full-thread"));
  expect(getText(by("data-focus-in-space"))).toContain("Back to Space");
  click(by("data-focus-in-space"));
  expect(by("data-space-reply-input").props.value).toBe("確認");
  click(by("data-space-reply-send"));
  expect(calls).toEqual([["send", "A", "a", "確認"]]);
  expect(by("data-space-reply-input").props.value).toBe("");
});
it("最新ターンだけ停止し、再起動中断の Worker は Space 内で再開する", () => {
  const { space, by, calls, send, agent } = setup();
  const frame = snapshot("A");
  Object.assign(frame.state.threads.a ?? {}, { role: "worker", status: "idle" });
  Object.assign(frame.state.threadSummaries.a ?? {}, {
    role: "worker",
    status: "idle",
    pendingPermissionCount: 0,
  });
  const turn = { id: "first", threadId: "a", status: "streaming", startedAt: 10, ordinal: 1 };
  send({ ...frame, state: { ...frame.state, turns: { first: turn } } });
  space.enter();
  agent("a");
  const old = by("data-space-reply-stop");
  send({
    ...frame,
    state: { ...frame.state, turns: { second: { ...turn, id: "second", ordinal: 2 } } },
  });
  click(old);
  expect(calls).toEqual([]);
  click(by("data-space-reply-stop"));
  expect(calls).toEqual([["stop", "A", "a", "second"]]);
  Object.assign(frame.state.threadSummaries.a ?? {}, { interruptedByRestart: true });
  send(frame);
  click(by("data-space-reply-resume"));
  expect(calls.at(-1)).toEqual(["resume", "a"]);
  expect(space.open()).toBe(true);
});
it("2D の巡回とドロワーからの移動でフォーカスの所有者を区別する", () => {
  const { space, by, send } = setup();
  const frame = snapshot("A");
  send({
    t: "threadSummaries",
    summaries: Object.values(frame.state.threadSummaries).map((t) => ({ ...t, conflictCount: 2 })),
  });
  space.enter();
  expect(getText(by("data-space-thread-id", "a"))).toContain("Conflicts 2");
  space.nextAttention(1);
  expect(space.jump()?.threadId).toBe("a");
  space.nextAttention(-1);
  expect(space.jump()?.threadId).toBe("b");
  expect(space.jump()?.focusFloor).toBe(true);
  space.nextAttention(1, true);
  expect(space.jump()?.focusFloor).toBe(false);
});
it("閉じたドロワーと2Dの絞り込み・棚・スクロールを復元する", () => {
  const { space, store } = setup();
  space.enter("A", "a");
  const floor = { activeFilter: true, openShelves2d: ["A"], closedShelves2d: ["B"] };
  space.bindFloor(() => floor);
  space.changeRenderer("3d");
  space.changeRenderer("2d");
  expect(space.floorView()).toMatchObject(floor);
  space.bindFloor(() => floor);
  space.saveScroll(271);
  space.leaveForDetail(() => store.selectArena(null), null, false);
  const open = vi.fn();
  space.returnToSpace(open);
  expect(open).not.toHaveBeenCalled();
  expect(space.restoredView()).toMatchObject({
    activeFilter: true,
    openShelves2d: ["A"],
    closedShelves2d: ["B"],
    scrollTop2d: 271,
  });
});
it("同期済み候補から Compare を開き、3D の視点を一度だけ復元する", () => {
  const { space, send, by, agent, store } = setup();
  const frame = snapshot("A");
  const arena = {
    id: "ab",
    projectId: "A",
    workerThreadIds: ["a"],
    status: "ready",
    title: "Compare",
    engines: ["codex"],
  };
  send({
    ...frame,
    state: {
      ...frame.state,
      threads: { a: { ...frame.state.threads.a, arenaGroupId: "ab" } },
      arenas: { ab: arena },
    },
  });
  space.enter();
  agent("a");
  const view = { youX: 4, youZ: 6, goalX: 3, goalY: 2, zoom: 78 };
  space.bindStageView(() => view);
  const gen = space.latestReqGen();
  click(by("data-space-open-compare", "ab"));
  expect(store.state.selectedArenaId).toBe("ab");
  click(by("data-focus-in-space"));
  expect(space.latestReqGen()).toBeGreaterThan(gen);
  expect(space.takeStageView()).toEqual(view);
  expect(space.takeStageView()).toBeUndefined();
});

it("Compare の候補から比較画面へ移り、新世代で部屋に戻る", () => {
  const { space, by, send, store } = setup();
  const frame = snapshot("A");
  const arena = {
    id: "arena",
    projectId: "A",
    status: "ready",
    engines: ["codex"],
    workerThreadIds: ["a"],
    title: "sample",
  };
  const other = { ...arena, id: "other", workerThreadIds: [] };
  send({ ...frame, state: { ...frame.state, arenas: { arena, other } } });
  const refresh = (title: string) =>
    send({
      t: "threadSummaries",
      summaries: Object.values(frame.state.threadSummaries).map((t) => ({ ...t, title })),
      arenaSummaries: [
        { ...arena, candidateThreadIds: ["a"] },
        { ...other, candidateThreadIds: [] },
      ],
    });
  refresh("before");
  space.enter();
  click(by("data-space-booth-id", "arena"));
  const button = by("data-space-open-compare", "arena");
  const candidate = by("data-space-roster-thread", "a");
  refresh("after");
  expect(by("data-space-roster-thread", "a")).toBe(candidate);
  expect(getText(candidate)).toContain("after");
  for (const id of ["other", "arena"]) {
    click(by("data-space-booth-id", id));
    expect(space.selectedArenaId()).toBe(id);
    expect(by("data-space-open-compare", "arena")).toBe(button);
    expect(button.props.disabled).toBeFalsy();
    expect(by("data-space-open-compare", "other").props.disabled).toBeFalsy();
  }
  const gen = space.latestReqGen();
  click(button);
  expect(store.state.selectedArenaId).toBe("arena");
  click(by("data-focus-in-space"));
  expect(space.latestReqGen()).toBeGreaterThan(gen);
  expect(space.selectedArenaId()).toBe("arena");
  expect(by("data-space-room-roster")).toBeDefined();
});

it("WebKit の変換確定 Enter は下書きを残し、次の Enter だけ送信する", () => {
  const { space, agent, by, calls } = setup();
  space.enter();
  agent("a");
  const input = by("data-space-reply-input");
  (input.props.onInput as (e: unknown) => void)({ currentTarget: { value: "確定" } });
  const enter = (keyCode: number) =>
    (input.props.onKeyDown as (e: unknown) => void)({
      key: "Enter",
      keyCode,
      isComposing: false,
      preventDefault: vi.fn(),
    });
  enter(229);
  expect(calls).toEqual([]);
  expect(input.props.value).toBe("確定");
  enter(13);
  expect(calls).toEqual([["send", "A", "a", "確定"]]);
  expect(input.props.value).toBe("");
});
it.each([true, false])(
  "全画面の元スレッド消失後、部屋への復帰は別スレッドの明示選択まで（明示選択 %s）",
  (manual) => {
    const { space, agent, by, send, store } = setup();
    space.enter();
    agent("a");
    click(by("data-space-open-full-thread"));
    const frame = snapshot("A");
    const lead = { ...frame.state.threads.a, id: "lead" };
    const worker = { ...lead, id: "worker", role: "worker" };
    send({
      ...frame,
      state: { ...frame.state, threads: { lead, worker }, threadSummaries: { lead, worker } },
    });
    expect(store.state.selectedThreadId).toBe("lead");
    expect(space.canReturn()).toBe(true);
    if (manual) {
      store.selectThread("worker");
      expect(space.canReturn()).toBe(false);
      store.selectThread("lead");
      expect(space.canReturn()).toBe(false);
    } else {
      click(by("data-focus-in-space"));
      expect(space.targetProjectId()).toBe("A");
      expect(space.selectedThreadId()).toBeNull();
      expect(by("data-space-room-roster")).toBeDefined();
    }
  },
);
it.each(["folder", "shared"])(
  "部屋の件数、選択中の棚、関連リンクと匿名ロックを同期する (%s)",
  (repo) => {
    const { space, agent, by, send, root } = setup();
    const frame = snapshot("A");
    const base = {
      ...frame.state.threadSummaries.a,
      role: "worker",
      pendingPermissionCount: 0,
      status: "idle",
    };
    const peers = [
      { ...base, id: "lead", role: "coordinator" },
      {
        ...base,
        id: "a",
        repoId: "folder",
        reviewOfThreadId: "subject",
        conflictThreadIds: ["peer", "b"],
      },
      { ...base, id: "subject", status: "running" },
      { ...base, id: "peer", status: "failed" },
      { ...base, id: "holder" },
      { ...base, id: "chat", role: "chat" },
    ];
    const threads = Object.fromEntries(peers.map((t) => [t.id, t]));
    send({ ...frame, state: { ...frame.state, threads, threadSummaries: threads } });
    space.enter();
    const lock = (revision: number, ownerThreadId: string | null) =>
      send({
        t: "space.folderLocks",
        epoch: "e",
        revision,
        byRepoId: { [repo]: { held: true, ownerThreadId, waitingThreadIds: ["a"] } },
      });
    lock(1, "holder");
    agent("a");
    const related = (id: string) => by("data-space-related-thread", id);
    expect(getText(related("subject"))).toContain("Reviews:");
    expect(getText(related("peer"))).toContain("Conflict:");
    expect(getText(related("lead"))).toContain("Coordinator:");
    const holder = related("holder");
    expect(getText(holder)).toContain("Lock holder:");
    send({ t: "threadSummaries", summaries: peers.map((t) => ({ ...t, title: t.id })) });
    expect(related("holder")).toBe(holder);
    click(holder);
    expect(getText(related("a"))).toContain("Waiting:");
    agent("a");
    lock(2, null);
    expect(getText(by("data-space-related-agents"))).toContain("In use by another writer");
    expect(
      collectNodes(root, (n) =>
        ["holder", "b"].includes(String(n.props["data-space-related-thread"])),
      ),
    ).toHaveLength(0);
    click(related("subject"));
    expect(getText(related("a"))).toContain("Reviewer:");
    agent("chat");
    expect(space.selectedThreadId()).toBe("chat");
    expect(space.floor().shelvedIds.has("chat")).toBe(true);
    expect(getText(by("data-space-floor"))).toContain("Running 1");
    expect(getText(by("data-space-floor"))).toContain("Attention 1");
    click(by("data-space-2d-filter", "active"));
    expect(by("data-space-thread-id", "lead")).toBeDefined();
    expect(by("data-space-thread-id", "chat")).toBeDefined();
    expect(collectNodes(root, (n) => n.props["data-space-thread-id"] === "holder")).toHaveLength(0);
  },
);
