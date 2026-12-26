import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  CHAT_SCOPE,
  type ClientFrame,
  type DesktopHostEndpoint,
  type DesktopHostEvent,
  type DesktopHostSummary,
  type DesktopHostsSnapshot,
  type HtmlArtifactSummary,
  newConversation,
  type PrivilegedCommandSummary,
  type ProjectThreadSummary,
  SURFACE_VALUES_MAX_BYTES,
  type UpsertDesktopHostInput,
  validateUpsertDesktopHostInput,
} from "@anyprojects/contracts";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { DesktopHostsBridge } from "../src/desktop-bridge.js";
import { attentionItems, diffHostAttention } from "../src/host-attention.js";
import type { HostRuntime } from "../src/host-runtime.js";
import type { HostSessionPool } from "../src/host-session-pool.js";
import {
  collectNodes,
  findOne,
  getText,
  type TestNode,
  universalRendererSource,
} from "./universal-renderer.js";

let createHostSessionPool: (bridge: DesktopHostsBridge) => HostSessionPool;
let observePanels: (runtime: HostRuntime) => () => void;
let mountHosts: (pool: HostSessionPool) => { root: TestNode; dispose: () => void };
let mountCard: (
  pool: HostSessionPool,
  artifact: HtmlArtifactSummary,
) => {
  root: TestNode;
  dispose: () => void;
};
let mountSurface: (
  runtime: HostRuntime,
  artifact: HtmlArtifactSummary,
) => { root: TestNode; dispose: () => void };
let mountPrivileged: (
  runtime: HostRuntime,
  command: PrivilegedCommandSummary,
  label?: { id: string; name: string },
) => { root: TestNode; dispose: () => void };
let mountLogin: (request: () => void) => {
  root: TestNode;
  switchTo: (host: string) => void;
  change: (state: string) => void;
  dispose: () => void;
};

// store と signal が同じブラウザ版 Solid を使う状態で、実際の購読・描画・破棄を検査する。
beforeAll(async () => {
  const renderer = "virtual:host-renderer";
  const entry = "virtual:host-test";
  const source = `
    import {createEffect,createRoot,createSignal,on,Show} from "solid-js";
    import {createElement,render} from "${renderer}";
    import {EngineLogin,engineLoginKey} from "/src/components/EngineLogin.tsx";
    export {createHostSessionPool} from "/src/host-session-pool.ts";
    import {HostAttentionList} from "/src/components/HostAttentionList.tsx";
    import {HtmlArtifactCard} from "/src/components/HtmlArtifactCard.tsx";
    import {InteractiveSurface} from "/src/components/InteractiveSurface.tsx";
    export function mountSurface(runtime,artifact){
      const root=createElement("div");
      const dispose=render(()=>InteractiveSurface({runtime,artifact,close:()=>{}}),root);
      return {root,dispose};
    }
    export function mountCard(pool,artifact){
      const root=createElement("div");
      const dispose=render(()=>Show({keyed:true,get when(){return pool.activeRuntime()},children:runtime=>HtmlArtifactCard({
        artifact,request:runtime.ws.requestHtmlArtifact,get ready(){return runtime.isConnected()}
      })}),root);
      return {root,dispose};
    }
    export function mountHosts(pool){
      const root=createElement("div");
      const dispose=render(()=>HostAttentionList({pool}),root);
      return {root,dispose};
    }
    export function observePanels(runtime){
      return createRoot(dispose=>{
        const {ws,models}=runtime;
        createEffect(on(runtime.isConnected, ready=>{
          if(!ready)return;
          void ws.reviewGuides.read("repo","https://example.com/pr/1");
          void ws.requestVerification({repoId:"repo"});
          ws.requestDiff("same");
        }));
        for (const catalog of [models.modelHistory,models.commandCatalog]) {
          createEffect(on(()=>catalog.connected,ready=>{ if(ready) void catalog.load("codex"); }));
        }
        return dispose;
      });
    }
    import {PrivilegedCommandCard} from "/src/components/PrivilegedCommandCard.tsx";
    import {HostLabelContext} from "/src/host-label.ts";
    export function mountPrivileged(runtime,command,label){
      const root=createElement("div");
      const card=()=>PrivilegedCommandCard({command,client:runtime.ws.privileged,threadTitle:"worker",get now(){return runtime.store.circuitNowMs()}});
      const dispose=render(()=>label ? HostLabelContext.Provider({value:()=>label,get children(){return card()}}) : card(),root);
      return {root,dispose};
    }
    export function mountLogin(request){
      const root=createElement("div");
      const [host,switchTo]=createSignal("a");
      const [session,set]=createSignal();
      const change=state=>set({state,sessionId:"s",engine:"claude",requestedBy:"local",hostName:"a",authorizationUrl:"https://claude.ai/oauth/authorize?z-"+"a".repeat(43)});
      const dispose=render(()=>Show({keyed:true,get when(){return session()},children:view=>EngineLogin({
        hostId:"a",currentKey:()=>engineLoginKey(host(),session().sessionId),session:view,request,dismiss:request,ready:true,pending:false
      })}),root);
      return {root,switchTo,change,dispose};
    }`;
  const built = await build({
    root: resolve(import.meta.dirname, ".."),
    configFile: false,
    worker: { format: "es" },
    logLevel: "silent",
    resolve: { conditions: ["browser"] },
    plugins: [
      {
        name: "host-test",
        resolveId(id) {
          if (id.endsWith(entry)) return `\0${entry}`;
          return id === renderer ? `\0${renderer}` : null;
        },
        load(id) {
          return id === `\0${entry}`
            ? source
            : id === `\0${renderer}`
              ? universalRendererSource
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
  const output = Array.isArray(built) ? built[0] : built;
  const chunk =
    output && "output" in output
      ? output.output.find((o) => o.type === "chunk" && o.isEntry)
      : null;
  if (chunk?.type !== "chunk") throw new Error("ブラウザ版ビルド失敗");
  ({
    createHostSessionPool,
    mountPrivileged,
    mountLogin,
    observePanels,
    mountHosts,
    mountCard,
    mountSurface,
  } = await import(`data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`));
});

const summary: ProjectThreadSummary = {
  id: "same",
  role: "worker",
  origin: "primary",
  projectId: CHAT_SCOPE,
  title: "Thread",
  preferredEngine: "codex",
  status: "running",
  pendingPermissionCount: 0,
  conflictCount: 0,
  remindAt: null,
  updatedAt: 1,
};
const ids = ["local", "a", "b", "c", "d", "e"];
const hosts: DesktopHostSummary[] = ids.map((id, i) => ({
  id,
  isLocal: !i,
  name: i ? "Studio" : "This Mac",
  authKind: "none",
  hasStoredToken: false,
  createdAt: 0,
  updatedAt: 0,
  transport: i
    ? { kind: "ssh", sshTarget: `studio-${id}`, fetchRemoteLocalToken: true, remotePort: 43120 }
    : { kind: "local" },
}));
function endpoint(hostId: string, connectionGen = 1): DesktopHostEndpoint {
  return {
    hostId,
    hostName: hostId,
    isLocal: hostId === "local",
    connectionGen,
    wsUrl: `ws://127.0.0.1:${43120 + ids.indexOf(hostId)}/ws`,
    localToken: null,
    pairingToken: null,
    trustedWsOrigins: [],
    allowTailscaleWss: false,
    tunnelState: "not_applicable",
  };
}
class Socket {
  readyState = 0;
  sent: ClientFrame[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  constructor(readonly url: string) {}
  send(frame: string) {
    this.sent.push(JSON.parse(frame));
  }
  close = vi.fn(() => {
    this.readyState = 3;
  });
  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  open(epoch: string, hasThread = true, state: Record<string, unknown> = {}) {
    this.start();
    this.snapshot(epoch, hasThread, state);
  }
  start() {
    this.readyState = 1;
    this.onopen?.();
  }
  snapshot(epoch: string, hasThread = true, state: Record<string, unknown> = {}) {
    this.receive({
      t: "snapshot",
      epoch,
      seq: 1,
      state: {
        projectId: CHAT_SCOPE,
        projects: {},
        threads: {},
        turns: {},
        items: {},
        permissions: {},
        timeline: {},
        repositories: {},
        threadSummaries: hasThread ? { same: summary } : {},
        ...state,
      },
    });
  }
}
let pool: HostSessionPool;
afterEach(() => {
  pool?.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function setup() {
  const sockets = new Map<string, Socket>();
  vi.stubGlobal(
    "WebSocket",
    class extends Socket {
      constructor(url: string) {
        super(url);
        sockets.set(ids[Number(new URL(url).port) - 43120] ?? "", this);
      }
    },
  );
  const socket = (id: string) => {
    const s = sockets.get(id);
    if (!s) throw new Error(id);
    return s;
  };
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  };
  let active = "local";
  let connected = ids.slice(0, 5);
  let seq = 1;
  let receive!: (next: DesktopHostsSnapshot) => void;
  const unsubscribe = vi.fn();
  const configured = new Map<string, DesktopHostSummary>(hosts.map((host) => [host.id, host]));
  const generations = new Map<string, number>();
  const currentEndpoint = (id: string) => endpoint(id, generations.get(id) ?? 1);
  const snapshot = (): DesktopHostsSnapshot => ({
    hosts: [...configured.values()],
    activeHostId: active,
    endpoint: currentEndpoint(active),
    snapshotSeq: seq,
    connections: connected.map((hostId) => ({
      hostId,
      phase: "ready",
      connectionGen: currentEndpoint(hostId).connectionGen,
    })),
  });
  const update = () => {
    seq++;
    receive(snapshot());
    return { ok: true, snapshot: snapshot() };
  };
  const display = (id: string) => {
    active = id;
    return update();
  };
  const selectHost = vi.fn(async (id: string) => display(id));
  const selectConnectedHost = vi.fn(async (id: string, gen: number) => {
    if (!connected.includes(id) || currentEndpoint(id).connectionGen !== gen)
      return { ok: false, code: "invalid_host" as const };
    return display(id);
  });
  const disconnectHost = vi.fn(async (id: string) => {
    if (active === id) active = "local";
    connected = connected.filter((x) => x !== id);
    return update();
  });
  const notifyHostEvent = vi.fn(async (_event: DesktopHostEvent) => ({ ok: true }));
  const reportHostAttention = vi.fn(async () => ({ ok: true }));
  const setUnsavedDraftState = vi.fn(async () => ({ ok: true }));
  const bridge = {
    rendererSandboxed: true,
    getHosts: async () => snapshot(),
    getHostEndpoint: async (id: string) => currentEndpoint(id),
    onHostsChanged: (cb: typeof receive) => {
      receive = cb;
      return unsubscribe;
    },
    getLocalWsToken: vi.fn(),
    onOpenHostsManager: () => unsubscribe,
    onNavigate: () => unsubscribe,
    selectHost,
    selectConnectedHost,
    disconnectHost,
    connectHost: vi.fn(),
    reconnectHost: vi.fn(),
    upsertHost: vi.fn(async (input: UpsertDesktopHostInput) => {
      const host = input.id && configured.get(input.id);
      const validated = validateUpsertDesktopHostInput(input);
      if (!host || !validated.ok) return { ok: false };
      configured.set(host.id, { ...host, name: input.name, transport: validated.value.transport });
      generations.set(host.id, currentEndpoint(host.id).connectionGen + 1);
      return update();
    }),
    removeHost: disconnectHost,
    notifyHostEvent,
    reportHostAttention,
    setUnsavedDraftState,
  };
  const location = new URL("file:///index.html?localToken=apl_window_token&port=49999");
  const doc = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      location,
      history: {
        state: null,
        replaceState: (_state: unknown, _title: string, next: string) => {
          location.href = new URL(next, location.href).href;
        },
      },
      crypto: globalThis.crypto,
      localStorage,
      anyprojectsDesktop: bridge,
      confirm: vi.fn(() => true),
    }),
  );
  pool = createHostSessionPool(bridge);
  await Promise.resolve();
  await Promise.resolve();
  const runtime = (id: string) => {
    const r = pool.runtime(id);
    if (!r) throw new Error(id);
    return r;
  };
  const reconnect = async (targets: Record<string, string>) => {
    for (const [id, sshTarget] of Object.entries(targets)) {
      const host = configured.get(id);
      if (host?.transport.kind !== "ssh") throw new Error(id);
      configured.set(id, { ...host, transport: { ...host.transport, sshTarget } });
      generations.set(id, currentEndpoint(id).connectionGen + 1);
    }
    update();
    await Promise.resolve();
  };
  return {
    sockets,
    socket,
    runtime,
    bridge,
    snapshot,
    receive,
    doc,
    storage,
    unsubscribe,
    reconnect,
  };
}

it("照合完了後に開いたままのパネル、diff、カタログを1回ずつ再要求する", async () => {
  const { socket, runtime } = await setup();
  const local = runtime("local");
  const dispose = observePanels(local);
  const types = [
    "requestReviewGuide",
    "requestVerificationCatalog",
    "requestDiff",
    "requestModelCatalog",
    "requestCommandCatalog",
  ];
  try {
    for (const attempt of [1, 2]) {
      if (attempt === 2) local.ws.reconnectNow();
      const ws = socket("local");
      ws.start();
      expect(local.ws.status()).toBe("connected");
      expect(local.isConnected()).toBe(false);
      expect(local.models.modelHistory.connected).toBe(false);
      expect(local.models.commandCatalog.connected).toBe(false);
      expect(ws.sent.filter((f) => types.includes(f.t))).toEqual([]);
      ws.snapshot("local");
      expect(local.isConnected()).toBe(true);
      for (const type of types) expect(ws.sent.filter((f) => f.t === type)).toHaveLength(1);
    }
  } finally {
    dispose();
  }
});

const html = "<b>図</b>";
const artifact: HtmlArtifactSummary = {
  kind: "htmlArtifact",
  id: "chart",
  projectId: CHAT_SCOPE,
  threadId: "same",
  turnId: "turn",
  ordinal: 2,
  title: "図",
  byteLength: Buffer.byteLength(html),
  sha256: createHash("sha256").update(html).digest("hex"),
  createdAt: 1,
  untrusted: true,
};
const htmlRequests = (ws: Socket) => ws.sent.filter((f) => f.t === "requestHtmlArtifact");

it("HTML カードは初回・再接続とも照合後だけ本文を要求し、同じ ID でもホストをまたいで表示しない", async () => {
  const { socket, runtime, bridge } = await setup();
  const local = runtime("local");
  const card = mountCard(pool, artifact);
  try {
    for (const attempt of [1, 2]) {
      if (attempt === 2) local.ws.reconnectNow();
      const ws = socket("local");
      ws.start();
      expect(local.ws.status()).toBe("connected");
      expect(local.isConnected()).toBe(false);
      await expect(local.ws.requestHtmlArtifact(artifact)).rejects.toThrow("WORKSPACE_NOT_SYNCED");
      expect(htmlRequests(ws)).toHaveLength(0);
      expect(getText(card.root)).not.toContain(html);
      ws.snapshot("local");
      expect(htmlRequests(ws)).toHaveLength(1);
      const requestId = htmlRequests(ws)[0]?.requestId;
      ws.receive({ t: "htmlArtifact", requestId, ok: true, artifact, html });
      await Promise.resolve();
      expect(getText(card.root)).toContain(html);
    }
    const remote = socket("a");
    remote.start();
    await bridge.selectHost("a");
    expect(getText(card.root)).not.toContain(html);
    expect(htmlRequests(remote)).toHaveLength(0);
    remote.snapshot("a");
    expect(htmlRequests(remote)).toHaveLength(1);
  } finally {
    card.dispose();
  }
});

it("ホストの背景化と破棄で送信中・待機中の HTML 取得を取り消し、遅着応答で再開しない", async () => {
  const { socket, runtime, bridge } = await setup();
  const local = runtime("local");
  const remote = runtime("a");
  const burst = (host: HostRuntime) =>
    Promise.allSettled(
      Array.from({ length: 7 }, (_, i) =>
        host.ws.requestHtmlArtifact({ ...artifact, id: String(i) }),
      ),
    );
  const first = socket("local");
  const second = socket("a");
  first.open("local");
  second.open("a");
  await expect(remote.ws.requestHtmlArtifact(artifact)).rejects.toThrow("WORKSPACE_NOT_SYNCED");
  expect(htmlRequests(second)).toHaveLength(0);
  const pending = burst(local);
  expect(htmlRequests(first)).toHaveLength(4);
  await bridge.selectHost("a");
  expect((await pending).every((r) => r.status === "rejected")).toBe(true);
  expect(first.close).not.toHaveBeenCalled();
  const active = burst(remote);
  expect(htmlRequests(second)).toHaveLength(4);
  await bridge.disconnectHost("a");
  expect(pool.runtime("a")).toBeUndefined();
  expect((await active).every((r) => r.status === "rejected")).toBe(true);
  await expect(remote.ws.requestHtmlArtifact(artifact)).rejects.toThrow("WORKSPACE_NOT_SYNCED");
  first.receive({
    t: "htmlArtifact",
    requestId: htmlRequests(first)[0]?.requestId,
    ok: true,
    artifact: { ...artifact, id: "0" },
    html,
  });
  await Promise.resolve();
  expect(htmlRequests(first)).toHaveLength(4);
  expect(htmlRequests(second)).toHaveLength(4);
  const result = local.ws.requestHtmlArtifact(artifact);
  const requestId = htmlRequests(first).at(-1)?.requestId;
  first.receive({ t: "htmlArtifact", requestId, ok: true, artifact, html });
  await expect(result).resolves.toBe(html);
});

it("転送中の media.open は再接続直後でなく照合後に再開する", async () => {
  const { socket, runtime } = await setup();
  const local = runtime("local");
  const state = { mediaDeliveryMode: "e2ee_chunk" };
  const initial = socket("local");
  initial.open("local", true, state);
  const media = local.media.mediaSession;
  const sha256 = createHash("sha256").update("x").digest("hex");
  const result = media.loadArtifact(
    {
      id: "img",
      threadId: "same",
      projectId: CHAT_SCOPE,
      repoId: null,
      source: { kind: "turn", turnId: "turn" },
      kind: "image",
      relativePath: "image.png",
      mimeType: "image/png",
      byteLength: 1,
      sha256,
      trustLevel: "trusted",
      availability: "available",
      createdAt: 1,
    },
    { userInitiated: true },
  );
  const opens = (ws: Socket) => ws.sent.filter((f) => f.t === "media.open");
  await vi.waitFor(() => expect(opens(initial)).toHaveLength(1));
  local.ws.reconnectNow();
  const next = socket("local");
  next.start();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(opens(next)).toEqual([]);
  next.snapshot("local", true, state);
  await vi.waitFor(() => expect(opens(next)).toHaveLength(1));
  const transferId = "resumed";
  next.receive({
    t: "mediaOpened",
    requestId: opens(next)[0]?.requestId,
    transferId,
    totalBytes: 1,
    mimeType: "image/png",
    sha256,
  });
  const chunk = await vi.waitFor(() => {
    const sent = next.sent.find((f) => f.t === "media.readChunk");
    if (!sent) throw new Error("チャンクの要求待ち");
    return sent;
  });
  next.receive({
    t: "mediaChunk",
    requestId: chunk.requestId,
    transferId,
    offset: 0,
    dataBase64Url: "eA",
    eof: true,
  });
  expect((await result).status).toBe("ready");
});

it("利用者による手動切替で照合待ちの遷移を静かに取り消す", async () => {
  const { socket, runtime, bridge } = await setup();
  const select = vi.spyOn(runtime("a").store, "selectProjectThread");
  pool.navigate({ hostId: "a", projectId: CHAT_SCOPE, threadId: "same" });
  await Promise.resolve();
  expect(pool.activeId()).toBe("a");
  await bridge.selectHost("local");
  socket("a").open("a");
  expect(pool.problem()).toBeUndefined();
  expect(pool.activeId()).toBe("local");
  expect(select).not.toHaveBeenCalled();
});

it("ホストの状態が変わっても同じボタンに最新の表示と遷移先を反映する", async () => {
  const { socket, bridge, runtime } = await setup();
  socket("a").open("a");
  const select = vi.spyOn(runtime("a").store, "selectProjectThread");
  const view = mountHosts(pool);
  const button = () => findOne(view.root, (n) => n.props["data-host-id"] === "a");
  try {
    const initial = button();
    socket("a").receive({
      t: "threadSummaries",
      summaries: [{ ...summary, pendingPermissionCount: 1 }],
    });
    expect(button()).toBe(initial);
    expect(initial.props["title"]).toContain(summary.title);
    (initial.props["onClick"] as () => void)();
    await Promise.resolve();
    expect(bridge.selectConnectedHost).toHaveBeenCalledWith("a", 1);
    expect(bridge.selectHost).not.toHaveBeenCalled();
    expect(select).toHaveBeenCalledWith(CHAT_SCOPE, "same");
  } finally {
    view.dispose();
  }
});

it("1+4 の同時接続で背景は presence=false、liveThreads=[]、1秒時計なし、全購読と socket を解放する", async () => {
  vi.useFakeTimers();
  const { socket, sockets, runtime, bridge, doc, unsubscribe } = await setup();
  expect(sockets.size).toBe(5);
  expect(window.location.search).not.toContain("localToken");
  for (const [id, s] of sockets) {
    expect(s.url).not.toContain("apl_window_token");
    s.open(id);
    runtime(id).store.selectThread("same");
    expect(s.sent[0]).toEqual({ t: "clientPresence", foreground: id === "local" });
    expect(runtime(id).ws.workspaceVerified()).toBe(true);
  }
  const local = runtime("local");
  local.store.setTrackRunningTurns(true);
  const before = local.store.circuitNowMs();
  vi.advanceTimersByTime(1100);
  expect(local.store.circuitNowMs()).toBeGreaterThan(before);
  await bridge.selectHost("a");
  doc.dispatchEvent(new Event("visibilitychange"));
  const clocks = [...sockets.keys()].map((id) => runtime(id).store.circuitNowMs());
  vi.advanceTimersByTime(2200);
  expect([...sockets.keys()].map((id) => runtime(id).store.circuitNowMs())).toEqual(clocks);
  for (const [id, s] of sockets) {
    expect(s.sent.filter((f) => f.t === "subscribe").at(-1)?.liveThreads).toEqual(
      id === "a" ? ["same"] : [],
    );
    expect(s.sent.at(-1)).toEqual({ t: "clientPresence", foreground: id === "a" });
  }
  expect(pool.label("a")).toContain("SSH · studio-a");
  expect(bridge.getLocalWsToken).not.toHaveBeenCalled();
  expect(socket("local").close).not.toHaveBeenCalled();
  pool.dispose();
  for (const s of sockets.values()) expect(s.close).toHaveBeenCalledOnce();
  expect(unsubscribe).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

it("背景では欠落した本文を取得せず、復帰後に表示スレッドの長さ不一致分だけを補う", async () => {
  const { socket, runtime, bridge } = await setup();
  const remote = socket("a");
  remote.open("a");
  runtime("a").store.selectThread("same");
  remote.receive({
    t: "delta",
    prevSeq: 1,
    seq: 2,
    ops: [
      {
        op: "message.started",
        item: {
          kind: "message",
          id: "m",
          threadId: "same",
          turnId: "turn",
          role: "assistant",
          status: "streaming",
          text: "",
        },
      },
      { op: "message.completed", id: "m", len: 10 },
      { op: "message.completed", id: "missing", len: 20 },
    ],
  });
  const requests = () => remote.sent.filter((frame) => frame.t === "requestBody");
  expect(requests()).toEqual([]);
  expect(runtime("a").store.state.staleBodyMessagesByThread["same"]).toEqual(["m"]);
  await bridge.selectHost("a");
  expect(requests()).toEqual([{ t: "requestBody", mid: "m" }]);
});

it("背景では添付を1件だけ完了し、復帰時に次の転送と質問の途中入力を再開する", async () => {
  const { socket, runtime, bridge } = await setup();
  socket("local").open("local");
  const local = runtime("local");
  const { attachmentState, elicitationDrafts } = local.drafts;
  const question = elicitationDrafts.get("question", []);
  const release = vi.spyOn(URL, "revokeObjectURL");
  let resume!: () => void;
  const first = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const started: string[] = [];
  const transfer = vi.spyOn(local.ws, "transferAttachment").mockImplementation(async (req) => {
    if (req.op === "begin") {
      started.push(req.name ?? "");
      if (started.length === 1) await first;
    }
    return {
      t: "attachment.result",
      requestId: req.requestId,
      item: {
        id: req.id,
        name: "pic.png",
        mimeType: "image/png",
        byteLength: 1,
        kind: "image",
        sha256: "a".repeat(64),
      },
    };
  });
  attachmentState.add(
    ["1.png", "2.png"].map((name) => new File(["x"], name, { type: "image/png" })),
  );
  expect(started).toEqual(["1.png"]);
  await bridge.selectHost("a");
  expect(runtime("a").drafts.attachmentState.hasEntries()).toBe(false);
  expect(runtime("a").drafts.elicitationDrafts.size()).toBe(0);
  resume();
  await vi.waitFor(() => expect(attachmentState.items()).toHaveLength(1));
  expect(started).toEqual(["1.png"]);
  expect(bridge.setUnsavedDraftState).toHaveBeenLastCalledWith(true);
  expect(release).not.toHaveBeenCalled();
  transfer.mockRejectedValueOnce(new Error("transfer"));
  await bridge.selectHost("local");
  await vi.waitFor(() => expect(attachmentState.error()).toContain("transfer"));
  expect(attachmentState.entries()).toHaveLength(2);
  expect(elicitationDrafts.get("question", [])).toBe(question);
  const entry = attachmentState.entries()[1];
  if (!entry) throw new Error("添付が消失");
  attachmentState.retry(entry);
  await vi.waitFor(() => expect(attachmentState.items()).toHaveLength(2));
  expect(started).toEqual(["1.png", "2.png"]);
  local.store.selectThread("same");
  expect(release).toHaveBeenCalledTimes(2);
  expect(attachmentState.hasEntries()).toBe(false);
});

it("切断中の古い一覧で通知を開いても通常の接続操作にフォールバックしない", async () => {
  const { socket, bridge, runtime } = await setup();
  socket("a").open("a");
  const select = vi.spyOn(runtime("a").store, "selectProjectThread");
  bridge.selectConnectedHost.mockResolvedValueOnce({ ok: false, code: "invalid_host" });
  pool.navigate({ hostId: "a", projectId: CHAT_SCOPE, threadId: "same" });
  await Promise.resolve();
  expect(bridge.selectConnectedHost).toHaveBeenCalledWith("a", 1);
  expect(bridge.selectHost).not.toHaveBeenCalled();
  expect(bridge.connectHost).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  expect(pool.activeId()).toBe("local");
  expect(pool.problem()).toBe("disconnected");
});

it("別の会話の通知はホスト選択前に添付破棄を確認し、取消時は元の選択と添付を保つ", async () => {
  const { socket, bridge, runtime } = await setup();
  const first = newConversation(
    { id: "first", projectId: CHAT_SCOPE, role: "chat", title: "T1", preferredEngine: "codex" },
    1,
  );
  const second = { ...first, id: "same", title: "T2" };
  socket("a").open("a", true, {
    threads: { first, same: second },
    threadSummaries: { first: { ...summary, id: "first" }, same: summary },
  });
  const a = runtime("a");
  a.store.selectThread("first");
  const files = a.drafts.attachmentState;
  const release = vi.spyOn(URL, "revokeObjectURL");
  files.add([new File(["x"], "draft.png", { type: "image/png" })]);
  const entry = files.entries()[0];
  const open = (threadId: string | null) =>
    pool.navigate({ hostId: "a", projectId: CHAT_SCOPE, threadId });
  vi.mocked(window.confirm).mockReturnValue(false);
  open("same");
  await Promise.resolve();
  expect(window.confirm).toHaveBeenCalledOnce();
  expect(bridge.selectConnectedHost).not.toHaveBeenCalled();
  expect(pool.activeId()).toBe("local");
  expect(a.store.state.selectedThreadId).toBe("first");
  expect(files.entries()[0]).toBe(entry);
  expect(release).not.toHaveBeenCalled();
  open("first");
  await Promise.resolve();
  expect(window.confirm).toHaveBeenCalledOnce();
  expect(pool.activeId()).toBe("a");
  expect(files.entries()[0]).toBe(entry);
  await bridge.selectHost("local");
  vi.mocked(window.confirm).mockReturnValue(true);
  open("same");
  await Promise.resolve();
  expect(window.confirm).toHaveBeenCalledTimes(2);
  expect(a.store.state.selectedThreadId).toBe("same");
  expect(files.hasEntries()).toBe(false);
  expect(release).toHaveBeenCalledWith(entry?.preview);
});

it("照合待ちの間に新しく追加した添付も会話移動直前に保護する", async () => {
  const { socket, runtime } = await setup();
  const a = runtime("a");
  pool.navigate({ hostId: "a", projectId: CHAT_SCOPE, threadId: "same" });
  await Promise.resolve();
  a.store.newChat();
  const files = a.drafts.attachmentState;
  files.add([new File(["x"], "late.txt")]);
  vi.mocked(window.confirm).mockReturnValue(false);
  socket("a").open("a");
  expect(window.confirm).toHaveBeenCalledOnce();
  expect(a.store.state.composingChat).toBe(true);
  expect(files.hasEntries()).toBe(true);
});

it("未照合中に届いた新しい遷移だけを処理する", async () => {
  const { socket, runtime } = await setup();
  const selectA = vi.spyOn(runtime("a").store, "selectProjectThread");
  const selectB = vi.spyOn(runtime("b").store, "selectProjectThread");
  for (const hostId of ["a", "b"]) {
    pool.navigate({ hostId, projectId: CHAT_SCOPE, threadId: "same" });
    await Promise.resolve();
  }
  socket("a").open("a");
  expect(selectA).not.toHaveBeenCalled();
  expect(selectB).not.toHaveBeenCalled();
  socket("b").open("b");
  expect(selectB).toHaveBeenCalledWith(CHAT_SCOPE, "same");
  expect(pool.activeId()).toBe("b");
});

it("同じ接続世代で SSH 転送ポートが変わっても診断を破棄する", async () => {
  const { socket, receive, snapshot, runtime } = await setup();
  socket("a").open("old", true, { daemonStatus: { version: "0.2.1" } });
  const first = snapshot();
  receive({
    ...first,
    activeHostId: "a",
    snapshotSeq: first.snapshotSeq + 1,
    endpoint: { ...endpoint("a"), wsUrl: endpoint("b").wsUrl },
  });
  expect(runtime("a").store.state.daemonStatus).toBeNull();
  expect(pool.daemonStatus("a")).toBeNull();
});
it("非表示ホストの診断はトンネル変更と再接続で新しい snapshot まで消える", async () => {
  const { socket, runtime, reconnect } = await setup();
  const old = socket("a");
  old.open("old", true, { daemonStatus: { version: "0.2.1" } });
  expect(pool.daemonStatus("a")?.version).toBe("0.2.1");
  await reconnect({ a: "studio-a" });
  expect(runtime("a").store.state.daemonStatus).toBeNull();
  old.snapshot("old", true, { daemonStatus: { version: "stale" } });
  socket("a").start();
  expect(pool.daemonStatus("a")).toBeNull();
  socket("a").snapshot("new", true, { daemonStatus: { version: "0.3.1" } });
  expect(pool.daemonStatus("a")?.version).toBe("0.3.1");
  runtime("a").ws.reconnectNow();
  expect(pool.daemonStatus("a")).toBeNull();
});
it("同じ設定で再接続中は所有権を保ち、新しい epoch の受理時に旧 epoch を解放する", async () => {
  const { socket, runtime, reconnect } = await setup();
  socket("a").open("old");
  await reconnect({ a: "studio-a" });
  socket("b").open("old");
  expect(pool.duplicateOf("b")).toBe("a");
  socket("a").open("new");
  runtime("b").ws.reconnectNow();
  socket("b").open("old");
  expect(runtime("b").isConnected()).toBe(true);
  socket("c").open("new");
  expect(pool.duplicateOf("c")).toBe("a");
});

it("一時的な接続エラーでも同じ設定のホストが持つ epoch を解放しない", async () => {
  const { socket, snapshot, receive } = await setup();
  socket("a").open("one");
  const first = snapshot();
  receive({
    ...first,
    snapshotSeq: 2,
    connections:
      first.connections?.map((c) =>
        c.hostId === "a" ? { ...c, phase: "error", connectionGen: 2 } : c,
      ) ?? [],
  });
  expect(pool.snapshot()?.snapshotSeq).toBe(2);
  socket("b").open("one");
  expect(pool.duplicateOf("b")).toBe("a");
});

it("接続先変更の取消と保存失敗では添付を保ち、変更確定時だけ旧キューと転送を破棄する", async () => {
  const { socket, runtime, bridge } = await setup();
  const edit: UpsertDesktopHostInput = {
    id: "a",
    name: "Studio",
    transport: { kind: "ssh", sshTarget: "other", remotePort: 43120, fetchRemoteLocalToken: true },
  };
  const old = socket("a");
  old.open("old");
  await bridge.selectHost("a");
  const a = runtime("a");
  a.store.newChat();
  const files = a.drafts.attachmentState;
  const release = vi.spyOn(URL, "revokeObjectURL");
  files.add(
    ["first.png", "second.png"].map((name) => new File(["x"], name, { type: "image/png" })),
  );
  expect(old.sent.filter((f) => f.t === "attachment")).toHaveLength(1);
  await bridge.selectHost("local");
  vi.mocked(window.confirm).mockReturnValueOnce(false);
  expect((await pool.upsertHost(edit)).ok).toBe(false);
  expect(bridge.upsertHost).not.toHaveBeenCalled();
  expect(files.entries()).toHaveLength(2);
  bridge.upsertHost.mockResolvedValueOnce({ ok: false });
  expect((await pool.upsertHost(edit)).ok).toBe(false);
  expect(files.entries()).toHaveLength(2);
  expect(release).not.toHaveBeenCalled();
  expect((await pool.upsertHost(edit)).ok).toBe(true);
  expect(window.confirm).toHaveBeenCalledTimes(3);
  expect(files.hasEntries()).toBe(false);
  expect(release).toHaveBeenCalledTimes(2);
  expect(old.close).toHaveBeenCalledOnce();
  await bridge.selectHost("a");
  const next = socket("a");
  next.open("new");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(runtime("a").isConnected()).toBe(true);
  expect(runtime("a").drafts.attachmentState.hasEntries()).toBe(false);
  expect(next.sent.filter((f) => f.t === "attachment")).toEqual([]);
});

it("接続先変更で転送中の HTTP を中断し、新しい接続で WS に再送しない", async () => {
  const { socket, runtime, bridge, reconnect } = await setup();
  socket("a").open("old");
  await bridge.selectHost("a");
  const a = runtime("a");
  a.store.newChat();
  const fetch = vi.fn<typeof globalThis.fetch>(
    (_, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new TypeError("cancelled")), {
          once: true,
        });
      }),
  );
  vi.stubGlobal("fetch", fetch);
  vi.spyOn(a.media.attachmentHttpTransport, "getConfig").mockReturnValue({
    endpointUrl: "http://127.0.0.1:43121/api/attachments",
    headers: {},
  });
  const send = vi.spyOn(a.ws, "transferAttachment");
  a.drafts.attachmentState.add([new File(["x"], "original.txt")]);
  const signal = fetch.mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  await reconnect({ a: "other" });
  socket("a").open("new");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(signal?.aborted).toBe(true);
  expect(fetch).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
  expect(socket("a").sent.filter((f) => f.t === "attachment")).toEqual([]);
});

it("同じ SSH 宛先の再接続では保留添付を維持し、別の宛先への外部更新では隔離する", async () => {
  const { socket, runtime, reconnect, bridge } = await setup();
  socket("a").open("old");
  const a = runtime("a");
  a.store.newChat();
  const files = a.drafts.attachmentState;
  files.add([new File(["x"], "draft.txt")]);
  const host = pool.snapshot()?.hosts.find((h) => h.id === "a");
  if (host?.transport.kind !== "ssh") throw new Error("SSH 設定なし");
  await pool.upsertHost({
    id: "a",
    name: "A2",
    transport: {
      ...host.transport,
      sshTarget: " studio-a ",
      fetchRemoteLocalToken: false,
    },
  });
  socket("a").open("old");
  expect(runtime("a")).toBe(a);
  expect(files.hasEntries()).toBe(true);
  expect(window.confirm).not.toHaveBeenCalled();
  await reconnect({ a: "other" });
  socket("a").open("new");
  await bridge.selectHost("a");
  expect(runtime("a").drafts.attachmentState.hasEntries()).toBe(false);
  expect(socket("a").sent.filter((f) => f.t === "attachment")).toEqual([]);
});

it("A の接続先を編集すると照合待ちでも B は A の元の daemon に接続できる", async () => {
  const { socket, runtime, reconnect } = await setup();
  socket("a").open("old");
  await reconnect({ a: "new-machine" });
  socket("b").open("old");
  socket("a").open("new");
  expect(runtime("a").store.state.epoch).toBe("new");
  expect(runtime("b").store.state.epoch).toBe("old");
});

it("A と B の接続先を入れ替えても互いの旧 epoch に拒否されない", async () => {
  const { socket, runtime, reconnect } = await setup();
  socket("a").open("one");
  socket("b").open("two");
  await reconnect({ a: "studio-b", b: "studio-a" });
  socket("b").open("one");
  socket("a").open("two");
  expect(runtime("a").store.state.epoch).toBe("two");
  expect(runtime("b").store.state.epoch).toBe("one");
});

it("入力途中の質問があれば切断・削除を確認し、初期表示や編集取り消しでは確認しない", async () => {
  const { runtime, bridge, storage } = await setup();
  const r = runtime("a");
  const drafts = r.drafts.elicitationDrafts;
  const initial = drafts.get("q", []);
  drafts.set("q", { ...initial, activeStepIndex: 1 });
  expect(r.hasVolatileInput()).toBe(false);
  drafts.set("q", { ...initial, textByKey: { answer: "未送信の回答" } });
  expect(r.hasVolatileInput()).toBe(true);
  expect(bridge.setUnsavedDraftState).toHaveBeenLastCalledWith(true);
  r.persistence.flushPersistedUiSession();
  expect([...storage.values()].join("")).not.toContain("未送信の回答");
  vi.mocked(window.confirm).mockReturnValue(false);
  expect((await pool.disconnectHost("a")).ok).toBe(false);
  expect((await pool.removeHost("a")).ok).toBe(false);
  expect(bridge.disconnectHost).not.toHaveBeenCalled();
  expect(drafts.get("q", []).textByKey["answer"]).toBe("未送信の回答");
  drafts.set("q", { ...initial, textByKey: { answer: "" } });
  expect(r.hasVolatileInput()).toBe(false);
  drafts.set("q", { ...initial, booleanByKey: { answer: true } });
  expect(r.hasVolatileInput()).toBe(true);
  drafts.retainOnly(new Set());
  expect(bridge.setUnsavedDraftState).toHaveBeenLastCalledWith(false);
  expect((await pool.disconnectHost("a")).ok).toBe(true);
  expect(window.confirm).toHaveBeenCalledTimes(2);
});

it("重複を拒否し、古い一覧や世代では復活させず、所有者の切断で再試行できる", async () => {
  const { socket, runtime, snapshot, receive, bridge } = await setup();
  socket("a").open("one");
  socket("b").open("one");
  expect(pool.duplicateOf("b")).toBe("a");
  expect(runtime("b").store.state.epoch).toBeNull();
  const first = snapshot();
  receive({ ...first, snapshotSeq: 0, connections: [] });
  receive({
    ...first,
    snapshotSeq: 2,
    connections: [{ hostId: "a", phase: "error", connectionGen: 0 }],
  });
  expect(pool.snapshot()?.snapshotSeq).toBe(1);
  runtime("a").ws.disconnect();
  runtime("b").ws.reconnectNow();
  socket("b").open("one");
  expect(pool.duplicateOf("b")).toBe("a");
  await bridge.disconnectHost("a");
  runtime("b").ws.reconnectNow();
  socket("b").open("one");
  expect(runtime("b").ws.workspaceVerified()).toBe(true);
});

it("通知は初回を除き背景だけに出し、同じIDの別ホスト・未接続・削除済みには遷移しない", async () => {
  const { socket, runtime, bridge } = await setup();
  socket("local").open("local");
  socket("a").open("a");
  socket("b").open("b", false);
  expect(bridge.notifyHostEvent).not.toHaveBeenCalled();
  socket("a").receive({ t: "threadSummaries", summaries: [{ ...summary, status: "completed" }] });
  expect(bridge.notifyHostEvent).toHaveBeenCalledWith(
    expect.objectContaining({ hostId: "a", kind: "completed" }),
  );
  expect(pool.otherHosts().find((r) => r.id === "a")?.item?.kind).toBe("completed");
  const go = (hostId: string) => pool.navigate({ hostId, projectId: CHAT_SCOPE, threadId: "same" });
  go("gone");
  expect(pool.problem()).toBe("missing");
  go("e");
  expect(pool.problem()).toBe("disconnected");
  expect(bridge.selectHost).not.toHaveBeenCalled();
  expect(bridge.selectConnectedHost).not.toHaveBeenCalled();
  expect(bridge.connectHost).not.toHaveBeenCalled();
  go("b");
  await Promise.resolve();
  expect(pool.problem()).toBe("target");
  expect(runtime("local").store.state.selectedThreadId).not.toBe("same");
  const select = vi.spyOn(runtime("a").store, "selectProjectThread");
  go("a");
  await Promise.resolve();
  expect(select).toHaveBeenCalledWith(CHAT_SCOPE, "same");
  runtime("a").store.selectThread("same");
  socket("a").receive({ t: "threadSummaries", summaries: [summary] });
  socket("a").receive({ t: "threadSummaries", summaries: [{ ...summary, status: "failed" }] });
  expect(bridge.notifyHostEvent).toHaveBeenCalledOnce();
  await bridge.selectHost("local");
  expect(pool.otherHosts().find((r) => r.id === "a")?.item).toBeUndefined();
});

it("未送信入力を全ホストで集約し、削除後は破棄時の保存でも下書きが復活しない", async () => {
  const { runtime, storage, bridge } = await setup();
  const a = runtime("a");
  a.drafts.handleDraftChange("draft-a");
  a.drafts.workerDrafts[1]({
    p: {
      title: "worker-a",
      engine: "codex",
      createWorktree: true,
      open: true,
      effort: "",
      model: "",
    },
  });
  a.persistence.flushPersistedUiSession();
  expect(storage.get("anyprojects.desktop.ui.session.v1:a")).toContain("draft-a");
  expect(storage.get("anyprojects.desktop.ui.session.v1:a")).not.toContain("worker-a");
  expect(bridge.setUnsavedDraftState).toHaveBeenLastCalledWith(true);
  vi.mocked(window.confirm).mockReturnValueOnce(false);
  expect((await pool.disconnectHost("a")).ok).toBe(false);
  expect(bridge.disconnectHost).not.toHaveBeenCalled();
  const dispose = vi.spyOn(a, "dispose");
  const clear = vi.spyOn(a.persistence, "clearHost");
  a.drafts.handleDraftChange("final");
  await pool.removeHost("a");
  expect(bridge.removeHost).toHaveBeenCalledBefore(dispose);
  expect(dispose).toHaveBeenCalledBefore(clear);
  expect(storage.has("anyprojects.desktop.ui.session.v1:a")).toBe(false);
  expect(pool.runtime("a")).toBeUndefined();
  expect(bridge.setUnsavedDraftState).toHaveBeenLastCalledWith(false);
});

it("同じターンの質問と承認を実際の ID ごとに通知し、回答済みの下書きは確認対象から外す", async () => {
  const { socket, bridge, runtime } = await setup();
  const ws = socket("a");
  const chat = newConversation(
    { id: "same", projectId: CHAT_SCOPE, role: "chat", title: "質問", preferredEngine: "codex" },
    1,
  );
  ws.open("one", true, { threads: { same: chat } });
  let seq = 1;
  const upsert = (op: object) => ws.receive({ t: "delta", prevSeq: seq, seq: ++seq, ops: [op] });
  const ask = (id: string, status = "pending") =>
    upsert({
      op: "elicitation.upserted",
      elicitation: {
        id,
        status,
        threadId: "same",
        turnId: "t",
        createdAt: 1,
        autoResolutionAt: null,
        requestedSchema: { type: "object", properties: {} },
      },
    });
  ask("q1");
  const r = runtime("a");
  const drafts = r.drafts.elicitationDrafts;
  drafts.set("q1", { ...drafts.get("q1", []), textByKey: { value: "回答" } });
  expect(r.hasVolatileInput()).toBe(true);
  ask("q1", "accepted");
  expect(r.hasVolatileInput()).toBe(false);
  ask("q2");
  ask("q2");
  const permit = (id: string, trustLevel: string) =>
    upsert({
      op: "permission.upserted",
      permission: {
        id,
        trustLevel,
        status: "pending",
        threadId: "same",
        turnId: "t",
        createdAt: 1,
      },
    });
  permit("p1", "untrusted");
  permit("p2", "trusted");
  upsert({ op: "privilegedCommand.upserted", command: privilegedFixture() });
  upsert({ op: "privilegedCommand.upserted", command: privilegedFixture() });
  const events = bridge.notifyHostEvent.mock.calls.map(([event]) => event);
  expect(events.map((e) => e.eventId)).toEqual([
    "question:q1",
    "question:q2",
    "approval:p1",
    "approval:p2",
    "approval:root",
  ]);
  expect(events[2]?.untrusted).toBe(true);
  expect(events[3]?.untrusted).toBeUndefined();
  expect(bridge.reportHostAttention).toHaveBeenLastCalledWith(
    expect.objectContaining({ pendingApprovals: 3, pendingQuestions: 1 }),
  );
});

it("未読込の同一ターンで 1→0→1 を別通知にし、同じ件数の再接続では通知を増やさない", async () => {
  const { socket, runtime, bridge } = await setup();
  const thread = { ...summary, projectId: "other" };
  const state = (count: number) => ({
    threadSummaries: { same: { ...thread, pendingElicitationCount: count } },
  });
  socket("a").open("one", true, state(0));
  const report = (count: number) =>
    socket("a").receive({ t: "threadSummaries", summaries: [state(count).threadSummaries.same] });
  report(1);
  runtime("a").ws.reconnectNow();
  socket("a").open("one", true, state(1));
  report(1);
  expect(bridge.notifyHostEvent).toHaveBeenCalledOnce();
  report(0);
  report(1);
  const events = bridge.notifyHostEvent.mock.calls.map(([event]) => event);
  expect(events.map((e) => e.kind)).toEqual(["question", "question"]);
  expect(new Set(events.map((e) => e.eventId)).size).toBe(2);
});

it("ゴミ箱から復元した終端スレッドの完了や失敗は新規通知にしない", async () => {
  const { socket, bridge } = await setup();
  socket("a").open("a", false);
  socket("a").receive({
    t: "threadSummaries",
    summaries: [
      { ...summary, status: "completed" },
      { ...summary, id: "old", status: "failed" },
    ],
  });
  expect(bridge.notifyHostEvent).not.toHaveBeenCalled();
  expect(pool.otherHosts().find((row) => row.id === "a")?.item).toBeUndefined();
});

it("初回・epoch 変更では集計だけを行い Worker の完了、失敗、中断と承認・質問のみ通知する", () => {
  const next = {
    epoch: "new",
    threads: [
      {
        ...summary,
        pendingPermissionCount: 2,
        pendingElicitationCount: 1,
        status: "completed" as const,
      },
      { ...summary, id: "chat", role: "chat" as const, status: "completed" as const },
      { ...summary, id: "coord", role: "coordinator" as const, status: "completed" as const },
      { ...summary, id: "i", interruptedByRestart: true },
      { ...summary, id: "b", status: "blocked" as const },
      { ...summary, id: "n", status: "needs_input" as const },
    ],
  };
  expect(diffHostAttention(null, next)).toMatchObject({
    pendingApprovals: 2,
    pendingQuestions: 1,
    changes: [],
  });
  const initial = diffHostAttention(null, {
    epoch: "old",
    threads: [
      summary,
      { ...summary, id: "i" },
      { ...summary, id: "chat", role: "chat" },
      { ...summary, id: "coord", role: "coordinator" },
    ],
  }).state;
  expect(diffHostAttention(initial, next).changes).toEqual([]);
  expect(diffHostAttention({ ...initial, epoch: "new" }, next).changes.map((c) => c.kind)).toEqual([
    "approval",
    "question",
    "completed",
    "failed",
  ]);
  expect(attentionItems(next.threads, new Set(["i"])).map((i) => i.kind)).toEqual([
    "approval",
    "failed",
    "needs_input",
    "blocked",
  ]);
});

it("同じ sessionId の状態遷移を再描画し別ホストへの送信・キャンセル・終了を拒否する", () => {
  const request = vi.fn();
  const h = mountLogin(request);
  const button = (name: string) =>
    findOne(h.root, (n) => name in n.props).props.onClick as () => void;
  try {
    h.change("starting");
    const old = button("data-login-cancel");
    h.change("awaiting_input");
    old();
    expect(request).not.toHaveBeenCalled();
    const input = findOne(h.root, (n) => "data-login-input" in n.props) as TestNode & {
      value: string;
    };
    input.value = "test-code";
    h.switchTo("b");
    button("data-login-submit")();
    button("data-login-cancel")();
    expect(input.value).toBe("test-code");
    h.switchTo("a");
    button("data-login-submit")();
    expect(request).toHaveBeenCalledOnce();
    expect(input.value).toBe("");
    h.change("succeeded");
    h.switchTo("b");
    const done = findOne(h.root, (n) => n.tag === "button").props.onClick as () => void;
    done();
    expect(request).toHaveBeenCalledOnce();
  } finally {
    h.dispose();
  }
});

const surfaceTarget = { projectId: CHAT_SCOPE, threadId: "same", surfaceId: "plan" };
async function loadDraft(runtime: HostRuntime, socket: Socket) {
  const pending = runtime.ws.openSurfaceDraft(surfaceTarget, 1);
  const frame = socket.sent.at(-1);
  if (frame?.t !== "requestSurfaceDraft") throw new Error("下書き要求がありません");
  socket.receive({
    t: "surfaceDraft",
    ok: true,
    requestId: frame.requestId,
    draft: { draftVersion: 0, baseRevision: 1, values: {} },
  });
  const result = await pending;
  if (!result) throw new Error("下書きを取得できません");
  return result;
}

it("復元できないサイズの変更で編集中の値や保存要求を置き換えない", async () => {
  const { runtime, socket } = await setup();
  const local = runtime("local");
  const first = socket("local");
  first.open("local");
  const draft = await loadDraft(local, first);
  draft.edit({ name: "kept" });
  draft.edit({ name: "x".repeat(SURFACE_VALUES_MAX_BYTES) });
  expect(draft.values()).toEqual({ name: "kept" });
  void draft.flush();
  expect(first.sent.at(-1)).toMatchObject({ t: "saveSurfaceDraft", values: { name: "kept" } });
});

it("操作画面の未保存値をホスト間で隔離し、切替前に即時保存して照合前と背景中は保護する", async () => {
  const { runtime, socket, bridge } = await setup();
  const local = runtime("local");
  const first = socket("local");
  const remote = runtime("a");
  const second = socket("a");
  first.start();
  expect(await local.ws.openSurfaceDraft(surfaceTarget, 1)).toBeUndefined();
  first.snapshot("local");
  second.open("a");
  const draft = await loadDraft(local, first);
  draft.edit({ name: "local" });
  expect(local.hasVolatileInput()).toBe(true);
  expect(local.hasUnsaved()).toBe(true);
  expect(bridge.setUnsavedDraftState).toHaveBeenLastCalledWith(true);
  vi.mocked(window.confirm).mockReturnValueOnce(false);
  pool.navigate({ hostId: "a", projectId: CHAT_SCOPE, threadId: "same" });
  expect(bridge.selectConnectedHost).not.toHaveBeenCalled();
  await bridge.selectHost("a");
  const saved = first.sent.filter((f) => f.t === "saveSurfaceDraft");
  expect(saved).toHaveLength(1);
  expect(saved[0]?.values).toEqual({ name: "local" });
  draft.edit({ name: "hidden" });
  expect(draft.values()).toEqual({ name: "local" });
  expect(local.hasUnsaved()).toBe(true);
  const other = await loadDraft(remote, second);
  expect(other.values()).toEqual({});
  expect(remote.hasUnsaved()).toBe(false);
  first.receive({
    t: "surfaceDraft",
    requestId: saved[0]?.requestId,
    ok: true,
    draft: { draftVersion: 1, baseRevision: 1, values: draft.values() },
  });
  await Promise.resolve();
  expect(local.hasUnsaved()).toBe(false);
  other.edit({ name: "remote" });
  vi.mocked(window.confirm).mockReturnValue(false);
  expect((await pool.disconnectHost("a")).ok).toBe(false);
  expect((await pool.removeHost("a")).ok).toBe(false);
  expect(bridge.disconnectHost).not.toHaveBeenCalled();
  for (const ws of [first, second]) expect(ws.sent.filter((f) => f.t === "command")).toEqual([]);
});

it("操作画面は400ms後に一度だけ保存し、競合を自動上書きせず再接続・snapshot で送信しない", async () => {
  const { runtime, socket } = await setup();
  const host = runtime("local");
  const first = socket("local");
  first.open("local");
  const draft = await loadDraft(host, first);
  vi.useFakeTimers();
  const saves = () => first.sent.filter((f) => f.t === "saveSurfaceDraft");
  draft.edit({ name: "first" });
  vi.advanceTimersByTime(350);
  draft.edit({ name: "second" });
  vi.advanceTimersByTime(399);
  expect(saves()).toHaveLength(0);
  vi.advanceTimersByTime(1);
  expect(saves()).toHaveLength(1);
  first.receive({
    t: "surfaceDraft",
    requestId: saves()[0]?.requestId,
    ok: false,
    code: "CONFLICT",
    draft: { baseRevision: 1, draftVersion: 5, values: { name: "remote" } },
  });
  await Promise.resolve();
  expect(draft.conflict()?.values).toEqual({ name: "remote" });
  expect(draft.values()).toEqual({ name: "second" });
  host.ws.flushSurfaceDrafts();
  expect(saves()).toHaveLength(1);
  expect(host.hasUnsaved()).toBe(true);
  host.ws.reconnectNow();
  const next = socket("local");
  next.start();
  host.ws.flushSurfaceDrafts();
  next.snapshot("local");
  expect(next.sent.some((f) => f.t === "command" || f.t === "saveSurfaceDraft")).toBe(false);
  draft.discard();
  expect(host.hasUnsaved()).toBe(false);
});

it("送信 ACK が保存応答を追い越しても次の保存で自分の変更と競合しない", async () => {
  const { runtime, socket } = await setup();
  const host = runtime("local");
  const ws = socket("local");
  ws.open("local");
  const draft = await loadDraft(host, ws);
  draft.edit({ name: "first" });
  const saving = draft.flush();
  const save = ws.sent.at(-1);
  if (save?.t !== "saveSurfaceDraft") throw new Error("保存要求がありません");
  const sending = draft.submit(false);
  const command = ws.sent.at(-1);
  if (command?.t !== "command") throw new Error("送信要求がありません");
  ws.receive({ t: "command.ack", commandId: command.commandId, ok: true, seq: 2 });
  expect(await sending).toBe(true);
  expect(host.hasUnsaved()).toBe(false);
  ws.receive({
    t: "surfaceDraft",
    ok: true,
    requestId: save.requestId,
    draft: { baseRevision: 1, draftVersion: 1, values: save.values },
  });
  await saving;
  draft.edit({ name: "second" });
  void draft.flush();
  expect(ws.sent.at(-1)).toMatchObject({
    t: "saveSurfaceDraft",
    expectedDraftVersion: 1,
    values: { name: "second" },
  });
});

it.each([1, 2])(
  "新版の提示と競合後、閉じて第%i版を開き直して旧版の未保存値だけを破棄できる",
  async (revision) => {
    const { runtime, socket, bridge } = await setup();
    const host = runtime("local");
    const ws = socket("local");
    const first = {
      ...artifact,
      ...surfaceTarget,
      kind: "interactive",
      revision: 1,
      untrusted: false,
    } as const;
    const second = { ...first, revision: 2, id: "next", ordinal: 3 };
    ws.open("local", true, { items: { chart: first } });
    const view = mountSurface(host, first);
    const draft = await loadDraft(host, ws);
    draft.edit({ name: "local" });
    const saving = draft.flush();
    const save = ws.sent.at(-1);
    if (save?.t !== "saveSurfaceDraft") throw new Error("保存要求がありません");
    ws.snapshot("local", true, { items: { chart: first, next: second } });
    ws.receive({
      t: "surfaceDraft",
      requestId: save.requestId,
      ok: false,
      code: "CONFLICT",
      draft: { baseRevision: 2, draftVersion: 1, values: { name: "remote" } },
    });
    await saving;
    expect(draft.conflict()?.baseRevision).toBe(2);
    view.dispose();
    expect(host.hasUnsaved()).toBe(true);
    expect(host.ws.unsavedSurfaceDrafts("other", "plan")).toEqual([]);
    expect(host.ws.unsavedSurfaceDrafts("same", "other")).toEqual([]);
    const reopened = mountSurface(host, revision === 1 ? first : second);
    try {
      expect(getText(reopened.root)).toContain("Revision 1 has unsaved changes.");
      const button = findOne(reopened.root, (n) => n.props["data-discard-surface-draft"] === 1);
      (button.props.onClick as () => void)();
      expect(getText(reopened.root)).not.toContain("unsaved changes");
      expect(host.hasUnsaved()).toBe(false);
      expect(bridge.setUnsavedDraftState).toHaveBeenLastCalledWith(false);
      expect(ws.sent.filter((f) => f.t === "saveSurfaceDraft")).toHaveLength(1);
    } finally {
      reopened.dispose();
    }
  },
);

it("無効な数値や未知の項目で古い値の確認を阻止し、次の有効な入力で復帰する", async () => {
  const { runtime, socket, doc, bridge } = await setup();
  Object.assign(bridge, { htmlFrameGuarded: true });
  window.location.href = "file:///index.html";
  Object.assign(doc, { baseURI: window.location.href });
  const host = runtime("local");
  const ws = socket("local");
  const panel = {
    ...artifact,
    ...surfaceTarget,
    kind: "interactive",
    revision: 1,
    untrusted: false,
  } as const;
  ws.open("local", true, { items: { chart: panel } });
  const view = mountSurface(host, panel);
  try {
    const schema = { type: "object", properties: { amount: { type: "number" } }, required: [] };
    ws.receive({
      t: "htmlArtifact",
      ok: true,
      requestId: htmlRequests(ws)[0]?.requestId,
      artifact: panel,
      html,
      schema,
    });
    await vi.waitFor(() => expect(ws.sent.at(-1)?.t).toBe("requestSurfaceDraft"));
    const request = ws.sent.at(-1);
    if (request?.t !== "requestSurfaceDraft") throw new Error("下書き要求がありません");
    ws.receive({
      t: "surfaceDraft",
      ok: true,
      requestId: request.requestId,
      draft: { draftVersion: 1, baseRevision: 1, values: { amount: 10 } },
    });
    await vi.waitFor(() => expect(getText(view.root)).toContain("Run surface"));
    const start = findOne(view.root, (n) => "data-surface-start" in n.props);
    (start.props.onClick as () => void)();
    const frame = findOne(view.root, (n) => n.tag === "iframe");
    const source = { postMessage: vi.fn() };
    const token = /const token="([^"]+)"/.exec(Reflect.get(frame, "srcdoc"))?.[1];
    Object.assign(frame, { contentWindow: source });
    let seq = 0;
    const send = (type: string, values?: unknown) =>
      window.dispatchEvent(
        Object.assign(new Event("message"), {
          source,
          origin: "null",
          data: { v: 1, token, type, seq: ++seq, ...(values !== undefined ? { values } : {}) },
        }),
      );
    send("ready");
    expect(source.postMessage).toHaveBeenCalledOnce();
    const review = findOne(view.root, (n) => "data-surface-review" in n.props);
    for (const values of [{ amount: Number.NaN }, { amount: null }, { unknown: 20 }]) {
      send("draft", values);
      expect(getText(view.root)).toContain("invalid input");
      expect(review.props.disabled).toBe(true);
      send("requestSubmit");
      const click = new Event("click", { cancelable: true });
      (review.props.onClick as (event: Event) => void)(click);
      expect(click.defaultPrevented).toBe(true);
      expect(getText(view.root)).toContain("invalid input");
      expect(ws.sent.some((f) => f.t === "command")).toBe(false);
      send("draft", { amount: 20 });
      expect(getText(view.root)).not.toContain("invalid input");
      expect(review.props.disabled).toBe(false);
    }
  } finally {
    view.dispose();
  }
});

function privilegedFixture(): PrivilegedCommandSummary {
  return {
    operationId: "root",
    threadId: "same",
    projectId: CHAT_SCOPE,
    hostId: "daemon-123",
    argv: ["/usr/bin/stat", " x\u202e "],
    cwd: "/tmp/\u200b",
    reason: "fixture\u00a0",
    mutableInputs: [{ path: "/tmp/a\u2066", unavailable: "EACCES" }],
    status: "awaiting_approval",
    requestDigest: "a".repeat(64),
    createdAt: 1,
    updatedAt: 2,
    approvalExpiresAt: Date.now() + 600000,
    commandMayHaveRun: false,
    outcome: "not_started",
  };
}
function privilegedSnapshot(command: PrivilegedCommandSummary) {
  return {
    threads: {
      same: newConversation(
        {
          id: "same",
          projectId: CHAT_SCOPE,
          role: "chat",
          title: "Test",
          preferredEngine: "codex",
        },
        1,
      ),
    },
    privilegedCommandsSupported: true,
    privilegedCommands: [command],
  };
}
function lastPrivileged(ws: Socket) {
  const frame = ws.sent.findLast((f) => f.t === "privileged.request");
  if (!frame) throw new Error("missing request");
  return frame;
}
it.each([
  ["local", "direct_http", true],
  ["full", "e2ee_chunk", true],
  ["full", "direct_http", false],
  ["supervisor", "e2ee_chunk", false],
] as const)("特権要求の送信制約 %s %s", async (scope, mediaDeliveryMode, allowed) => {
  const { runtime, socket } = await setup();
  const r = runtime("local"),
    ws = socket("local");
  const authContext =
    scope === "local"
      ? { mode: "local", scope }
      : { mode: "remote", scope, deviceId: "1", deviceName: "test" };
  ws.open("host", true, {
    ...privilegedSnapshot(privilegedFixture()),
    authContext,
    mediaDeliveryMode,
  });
  const command = r.store.state.privilegedCommands.root;
  if (!command) throw new Error("missing");
  expect(r.store.state.threadSummaries.same?.pendingPrivilegedCount).toBe(1);
  expect(r.store.state.threadSummaries.same?.pendingPermissionCount).toBe(0);
  const client = r.ws.privileged;
  expect(client.request(command, "approve")).toBe(allowed);
  if (allowed)
    expect(lastPrivileged(ws).action).toMatchObject({
      hostId: "daemon-123",
      operationId: "root",
      kind: "approve",
    });
  else {
    const card = mountPrivileged(r, command);
    expect(getText(card.root)).toContain("E2EE");
    for (const action of ["deny", "allow-once"])
      expect(
        findOne(card.root, (n) => n.props["data-privileged-action"] === action).props.disabled,
      ).toBe(true);
    card.dispose();
    expect(client.request(command, "deny")).toBe(false);
    expect(ws.sent.some((f) => f.t === "privileged.request")).toBe(false);
  }
  ws.snapshot("host");
  expect(r.store.state.privilegedCommands).toEqual({});
  expect(r.store.state.privilegedCommandsSupported).toBe(false);
});
it("特権カードはホスト表示名を優先し、Provider がなければデーモンの識別子を表示する", async () => {
  const { runtime } = await setup();
  const command = privilegedFixture();
  for (const label of [undefined, { id: "alias", name: "Mac Studio" }]) {
    const card = mountPrivileged(runtime("local"), command, label);
    try {
      const host = findOne(
        card.root,
        (n) => n.props["data-host-id"] === (label?.id ?? command.hostId),
      );
      expect(getText(host)).toBe(label?.name ?? command.hostId);
      expect(host.props.title).toBe(label?.name ?? command.hostId);
    } finally {
      card.dispose();
    }
  }
});

it("所有者の秘密欄は同一の再同期で維持し、入力は空白を含めて一度だけ送る", async () => {
  const { runtime, socket, storage } = await setup();
  const r = runtime("local"),
    ws = socket("local");
  const initial = privilegedFixture();
  ws.open("host", true, privilegedSnapshot(initial));
  const client = r.ws.privileged,
    command = r.store.state.privilegedCommands.root;
  if (!command) throw new Error("missing");
  const card = mountPrivileged(r, command);
  const click = (action: string) =>
    (
      findOne(card.root, (n) => n.props["data-privileged-action"] === action).props.onClick as (e: {
        detail: number;
      }) => void
    )({ detail: 1 });
  const input = () => findOne(card.root, (n) => n.tag === "input") as TestNode & { value: string };
  try {
    for (const codePoint of ["202E", "200B", "00A0", "2066"])
      expect(getText(card.root)).toContain(`\\u{${codePoint}}`);
    expect(() => input()).toThrow();
    click("allow-once");
    const approve = lastPrivileged(ws);
    const started = { ...initial, status: "started" as const };
    const session = { ...started, phase: "awaiting_secret", expiresAt: Date.now() + 90000 };
    ws.receive({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [{ op: "privilegedCommand.upserted", command: started }],
    });
    expect(r.store.state.privilegedCommands.root).toBe(command);
    expect(r.store.state.threadSummaries.same?.pendingPrivilegedCount ?? 0).toBe(0);
    ws.receive({ t: "privileged.session", session: { ...started, phase: "starting" } });
    ws.receive({ t: "privileged.result", ok: true, requestId: approve.requestId });
    expect(client.session("root")?.phase).toBe("starting");
    expect(() => input()).toThrow();
    ws.receive({ t: "privileged.session", session });
    const original = client.session("root");
    const node = input();
    expect(node.props).not.toHaveProperty("value");
    const secret = "  fixture-canary  ";
    node.value = secret;
    ws.snapshot("host", true, privilegedSnapshot(started));
    const resume = lastPrivileged(ws);
    expect(resume.action).toEqual({ kind: "resume", operationId: "root", hostId: initial.hostId });
    ws.receive({ t: "privileged.result", requestId: resume.requestId, ok: true, session });
    expect(client.session("root")).toBe(original);
    expect(input()).toBe(node);
    expect(node.value).toBe(secret);
    expect(r.hasVolatileInput()).toBe(false);
    expect(r.hasUnsaved()).toBe(false);
    click("submit");
    expect(node.value).toBe("");
    const submission = lastPrivileged(ws);
    expect(submission.action).toMatchObject({
      kind: "submit",
      input: secret,
      hostId: initial.hostId,
    });
    expect(client.request(command, "submit", secret)).toBe(false);
    expect(
      JSON.stringify([r.store.state, Array.from(storage), client.session("root")]),
    ).not.toContain(secret);
    node.value = "cleanup";
    ws.receive({ t: "privileged.session", session: { ...started, phase: "running" } });
    expect(node.value).toBe("");
    expect(() => input()).toThrow();
    ws.receive({ t: "privileged.result", ok: true, requestId: submission.requestId });
    const terminal = { ...started, status: "finished", exitCode: 0, outcome: "completed" };
    ws.receive({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [{ op: "privilegedCommand.upserted", command: terminal }],
    });
    const result = lastPrivileged(ws);
    expect(result.action.kind).toBe("resume");
    ws.receive({
      t: "privileged.result",
      ok: true,
      requestId: result.requestId,
      session: { ...terminal, stdoutSummary: "owner-only" },
    });
    expect(getText(card.root)).toContain("owner-only");
    r.ws.resubscribe();
    ws.snapshot("host", true, { privilegedCommands: [], privilegedCommandsSupported: true });
    expect(getText(card.root)).toContain("owner-only");
    expect(r.store.state.privilegedCommands.root?.status).toBe("finished");
    expect(JSON.stringify(r.store.state)).not.toContain("owner-only");
    click("dismiss");
    expect(client.session("root")).toBeUndefined();
    expect(r.store.state.privilegedCommands.root).toBeUndefined();
  } finally {
    card.dispose();
  }
});
it("再接続時は検証後にだけ再開し権限変更で所有者情報を破棄する", async () => {
  const { runtime, socket } = await setup();
  const r = runtime("local"),
    client = r.ws.privileged;
  const started = { ...privilegedFixture(), status: "started" as const };
  const snap = privilegedSnapshot(started);
  const session = { ...started, phase: "awaiting_secret", expiresAt: Date.now() + 60000 };
  const first = socket("local");
  first.open("host", true, snap);
  first.receive({
    t: "privileged.result",
    requestId: lastPrivileged(first).requestId,
    ok: true,
    session,
  });
  const previous = client.session("root");
  expect(previous).toBeDefined();
  const command = r.store.state.privilegedCommands.root;
  if (!command) throw new Error("特権コマンドがありません");
  const card = mountPrivileged(r, command);
  const controls = () =>
    collectNodes(card.root, (n) => n.tag === "input" || !!n.props["data-privileged-action"]);
  expect(controls()).toHaveLength(3);
  expect(client.request(command, "submit", "fixture")).toBe(true);
  r.ws.reconnectNow();
  expect(client.session("root")).toBeUndefined();
  const second = socket("local");
  second.start();
  expect(client.canSend()).toBe(false);
  expect(second.sent.some((f) => f.t === "privileged.request")).toBe(false);
  second.snapshot("host", true, snap);
  expect(client.canSend()).toBe(true);
  expect(getText(card.root)).toContain("Checking status…");
  expect(client.failed("root")).toBe(true);
  expect(collectNodes(card.root, (n) => n.props.role === "alert")).toHaveLength(0);
  expect(controls()).toHaveLength(0);
  const article = findOne(card.root, (n) => n.tag === "article");
  expect(article.props["data-privileged-owner"]).toBe("false");
  expect(article.props["data-privileged-phase"]).toBe("");
  second.receive({
    t: "privileged.result",
    requestId: lastPrivileged(second).requestId,
    ok: true,
    session,
  });
  expect(client.session("root")).toEqual(previous);
  expect(controls()).toHaveLength(3);
  second.receive({ t: "privileged.session", session: { ...started, phase: "running" } });
  expect(controls()).toHaveLength(0);
  expect(getText(card.root)).toContain("Running");
  card.dispose();
  second.snapshot("host", true, {
    ...snap,
    authContext: { mode: "remote", scope: "supervisor", deviceId: "1", deviceName: "test" },
  });
  expect(client.session("root")).toBeUndefined();
  expect(client.canSend()).toBe(false);
});

it("旧版や不正な診断値を含む snapshot でも接続を維持し表示値を制限する", async () => {
  const { socket, runtime } = await setup();
  const remote = socket("a");
  remote.open("old", true, { daemonStatus: { version: "v0.2.1", buildId: 42 } });
  expect(runtime("a").isConnected()).toBe(true);
  expect(pool.daemonStatus("a")?.buildId).toBeUndefined();
  remote.snapshot("old", true, {
    daemonStatus: {
      version: "0.\n3.1",
      buildId: "8ab53e6-\u0000linux",
      wsProtocolVersion: 1.5,
      capabilities: [1, "ok", {}, "a".repeat(65)],
    },
  });
  expect(pool.daemonStatus("a")).toMatchObject({
    version: "0.3.1",
    buildId: "8ab53e6-linux",
    capabilities: ["ok"],
  });
  expect(pool.daemonStatus("a")?.wsProtocolVersion).toBeUndefined();
  remote.snapshot("old", true, { daemonStatus: { version: {}, buildId: "x".repeat(65) } });
  expect(pool.daemonStatus("a")?.version).toBe("");
  expect(pool.daemonStatus("a")?.buildId).toBeUndefined();
  expect(runtime("a").isConnected()).toBe(true);
});

it("未読込の操作画面もホストの入力待ちに数える", () => {
  const thread = { ...summary, pendingInteractiveCount: 2 };
  expect(diffHostAttention(null, { epoch: "e", threads: [thread] })).toMatchObject({
    pendingQuestions: 2,
    pendingApprovals: 0,
  });
  expect(attentionItems([thread], new Set())).toMatchObject([{ kind: "question" }]);
});
