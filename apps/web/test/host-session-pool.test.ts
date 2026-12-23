import { resolve } from "node:path";
import {
  CHAT_SCOPE,
  type ClientFrame,
  type DesktopHostEndpoint,
  type DesktopHostSummary,
  type DesktopHostsSnapshot,
  type ProjectThreadSummary,
} from "@anyprojects/contracts";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { DesktopHostsBridge } from "../src/desktop-bridge.js";
import { attentionItems, diffHostAttention } from "../src/host-attention.js";
import type { HostSessionPool } from "../src/host-session-pool.js";
import { findOne, type TestNode, universalRendererSource } from "./universal-renderer.js";

let createHostSessionPool: (bridge: DesktopHostsBridge) => HostSessionPool;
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
    import {createSignal,Show} from "solid-js";
    import {createElement,render} from "${renderer}";
    import {EngineLogin,engineLoginKey} from "/src/components/EngineLogin.tsx";
    export {createHostSessionPool} from "/src/host-session-pool.ts";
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
  ({ createHostSessionPool, mountLogin } = await import(
    `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`
  ));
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
  open(epoch: string, hasThread = true) {
    this.readyState = 1;
    this.onopen?.();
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
  const snapshot = (): DesktopHostsSnapshot => ({
    hosts,
    activeHostId: active,
    endpoint: endpoint(active),
    snapshotSeq: seq,
    connections: connected.map((hostId) => ({ hostId, phase: "ready", connectionGen: 1 })),
  });
  const update = () => {
    seq++;
    receive(snapshot());
    return { ok: true, snapshot: snapshot() };
  };
  const selectHost = vi.fn(async (id: string) => {
    active = id;
    return update();
  });
  const disconnectHost = vi.fn(async (id: string) => {
    if (active === id) active = "local";
    connected = connected.filter((x) => x !== id);
    return update();
  });
  const notifyHostEvent = vi.fn(async () => ({ ok: true }));
  const reportHostAttention = vi.fn(async () => ({ ok: true }));
  const setUnsavedDraftState = vi.fn(async () => ({ ok: true }));
  const bridge = {
    rendererSandboxed: true,
    getHosts: async () => snapshot(),
    getHostEndpoint: async (id: string) => endpoint(id),
    onHostsChanged: (cb: typeof receive) => {
      receive = cb;
      return unsubscribe;
    },
    getLocalWsToken: vi.fn(),
    onOpenHostsManager: () => unsubscribe,
    onNavigate: () => unsubscribe,
    selectHost,
    disconnectHost,
    connectHost: vi.fn(),
    reconnectHost: vi.fn(),
    upsertHost: vi.fn(),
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
  return { sockets, socket, runtime, bridge, snapshot, receive, doc, storage, unsubscribe };
}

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
  expect(diffHostAttention(null, next)).toEqual({
    pendingApprovals: 2,
    pendingQuestions: 1,
    changes: [],
  });
  expect(diffHostAttention({ epoch: "old", threads: [] }, next).changes).toEqual([]);
  expect(
    diffHostAttention({ epoch: "new", threads: [summary] }, next).changes.map((c) => c.kind),
  ).toEqual(["approval", "question", "completed", "failed"]);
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
