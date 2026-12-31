import { CHAT_SCOPE, type DesktopHostsSnapshot, newConversation } from "@anyprojects/contracts";
import { createRoot, onCleanup } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { chatDraftKey } from "../src/components/chat-move.js";
import {
  buildDesktopHostUiSessionKey,
  createHostRuntime,
  type HostRuntime,
} from "../src/host-runtime.js";
import { disposeAllRegisteredMediaSessions } from "../src/media-session.js";
import {
  DEMO_HOST_ID,
  type MobileHostStateSnapshot,
  type MobilePlatformBridge,
} from "../src/mobile-bridge.js";
import { loadDesktopModelPreferences } from "../src/ui-session-storage.js";

// Node 版では createEffect が動かないため、実際のブラウザ用 root と signal で検証する。
vi.mock("solid-js", () => vi.importActual("solid-js/dist/solid.js"));

const legacyKey = "anyprojects.desktop.models.v1";
const choice = { engine: "claude", model: "opus", effort: "high" } as const;
const prefs = { chatOptions: { [CHAT_SCOPE]: choice }, recentModels: [choice] };
const runtimes: HostRuntime[] = [];
function start() {
  const runtime = createHostRuntime();
  runtimes.push(runtime);
  return runtime;
}
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("引き継ぎの失敗と選択変更を尊重し、成功後の購読で以前の Chat より Coordinator を優先する", () => {
  desktop();
  const { store, commands } = start();
  const pending = (commandId: string) => {
    store.trackPendingCommand({ commandId, type: "HandoffChatToCoordinator" });
    commands.setHandingOffChat(true);
    commands.pendingDraftSettlements.set(commandId, {
      kind: "handoff",
      projectId: "p",
      sourceThreadId: "source",
      followAtVersion: store.getSelectionVersion(),
    });
  };
  store.selectProjectThread("p", "old");
  store.selectThread("old");
  store.newChat(CHAT_SCOPE);
  pending("failed");
  store.onCommandError({
    t: "command.error",
    commandId: "failed",
    code: "THREAD_BUSY",
    message: "busy",
  });
  expect(commands.handingOffChat()).toBe(false);
  expect(store.state.lastError?.message).toBe("busy");
  pending("away");
  store.selectProject("elsewhere");
  store.onCommandAck({ t: "command.ack", commandId: "away", ok: true, seq: 1 });
  expect(store.state.projectId).toBe("elsewhere");
  store.newChat(CHAT_SCOPE);
  pending("ok");
  store.onCommandAck({ t: "command.ack", commandId: "ok", ok: true, seq: 2 });
  expect(store.state.projectId).toBe("p");
  expect(store.state.lastError).toBeNull();
  const thread = (id: string, role: "coordinator" | "chat") =>
    newConversation({ id, role, title: id, preferredEngine: "codex", projectId: "p" }, 1);
  store.onSnapshot({
    t: "snapshot",
    epoch: "e",
    seq: 3,
    state: {
      projectId: "p",
      projects: {},
      repositories: {},
      threads: {
        old: thread("old", "chat"),
        source: thread("source", "chat"),
        lead: thread("lead", "coordinator"),
      },
      turns: {},
      timeline: {},
      items: {},
      permissions: {},
    },
  });
  expect(store.state.selectedThreadId).toBe("lead");
  expect(commands.handingOffChat()).toBe(false);
});

class Socket {
  readyState = 0;
  onopen = null;
  onclose = null;
  onerror = null;
  onmessage = null;
  send = vi.fn();
  close = vi.fn();
}

function desktop(remoteBoot = false) {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => values.delete(key),
    setItem: (key: string, value: string) => values.set(key, value),
  };
  const location = new URL(
    remoteBoot ? "file:///index.html?desktopRemote=1" : "file:///index.html",
  );
  let receive: (snapshot: DesktopHostsSnapshot) => void;
  const unsubscribe = vi.fn();
  const getLocalWsToken = vi.fn(async () => null);
  let resolveHosts!: (snapshot: DesktopHostsSnapshot) => void;
  const pending = new Promise<DesktopHostsSnapshot>((resolve) => {
    resolveHosts = resolve;
  });
  const bridge = {
    getHosts: () => pending,
    getLocalWsToken,
    selectHost: vi.fn(),
    upsertHost: vi.fn(),
    removeHost: vi.fn(),
    reconnectHost: vi.fn(),
    onOpenHostsManager: vi.fn(),
    onHostsChanged(cb: typeof receive) {
      receive = cb;
      return unsubscribe;
    },
  };
  const window = Object.assign(new EventTarget(), {
    location,
    localStorage: storage,
    anyprojectsDesktop: bridge,
  });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("location", location);
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("WebSocket", Socket);
  const snapshot = (hostId: string): DesktopHostsSnapshot => ({
    activeHostId: hostId,
    hosts: [],
    snapshotSeq: 1,
    endpoint: {
      hostId,
      hostName: hostId,
      isLocal: hostId === "local",
      wsUrl: hostId === "local" ? "ws://127.0.0.1:43120/ws" : "ws://127.0.0.1:43121/ws",
      pairingToken: null,
      localToken: null,
      trustedWsOrigins: [],
      allowTailscaleWss: false,
      tunnelState: "not_applicable",
    },
  });
  return {
    values,
    window,
    unsubscribe,
    getLocalWsToken,
    switchTo: (id: string) => receive(snapshot(id)),
    resolveInitial: (id: string) => resolveHosts(snapshot(id)),
  };
}

it("画面の root を破棄しても保存を継続し、runtime の破棄で保存・購読・WS・メディアの後始末を一度だけ行う", async () => {
  const env = desktop();
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  const remove = vi.spyOn(env.window, "removeEventListener");
  const removeDocument = vi.spyOn(document, "removeEventListener");
  const { runtime, unmount } = createRoot((unmount) => ({ runtime: start(), unmount }));
  const close = vi.spyOn(runtime.ws, "dispose");
  const media = vi.spyOn(runtime.media.mediaSession, "disposeAll");
  const switchEndpoint = vi.spyOn(runtime.ws, "switchEndpoint");
  unmount();
  expect(close).not.toHaveBeenCalled();
  runtime.drafts.handleDraftChange("after unmount");
  env.window.dispatchEvent(new Event("pagehide"));
  const key = buildDesktopHostUiSessionKey("local");
  expect(env.values.get(key)).toContain("after unmount");
  runtime.drafts.handleDraftChange("final draft");
  runtime.dispose();
  runtime.dispose();
  disposeAllRegisteredMediaSessions();
  expect(env.values.get(key)).toContain("final draft");
  expect(close).toHaveBeenCalledTimes(1);
  expect(media).toHaveBeenCalledTimes(1);
  expect(env.unsubscribe).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledWith("pagehide", expect.any(Function));
  expect(remove).toHaveBeenCalledWith("beforeunload", expect.any(Function));
  expect(removeDocument.mock.calls.filter(([event]) => event === "visibilitychange")).toHaveLength(
    2,
  );
  runtime.models.setChatOptions(prefs.chatOptions);
  expect(env.values.has(`${legacyKey}:local`)).toBe(false);
  env.resolveInitial("other");
  await Promise.resolve();
  expect(switchEndpoint).not.toHaveBeenCalled();
  expect(runtime.hostId()).toBe("local");
});

it("旧キーは local に一度だけコピーし、切替前後のモデルと下書きを分離する", async () => {
  const env = desktop();
  const legacy = JSON.stringify(prefs);
  env.values.set(legacyKey, legacy);
  const runtime = start();
  await Promise.resolve();
  expect(env.getLocalWsToken).toHaveBeenCalledWith("local");
  expect(runtime.models.modelHistory.recent).toEqual([choice]);
  expect(loadDesktopModelPreferences("local")).toEqual(prefs);
  expect(env.values.get(`${legacyKey}:local`)).toBe(legacy);
  const reset = vi.spyOn(runtime.store, "resetForHostSwitch");
  const switchEndpoint = vi.spyOn(runtime.ws, "switchEndpoint");
  runtime.drafts.handleDraftChange("local draft");
  env.switchTo("ssh");
  expect(runtime.hostId()).toBe("ssh");
  expect(runtime.models.modelHistory.recent).toEqual([]);
  expect(runtime.models.chatOptions()).toEqual({});
  expect(runtime.drafts.draftsByThread()).toEqual({});
  expect(reset).toHaveBeenCalledOnce();
  expect(switchEndpoint).toHaveBeenCalledWith(
    expect.objectContaining({ resetSubscription: true, url: "ws://127.0.0.1:43121/ws" }),
  );
  const other = { ...choice, model: "sonnet" };
  runtime.models.setRecentModels([other]);
  env.switchTo("local");
  expect(runtime.models.modelHistory.recent).toEqual([choice]);
  expect(runtime.drafts.draftsByThread()[chatDraftKey(CHAT_SCOPE)]).toBe("local draft");
  runtime.models.setRecentModels([]);
  env.switchTo("ssh");
  expect(runtime.models.modelHistory.recent).toEqual([other]);
  expect(loadDesktopModelPreferences("local").recentModels).toEqual([]);
  expect(env.values.get(legacyKey)).toBe(legacy);
});

it("リモートホストの削除時にそのホストの UI セッションとモデル設定だけを消す", () => {
  const env = desktop();
  const legacy = JSON.stringify(prefs);
  env.values.set(legacyKey, legacy);
  const runtime = start();
  env.switchTo("ssh");
  runtime.models.setRecentModels([choice]);
  env.switchTo("ssh-other");
  runtime.models.setRecentModels([{ ...choice, model: "sonnet" }]);
  const sessionKey = buildDesktopHostUiSessionKey("ssh");
  expect(env.values.has(sessionKey)).toBe(true);
  expect(env.values.has(`${legacyKey}:ssh`)).toBe(true);

  runtime.persistence.clearHost("ssh");

  expect(env.values.has(sessionKey)).toBe(false);
  expect(env.values.has(`${legacyKey}:ssh`)).toBe(false);
  expect(loadDesktopModelPreferences("ssh-other").recentModels).toEqual([
    { ...choice, model: "sonnet" },
  ]);
  expect(env.values.get(`${legacyKey}:local`)).toBe(legacy);
  expect(env.values.get(legacyKey)).toBe(legacy);
});

it("リモート起動が確定するまで local の設定やトークンに触れない", async () => {
  const env = desktop(true);
  env.values.set(legacyKey, JSON.stringify(prefs));
  const runtime = start();
  expect(runtime.hostId()).toBeNull();
  expect(runtime.models.modelHistory.recent).toEqual([]);
  env.resolveInitial("remote");
  await Promise.resolve();
  expect(runtime.hostId()).toBe("remote");
  expect(runtime.models.chatOptions()).toEqual({});
  expect(env.getLocalWsToken).not.toHaveBeenCalled();
  expect(env.values.has(`${legacyKey}:local`)).toBe(false);
});

it("リモート起動では該当ホストの保存済み選択とモデルを初回接続から使う", async () => {
  const env = desktop(true);
  const remote = { ...choice, model: "sonnet" };
  env.values.set(legacyKey, JSON.stringify(prefs));
  env.values.set(`${legacyKey}:remote`, JSON.stringify({ recentModels: [remote] }));
  env.values.set(
    buildDesktopHostUiSessionKey("remote"),
    JSON.stringify({ selectedProjectId: "p", recentModels: [choice], rightTab: "settings" }),
  );
  const runtime = start();
  const change = vi.spyOn(runtime.ws, "switchEndpoint");
  env.resolveInitial("remote");
  await Promise.resolve();
  expect(change).toHaveBeenCalledWith(
    expect.objectContaining({ initialProjectId: "p", resetSubscription: true }),
  );
  expect(runtime.models.modelHistory.recent).toEqual([remote]);
  expect(runtime.selection.rightTab()).toBe("settings");
  expect(env.values.has(`${legacyKey}:local`)).toBe(false);
});

it("画面の解除後も ACK は送信時と同じ下書きだけを消し、失敗時や編集後は保持する", () => {
  desktop();
  const runtime = start();
  const { store, drafts, commands } = runtime;
  const focus = vi.fn();
  const noop = () => {};
  const closed = () => false;
  const unmount = createRoot((dispose) => {
    onCleanup(
      runtime.attachView({
        focusThread: focus,
        closePanels: noop,
        openInbox: noop,
        settingsOpen: closed,
        hasPreview: closed,
        moveDialogOpen: closed,
        closeMoveDialog: noop,
        showMoveError: noop,
        showProjectError: noop,
        projectCreated: noop,
        resetForHostSwitch: noop,
        mobileHostsOpen: closed,
        openMobileHosts: noop,
        setMobileScanError: noop,
      }),
    );
    return dispose;
  });
  const send = (commandId: string) => {
    commands.setStartingChat(true);
    store.trackPendingCommand({ commandId, type: "SendPrompt" });
    commands.pendingDraftSettlements.set(commandId, {
      kind: "chat",
      selectionVersion: store.getSelectionVersion(),
      projectId: CHAT_SCOPE,
      threadId: "t",
      submitted: "text",
    });
  };
  drafts.setLearnMode(true);
  drafts.handleDraftChange("text");
  send("failed");
  unmount();
  store.onCommandError({
    t: "command.error",
    commandId: "failed",
    code: "INVALID_STATE",
    message: "failed",
  });
  expect(drafts.currentThreadDraft()).toBe("text");
  expect(commands.startingChat()).toBe(false);
  expect(drafts.learnMode()).toBe(true);
  send("edited");
  drafts.handleDraftChange("new");
  store.onCommandAck({ t: "command.ack", commandId: "edited", ok: true, seq: 1 });
  expect(drafts.draftsByThread()[chatDraftKey(CHAT_SCOPE)]).toBe("new");
  store.onSnapshot({
    t: "snapshot",
    epoch: "e",
    seq: 1,
    state: {
      projectId: CHAT_SCOPE,
      projects: {},
      repositories: {},
      threads: {
        t: newConversation(
          { id: "t", role: "chat", title: "t", preferredEngine: "codex", projectId: CHAT_SCOPE },
          1,
        ),
      },
      turns: {},
      timeline: {},
      items: {},
      permissions: {},
    },
  });
  expect(store.state.selectedThreadId).toBe("t");
  expect(drafts.learnMode()).toBe(true);
  store.newChat(CHAT_SCOPE);
  expect(drafts.learnMode()).toBe(false);
  drafts.handleDraftChange("text");
  send("ok");
  store.onCommandAck({ t: "command.ack", commandId: "ok", ok: true, seq: 2 });
  expect(drafts.draftsByThread()).toEqual({});
  expect(commands.pendingDraftSettlements.size).toBe(0);
  expect(focus).not.toHaveBeenCalled();
});

function mobileBridge(
  onHostStateChanged: MobilePlatformBridge["onHostStateChanged"],
): MobilePlatformBridge {
  return {
    platform: "ios",
    getHosts: () => [],
    getActiveHostId: () => null,
    getActiveWsUrl: () => null,
    getActiveRouteLabel: () => null,
    createSocket: () => new Socket(),
    selectHost: vi.fn(),
    scanPairingQr: async () => null,
    removeHost: vi.fn(),
    updateHostSettings: vi.fn(),
    haptic: vi.fn(),
    onDeepLink: vi.fn(),
    onHostStateChanged,
    getPushSettings: vi.fn(),
    updatePushSettings: vi.fn(),
  };
}

it("Mobile の同一ホストの生体認証ロックでは再接続せず、ホスト切替時だけ状態を消す", () => {
  let receive!: (snapshot: MobileHostStateSnapshot) => void;
  const unsubscribe = vi.fn();
  const unsubReconnect = vi.fn();
  const bridge: MobilePlatformBridge = {
    ...mobileBridge((cb) => {
      receive = cb;
      return unsubscribe;
    }),
    onReconnectRequested: () => unsubReconnect,
  };
  vi.stubGlobal("window", Object.assign(new EventTarget(), { __ANYPROJECTS_MOBILE__: bridge }));
  vi.stubGlobal("document", new EventTarget());
  const runtime = start();
  const snapshot = {
    hosts: [],
    activeHostId: "a",
    activeRouteLabel: null,
    activeWsUrl: "ws://127.0.0.1:43121/ws",
  };
  receive(snapshot);
  const reset = vi.spyOn(runtime.store, "resetForHostSwitch");
  const change = vi.spyOn(runtime.ws, "switchEndpoint");
  const media = vi.spyOn(runtime.media.mediaSession, "disposeAll");
  runtime.store.newChat(CHAT_SCOPE);
  runtime.drafts.handleDraftChange("RAM only");
  const { pendingDraftSettlements } = runtime.commands;
  const settle = vi.fn();
  pendingDraftSettlements.set("library", { kind: "library", settle });
  pendingDraftSettlements.set("move", {
    kind: "move",
    projectId: CHAT_SCOPE,
    threadId: "t",
    followAtVersion: null,
  });
  const locked = { ...snapshot, biometricLocked: true, activeWsUrl: "ws://127.0.0.1:43122/ws" };
  receive(locked);
  expect(change).not.toHaveBeenCalled();
  expect(reset).not.toHaveBeenCalled();
  expect(runtime.drafts.currentThreadDraft()).toBe("RAM only");
  receive({ ...locked, biometricLocked: false });
  expect(change).toHaveBeenCalledWith({ url: locked.activeWsUrl, resetSubscription: false });
  expect(runtime.drafts.currentThreadDraft()).toBe("RAM only");
  receive({ ...locked, activeHostId: "b" });
  expect(reset).toHaveBeenCalledOnce();
  expect(change).toHaveBeenLastCalledWith({ url: locked.activeWsUrl, resetSubscription: true });
  expect(runtime.drafts.draftsByThread()).toEqual({});
  expect(pendingDraftSettlements.size).toBe(0);
  expect(settle).toHaveBeenCalledOnce();
  expect(media).toHaveBeenCalledOnce();
  runtime.dispose();
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(unsubReconnect).toHaveBeenCalledOnce();
});

function mobileRules(getActiveHostId: MobilePlatformBridge["getActiveHostId"] = () => null) {
  let receive!: (snapshot: MobileHostStateSnapshot) => void;
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  const bridge = {
    ...mobileBridge((cb) => {
      receive = cb;
      return vi.fn();
    }),
    getActiveHostId,
  };
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      __ANYPROJECTS_MOBILE__: bridge,
      localStorage: storage,
      sessionStorage: storage,
    }),
  );
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("sessionStorage", storage);
  const { drafts, dispose } = start();
  const host = (hostId: string) => ({ hostId, hostName: hostId });
  const switchTo = (activeHostId: string, hosts = ["a", "b"], hostSwitched = false) =>
    receive({
      hosts: hosts.map(host),
      activeHostId,
      activeRouteLabel: null,
      activeWsUrl: `ws://127.0.0.1/${activeHostId}`,
      ...(hostSwitched && { hostSwitched }),
    } as unknown as MobileHostStateSnapshot);
  const draft = (body: string) => ({
    destination: "decisions" as const,
    sectionId: "",
    title: "ルール",
    body,
    sourceThreadId: null,
  });
  return { drafts, dispose, switchTo, draft, values };
}

it("Mobile でホストを切り替えても、ルールの下書きをホストごとに RAM に残す", () => {
  const { drafts, switchTo, draft, values } = mobileRules();
  switchTo("a");
  drafts.handleRuleDraftChange("p", draft("a の下書き"));
  switchTo("b");
  expect(drafts.ruleDraftsByProject()).toEqual({});
  drafts.handleRuleDraftChange("p", draft("b の下書き"));
  switchTo("a");
  expect(drafts.ruleDraftsByProject()).toEqual({ p: draft("a の下書き") });
  switchTo("b");
  expect(drafts.ruleDraftsByProject()).toEqual({ p: draft("b の下書き") });
  switchTo("b", ["b"]);
  switchTo("a");
  expect(drafts.ruleDraftsByProject()).toEqual({});
  expect([...values.values()].join()).not.toContain("の下書き");
});

it("Mobile の最初の通知より前に入力したルールの下書きを、元のホストに残す", () => {
  // 最初の通知が、起動時のホストを知らせるだけの場合。
  for (const initial of ["a", null, Promise.resolve("a")]) {
    const { drafts, dispose, switchTo, draft } = mobileRules(() => initial);
    drafts.handleRuleDraftChange("p", draft("起動直後"));
    switchTo("a");
    expect(drafts.ruleDraftsByProject()).toEqual({ p: draft("起動直後") });
    switchTo("b");
    expect(drafts.ruleDraftsByProject()).toEqual({});
    switchTo("a");
    expect(drafts.ruleDraftsByProject()).toEqual({ p: draft("起動直後") });
    dispose();
  }
  // 最初の通知が、別のホストへの切り替えの場合。
  const { drafts, switchTo, draft } = mobileRules(() => "a");
  drafts.handleRuleDraftChange("p", draft("a の下書き"));
  switchTo("b", undefined, true);
  expect(drafts.ruleDraftsByProject()).toEqual({});
  switchTo("a", undefined, true);
  expect(drafts.ruleDraftsByProject()).toEqual({ p: draft("a の下書き") });
});

it("Mobile の起動時のホストが後から判明しても、切り替え前の下書きをそのホストに戻す", async () => {
  const launch = async (
    initialHostId: string | null,
    beforeResolved: (env: ReturnType<typeof mobileRules>) => void,
  ) => {
    let resolve: (hostId: string | null) => void = () => {};
    const initial = new Promise<string | null>((done) => {
      resolve = done;
    });
    const env = mobileRules(() => initial);
    env.drafts.handleRuleDraftChange("p", env.draft("起動直後"));
    env.switchTo("b", undefined, true);
    expect(env.drafts.ruleDraftsByProject()).toEqual({});
    beforeResolved(env);
    resolve(initialHostId);
    await new Promise((done) => setImmediate(done));
    return env;
  };
  const rules = (env: ReturnType<typeof mobileRules>) => env.drafts.ruleDraftsByProject();

  // 判明した時点で別のホストを表示中なら、戻ったときに復元する。
  const away = await launch("a", () => {});
  expect(rules(away)).toEqual({});
  away.switchTo("a", undefined, true);
  expect(rules(away)).toEqual({ p: away.draft("起動直後") });

  // すでに戻っていれば、その場で復元する。
  const back = await launch("a", ({ switchTo, drafts, draft }) => {
    switchTo("a", undefined, true);
    drafts.handleRuleDraftChange("q", draft("別の案件"));
  });
  expect(rules(back)).toEqual({ p: back.draft("起動直後"), q: back.draft("別の案件") });

  // 新しい下書きは、表示中でも退避中でも上書きしない。
  const write = ({ switchTo, drafts, draft }: ReturnType<typeof mobileRules>) => {
    switchTo("a", undefined, true);
    drafts.handleRuleDraftChange("p", draft("新しい下書き"));
  };
  const newer = await launch("a", write);
  expect(rules(newer)).toEqual({ p: newer.draft("新しい下書き") });
  const stashed = await launch("a", (env) => {
    write(env);
    env.switchTo("b", undefined, true);
  });
  stashed.switchTo("a", undefined, true);
  expect(rules(stashed)).toEqual({ p: stashed.draft("新しい下書き") });

  // 登録を解除したホスト、切り替え先と同じ ID、破棄した後には戻さない。
  const removed = await launch("a", ({ switchTo }) => switchTo("b", ["b"]));
  removed.switchTo("a", undefined, true);
  expect(rules(removed)).toEqual({});
  // 判明する前に同じ ID で登録し直しても、解除前の下書きは戻さない。
  const readded = await launch("a", ({ switchTo }) => {
    switchTo("b", ["b"]);
    switchTo("b");
  });
  readded.switchTo("a", undefined, true);
  expect(rules(readded)).toEqual({});
  const reopened = await launch("a", ({ switchTo }) => {
    switchTo("b", ["b"]);
    switchTo("a", undefined, true);
  });
  expect(rules(reopened)).toEqual({});
  // デモの一覧に登録済みのホストがないことは、登録の解除とはみなさない。
  const demo = await launch("a", ({ switchTo }) => switchTo(DEMO_HOST_ID, [DEMO_HOST_ID], true));
  demo.switchTo("a", undefined, true);
  expect(rules(demo)).toEqual({ p: demo.draft("起動直後") });
  expect(rules(await launch("b", () => {}))).toEqual({});
  const disposed = await launch("a", ({ dispose }) => dispose());
  disposed.switchTo("a", undefined, true);
  expect(rules(disposed)).toEqual({});
});

it("Mobile の空の下書きは退避せず、デモの間は残し、破棄したら消す", () => {
  const { drafts, dispose, switchTo, draft } = mobileRules();
  const blank = { ...draft(" "), title: "" };
  switchTo("a");
  drafts.handleRuleDraftChange("p", draft("残す"));
  drafts.handleRuleDraftChange("q", blank);
  switchTo("b");
  switchTo("a");
  expect(drafts.ruleDraftsByProject()).toEqual({ p: draft("残す") });
  // 空に戻した下書きは、前に退避した内容も消す。
  drafts.handleRuleDraftChange("p", blank);
  switchTo("b");
  switchTo("a");
  expect(drafts.ruleDraftsByProject()).toEqual({});

  drafts.handleRuleDraftChange("p", draft("デモの前"));
  switchTo(DEMO_HOST_ID, [DEMO_HOST_ID]);
  expect(drafts.ruleDraftsByProject()).toEqual({});
  switchTo("a");
  expect(drafts.ruleDraftsByProject()).toEqual({ p: draft("デモの前") });

  switchTo("b");
  dispose();
  switchTo("a");
  expect(drafts.ruleDraftsByProject()).toEqual({});
});

it("保存できない Desktop では、ルールの下書きを破棄前の確認対象にする", () => {
  const env = desktop();
  const runtime = start();
  const draft = {
    destination: "decisions",
    sectionId: "",
    title: "",
    body: "未保存",
    sourceThreadId: null,
  } as const;
  runtime.drafts.handleRuleDraftChange("p", draft);
  env.window.dispatchEvent(new Event("pagehide"));
  expect(runtime.persistence.desktopDraftsPersisted()).toBe(true);
  expect(runtime.hasVolatileInput()).toBe(false);
  env.window.localStorage.setItem = () => {
    throw new Error("quota");
  };
  runtime.drafts.handleRuleDraftChange("p", { ...draft, body: "保存に失敗" });
  env.window.dispatchEvent(new Event("pagehide"));
  expect(runtime.persistence.desktopDraftsPersisted()).toBe(false);
  expect(runtime.hasVolatileInput()).toBe(true);
  expect(runtime.hasUnsaved()).toBe(true);
  runtime.drafts.handleRuleDraftChange("p", null);
  expect(runtime.hasVolatileInput()).toBe(false);
});
