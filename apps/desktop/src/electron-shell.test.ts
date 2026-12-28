import { EventEmitter, once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import {
  type DaemonEndpointsRecord,
  type DaemonStatusSnapshot,
  type DesktopNotificationEvent,
  type DrainBeginParams,
  daemonEndpointsPath,
  encodeControlSocketLine,
  type ForceInterruptParams,
  MCP_SOCKET_FILE_NAME,
  type NotificationsPollParams,
  type NotificationsPollResult,
  parseControlSocketRequest,
  resolveDaemonSocketPath,
  type ShutdownParams,
} from "@anyprojects/contracts";
import { describe, expect, it, vi } from "vitest";
import { AutoUpdater, systemIO } from "./auto-updater.js";
import type {
  ControlClientError,
  DaemonControl,
  NotificationSubscription,
} from "./control-client.js";
import {
  allowFrameNavigation,
  createElectronHost,
  isSafeExternalUrl,
  isTrustedAppNavigationUrl,
} from "./electron-main.js";
import {
  AnyProjectsDesktopShell,
  type BrowserWindowLike,
  buildRemoteBootRendererUrl,
  buildRendererUrl,
  type ConfirmRequest,
  createAnyProjectsDesktopShell,
  DEFAULT_HIDDEN_WINDOW_UNLOAD_MS,
  type DesktopDaemonService,
  type ElectronHost,
  type FrameNavigation,
  LOCAL_WS_TOKEN_FILE_NAME,
  type PreventableEvent,
  readLocalWsToken,
} from "./electron-shell.js";
import { DesktopHostStore } from "./host-store.js";
import type { LaunchAgentConfig } from "./launchd.js";
import type { NativeNotificationSpec } from "./notifications.js";
import { DESKTOP_IPC_CHANNELS, HTML_FRAME_GUARD_ARG } from "./preload.js";
import { SshTunnelManager } from "./ssh-tunnel.js";
import { makeEvent, makeStatus } from "./test-fixtures.js";
import {
  formatSelectHostTrayAction,
  type TrayActionId,
  type TrayHost,
  type TrayPresentation,
} from "./tray.js";
import {
  type ElectronNativeImageLike,
  TRAY_ICON_1X_PNG_BASE64,
  TRAY_ICON_2X_PNG_BASE64,
  TRAY_ICON_TEMPLATE_FILENAME,
} from "./tray-icon.js";
import { DrainSafeUpdateCoordinator } from "./updater.js";

const launchConfig: LaunchAgentConfig = {
  electronExecutablePath: "/Applications/AnyProjects.app/Contents/MacOS/AnyProjects",
  serverEntryPath: "/Applications/AnyProjects.app/Contents/Resources/app/server/cli.js",
  dataDir: "/tmp/anyprojects-test",
  wsPort: 43120,
  resolvedPath: "/usr/bin:/bin",
  stdoutPath: "/tmp/anyprojects-test/out.log",
  stderrPath: "/tmp/anyprojects-test/err.log",
};

interface FakeWindow extends BrowserWindowLike {
  visible: boolean;
  destroyed: boolean;
  loading: boolean;
  focused: number;
  loadedUrls: string[];
  sent: { channel: string; payload: unknown }[];
  events: EventEmitter;
  triggerClose(): boolean;
  finishLoad(): void;
}

function createHarness(
  options: {
    readonly localeFile?: string;
    readonly auto?: AutoUpdater;
    readonly startHidden?: boolean;
    readonly singleInstance?: boolean;
    readonly noTray?: boolean;
    readonly confirmResult?: boolean;
    readonly initialStatus?: DaemonStatusSnapshot;
    readonly backlog?: DesktopNotificationEvent[];
    readonly hostStore?: DesktopHostStore;
    readonly onEnsureRunning?: () => Promise<void>;
    readonly hiddenWindowUnloadMs?: number | null;
    readonly deferWindowLoad?: boolean;
  } = {},
) {
  const appListeners = new Map<string, ((event: PreventableEvent) => void)[]>();
  const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const dockBadges: string[] = [];
  const trayRenders: TrayPresentation[] = [];
  const shownNotifications: { spec: NativeNotificationSpec; onClick: () => void }[] = [];
  const confirms: ConfirmRequest[] = [];
  const windows: FakeWindow[] = [];
  let quitCount = 0;
  let trayAction: ((id: TrayActionId) => void) | null = null;
  let trayDestroyed = false;

  const host: ElectronHost = {
    ...(options.noTray ? { trayAvailable: async () => false } : {}),
    app: {
      relaunch: vi.fn(),
      whenReady: async () => undefined,
      on(event, listener) {
        const list = appListeners.get(event) ?? [];
        list.push(listener);
        appListeners.set(event, list);
      },
      quit() {
        quitCount += 1;
      },
      requestSingleInstanceLock: () => options.singleInstance ?? true,
      dock: {
        setBadge(text) {
          dockBadges.push(text);
        },
      },
    },
    ipcMain: {
      handle(channel, handler) {
        ipcHandlers.set(channel, handler);
      },
      removeHandler(channel) {
        ipcHandlers.delete(channel);
      },
    },
    notifications: {
      isSupported: () => true,
      show(spec, handlers) {
        shownNotifications.push({ spec, onClick: handlers.onClick });
      },
    },
    createWindow() {
      const closeListeners: ((event: PreventableEvent) => void)[] = [];
      const didFinishLoadListeners: (() => void)[] = [];
      const events = new EventEmitter();
      const win: FakeWindow = {
        events,
        visible: false,
        destroyed: false,
        loading: options.deferWindowLoad ?? false,
        focused: 0,
        loadedUrls: [],
        sent: [],
        show() {
          win.visible = true;
        },
        hide() {
          win.visible = false;
        },
        focus() {
          win.focused += 1;
        },
        isVisible: () => win.visible,
        isDestroyed: () => win.destroyed,
        destroy() {
          win.destroyed = true;
          win.visible = false;
        },
        async loadURL(url) {
          win.loadedUrls.push(url);
        },
        on(_event, listener) {
          closeListeners.push(listener);
        },
        webContents: {
          on: events.on.bind(events),
          send(channel, payload) {
            win.sent.push({ channel, payload });
          },
          isLoading: () => win.loading,
          once(event, listener) {
            if (event === "did-finish-load") {
              didFinishLoadListeners.push(listener);
            }
          },
        },
        triggerClose() {
          let prevented = false;
          for (const listener of closeListeners) {
            listener({
              preventDefault() {
                prevented = true;
              },
            });
          }
          return prevented;
        },
        finishLoad() {
          win.loading = false;
          const queued = didFinishLoadListeners.splice(0);
          for (const listener of queued) {
            listener();
          }
        },
      };
      windows.push(win);
      return win;
    },
    createTray(): TrayHost {
      return {
        render(presentation, onAction) {
          trayRenders.push(presentation);
          trayAction = onAction;
        },
        destroy() {
          trayDestroyed = true;
        },
      };
    },
    async confirm(request) {
      confirms.push(request);
      return options.confirmResult ?? true;
    },
  };

  let currentStatus = options.initialStatus ?? makeStatus({ wsPort: 43125 });
  let pushEvent: ((event: DesktopNotificationEvent) => void) | null = null;
  let pushStatus: ((status: DaemonStatusSnapshot) => void) | null = null;
  let closeSub: ((error: ControlClientError | null) => void) | null = null;
  const controlCalls: string[] = [];

  const control: DaemonControl & { close(): Promise<void> } = {
    async getStatus() {
      controlCalls.push("status");
      return currentStatus;
    },
    async beginDrain(params?: DrainBeginParams) {
      controlCalls.push(`drain.begin:${params?.reason ?? ""}`);
      currentStatus = {
        ...currentStatus,
        phase: "draining",
        ...(params?.reason ? { drainReason: params.reason } : {}),
      };
      return currentStatus;
    },
    async cancelDrain() {
      controlCalls.push("drain.cancel");
      currentStatus = { ...currentStatus, phase: "running" };
      return currentStatus;
    },
    async forceInterruptAndDrain(params?: ForceInterruptParams) {
      controlCalls.push(`drain.force_interrupt:${params?.reason ?? ""}`);
      currentStatus = { ...currentStatus, phase: "draining", activeTurnCount: 0 };
      return currentStatus;
    },
    async shutdown(_params?: ShutdownParams) {
      controlCalls.push("shutdown");
      currentStatus = { ...currentStatus, phase: "shutting_down" };
      return { accepted: true };
    },
    async pollNotifications(_params?: NotificationsPollParams): Promise<NotificationsPollResult> {
      controlCalls.push("notifications.poll");
      const events = options.backlog ?? [];
      const last = events.at(-1);
      return { events, cursor: last ? last.id : null };
    },
    async subscribeNotifications(onEvent, onStatus): Promise<NotificationSubscription> {
      controlCalls.push("notifications.subscribe");
      pushEvent = onEvent;
      pushStatus = onStatus ?? null;
      const closed = new Promise<ControlClientError | null>((resolve) => {
        closeSub = resolve;
      });
      return {
        closed,
        async close() {
          closeSub?.(null);
        },
      };
    },
    async close() {
      controlCalls.push("close");
    },
  };

  const daemonCalls: string[] = [];
  const daemon: DesktopDaemonService = {
    async ensureRunning() {
      daemonCalls.push("ensureRunning");
      if (options.onEnsureRunning) {
        await options.onEnsureRunning();
      }
      return { loaded: true, running: true, pid: 4242, state: "running", lastExitCode: null };
    },
    async kickstart() {
      daemonCalls.push("kickstart");
    },
    async bootout() {
      daemonCalls.push("bootout");
    },
  };

  const appliedUpdates: string[] = [];
  const updater = new DrainSafeUpdateCoordinator({
    control,
    ...(options.auto ? { validateUpdate: options.auto.validate.bind(options.auto) } : {}),
    service: {
      waitForExit: async () => true,
      restart: async () => {
        currentStatus = makeStatus({
          version: "2.0.0",
          wsPort: 43125,
          ...(options.auto?.details.buildId ? { buildId: options.auto.details.buildId } : {}),
        });
      },
    },
    applyUpdate: async (version) => {
      await options.auto?.apply(version);
      appliedUpdates.push(version);
    },
    pollIntervalMs: 5,
    healthTimeoutMs: 200,
    useStatusSubscription: false,
  });

  const shell = new AnyProjectsDesktopShell({
    ...(options.localeFile ? { localeFile: options.localeFile } : {}),
    ...(options.auto
      ? {
          auto: options.auto,
          disablePolling: !options.startHidden,
        }
      : {}),
    startHidden: options.startHidden ?? false,
    host,
    control,
    daemon,
    buildLaunchConfig: async () => launchConfig,
    updater,
    preloadPath: "/app/preload.cjs",
    resolveRendererUrl: (status) =>
      buildRendererUrl("file:///app/web/index.html", status?.wsPort ?? 43120),
    getLocalWsToken: () => "apl_local",
    ...(options.hostStore ? { hostStore: options.hostStore } : {}),
    ...(options.hiddenWindowUnloadMs !== undefined
      ? { hiddenWindowUnloadMs: options.hiddenWindowUnloadMs }
      : {}),
    reconnectDelayMs: 50,
  });

  return {
    shell,
    host,
    control,
    updater,
    windows,
    dockBadges,
    trayRenders,
    shownNotifications,
    confirms,
    controlCalls,
    daemonCalls,
    appliedUpdates,
    ipcHandlers,
    getQuitCount: () => quitCount,
    getTrayDestroyed: () => trayDestroyed,
    triggerTrayAction: (id: TrayActionId) => trayAction?.(id),
    emitApp: (event: string, preventDefault = vi.fn()) => {
      for (const listener of appListeners.get(event) ?? []) {
        listener({ preventDefault });
      }
    },
    pushNotification: (event: DesktopNotificationEvent) => pushEvent?.(event),
    pushStatus: (status: DaemonStatusSnapshot) => {
      currentStatus = status;
      pushStatus?.(status);
    },
  };
}

describe("buildRendererUrl", () => {
  it("sets the port and optional localToken query parameters on the renderer URL", () => {
    expect(buildRendererUrl("file:///app/index.html", 43125)).toBe(
      "file:///app/index.html?port=43125",
    );
    expect(buildRendererUrl("file:///app/index.html", 43125, "apl_token_123")).toBe(
      "file:///app/index.html?port=43125&localToken=apl_token_123",
    );
    expect(buildRendererUrl("file:///app/index.html?localToken=apl_stale", 43125, null)).toBe(
      "file:///app/index.html?port=43125",
    );
  });

  it("reads <dataDir>/local-ws.token safely and rejects malformed tokens", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "anyprojects-desktop-token-"));
    try {
      expect(readLocalWsToken(dir)).toBeNull();
      writeFileSync(path.join(dir, LOCAL_WS_TOKEN_FILE_NAME), "not_apl_prefix\n", "utf8");
      expect(readLocalWsToken(dir)).toBeNull();
      writeFileSync(path.join(dir, LOCAL_WS_TOKEN_FILE_NAME), "  apl_valid_secret_123  \n", "utf8");
      expect(readLocalWsToken(dir)).toBe("apl_valid_secret_123");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("AnyProjectsDesktopShell", () => {
  it("起動時に control が未接続でも 4401 復帰用のローカルトークンを取得でき、停止後は取得できない", async () => {
    const h = createHarness();
    vi.spyOn(h.control, "getStatus").mockRejectedValueOnce(new Error("control not ready"));
    try {
      await h.shell.start();
      const token = h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.getLocalWsToken);
      expect(h.shell.statusPayload.online).toBe(false);
      expect(h.shell.getHostEndpoint("local")).toBeNull();
      expect(await token?.({}, "local")).toBe("apl_local");
      for (const id of [undefined, null, 1, true, {}, ["local"], "", "unknown"]) {
        expect(await token?.({}, id)).toBeNull();
      }
      await h.shell.dispose();
      expect(await token?.({}, "local")).toBeNull();
    } finally {
      await h.shell.dispose();
    }
  });

  it("ローカル再接続はバックオフを待たずに control を再試行し、ホスト変更を通知する", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const status = vi.spyOn(h.control, "getStatus").mockRejectedValueOnce(new Error("offline"));
    try {
      await h.shell.start();
      expect(status).toHaveBeenCalledTimes(1);
      expect(h.shell.statusPayload.online).toBe(false);
      const reconnect = h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.reconnectHost);
      expect(await reconnect?.({}, "local")).toMatchObject({ ok: true });
      expect(h.daemonCalls).toEqual(["ensureRunning", "ensureRunning"]);
      expect(status).toHaveBeenCalledTimes(2);
      expect(h.shell.statusPayload.online).toBe(true);
      // 再試行成功時の applyStatus による通知と区別する。
      const first = h.windows[0]?.sent.find(
        (msg) => msg.channel === DESKTOP_IPC_CHANNELS.hostsChanged,
      );
      expect(first?.payload).toMatchObject({
        connections: [{ hostId: "local", phase: "disconnected" }],
      });
    } finally {
      await h.shell.dispose();
      vi.useRealTimers();
    }
  });

  it("IPC は接続済みのリモートだけにトークンを返し、リモート表示中もローカルを維持する", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "ap-host-ipc-"));
    const hostStore = new DesktopHostStore({ dataDir });
    const h = createHarness({ hostStore });
    try {
      hostStore.upsertHost({
        id: "remote",
        name: "remote",
        transport: { kind: "ws", wsUrl: "ws://127.0.0.1:51000/ws" },
        token: "apl_remote",
      });
      await h.shell.start();
      const token = h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.getLocalWsToken);
      const endpoint = h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.getHostEndpoint);
      const disconnect = h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.disconnectHost);
      expect(await token?.({}, "local")).toBe("apl_local");
      for (const id of [undefined, null, 1, true, {}, ["local"], "", "unknown", "remote"]) {
        expect(await token?.({}, id)).toBeNull();
        expect(await endpoint?.({}, id)).toBeNull();
      }
      expect(await token?.({})).toBeNull();
      expect(await disconnect?.({}, "local")).toMatchObject({ ok: false });
      expect(
        await h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.connectHost)?.({}, "remote"),
      ).toMatchObject({ ok: true });
      expect(await token?.({}, "remote")).toBe("apl_remote");
      expect(await endpoint?.({}, "remote")).toMatchObject({
        hostId: "remote",
        localToken: "apl_remote",
      });
      expect(h.shell.getHostsSnapshot().activeHostId).toBe("local");
      expect(JSON.stringify(h.shell.getHostsSnapshot().connections)).not.toMatch(/apl_|token/i);
      const select = h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.selectConnectedHost);
      const gen = h.shell.getHostEndpoint("remote")?.connectionGen;
      if (gen === undefined) throw new Error("接続世代がありません");
      for (const invalid of [undefined, "1", null, -1, 1.5, gen + 1]) {
        expect(await select?.({}, "remote", invalid)).toMatchObject({ ok: false });
      }
      expect(h.shell.getHostsSnapshot().activeHostId).toBe("local");
      expect(await select?.({}, "remote", gen)).toMatchObject({
        ok: true,
        snapshot: { activeHostId: "remote" },
      });
      const localGen = h.shell.getHostEndpoint("local")?.connectionGen;
      expect(await select?.({}, "local", -1)).toMatchObject({ ok: false });
      expect(await select?.({}, "local", localGen)).toMatchObject({
        ok: true,
        snapshot: { activeHostId: "local" },
      });
      await h.shell.selectHost("remote");
      expect(await token?.({}, "local")).toBe("apl_local");
      expect(await token?.({})).toBeNull();
      await disconnect?.({}, "remote");
      expect(await select?.({}, "remote", gen)).toMatchObject({ ok: false });
      expect(await token?.({}, "remote")).toBeNull();
      expect(h.shell.getHostsSnapshot().activeHostId).toBe("local");
    } finally {
      await h.shell.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
    expect(h.ipcHandlers.size).toBe(0);
  });

  it("before-quit が重複しても全 SSH 回収後に一度だけ終了する", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "ap-host-quit-"));
    const hostStore = new DesktopHostStore({ dataDir });
    const h = createHarness({ hostStore });
    const prevent = vi.fn();
    let finish = () => {};
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const activate = vi.spyOn(SshTunnelManager.prototype, "activate").mockResolvedValue();
    const dispose = vi.spyOn(SshTunnelManager.prototype, "dispose").mockReturnValue(gate);
    try {
      await h.shell.start();
      for (const id of ["a", "b"]) {
        hostStore.upsertHost({
          id,
          name: id,
          transport: {
            kind: "ssh",
            sshTarget: id,
            remotePort: 43120,
            fetchRemoteLocalToken: false,
          },
        });
        await h.shell.connectHost(id);
      }
      expect(activate).toHaveBeenCalledTimes(2);
      h.emitApp("before-quit", prevent);
      h.emitApp("before-quit", prevent);
      await expect.poll(() => dispose.mock.calls.length).toBe(2);
      expect(h.getQuitCount()).toBe(0);
      finish();
      await h.shell.quitUi();
      h.emitApp("before-quit", prevent);
      expect(prevent).toHaveBeenCalledTimes(2);
      expect(h.getQuitCount()).toBe(1);
    } finally {
      finish();
      await h.shell.dispose();
      activate.mockRestore();
      dispose.mockRestore();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("同一ビルドの更新完了時だけ明示的に再読込する", async () => {
    const auto = new AutoUpdater({
      root: "/unused",
      dataDir: "/unused",
      repo: "test/repo",
      arch: "arm64",
      boot: { version: "2.0.0", buildId: "same" },
    });
    vi.spyOn(auto, "initialize").mockResolvedValue(undefined);
    vi.spyOn(auto, "validate").mockResolvedValue(undefined);
    vi.spyOn(auto, "apply").mockResolvedValue(undefined);
    vi.spyOn(auto, "completed").mockResolvedValue(undefined);
    vi.spyOn(auto, "details", "get").mockReturnValue({ ...auto.details, buildId: "same" });
    const h = createHarness({ auto });
    try {
      await h.shell.start();
      await h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.setUnsavedDraftState)?.({}, false);
      h.shell.setAvailableUpdate("2.0.0");
      expect(await h.shell.runUpdate()).toMatchObject({ outcome: "completed" });
      expect(h.windows[0]?.loadedUrls).toHaveLength(2);
      h.shell.applyStatus(makeStatus({ wsPort: 43126 }));
      expect(h.windows[0]?.loadedUrls).toHaveLength(2);
    } finally {
      await h.shell.dispose();
    }
  });

  function updateHarness() {
    const auto = new AutoUpdater({
      root: "/unused",
      dataDir: "/unused",
      platform: "darwin",
      repo: "test/repo",
      arch: "arm64",
      boot: { version: "1.0.0", buildId: "old" },
    });
    vi.spyOn(auto, "initialize").mockResolvedValue(undefined);
    return { ...createHarness({ auto }), auto };
  }

  it("検証中に手動更新に変わった場合は案内に戻し再実行を禁止する", async () => {
    const h = updateHarness();
    try {
      await h.shell.start();
      h.shell.setAvailableUpdate("2.0.0");
      vi.spyOn(h.updater, "runUpdate").mockImplementation(async (version) => {
        h.shell.handleUpdateProgress({ stage: "validating", version });
        vi.spyOn(h.auto, "manualGuidance", "get").mockReturnValue("Move to /Applications");
        vi.spyOn(h.auto, "details", "get").mockReturnValue({
          ...h.auto.details,
          manualUpdate: "translocated",
        });
        return {
          outcome: "failed",
          stage: "validating",
          message: "Move to /Applications",
          rolledBack: false,
          daemonRecovered: true,
        };
      });
      await h.shell.runUpdate();
      expect(h.shell.statusPayload.update).toMatchObject({
        kind: "available",
        manualUpdate: "translocated",
        error: null,
      });
      expect(await h.shell.runUpdate()).toBeNull();
      expect(h.updater.runUpdate).toHaveBeenCalledOnce();
    } finally {
      await h.shell.dispose();
    }
  });

  it.each([
    "drain_timeout",
    "user_cancelled",
    "drain_cancelled_externally",
    "no_longer_idle",
  ] as const)("再試行時は前回のエラーを消し、時間切れだけを表示する (%s)", async (reason) => {
    const h = updateHarness();
    try {
      await h.shell.start();
      h.auto.failed("previous");
      h.shell.setAvailableUpdate("2.0.0");
      vi.spyOn(h.updater, "runUpdate").mockImplementation(async (version) => {
        h.shell.handleUpdateProgress({ stage: "draining", version });
        expect(h.shell.statusPayload.update.error).toBeNull();
        return { outcome: "cancelled", reason, status: null };
      });
      await h.shell.runUpdate();
      expect(h.shell.statusPayload.update.error).toEqual(
        reason === "drain_timeout" ? expect.stringContaining("in time") : null,
      );
    } finally {
      await h.shell.dispose();
    }
  });

  it("更新中の起動とローカル再接続を見送る", async () => {
    const h = createHarness();
    try {
      await h.shell.start();
      h.daemonCalls.length = 0;
      vi.spyOn(h.updater, "busy", "get").mockReturnValue(true);
      expect(await h.shell.ensureDaemon()).toBe(false);
      expect((await h.shell.reconnectHost("local")).ok).toBe(false);
      expect((await h.shell.restartDaemon()).ok).toBe(false);
      expect((await h.shell.stopDaemonAndQuit()).ok).toBe(false);
      expect(h.daemonCalls).toEqual([]);
    } finally {
      await h.shell.dispose();
    }
  });

  it.each(["完了", "失敗"])(
    "先行するローカル再接続の%sまで更新のドレインを開始しない",
    async (end) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const onEnsureRunning = vi.fn(async () => {});
      const h = createHarness({ onEnsureRunning });
      try {
        await h.shell.start();
        h.shell.setAvailableUpdate("2.0.0");
        onEnsureRunning.mockImplementationOnce(async () => {
          await gate;
          if (end === "失敗") throw new Error("daemon start failed");
        });
        const reconnect = h.shell.reconnectHost("local");
        await expect.poll(() => onEnsureRunning.mock.calls.length).toBe(2);
        const update = h.shell.runUpdate();
        expect(h.updater.busy).toBe(true);
        expect(await h.shell.runUpdate()).toBeNull();
        expect(await h.shell.ensureDaemon()).toBe(false);
        expect(h.controlCalls).not.toContain("drain.begin:update");
        release();
        await reconnect;
        await expect(update).resolves.toMatchObject({ outcome: "completed" });
        expect(h.controlCalls.filter((c) => c === "drain.begin:update")).toHaveLength(1);
        expect(h.appliedUpdates).toEqual(["2.0.0"]);
        expect(h.updater.busy).toBe(false);
      } finally {
        release();
        await h.shell.dispose();
      }
    },
  );

  it("復元不能を通知した時点で再試行と IPC 経由の適用を禁止する", async () => {
    const h = updateHarness();
    const message = "restart failed. Rollback failed: restore refused";
    try {
      await h.shell.start();
      h.shell.setAvailableUpdate("2.0.0");
      vi.spyOn(h.updater, "runUpdate").mockImplementation(async (version) => {
        h.shell.handleUpdateProgress({ stage: "rolling_back", version });
        vi.spyOn(h.auto, "canRollback", "get").mockReturnValue(true);
        return {
          outcome: "failed",
          stage: "restarting",
          message,
          rolledBack: false,
          daemonRecovered: false,
        };
      });
      await h.shell.runUpdate();
      expect(h.shell.statusPayload.update).toMatchObject({
        kind: "available",
        version: "2.0.0",
        manualUpdate: "rollback_failed",
        error: message,
      });
      expect(
        await h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.drainAndInstallUpdate)?.({}),
      ).toMatchObject({
        ok: false,
        message: expect.stringMatching(/reinstall/i),
      });
      await h.shell.handleTrayAction("drain_and_update");
      expect(await h.shell.runUpdate()).toBeNull();
      expect(h.updater.runUpdate).toHaveBeenCalledOnce();
      expect(h.shell.statusPayload.update.error).toBe(message);
    } finally {
      await h.shell.dispose();
    }
  });

  it("apt 更新の定期確認は案内だけを出し、インストール操作でもドレインしない", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ap-deb-"));
    const dir = path.join(root, "resources/app");
    const boot = { version: "1.0.0", buildId: "old" };
    for (const file of ["server/cli.js", "desktop/main.js"]) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), "code");
    }
    writeFileSync(path.join(dir, "package.json"), JSON.stringify(boot));
    const auto = new AutoUpdater(
      {
        root,
        dataDir: root,
        platform: "linux",
        installKind: "deb",
        repo: "test/repo",
        arch: "x64",
        boot,
      },
      { ...systemIO, fetch: async () => Response.json({ tag_name: "v2.0.0", assets: [] }) },
    );
    const h = createHarness({ auto, initialStatus: makeStatus({ buildId: boot.buildId }) });
    try {
      await h.shell.start();
      expect(await h.shell.checkUpdates(true)).toEqual({ ok: true });
      expect(h.shell.statusPayload.update).toMatchObject({
        kind: "available",
        version: "2.0.0",
        manualUpdate: "apt",
        error: null,
      });
      expect(
        await h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.drainAndInstallUpdate)?.({}),
      ).toMatchObject({ ok: false, message: expect.stringContaining("apt") });
      expect(await h.shell.runUpdate()).toBeNull();
      expect(h.controlCalls).not.toContain("drain.begin:update");
      expect(h.appliedUpdates).toEqual([]);
    } finally {
      await h.shell.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each(["auto", "manual"] as const)(
    "延期解除後はデーモンを再停止せず再起動する (%s)",
    async (mode) => {
      const root = mkdtempSync(path.join(tmpdir(), "ap-shell-"));
      const dir = path.join(root, "Contents/Resources/app");
      for (const name of ["server/cli.js", "desktop/main.js"]) {
        mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        writeFileSync(path.join(dir, name), "code");
      }
      writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ version: "2.0.0", buildId: "new" }),
      );
      const updateLogger = vi.fn();
      const run = vi.fn(async () => ({ stdout: "", stderr: "" }));
      const auto = new AutoUpdater(
        {
          root,
          updateLogger,
          platform: "darwin",
          dataDir: root,
          repo: "test/repo",
          arch: "arm64",
          boot: { version: "1.0.0", buildId: "old" },
        },
        { ...systemIO, run },
      );
      const hostStore = new DesktopHostStore({ dataDir: root });
      hostStore.upsertHost({
        id: "studio",
        name: "Studio",
        transport: { kind: "ws", wsUrl: "ws://127.0.0.1:51200/ws" },
      });
      const h = createHarness({ auto, hostStore });
      try {
        await h.shell.start();
        await h.shell.connectHost("studio");
        await h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.checkForUpdates)?.({});
        expect(h.shell.statusPayload.update.kind).toBe("available");
        expect(h.appliedUpdates).toEqual([]);
        await h.shell.checkUpdates(false);
        expect(h.controlCalls).not.toContain("drain.begin:update");
        expect(h.shell.statusPayload.update.kind).toBe("available");
        await h.shell.checkUpdates(false);
        expect(h.shell.statusPayload.update.deferredReason).toBe("active_remote_host");
        expect(updateLogger.mock.calls.filter(([event]) => event === "deferred")).toHaveLength(1);
        const connections = h.shell["connections"];
        if (!connections) throw new Error("missing connections");
        const hosts = connections.list();
        vi.spyOn(connections, "list").mockReturnValue(
          hosts.map((host) => ({ ...host, phase: "error" as const })),
        );
        const setDraft = h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.setUnsavedDraftState);
        await setDraft?.({}, false);
        const shutdown = h.control.shutdown.bind(h.control);
        vi.spyOn(h.control, "shutdown").mockImplementation(async (params) => {
          await setDraft?.({}, true);
          return shutdown(params);
        });
        await h.shell.checkUpdates(false);
        expect(h.host.app.relaunch).not.toHaveBeenCalled();
        expect(auto.details.deferredReason).toBe("unsaved_drafts");
        await setDraft?.({}, false);
        if (mode === "manual") await h.shell.runUpdate();
        else await h.shell.checkUpdates(false);
        expect(h.controlCalls.filter((call) => call === "shutdown")).toHaveLength(1);
        expect(h.controlCalls.filter((call) => call === "drain.begin:update")).toHaveLength(1);
        expect(h.appliedUpdates).toEqual(["2.0.0"]);
        expect(run).toHaveBeenCalledWith("/usr/bin/codesign", [
          "--verify",
          "--deep",
          "--strict",
          root,
        ]);
        expect(h.host.app.relaunch).toHaveBeenCalledOnce();
        if (process.platform === "darwin")
          expect(h.host.app.relaunch).toHaveBeenCalledWith({
            execPath: process.execPath,
            args: [],
          });
        expect(h.getQuitCount()).toBe(1);
      } finally {
        await h.shell.dispose();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it("リモート接続中も古いデーモンを更新し、ロード中や未保存の下書きを保護する", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ap-shell-"));
    const dir = path.join(root, "Contents/Resources/app");
    for (const name of ["server/cli.js", "desktop/main.js"]) {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), "code");
    }
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ version: "2.0.0", buildId: "new" }),
    );
    const run = vi.fn(async () => ({ stdout: "", stderr: "" }));
    const auto = new AutoUpdater(
      {
        root,
        platform: "darwin",
        dataDir: root,
        repo: "test/repo",
        arch: "arm64",
        boot: { version: "1.0.0", buildId: "new" },
      },
      { ...systemIO, run },
    );
    const hostStore = new DesktopHostStore({ dataDir: root });
    hostStore.upsertHost({
      id: "studio",
      name: "Studio",
      transport: { kind: "ws", wsUrl: "ws://127.0.0.1:51200/ws" },
    });
    const h = createHarness({ auto, hostStore });
    try {
      await h.shell.start();
      await h.shell.connectHost("studio");
      const win = h.windows[0];
      if (!win) throw new Error("missing window");
      const setDraft = h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.setUnsavedDraftState);
      await h.shell.checkUpdates(false);
      expect(auto.details.deferredReason).toBe("draft_check_failed");
      expect(h.appliedUpdates).toEqual([]);
      await setDraft?.({}, true);
      await h.shell.checkUpdates(false);
      expect(auto.details.deferredReason).toBe("unsaved_drafts");
      await setDraft?.({}, false);
      win.loading = true;
      await h.shell.checkUpdates(false);
      expect(auto.details.deferredReason).toBe("draft_check_failed");
      expect(h.appliedUpdates).toEqual([]);
      win.loading = false;
      win.events.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
      expect(await setDraft?.({ sender: {} }, false)).toMatchObject({ ok: false });
      await h.shell.checkUpdates(false);
      expect(auto.details.deferredReason).toBe("draft_check_failed");
      await setDraft?.({ sender: win.webContents }, false);
      const loads = win.loadedUrls.length;
      run.mockImplementationOnce(async () => {
        await setDraft?.({}, true);
        return { stdout: "", stderr: "" };
      });
      await h.shell.checkUpdates(false);
      expect(h.appliedUpdates).toEqual(["2.0.0"]);
      expect(win.loadedUrls).toHaveLength(loads);
      expect(h.host.app.relaunch).not.toHaveBeenCalled();
    } finally {
      await h.shell.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("非表示起動でも初回接続時にローカル更新を確認する", async () => {
    const auto = new AutoUpdater({
      root: "/unused",
      dataDir: "/unused",
      repo: "test/repo",
      arch: "arm64",
      boot: { version: "1.0.0", buildId: "a" },
    });
    vi.spyOn(auto, "initialize").mockResolvedValue(undefined);
    const check = vi.spyOn(auto, "check").mockResolvedValue(false);
    const h = createHarness({ auto, startHidden: true });
    try {
      await h.shell.start();
      await expect.poll(() => check.mock.calls.length).toBe(1);
      expect(check.mock.calls[0]?.slice(1, 3)).toEqual([false, false]);
      expect(h.windows).toHaveLength(0);
    } finally {
      await h.shell.dispose();
    }
  });
  it("quits immediately if another instance already holds the lock", async () => {
    const auto = new AutoUpdater({
      root: "/unused",
      dataDir: "/unused",
      repo: "test/repo",
      arch: "arm64",
      boot: { version: "1.0.0", buildId: "a" },
    });
    const initialize = vi.spyOn(auto, "initialize").mockResolvedValue(undefined);
    const h = createHarness({ singleInstance: false, auto });
    await expect(h.shell.start()).resolves.toBe(false);
    expect(initialize).not.toHaveBeenCalled();
    expect(h.getQuitCount()).toBe(1);
    expect(h.daemonCalls).toEqual([]);
  });

  it("トレイのない Linux でも通知を購読し続け、再起動操作でウィンドウを復帰する", async () => {
    const h = createHarness({ startHidden: true, noTray: true });
    await h.shell.start();
    expect(h.windows[0]?.visible).toBe(true);
    expect(h.windows[0]?.triggerClose()).toBe(true);
    expect(h.windows[0]?.visible).toBe(false);
    h.emitApp("window-all-closed");
    expect(h.getQuitCount()).toBe(0);
    h.emitApp("second-instance");
    expect(h.windows[0]?.visible).toBe(true);
    expect(h.daemonCalls).toEqual(["ensureRunning"]);
    await h.shell.dispose();
  });
  it("bootstraps launchd, primes backlog without flooding, hides window on close, and keeps daemon alive on quitUi", async () => {
    const h = createHarness({
      backlog: [makeEvent({ id: "old-1" })],
    });
    await expect(h.shell.start()).resolves.toBe(true);
    await expect.poll(() => h.controlCalls.includes("notifications.poll")).toBe(true);

    expect(h.daemonCalls).toEqual(["ensureRunning"]);
    expect(h.windows).toHaveLength(1);
    expect(h.windows[0]?.loadedUrls[0]).toBe("file:///app/web/index.html?port=43125");
    // Initial backlog event was primed, not popped up as an OS notification.
    expect(h.shownNotifications).toHaveLength(0);

    // Closing the window hides it to the tray without quitting or stopping launchd.
    expect(h.windows[0]?.triggerClose()).toBe(true);
    expect(h.windows[0]?.visible).toBe(false);
    expect(h.getQuitCount()).toBe(0);

    // Re-activating re-shows the existing window.
    h.emitApp("activate");
    expect(h.windows[0]?.visible).toBe(true);

    // Quit UI keeps the launchd daemon running (bootout is NOT called).
    await h.shell.quitUi();
    expect(h.daemonCalls).not.toContain("bootout");
    expect(h.getQuitCount()).toBe(1);
    expect(h.getTrayDestroyed()).toBe(true);
    expect(h.ipcHandlers.size).toBe(0);
  });

  it("routes live notifications to OS alerts and navigates renderer on click", async () => {
    const h = createHarness();
    await h.shell.start();
    await expect.poll(() => h.controlCalls.includes("notifications.subscribe")).toBe(true);

    h.windows[0]?.hide();
    h.pushNotification(
      makeEvent({
        id: "n-untrusted",
        kind: "untrusted_approval",
        projectId: "proj-7",
        threadId: "thread-9",
        title: "GitHub PR wants bash",
      }),
    );
    expect(h.shownNotifications).toHaveLength(1);
    expect(h.shownNotifications[0]?.spec.urgency).toBe("critical");

    h.shownNotifications[0]?.onClick();
    expect(h.windows[0]?.visible).toBe(true);
    expect(h.windows[0]?.sent.at(-1)).toEqual({
      channel: DESKTOP_IPC_CHANNELS.navigate,
      payload: {
        hostId: "local",
        projectId: "proj-7",
        threadId: "thread-9",
        notificationId: "n-untrusted",
      },
    });

    h.pushStatus(makeStatus({ pendingPermissionCount: 4, wsPort: 43125 }));
    expect(h.dockBadges.at(-1)).toBe("4");
    await h.shell.dispose();
  });

  it("opens window lazily with live wsPort when started hidden", async () => {
    const h = createHarness({
      initialStatus: makeStatus({ wsPort: 43125 }),
    });
    const hiddenShell = new AnyProjectsDesktopShell({
      host: h.host,
      control: {
        getStatus: async () => makeStatus({ wsPort: 43125 }),
        beginDrain: async () => makeStatus({ phase: "draining", wsPort: 43125 }),
        cancelDrain: async () => makeStatus({ wsPort: 43125 }),
        forceInterruptAndDrain: async () => makeStatus({ phase: "draining", wsPort: 43125 }),
        shutdown: async () => ({ accepted: true }),
        pollNotifications: async () => ({ events: [], cursor: null }),
        subscribeNotifications: async () => {
          let resolveClosed: ((error: ControlClientError | null) => void) | null = null;
          const closed = new Promise<ControlClientError | null>((resolve) => {
            resolveClosed = resolve;
          });
          return {
            closed,
            close: async () => {
              resolveClosed?.(null);
            },
          };
        },
      },
      daemon: {
        ensureRunning: async () => ({}),
        kickstart: async () => undefined,
        bootout: async () => undefined,
      },
      buildLaunchConfig: async () => launchConfig,
      updater: new DrainSafeUpdateCoordinator({
        control: {
          getStatus: async () => makeStatus({ wsPort: 43125 }),
          beginDrain: async () => makeStatus({ phase: "draining", wsPort: 43125 }),
          cancelDrain: async () => makeStatus({ wsPort: 43125 }),
          forceInterruptAndDrain: async () => makeStatus({ phase: "draining", wsPort: 43125 }),
          shutdown: async () => ({ accepted: true }),
        },
        service: { waitForExit: async () => true, restart: async () => undefined },
        applyUpdate: async () => undefined,
        useStatusSubscription: false,
      }),
      preloadPath: "/app/preload.cjs",
      resolveRendererUrl: (status) =>
        buildRendererUrl("file:///app/web/index.html", status?.wsPort ?? 43120),
      startHidden: true,
    });
    await hiddenShell.start();
    expect(h.windows).toHaveLength(0);
    await expect.poll(() => hiddenShell.daemonStatus?.wsPort).toBe(43125);
    hiddenShell.openWindow();
    expect(h.windows).toHaveLength(1);
    expect(h.windows[0]?.loadedUrls[0]).toBe("file:///app/web/index.html?port=43125");
    await hiddenShell.dispose();
  });

  it("runs drain-safe update from tray/IPC and supports user cancel and force-interrupt confirmation", async () => {
    const h = createHarness({ initialStatus: makeStatus({ activeTurnCount: 1, wsPort: 43125 }) });
    await h.shell.start();
    await expect.poll(() => h.controlCalls.includes("notifications.poll")).toBe(true);

    const getStatusHandler = h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.getStatus);
    expect(getStatusHandler?.({})).toMatchObject({ online: true, update: { kind: "none" } });

    h.shell.setAvailableUpdate("2.0.0");
    expect(
      h.trayRenders.at(-1)?.menu.find((m) => m.kind === "action" && m.id === "drain_and_update"),
    ).toMatchObject({
      enabled: true,
    });

    const updatePromise = h.shell.runUpdate();
    await expect.poll(() => h.controlCalls.includes("drain.begin:update")).toBe(true);
    const cancelHandler = h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.cancelDrain);
    await expect(cancelHandler?.({})).resolves.toEqual({ ok: true });
    const cancelledResult = await updatePromise;
    expect(cancelledResult).toMatchObject({ outcome: "cancelled", reason: "user_cancelled" });
    expect(h.appliedUpdates).toEqual([]);

    // Confirmation denial blocks force interrupt.
    const declined = createHarness({ confirmResult: false });
    await declined.shell.start();
    await expect(declined.shell.forceInterruptAndDrain()).resolves.toEqual({
      ok: false,
      message: "cancelled by user",
    });
    expect(declined.confirms).toHaveLength(1);
    await declined.shell.dispose();

    // Confirmed force interrupt completes update.
    const secondUpdate = h.shell.runUpdate();
    await expect
      .poll(() => h.controlCalls.filter((c) => c.startsWith("drain.begin")).length)
      .toBe(2);
    await expect(h.shell.forceInterruptAndDrain("manual")).resolves.toEqual({ ok: true });
    await expect(secondUpdate).resolves.toMatchObject({ outcome: "completed", version: "2.0.0" });
    expect(h.appliedUpdates).toEqual(["2.0.0"]);

    await h.shell.dispose();
  });

  it("guards restartDaemon when turns are active and drains before stopDaemonAndQuit", async () => {
    const h = createHarness({ initialStatus: makeStatus({ activeTurnCount: 1, wsPort: 43125 }) });
    await h.shell.start();
    await expect.poll(() => h.controlCalls.includes("notifications.poll")).toBe(true);

    await expect(h.shell.restartDaemon()).resolves.toEqual({
      ok: false,
      message: "turns are running; drain first",
    });

    h.pushStatus(makeStatus({ activeTurnCount: 0, wsPort: 43125 }));
    await expect(h.shell.restartDaemon()).resolves.toEqual({ ok: true });
    expect(h.daemonCalls).toContain("kickstart");

    await expect(h.shell.stopDaemonAndQuit()).resolves.toEqual({ ok: true });
    expect(h.controlCalls).toContain("drain.begin:quit");
    expect(h.controlCalls).toContain("shutdown");
    expect(h.daemonCalls).toContain("bootout");
    expect(h.getQuitCount()).toBe(1);
  });

  it("closes the notification subscription in finally when catchUpNotifications throws", async () => {
    const h = createHarness();
    let subscriptionCloses = 0;
    let pollCalls = 0;
    const pendingSubscribe: { resolve: ((sub: NotificationSubscription) => void) | null } = {
      resolve: null,
    };

    const control: DaemonControl = {
      getStatus: async () => makeStatus({ wsPort: 43125 }),
      beginDrain: async () => makeStatus({ phase: "draining", wsPort: 43125 }),
      cancelDrain: async () => makeStatus({ wsPort: 43125 }),
      forceInterruptAndDrain: async () => makeStatus({ phase: "draining", wsPort: 43125 }),
      shutdown: async () => ({ accepted: true }),
      pollNotifications: async () => {
        pollCalls += 1;
        if (pollCalls === 1) {
          throw new Error("poll failed");
        }
        return { events: [], cursor: null };
      },
      subscribeNotifications: async () => {
        if (pollCalls >= 1) {
          return new Promise<NotificationSubscription>((resolve) => {
            pendingSubscribe.resolve = resolve;
          });
        }
        let resolveClosed: ((error: ControlClientError | null) => void) | null = null;
        const closed = new Promise<ControlClientError | null>((resolve) => {
          resolveClosed = resolve;
        });
        return {
          closed,
          close: async () => {
            subscriptionCloses += 1;
            resolveClosed?.(null);
          },
        };
      },
    };

    const shell = new AnyProjectsDesktopShell({
      host: h.host,
      control,
      daemon: {
        ensureRunning: async () => ({}),
        kickstart: async () => undefined,
        bootout: async () => undefined,
      },
      buildLaunchConfig: async () => launchConfig,
      updater: new DrainSafeUpdateCoordinator({
        control,
        service: { waitForExit: async () => true, restart: async () => undefined },
        applyUpdate: async () => undefined,
        useStatusSubscription: false,
      }),
      preloadPath: "/app/preload.cjs",
      resolveRendererUrl: (status) =>
        buildRendererUrl("file:///app/web/index.html", status?.wsPort ?? 43120),
      startHidden: true,
      reconnectDelayMs: 5,
    });

    await shell.start();
    await expect.poll(() => subscriptionCloses).toBe(1);
    await expect.poll(() => pendingSubscribe.resolve !== null).toBe(true);

    // Stopping while subscribeNotifications is in-flight must also close the resolved subscription.
    let lateCloses = 0;
    const disposePromise = shell.dispose();
    pendingSubscribe.resolve?.({
      closed: new Promise(() => undefined),
      close: async () => {
        lateCloses += 1;
      },
    });
    await disposePromise;
    expect(lateCloses).toBe(1);
  });

  it("notifies renderer if daemon comes online later with a different wsPort, and keeps pre-subscribe cursor on catch-up", async () => {
    const h = createHarness();
    let statusAttempt = 0;
    const pollAfterIds: (string | null | undefined)[] = [];
    let pushDuringSubscribe: ((event: DesktopNotificationEvent) => void) | null = null;
    const firstSub: { close: ((error: ControlClientError | null) => void) | null } = {
      close: null,
    };
    let secondSub = false;

    const control: DaemonControl = {
      getStatus: async () => {
        statusAttempt += 1;
        if (statusAttempt === 1) {
          throw new Error("daemon starting");
        }
        return makeStatus({ wsPort: 43999 });
      },
      beginDrain: async () => makeStatus({ phase: "draining", wsPort: 43999 }),
      cancelDrain: async () => makeStatus({ wsPort: 43999 }),
      forceInterruptAndDrain: async () => makeStatus({ phase: "draining", wsPort: 43999 }),
      shutdown: async () => ({ accepted: true }),
      pollNotifications: async (params) => {
        pollAfterIds.push(params?.afterId);
        if (pollAfterIds.length === 1) {
          return { events: [makeEvent({ id: "ev-1" })], cursor: "ev-1" };
        }
        return {
          events: [makeEvent({ id: "ev-2" }), makeEvent({ id: "ev-3" })],
          cursor: "ev-3",
        };
      },
      subscribeNotifications: async (onEvent) => {
        pushDuringSubscribe = onEvent;
        if (!secondSub) {
          secondSub = true;
          return {
            closed: new Promise<ControlClientError | null>((resolve) => {
              firstSub.close = resolve;
            }),
            close: async () => {
              firstSub.close?.(null);
            },
          };
        }
        // Simulate a push arriving right after resubscribe before pollNotifications runs.
        queueMicrotask(() => {
          onEvent(makeEvent({ id: "ev-3", kind: "worker_finished", title: "Live push" }));
        });
        let resolveSecondClosed: ((error: ControlClientError | null) => void) | null = null;
        return {
          closed: new Promise<ControlClientError | null>((resolve) => {
            resolveSecondClosed = resolve;
          }),
          close: async () => {
            resolveSecondClosed?.(null);
          },
        };
      },
    };

    const shell = new AnyProjectsDesktopShell({
      host: h.host,
      control,
      daemon: {
        ensureRunning: async () => ({}),
        kickstart: async () => undefined,
        bootout: async () => undefined,
      },
      buildLaunchConfig: async () => launchConfig,
      updater: new DrainSafeUpdateCoordinator({
        control,
        service: { waitForExit: async () => true, restart: async () => undefined },
        applyUpdate: async () => undefined,
        useStatusSubscription: false,
      }),
      preloadPath: "/app/preload.cjs",
      resolveRendererUrl: (status) =>
        buildRendererUrl("file:///app/web/index.html", status?.wsPort ?? 43120),
      reconnectDelayMs: 5,
    });

    await shell.start();
    // Offline on boot opened with fallback port, then received the actual port over IPC.
    expect(h.windows[0]?.loadedUrls[0]).toBe("file:///app/web/index.html?port=43120");
    await expect
      .poll(
        () =>
          h.windows[0]?.sent.find((msg) => msg.channel === DESKTOP_IPC_CHANNELS.hostsChanged)
            ?.payload,
      )
      .toMatchObject({ endpoint: { wsUrl: "ws://127.0.0.1:43999/ws" } });
    expect(h.windows[0]?.loadedUrls).toHaveLength(1);
    await expect.poll(() => pollAfterIds.length).toBe(1);
    expect(pushDuringSubscribe).not.toBeNull();

    // Disconnect and reconnect: push "ev-3" arrives before catchUpNotifications runs,
    // yet pollNotifications must still receive the pre-subscribe cursor "ev-1" so "ev-2" is not skipped.
    firstSub.close?.(null);
    await expect.poll(() => pollAfterIds.length).toBe(2);
    expect(pollAfterIds[1]).toBe("ev-1");
    expect(h.shownNotifications.map((n) => n.spec.title)).toContain("Live push");

    await shell.dispose();
  });

  it("Linux の長い dataDir で公開前から待機し、公開と再起動のたびに新しい制御ソケットへ接続する", async () => {
    const home = mkdtempSync("/tmp/apd-");
    const dataDir = path.join(home, "長".repeat(40));
    const file = daemonEndpointsPath({ dataDir });
    const uid = process.getuid?.() ?? 0;
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    try {
      const { control, shell } = createAnyProjectsDesktopShell({
        host: createHarness().host,
        homeDir: home,
        dataDir,
        uid,
        env: {},
        electronExecutablePath: "/opt/AnyProjects/AnyProjects",
        serverEntryPath: "/app/server/cli.js",
        preloadPath: "/app/preload.cjs",
        rendererBaseUrl: "file:///app/web/index.html",
        applyUpdate: async () => undefined,
      });
      try {
        expect(Buffer.byteLength(dataDir)).toBeGreaterThan(107);
        await expect(control.getStatus()).rejects.toMatchObject({
          code: "CONNECT_FAILED",
          message: expect.stringContaining("ENOENT"),
        });
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        for (const epoch of ["first", "second"]) {
          const tempSocketDir = mkdtempSync(path.join(home, "ap-"));
          const options = { platform: "linux", dataDir, tempSocketDir };
          const record: DaemonEndpointsRecord = {
            version: 1,
            pid: process.pid,
            epoch,
            updatedAt: Date.now(),
            tempSocketDir,
            controlSocketPath: resolveDaemonSocketPath(options).socketPath,
            mcpSocketPath: resolveDaemonSocketPath({ ...options, fileName: MCP_SOCKET_FILE_NAME })
              .socketPath,
          };
          const server = createServer((socket) => {
            createInterface({ input: socket }).on("line", (line) => {
              const request = parseControlSocketRequest(line);
              if (request?.method === "status")
                socket.write(
                  encodeControlSocketLine({
                    kind: "response",
                    id: request.id,
                    method: "status",
                    ok: true,
                    result: makeStatus({ buildId: epoch }),
                  }),
                );
            });
          });
          try {
            server.listen(record.controlSocketPath);
            await once(server, "listening");
            chmodSync(record.controlSocketPath, 0o600);
            writeFileSync(`${file}.tmp`, JSON.stringify(record), { mode: 0o600 });
            renameSync(`${file}.tmp`, file);
            await expect(control.getStatus()).resolves.toMatchObject({ buildId: epoch });
          } finally {
            await control.close();
            await new Promise<void>((resolve) => server.close(() => resolve()));
          }
        }
      } finally {
        await shell.dispose();
      }
    } finally {
      platform.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("notifies the renderer without reload when <dataDir>/local-ws.token rotates after daemon restart", async () => {
    const h = createHarness();
    const dir = mkdtempSync(path.join(tmpdir(), "anyprojects-desktop-rotate-"));
    try {
      const tokenPath = path.join(dir, LOCAL_WS_TOKEN_FILE_NAME);
      writeFileSync(tokenPath, "apl_initial_token_abc\n", "utf8");

      const composed = createAnyProjectsDesktopShell({
        host: h.host,
        homeDir: dir,
        dataDir: dir,
        uid: 501,
        electronExecutablePath: "/Applications/AnyProjects.app/Contents/MacOS/AnyProjects",
        serverEntryPath: "/app/server/cli.js",
        preloadPath: "/app/preload.cjs",
        rendererBaseUrl: "file:///app/web/index.html",
        applyUpdate: async () => undefined,
        startHidden: true,
      });

      composed.shell.applyStatus(makeStatus({ wsPort: 43125 }));
      composed.shell.openWindow();
      expect(h.windows[0]?.loadedUrls[0]).toBe(
        "file:///app/web/index.html?port=43125&localToken=apl_initial_token_abc",
      );

      // Simulate daemon restart writing a rotated local-ws.token
      writeFileSync(tokenPath, "apl_rotated_token_xyz\n", "utf8");
      composed.shell.applyStatus(makeStatus({ wsPort: 43125 }));
      expect(h.windows[0]?.loadedUrls).toHaveLength(1);
      expect(
        h.windows[0]?.sent.find((msg) => msg.channel === DESKTOP_IPC_CHANNELS.hostsChanged)
          ?.payload,
      ).toMatchObject({ endpoint: { localToken: "apl_rotated_token_xyz" } });
      await composed.shell.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("will-frame-navigate", () => {
  const main = { url: "file:///app/web/index.html", parent: null };
  const child = { url: "about:blank", parent: main };
  const srcdoc = { url: "about:srcdoc", parent: main };
  const candidate = "http://candidate.localhost:43121/";
  const external = "https://example.org/";
  const navigate = (frame: FrameNavigation["frame"], url: string, isMainFrame = false) =>
    allowFrameNavigation({ frame, url, isMainFrame });

  it("メインと初回 srcdoc を先に処理し、情報のない遷移を拒否する", () => {
    expect(navigate(null, external, true)).toBe(true);
    expect(navigate(main, external, true)).toBe(true);
    expect(navigate(child, "about:srcdoc")).toBe(true);
    expect(navigate(null, "about:srcdoc")).toBe(true);
    expect(navigate(null, candidate)).toBe(false);
  });
  it("メイン以外で親がない場合は初回 srcdoc や loopback 宛ても拒否する", () => {
    for (const url of [external, "about:srcdoc", candidate])
      expect(navigate(main, url, false)).toBe(false);
  });
  it("親チェーンの探索上限を超えた場合は拒否する", () => {
    let frame: NonNullable<FrameNavigation["frame"]> = main;
    for (let i = 0; i < 256; i++) frame = { ...child, parent: frame };
    expect(navigate(frame, candidate)).toBe(false);
  });
  it("自身または祖先が srcdoc ならローカル宛ても拒否する", () => {
    const nested = { url: "about:blank", parent: srcdoc };
    const queried = { ...srcdoc, url: "about:srcdoc?x=1" };
    for (const frame of [
      srcdoc,
      queried,
      { ...srcdoc, url: "ABOUT:SRCDOC?x=1" },
      { ...srcdoc, url: " About:SrcDoc#anchor " },
      { ...child, parent: queried },
      { ...srcdoc, url: "about:srcdoc#anchor" },
      nested,
      { ...srcdoc, parent: srcdoc },
      { ...child, parent: nested },
    ]) {
      for (const url of [external, candidate, "about:blank", "http://127.0.0.1:43120"])
        expect(navigate(frame, url)).toBe(false);
    }
  });
  it("直下だけを親 CSP が許可する loopback と about:blank に限定する", () => {
    for (const url of [
      candidate,
      "https://localhost:4000",
      "http://127.0.0.1/",
      "https://127.0.0.1:8080/",
      "about:blank",
    ])
      expect(navigate(child, url)).toBe(true);
    for (const url of [
      external,
      "http://[::1]:3000/",
      "https://[::1]:8080/",
      "http://[0:0:0:0:0:0:0:1]:3000/",
      "http://localhost.example.org",
      "https://localhost@example.org",
      "ftp://localhost",
      "file:///test",
      "data:,x",
      "bad",
    ])
      expect(navigate(child, url)).toBe(false);
    expect(navigate({ ...child, parent: { url: candidate, parent: main } }, external)).toBe(true);
  });
});

describe("createElectronHost", () => {
  it("adapts BrowserWindow, Tray, Notification and dialog onto ElectronHost", async () => {
    const trayTitles: string[] = [];
    const shownTitles: string[] = [];
    const windowOptions: Record<string, unknown>[] = [];
    const fakeElectron = {
      app: {
        whenReady: async () => undefined,
        on: () => undefined,
        quit: () => undefined,
        requestSingleInstanceLock: () => true,
        getAppPath: () => "/app",
        isPackaged: true,
      },
      ipcMain: {
        handle: () => undefined,
        removeHandler: () => undefined,
      },
      BrowserWindow: class {
        readonly webContents = { send: () => undefined, on: () => undefined };
        constructor(options: Record<string, unknown>) {
          windowOptions.push(options);
        }
        show() {}
        hide() {}
        focus() {}
        isDestroyed() {
          return false;
        }
        async loadURL() {}
        on() {}
      },
      Tray: class {
        setTitle(title: string) {
          trayTitles.push(title);
        }
        setToolTip() {}
        setContextMenu() {}
        destroy() {}
      },
      Menu: {
        buildFromTemplate: (items: unknown[]) => items,
      },
      nativeImage: {
        createEmpty: () => ({}),
      },
      Notification: class {
        static isSupported() {
          return true;
        }
        constructor(private readonly opts: Record<string, unknown>) {}
        on() {}
        show() {
          shownTitles.push(String(this.opts["title"]));
        }
      },
      dialog: {
        showMessageBox: async () => ({ response: 0 }),
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      },
    };

    const host = createElectronHost(fakeElectron);
    host.createWindow({ preloadPath: "/app/preload.cjs", title: "AnyProjects" });
    expect(windowOptions[0]).toMatchObject({
      show: false,
      title: "AnyProjects",
      webPreferences: {
        preload: "/app/preload.cjs",
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    try {
      for (const value of [" 0 ", "true", "2"]) {
        vi.stubEnv("ELECTRON_DISABLE_SANDBOX", value);
        host.createWindow({ preloadPath: "/app/preload.cjs", title: "AnyProjects" });
        const prefs = windowOptions.at(-1)?.["webPreferences"];
        if (value.trim() === "0") {
          if (process.platform === "darwin")
            expect(prefs).toMatchObject({ additionalArguments: [HTML_FRAME_GUARD_ARG] });
          else expect(prefs).not.toHaveProperty("additionalArguments");
        } else
          expect(prefs).toMatchObject({ additionalArguments: ["--anyprojects-unsafe-renderer"] });
      }
    } finally {
      vi.unstubAllEnvs();
    }

    const tray = host.createTray();
    tray.render(
      {
        title: "2",
        tooltip: "AnyProjects",
        badge: null,
        severity: "normal",
        menu: [{ kind: "separator" }, { kind: "status", id: "s", label: "Running" }],
      },
      () => undefined,
    );
    expect(trayTitles).toEqual(["2"]);

    host.notifications.show(
      {
        id: "1",
        kind: "permission_requested",
        title: "Permission Requested",
        body: "Approve?",
        urgency: "normal",
        silent: false,
      },
      { onClick: () => undefined },
    );
    expect(shownTitles).toEqual(["Permission Requested"]);
    await expect(host.confirm?.({ message: "m", detail: "d", confirmLabel: "Yes" })).resolves.toBe(
      true,
    );
  });

  it("denies external window opens and blocks untrusted will-navigate / will-redirect", () => {
    const openedExternal: string[] = [];
    const navigation = new EventEmitter();
    const windowOpen: {
      handler:
        | ((details: { readonly url: string }) => { readonly action: "deny" | "allow" })
        | null;
    } = { handler: null };

    const fakeElectron = {
      app: {
        whenReady: async () => undefined,
        on: () => undefined,
        quit: () => undefined,
        requestSingleInstanceLock: () => true,
        getAppPath: () => "/app",
        isPackaged: true,
      },
      ipcMain: {
        handle: () => undefined,
        removeHandler: () => undefined,
      },
      BrowserWindow: class {
        readonly webContents = {
          send: () => undefined,
          on: navigation.on.bind(navigation),
          setWindowOpenHandler(
            handler: (details: { readonly url: string }) => { readonly action: "deny" | "allow" },
          ) {
            windowOpen.handler = handler;
          },
        };
        show() {}
        hide() {}
        focus() {}
        isDestroyed() {
          return false;
        }
        async loadURL() {}
        on() {}
      },
      Tray: class {
        setTitle() {}
        setToolTip() {}
        setContextMenu() {}
        destroy() {}
      },
      Menu: { buildFromTemplate: (items: unknown[]) => items },
      nativeImage: { createEmpty: () => ({}) },
      Notification: class {
        static isSupported() {
          return true;
        }
        on() {}
        show() {}
      },
      dialog: {
        showMessageBox: async () => ({ response: 0 }),
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      },
      shell: {
        openExternal: async (url: string) => {
          openedExternal.push(url);
        },
      },
    };

    const host = createElectronHost(fakeElectron);
    host.createWindow({
      preloadPath: "/app/preload.cjs",
      title: "AnyProjects",
      allowedUrl: "file:///app/web/index.html?port=43120",
    });

    expect(windowOpen.handler).not.toBeNull();
    expect(windowOpen.handler?.({ url: "https://github.com/tamat-llc" })).toEqual({
      action: "deny",
    });
    expect(windowOpen.handler?.({ url: "javascript:alert(1)" })).toEqual({ action: "deny" });
    expect(windowOpen.handler?.({ url: "file:///etc/passwd" })).toEqual({ action: "deny" });
    expect(openedExternal).toEqual(["https://github.com/tamat-llc"]);

    const emitNav = (event: "will-navigate" | "will-redirect", url: string): boolean => {
      let prevented = false;
      navigation.emit(
        event,
        {
          preventDefault() {
            prevented = true;
          },
        },
        url,
      );
      return prevented;
    };

    const preventDefault = vi.fn();
    navigation.emit("will-frame-navigate", {
      url: "http://candidate.localhost:4000/",
      isMainFrame: false,
      frame: { url: "about:srcdoc", parent: { url: "file:///app/web/index.html", parent: null } },
      preventDefault,
    });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(openedExternal).toEqual(["https://github.com/tamat-llc"]);

    // Exact packaged HTML entry with query/hash is allowed
    expect(emitNav("will-navigate", "file:///app/web/index.html?port=43120#thread-1")).toBe(false);
    // Arbitrary local files and external origins are blocked
    expect(emitNav("will-navigate", "file:///etc/passwd")).toBe(true);
    expect(emitNav("will-navigate", "https://evil.example/phish")).toBe(true);
    expect(emitNav("will-navigate", "javascript:alert(1)")).toBe(true);
    expect(emitNav("will-redirect", "https://evil.example/redirect")).toBe(true);
    expect(openedExternal).toEqual(["https://github.com/tamat-llc", "https://evil.example/phish"]);

    // Origin matching for dev server URLs and fail-closed when allowedUrl is missing
    expect(
      isTrustedAppNavigationUrl(
        "http://127.0.0.1:5173/thread/1",
        "http://127.0.0.1:5173/?port=43120",
      ),
    ).toBe(true);
    expect(
      isTrustedAppNavigationUrl("http://127.0.0.1:9999/", "http://127.0.0.1:5173/?port=43120"),
    ).toBe(false);
    expect(isTrustedAppNavigationUrl("https://evil.example", undefined)).toBe(false);
    expect(isSafeExternalUrl("https://example.com")).toBe(true);
    expect(isSafeExternalUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
  });

  it("skips missing app icon in dev launches and applies dock icon when present", () => {
    const makeElectron = (
      appPath: string,
      setIcon: (iconPath: string) => void,
      windowOptions: Record<string, unknown>[],
    ) => ({
      app: {
        whenReady: async () => undefined,
        on: () => undefined,
        quit: () => undefined,
        requestSingleInstanceLock: () => true,
        getAppPath: () => appPath,
        isPackaged: false,
        dock: { setBadge: () => undefined, setIcon },
      },
      ipcMain: {
        handle: () => undefined,
        removeHandler: () => undefined,
      },
      BrowserWindow: class {
        readonly webContents = { send: () => undefined, on: () => undefined };
        constructor(options: Record<string, unknown>) {
          windowOptions.push(options);
        }
        show() {}
        hide() {}
        focus() {}
        isDestroyed() {
          return false;
        }
        async loadURL() {}
        on() {}
      },
      Tray: class {
        setTitle() {}
        setToolTip() {}
        setContextMenu() {}
        destroy() {}
      },
      Menu: { buildFromTemplate: (items: unknown[]) => items },
      nativeImage: { createEmpty: () => ({}) },
      Notification: class {
        static isSupported() {
          return true;
        }
        on() {}
        show() {}
      },
      dialog: {
        showMessageBox: async () => ({ response: 0 }),
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      },
    });

    const tmpRoot = mkdtempSync(path.join(tmpdir(), "anyprojects-desktop-icon-"));
    try {
      // Dev launch: web/anyprojects.png is missing; dock.setIcon must not be called.
      const missingWindowOptions: Record<string, unknown>[] = [];
      const missingDockCalls: string[] = [];
      const devHost = createElectronHost(
        makeElectron(
          tmpRoot,
          (iconPath) => {
            missingDockCalls.push(iconPath);
            throw new Error(`Failed to load image from path '${iconPath}'`);
          },
          missingWindowOptions,
        ),
      );
      devHost.createWindow({ preloadPath: "/app/preload.cjs", title: "AnyProjects" });
      expect("icon" in (missingWindowOptions[0] ?? {})).toBe(false);
      expect(() => devHost.createTray()).not.toThrow();
      expect(missingDockCalls).toEqual([]);

      // Packaged launch: web/anyprojects.png exists; dock.setIcon and BrowserWindow icon are set.
      const iconDir = path.join(tmpRoot, "web");
      const iconPath = path.join(iconDir, "anyprojects.png");
      mkdirSync(iconDir, { recursive: true });
      writeFileSync(iconPath, "png-placeholder");

      const packagedWindowOptions: Record<string, unknown>[] = [];
      const packagedDockCalls: string[] = [];
      const packagedHost = createElectronHost(
        makeElectron(
          tmpRoot,
          (p) => {
            packagedDockCalls.push(p);
          },
          packagedWindowOptions,
        ),
      );
      packagedHost.createWindow({ preloadPath: "/app/preload.cjs", title: "AnyProjects" });
      expect(packagedWindowOptions[0]?.["icon"]).toBe(iconPath);
      packagedHost.createTray();
      expect(packagedDockCalls).toEqual([iconPath]);

      // Corrupt/unreadable icon: dock.setIcon throw must not abort createTray().
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const failingHost = createElectronHost(
          makeElectron(tmpRoot, () => {
            throw new Error("corrupt png");
          }, []),
        );
        expect(() => failingHost.createTray()).not.toThrow();
        expect(warnSpy).toHaveBeenCalledTimes(1);
      } finally {
        warnSpy.mockRestore();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("loads the packaged macOS template tray icon from web/ and renders icon-only in the menu bar", () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "anyprojects-desktop-tray-packaged-"));
    try {
      const webDir = path.join(tmpRoot, "web");
      mkdirSync(webDir, { recursive: true });
      const iconPath = path.join(webDir, TRAY_ICON_TEMPLATE_FILENAME);
      writeFileSync(iconPath, Buffer.from(TRAY_ICON_1X_PNG_BASE64, "base64"));

      const loadedPaths: string[] = [];
      const templateFlags: boolean[] = [];
      const trayImages: unknown[] = [];
      const trayTitles: string[] = [];
      const trayTooltips: string[] = [];

      const createdImage: ElectronNativeImageLike = {
        isEmpty: () => false,
        setTemplateImage: (flag) => {
          templateFlags.push(flag);
        },
      };

      const host = createElectronHost({
        app: {
          whenReady: async () => undefined,
          on: () => undefined,
          quit: () => undefined,
          requestSingleInstanceLock: () => true,
          getAppPath: () => tmpRoot,
          isPackaged: true,
        },
        ipcMain: { handle: () => undefined, removeHandler: () => undefined },
        BrowserWindow: class {
          readonly webContents = { send: () => undefined, on: () => undefined };
          show() {}
          hide() {}
          focus() {}
          isDestroyed() {
            return false;
          }
          async loadURL() {}
          on() {}
        },
        Tray: class {
          constructor(image: unknown) {
            trayImages.push(image);
          }
          setTitle(title: string) {
            trayTitles.push(title);
          }
          setToolTip(tooltip: string) {
            trayTooltips.push(tooltip);
          }
          setContextMenu() {}
          destroy() {}
        },
        Menu: { buildFromTemplate: (items: unknown[]) => items },
        nativeImage: {
          createEmpty: () => ({ isEmpty: () => true }),
          createFromPath: (imagePath: string) => {
            loadedPaths.push(imagePath);
            return createdImage;
          },
        },
        Notification: class {
          static isSupported() {
            return true;
          }
          on() {}
          show() {}
        },
        dialog: {
          showMessageBox: async () => ({ response: 0 }),
          showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
        },
      });

      const tray = host.createTray();
      expect(loadedPaths).toEqual([iconPath]);
      expect(templateFlags).toEqual([true]);
      expect(trayImages).toEqual([createdImage]);

      tray.render(
        {
          title: "",
          tooltip: "AnyProjects — Running",
          badge: null,
          severity: "normal",
          menu: [],
        },
        () => undefined,
      );
      tray.render(
        {
          title: "2",
          tooltip: "AnyProjects — 2 active workers",
          badge: "1",
          severity: "attention",
          menu: [],
        },
        () => undefined,
      );
      tray.render(
        {
          title: "リモート",
          tooltip: "AnyProjects — リモート：Mini",
          badge: null,
          severity: "normal",
          menu: [],
        },
        () => undefined,
      );

      expect(trayTitles).toEqual(["", "", ""]);
      expect(trayTooltips).toEqual([
        "AnyProjects — Running",
        "AnyProjects — 2 active workers",
        "AnyProjects — リモート：Mini",
      ]);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("builds a multi-DPI 1x/2x template tray icon from embedded buffers in dev launches and falls back cleanly on corrupt files", () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "anyprojects-desktop-tray-dev-"));
    try {
      const bufferCalls: {
        buffer: Buffer;
        options?: {
          readonly width?: number;
          readonly height?: number;
          readonly scaleFactor?: number;
        };
      }[] = [];
      const repCalls: {
        readonly scaleFactor: number;
        readonly width?: number;
        readonly height?: number;
        readonly buffer?: Buffer;
      }[] = [];
      const templateFlags: boolean[] = [];
      const trayImages: unknown[] = [];
      const trayTitles: string[] = [];

      const embeddedImage: ElectronNativeImageLike = {
        isEmpty: () => false,
        setTemplateImage: (flag) => {
          templateFlags.push(flag);
        },
        addRepresentation: (options) => {
          repCalls.push(options);
        },
      };

      const makeHost = (createFromPath?: (imagePath: string) => ElectronNativeImageLike) =>
        createElectronHost({
          app: {
            whenReady: async () => undefined,
            on: () => undefined,
            quit: () => undefined,
            requestSingleInstanceLock: () => true,
            getAppPath: () => tmpRoot,
            isPackaged: false,
          },
          ipcMain: { handle: () => undefined, removeHandler: () => undefined },
          BrowserWindow: class {
            readonly webContents = { send: () => undefined, on: () => undefined };
            show() {}
            hide() {}
            focus() {}
            isDestroyed() {
              return false;
            }
            async loadURL() {}
            on() {}
          },
          Tray: class {
            constructor(image: unknown) {
              trayImages.push(image);
            }
            setTitle(title: string) {
              trayTitles.push(title);
            }
            setToolTip() {}
            setContextMenu() {}
            destroy() {}
          },
          Menu: { buildFromTemplate: (items: unknown[]) => items },
          nativeImage: {
            createEmpty: () => ({ isEmpty: () => true }),
            ...(createFromPath ? { createFromPath } : {}),
            createFromBuffer: (buffer, options) => {
              bufferCalls.push({ buffer, ...(options ? { options } : {}) });
              return embeddedImage;
            },
          },
          Notification: class {
            static isSupported() {
              return true;
            }
            on() {}
            show() {}
          },
          dialog: {
            showMessageBox: async () => ({ response: 0 }),
            showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
          },
        });

      const devTray = makeHost().createTray();
      expect(bufferCalls).toHaveLength(1);
      expect(bufferCalls[0]?.buffer.equals(Buffer.from(TRAY_ICON_1X_PNG_BASE64, "base64"))).toBe(
        true,
      );
      expect(bufferCalls[0]?.options).toEqual({ width: 18, height: 18, scaleFactor: 1 });
      expect(repCalls).toHaveLength(1);
      expect(repCalls[0]).toMatchObject({ scaleFactor: 2, width: 36, height: 36 });
      expect(repCalls[0]?.buffer?.equals(Buffer.from(TRAY_ICON_2X_PNG_BASE64, "base64"))).toBe(
        true,
      );
      expect(templateFlags).toEqual([true]);
      expect(trayImages).toEqual([embeddedImage]);

      devTray.render(
        {
          title: "…",
          tooltip: "AnyProjects — connecting…",
          badge: null,
          severity: "normal",
          menu: [],
        },
        () => undefined,
      );
      expect(trayTitles).toEqual([""]);

      // Corrupt packaged file must fall through to embedded buffer without throwing.
      const webDir = path.join(tmpRoot, "web");
      mkdirSync(webDir, { recursive: true });
      writeFileSync(path.join(webDir, TRAY_ICON_TEMPLATE_FILENAME), "not-a-png");
      const fallbackHost = makeHost(() => {
        throw new Error("corrupt template png");
      });
      expect(() => fallbackHost.createTray()).not.toThrow();
      expect(bufferCalls).toHaveLength(2);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("falls through to the embedded 1x/2x buffer when createFromPath returns an empty NativeImage", () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "anyprojects-desktop-tray-empty-"));
    try {
      const webDir = path.join(tmpRoot, "web");
      mkdirSync(webDir, { recursive: true });
      const iconPath = path.join(webDir, TRAY_ICON_TEMPLATE_FILENAME);
      writeFileSync(iconPath, "corrupt-or-unreadable-png");

      const loadedPaths: string[] = [];
      const emptyTemplateFlags: boolean[] = [];
      const fallbackBufferCalls: {
        buffer: Buffer;
        options?: {
          readonly width?: number;
          readonly height?: number;
          readonly scaleFactor?: number;
        };
      }[] = [];
      const fallbackRepCalls: {
        readonly scaleFactor: number;
        readonly width?: number;
        readonly height?: number;
        readonly buffer?: Buffer;
      }[] = [];
      const fallbackTemplateFlags: boolean[] = [];
      const trayImages: unknown[] = [];
      const trayTitles: string[] = [];

      const emptyFromPathImage: ElectronNativeImageLike = {
        isEmpty: () => true,
        setTemplateImage: (flag) => {
          emptyTemplateFlags.push(flag);
        },
      };

      const embeddedImage: ElectronNativeImageLike = {
        isEmpty: () => false,
        setTemplateImage: (flag) => {
          fallbackTemplateFlags.push(flag);
        },
        addRepresentation: (options) => {
          fallbackRepCalls.push(options);
        },
      };

      const host = createElectronHost({
        app: {
          whenReady: async () => undefined,
          on: () => undefined,
          quit: () => undefined,
          requestSingleInstanceLock: () => true,
          getAppPath: () => tmpRoot,
          isPackaged: true,
        },
        ipcMain: { handle: () => undefined, removeHandler: () => undefined },
        BrowserWindow: class {
          readonly webContents = { send: () => undefined, on: () => undefined };
          show() {}
          hide() {}
          focus() {}
          isDestroyed() {
            return false;
          }
          async loadURL() {}
          on() {}
        },
        Tray: class {
          constructor(image: unknown) {
            trayImages.push(image);
          }
          setTitle(title: string) {
            trayTitles.push(title);
          }
          setToolTip() {}
          setContextMenu() {}
          destroy() {}
        },
        Menu: { buildFromTemplate: (items: unknown[]) => items },
        nativeImage: {
          createEmpty: () => ({ isEmpty: () => true }),
          createFromPath: (imagePath: string) => {
            loadedPaths.push(imagePath);
            return emptyFromPathImage;
          },
          createFromBuffer: (buffer, options) => {
            fallbackBufferCalls.push({ buffer, ...(options ? { options } : {}) });
            return embeddedImage;
          },
        },
        Notification: class {
          static isSupported() {
            return true;
          }
          on() {}
          show() {}
        },
        dialog: {
          showMessageBox: async () => ({ response: 0 }),
          showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
        },
      });

      const tray = host.createTray();
      expect(loadedPaths).toEqual([iconPath]);
      expect(emptyTemplateFlags).toEqual([]);
      expect(fallbackBufferCalls).toHaveLength(1);
      expect(
        fallbackBufferCalls[0]?.buffer.equals(Buffer.from(TRAY_ICON_1X_PNG_BASE64, "base64")),
      ).toBe(true);
      expect(fallbackBufferCalls[0]?.options).toEqual({ width: 18, height: 18, scaleFactor: 1 });
      expect(fallbackRepCalls).toHaveLength(1);
      expect(fallbackRepCalls[0]).toMatchObject({ scaleFactor: 2, width: 36, height: 36 });
      expect(
        fallbackRepCalls[0]?.buffer?.equals(Buffer.from(TRAY_ICON_2X_PNG_BASE64, "base64")),
      ).toBe(true);
      expect(fallbackTemplateFlags).toEqual([true]);
      expect(trayImages).toEqual([embeddedImage]);

      tray.render(
        {
          title: "2",
          tooltip: "AnyProjects — Running",
          badge: null,
          severity: "normal",
          menu: [],
        },
        () => undefined,
      );
      expect(trayTitles).toEqual([""]);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("keeps macOS tray template PNG assets byte-identical to embedded fallbacks and strictly black+alpha RGBA", () => {
    const publicDir = fileURLToPath(new URL("../../web/public", import.meta.url));
    const png1x = readFileSync(path.join(publicDir, "anyprojectsTrayTemplate.png"));
    const png2x = readFileSync(path.join(publicDir, "anyprojectsTrayTemplate@2x.png"));

    expect(png1x.equals(Buffer.from(TRAY_ICON_1X_PNG_BASE64, "base64"))).toBe(true);
    expect(png2x.equals(Buffer.from(TRAY_ICON_2X_PNG_BASE64, "base64"))).toBe(true);

    const parseRgbaPng = (buf: Buffer) => {
      const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      expect(buf.subarray(0, 8).equals(signature)).toBe(true);
      let width = 0;
      let height = 0;
      let bitDepth = 0;
      let colorType = 0;
      const idatChunks: Buffer[] = [];
      let offset = 8;
      while (offset + 12 <= buf.length) {
        const length = buf.readUInt32BE(offset);
        const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
        const data = buf.subarray(offset + 8, offset + 8 + length);
        offset += 12 + length;
        if (type === "IHDR") {
          width = data.readUInt32BE(0);
          height = data.readUInt32BE(4);
          bitDepth = data[8] ?? 0;
          colorType = data[9] ?? 0;
        } else if (type === "IDAT") {
          idatChunks.push(data);
        } else if (type === "IEND") {
          break;
        }
      }
      expect(bitDepth).toBe(8);
      expect(colorType).toBe(6);

      const inflated = inflateSync(Buffer.concat(idatChunks));
      const stride = width * 4;
      expect(inflated.length).toBe(height * (1 + stride));
      const pixels = new Uint8Array(height * stride);
      const paeth = (a: number, b: number, c: number): number => {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        if (pa <= pb && pa <= pc) return a;
        if (pb <= pc) return b;
        return c;
      };
      for (let y = 0; y < height; y += 1) {
        const filterType = inflated[y * (1 + stride)] ?? 0;
        const rowIn = y * (1 + stride) + 1;
        const rowOut = y * stride;
        for (let i = 0; i < stride; i += 1) {
          const raw = inflated[rowIn + i] ?? 0;
          const left = i >= 4 ? (pixels[rowOut + i - 4] ?? 0) : 0;
          const up = y > 0 ? (pixels[rowOut - stride + i] ?? 0) : 0;
          const upLeft = y > 0 && i >= 4 ? (pixels[rowOut - stride + i - 4] ?? 0) : 0;
          let value = raw;
          if (filterType === 1) value = (raw + left) & 0xff;
          else if (filterType === 2) value = (raw + up) & 0xff;
          else if (filterType === 3) value = (raw + ((left + up) >> 1)) & 0xff;
          else if (filterType === 4) value = (raw + paeth(left, up, upLeft)) & 0xff;
          else expect(filterType).toBe(0);
          pixels[rowOut + i] = value;
        }
      }
      return { width, height, pixels };
    };

    for (const [buf, expectedSize] of [
      [png1x, 18],
      [png2x, 36],
    ] as const) {
      const { width, height, pixels } = parseRgbaPng(buf);
      expect(width).toBe(expectedSize);
      expect(height).toBe(expectedSize);

      let opaqueCount = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i] ?? 0;
        const g = pixels[i + 1] ?? 0;
        const b = pixels[i + 2] ?? 0;
        const a = pixels[i + 3] ?? 0;
        if (a > 0) {
          expect(r).toBe(0);
          expect(g).toBe(0);
          expect(b).toBe(0);
        }
        if (a === 255) {
          opaqueCount += 1;
        }
      }
      expect(opaqueCount).toBeGreaterThan(0);

      // All four corners must remain transparent.
      const cornerOffsets = [
        0,
        (width - 1) * 4,
        (height - 1) * width * 4,
        ((height - 1) * width + (width - 1)) * 4,
      ];
      for (const offset of cornerOffsets) {
        expect(pixels[offset + 3]).toBe(0);
      }
    }
  });

  it("opens Electron native openDirectory dialog via pickDirectories", async () => {
    const calls: { windowArg?: unknown; options: Record<string, unknown> }[] = [];
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "anyprojects-desktop-picker-"));
    try {
      const host = createElectronHost({
        app: {
          whenReady: async () => undefined,
          on: () => undefined,
          quit: () => undefined,
          requestSingleInstanceLock: () => true,
          getAppPath: () => tmpRoot,
          isPackaged: false,
        },
        ipcMain: {
          handle: () => undefined,
          removeHandler: () => undefined,
        },
        BrowserWindow: class {
          show() {}
          hide() {}
          focus() {}
          isDestroyed() {
            return false;
          }
          async loadURL() {}
          on() {}
          webContents = { send: () => undefined, on: () => undefined };
        },
        Tray: class {
          setTitle() {}
          setToolTip() {}
          setContextMenu() {}
          destroy() {}
        },
        Menu: { buildFromTemplate: (items: unknown[]) => items },
        nativeImage: { createEmpty: () => ({}) },
        Notification: class {
          static isSupported() {
            return true;
          }
          on() {}
          show() {}
        },
        dialog: {
          showMessageBox: async () => ({ response: 0 }),
          showOpenDialog: async (first, second) => {
            if (second) {
              calls.push({ windowArg: first, options: second });
            } else {
              calls.push({ options: first as Record<string, unknown> });
            }
            return { canceled: false, filePaths: [tmpRoot] };
          },
        },
      });
      const win = host.createWindow({ preloadPath: "/app/preload.cjs", title: "AnyProjects" });
      const picked = await host.pickDirectories?.({
        defaultPath: tmpRoot,
        multiple: true,
        title: "Select Git repositories",
        parentWindow: win,
      });
      expect(picked).toEqual({ cancelled: false, paths: [tmpRoot] });
      expect(calls).toEqual([
        {
          windowArg: win,
          options: {
            properties: ["openDirectory", "multiSelections"],
            title: "Select Git repositories",
            defaultPath: tmpRoot,
          },
        },
      ]);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it.each([
    { startHidden: false, noTray: false, visible: true },
    { startHidden: true, noTray: false, visible: false },
    { startHidden: true, noTray: true, visible: true },
  ])(
    "リモート起動で必ず読み込み、トレイがある非表示起動だけ隠す %o",
    async ({ startHidden, noTray, visible }) => {
      const dataDir = mkdtempSync(path.join(tmpdir(), "ap-remote-boot-"));
      const hostStore = new DesktopHostStore({ dataDir });
      hostStore.upsertHost({
        id: "studio",
        name: "Studio",
        transport: { kind: "ws", wsUrl: "ws://127.0.0.1:51200/ws" },
      });
      expect(hostStore.selectHost("studio").ok).toBe(true);
      const h = createHarness({
        hostStore,
        startHidden,
        noTray,
        onEnsureRunning: async () => {
          throw new Error("offline");
        },
      });
      try {
        await h.shell.start();
        const win = h.windows[0];
        expect(win?.loadedUrls[0]).toContain("desktopRemote=1");
        expect(win?.visible).toBe(visible);
        expect(win?.focused).toBe(Number(visible));
        await h.shell.handleTrayAction("open_window");
        expect(win?.visible).toBe(true);
        expect(win?.loadedUrls).toHaveLength(1);
      } finally {
        await h.shell.dispose();
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
  );

  it("リモート表示起動でもローカル daemon を確保し IPC とトレイを維持する", async () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "anyprojects-desktop-remote-"));
    try {
      const hostStore = new DesktopHostStore({
        dataDir: tmpRoot,
        generateId: () => "host_tanaka",
      });
      const added = hostStore.upsertHost({
        name: "Tanaka Mac mini",
        transport: { kind: "ws", wsUrl: "wss://tanakamac-mini.tail26c338.ts.net/ws" },
        token: "apd_remote_token_123",
      });
      expect(added.ok).toBe(true);
      expect(hostStore.selectHost("host_tanaka").ok).toBe(true);

      const h = createHarness({ hostStore });
      const { shell } = h;

      await shell.start();
      expect(h.daemonCalls).toEqual(["ensureRunning"]);
      expect(h.windows).toHaveLength(1);
      expect(h.windows[0]?.loadedUrls[0]).toBe(
        buildRemoteBootRendererUrl("file:///app/web/index.html?port=43120&localToken=apl_local"),
      );
      expect(h.windows[0]?.loadedUrls[0]).not.toContain("apd_remote_token_123");
      expect(h.windows[0]?.loadedUrls[0]).not.toContain("apl_local");

      const getHosts = h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.getHosts);
      const snapshot = (await getHosts?.({})) as {
        activeHostId: string;
        endpoint: { wsUrl: string | null; pairingToken: string | null; isLocal: boolean };
      };
      expect(snapshot.activeHostId).toBe("host_tanaka");
      expect(snapshot.endpoint).toMatchObject({
        isLocal: false,
        wsUrl: "wss://tanakamac-mini.tail26c338.ts.net/ws",
        pairingToken: "apd_remote_token_123",
      });

      // Open hosts manager from tray sends IPC event to renderer
      await shell.handleTrayAction("open_hosts");
      expect(
        h.windows[0]?.sent.some((msg) => msg.channel === DESKTOP_IPC_CHANNELS.openHostsManager),
      ).toBe(true);

      // Switch back to local via tray broadcasts hostsChanged
      await shell.handleTrayAction("select_host:local");
      expect(h.daemonCalls).toContain("ensureRunning");
      expect(shell.getHostsSnapshot().activeHostId).toBe("local");
      expect(
        h.windows[0]?.sent.some((msg) => msg.channel === DESKTOP_IPC_CHANNELS.hostsChanged),
      ).toBe(true);

      await shell.dispose();
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("ローカル起動待ちでもリモートを表示し切替後も control を維持する", async () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "anyprojects-desktop-race-"));
    try {
      const hostStore = new DesktopHostStore({
        dataDir: tmpRoot,
        generateId: () => "host_remote",
      });
      expect(
        hostStore.upsertHost({
          name: "Remote Mini",
          transport: { kind: "ws", wsUrl: "wss://mini.tail26c338.ts.net/ws" },
          token: "apd_race_token",
        }).ok,
      ).toBe(true);
      expect(hostStore.selectHost("host_remote").ok).toBe(true);

      let resolveEnsure: (() => void) | undefined;
      const ensureStarted = new Promise<void>((resolve) => {
        resolveEnsure = resolve;
      });
      let finishEnsure: (() => void) | undefined;
      const ensureGate = new Promise<void>((resolve) => {
        finishEnsure = resolve;
      });

      const h = createHarness({
        hostStore,
        onEnsureRunning: async () => {
          resolveEnsure?.();
          await ensureGate;
        },
      });
      const { shell } = h;

      await shell.start();
      expect(shell.getHostsSnapshot().activeHostId).toBe("host_remote");

      expect(h.windows).toHaveLength(1);
      const localSwitch = shell.selectHost("local");
      await ensureStarted;
      const remoteSwitch = shell.selectHost("host_remote");
      finishEnsure?.();
      await Promise.all([localSwitch, remoteSwitch]);

      expect(shell.getHostsSnapshot().activeHostId).toBe("host_remote");
      await expect.poll(() => h.controlCalls).toContain("notifications.subscribe");

      await shell.dispose();
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

it("言語変更を検証し、次回起動時の最初のトレイに反映する", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ap-locale-"));
  const localeFile = path.join(dir, "desktop-locale");
  const first = createHarness({ localeFile });
  try {
    await first.shell.start();
    const set = first.ipcHandlers.get(DESKTOP_IPC_CHANNELS.setLocalePreference);
    expect(await set?.({}, "ja")).toEqual({ ok: true });
    expect(first.trayRenders.at(-1)?.tooltip).toContain("承認待ち");
    expect(await set?.({}, "invalid")).toMatchObject({ ok: false });
    await first.shell.dispose();
    const next = createHarness({ localeFile });
    try {
      await next.shell.start();
      expect(await next.ipcHandlers.get(DESKTOP_IPC_CHANNELS.getStatus)?.({})).toMatchObject({
        localePreference: "ja",
      });
      expect(next.trayRenders[0]?.tooltip).toContain("デーモンに接続中");
    } finally {
      await next.shell.dispose();
    }
  } finally {
    await first.shell.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("hidden window idle unload", () => {
  it("destroys a hidden window after the idle grace period and recreates it on reopen", async () => {
    const h = createHarness({ hiddenWindowUnloadMs: 40 });
    await h.shell.start();
    expect(h.windows).toHaveLength(1);
    const first = h.windows[0];
    expect(first?.visible).toBe(true);

    expect(first?.triggerClose()).toBe(true);
    expect(first?.visible).toBe(false);
    expect(first?.destroyed).toBe(false);

    await expect.poll(() => first?.destroyed).toBe(true);

    h.shell.openWindow();
    expect(h.windows).toHaveLength(2);
    expect(h.windows[1]?.visible).toBe(true);
    expect(h.windows[1]?.destroyed).toBe(false);
    await h.shell.dispose();
  });

  it("cancels scheduled unload when reopened before the grace period expires", async () => {
    const h = createHarness({ hiddenWindowUnloadMs: 80 });
    await h.shell.start();
    const first = h.windows[0];

    expect(first?.triggerClose()).toBe(true);
    expect(first?.visible).toBe(false);

    h.shell.openWindow();
    expect(first?.visible).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(first?.destroyed).toBe(false);
    expect(h.windows).toHaveLength(1);
    await h.shell.dispose();
  });

  it("delivers notification navigation after did-finish-load when recreating an unloaded window", async () => {
    const h = createHarness({ hiddenWindowUnloadMs: 30, deferWindowLoad: true });
    await h.shell.start();
    await expect.poll(() => h.controlCalls.includes("notifications.subscribe")).toBe(true);

    const first = h.windows[0];
    first?.finishLoad();
    expect(first?.triggerClose()).toBe(true);
    await expect.poll(() => first?.destroyed).toBe(true);

    h.pushNotification(
      makeEvent({
        id: "n-after-unload",
        kind: "untrusted_approval",
        projectId: "proj-7",
        threadId: "thread-9",
        title: "Approval needed",
      }),
    );
    h.shownNotifications[0]?.onClick();

    expect(h.windows).toHaveLength(2);
    const recreated = h.windows[1];
    expect(recreated?.sent).toEqual([]);

    recreated?.finishLoad();
    expect(recreated?.sent.at(-1)).toEqual({
      channel: DESKTOP_IPC_CHANNELS.navigate,
      payload: {
        projectId: "proj-7",
        threadId: "thread-9",
        hostId: "local",
        notificationId: "n-after-unload",
      },
    });
    await h.shell.dispose();
  });

  it("skips unloading while renderer reports unsaved drafts and resumes once drafts clear", async () => {
    const h = createHarness({ hiddenWindowUnloadMs: 40 });
    await h.shell.start();
    const first = h.windows[0];
    const setDraft = h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.setUnsavedDraftState);
    expect(await setDraft?.({}, true)).toEqual({ ok: true });
    expect(await setDraft?.({}, "invalid")).toMatchObject({ ok: false });

    expect(first?.triggerClose()).toBe(true);
    expect(first?.visible).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(first?.destroyed).toBe(false);

    expect(await setDraft?.({}, false)).toEqual({ ok: true });
    await expect.poll(() => first?.destroyed).toBe(true);
    await h.shell.dispose();
  });

  it("clamps oversized hiddenWindowUnloadMs instead of overflowing setTimeout to 1ms", async () => {
    const h = createHarness({ hiddenWindowUnloadMs: 9_999_999_999 });
    await h.shell.start();
    const first = h.windows[0];

    expect(first?.triggerClose()).toBe(true);
    expect(first?.visible).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(first?.destroyed).toBe(false);
    await h.shell.dispose();
  });

  it("defaults hidden-window unload grace period to 3 minutes", () => {
    expect(DEFAULT_HIDDEN_WINDOW_UNLOAD_MS).toBe(3 * 60_000);
  });
});

describe("desktop shell efficiency & startup parallelism", () => {
  it("suppresses redundant status IPC broadcasts across unchanged 15s update checks", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ap-shell-diff-"));
    const dir = path.join(root, "Contents/Resources/app");
    const boot = { version: "1.0.0", buildId: "same" };
    for (const name of ["server/cli.js", "desktop/main.js"]) {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), "code");
    }
    writeFileSync(path.join(dir, "package.json"), JSON.stringify(boot));
    const auto = new AutoUpdater({
      root,
      platform: "darwin",
      dataDir: root,
      repo: "test/repo",
      arch: "arm64",
      boot,
    });
    const h = createHarness({
      auto,
      initialStatus: makeStatus({ buildId: "same", wsPort: 43125 }),
    });
    try {
      await h.shell.start();
      const win = h.windows[0];
      expect(win).toBeDefined();
      const statusCountBefore = win?.sent.filter(
        (msg) => msg.channel === DESKTOP_IPC_CHANNELS.status,
      ).length;

      // Repeated unchanged local checks and identical status pushes must not emit redundant IPC frames.
      expect(await h.shell.checkUpdates(false)).toEqual({ ok: true });
      expect(await h.shell.checkUpdates(false)).toEqual({ ok: true });
      h.shell.setAvailableUpdate(null);
      h.pushStatus(makeStatus({ buildId: "same", wsPort: 43125 }));

      const statusCountAfter = win?.sent.filter(
        (msg) => msg.channel === DESKTOP_IPC_CHANNELS.status,
      ).length;
      expect(statusCountAfter).toBe(statusCountBefore);

      // A real change (activeTurnCount 0 -> 1) does emit a status IPC broadcast.
      h.pushStatus(makeStatus({ buildId: "same", wsPort: 43125, activeTurnCount: 1 }));
      const statusCountChanged = win?.sent.filter(
        (msg) => msg.channel === DESKTOP_IPC_CHANNELS.status,
      ).length;
      expect(statusCountChanged).toBe((statusCountBefore ?? 0) + 1);
    } finally {
      await h.shell.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("overlaps app.whenReady(), trayAvailable(), and ensureDaemon() during startup", async () => {
    const events: string[] = [];
    let resolveReady: (() => void) | undefined;
    let resolveTray: ((value: boolean) => void) | undefined;
    let resolveDaemon: (() => void) | undefined;

    const base = createHarness();
    const host: ElectronHost = {
      ...base.host,
      app: {
        ...base.host.app,
        whenReady: () => {
          events.push("whenReady:start");
          return new Promise<void>((resolve) => {
            resolveReady = () => {
              events.push("whenReady:done");
              resolve();
            };
          });
        },
      },
      trayAvailable: () => {
        events.push("trayAvailable:start");
        return new Promise<boolean>((resolve) => {
          resolveTray = (value) => {
            events.push("trayAvailable:done");
            resolve(value);
          };
        });
      },
    };
    const daemon: DesktopDaemonService = {
      ensureRunning: () => {
        events.push("ensureRunning:start");
        return new Promise<void>((resolve) => {
          resolveDaemon = () => {
            events.push("ensureRunning:done");
            resolve();
          };
        });
      },
      kickstart: async () => undefined,
      bootout: async () => undefined,
    };
    const control: DaemonControl = {
      getStatus: async () => makeStatus({ wsPort: 43125 }),
      beginDrain: async () => makeStatus({ phase: "draining", wsPort: 43125 }),
      cancelDrain: async () => makeStatus({ wsPort: 43125 }),
      forceInterruptAndDrain: async () => makeStatus({ phase: "draining", wsPort: 43125 }),
      shutdown: async () => ({ accepted: true }),
      pollNotifications: async () => ({ events: [], cursor: null }),
      subscribeNotifications: async () => {
        let closeResolve: ((error: ControlClientError | null) => void) | null = null;
        return {
          closed: new Promise<ControlClientError | null>((resolve) => {
            closeResolve = resolve;
          }),
          close: async () => {
            closeResolve?.(null);
          },
        };
      },
    };
    const shell = new AnyProjectsDesktopShell({
      host,
      control,
      daemon,
      buildLaunchConfig: async () => launchConfig,
      updater: new DrainSafeUpdateCoordinator({
        control,
        service: { waitForExit: async () => true, restart: async () => undefined },
        applyUpdate: async () => undefined,
        useStatusSubscription: false,
      }),
      preloadPath: "/app/preload.cjs",
      resolveRendererUrl: (status) =>
        buildRendererUrl("file:///app/web/index.html", status?.wsPort ?? 43120),
    });

    const startPromise = shell.start();
    // All three startup operations must kick off before any of them resolves.
    await expect.poll(() => events.includes("ensureRunning:start")).toBe(true);
    expect(events).toContain("whenReady:start");
    expect(events).toContain("trayAvailable:start");
    expect(events).not.toContain("whenReady:done");

    resolveReady?.();
    resolveTray?.(true);
    resolveDaemon?.();
    await expect(startPromise).resolves.toBe(true);
    expect(base.windows).toHaveLength(1);
    await shell.dispose();
  });
});

it("接続世代・項目を検証し Dock は合算、Tray は同じ合計でも内訳更新、切断後に非表示ウィンドウを回収する", async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "ap-host-counts-"));
  const hostStore = new DesktopHostStore({ dataDir });
  hostStore.upsertHost({
    id: "studio",
    name: "Studio",
    transport: { kind: "ws", wsUrl: "ws://127.0.0.1:51200/ws" },
  });
  const h = createHarness({
    hostStore,
    initialStatus: makeStatus({ pendingPermissionCount: 2, pendingElicitationCount: 1 }),
  });
  vi.useFakeTimers();
  try {
    await h.shell.start();
    const win = h.windows[0];
    win?.triggerClose();
    await h.shell.connectHost("studio");
    const connectionGen = h.shell.getHostEndpoint("studio")?.connectionGen;
    const counts = { hostId: "studio", connectionGen, pendingApprovals: 2, pendingQuestions: 1 };
    const report = h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.reportHostAttention);
    const notify = h.ipcHandlers.get(DESKTOP_IPC_CHANNELS.notifyHostEvent);
    const event = {
      hostId: "studio",
      connectionGen,
      eventId: "same",
      kind: "question",
      projectId: "p",
      threadId: "t",
      projectName: "project",
      threadTitle: "thread",
    };
    for (const invalid of [
      { hostId: "local" },
      { hostId: "unknown" },
      { connectionGen: -1 },
      { pendingQuestions: -1 },
      { pendingApprovals: 1.5 },
      { pendingApprovals: Number.MAX_VALUE },
      { input: "text" },
    ])
      expect(report?.({}, { ...counts, ...invalid })).toEqual({ ok: false });
    for (const invalid of [
      { kind: "blocked" },
      { threadTitle: "X".repeat(257) },
      { projectId: 42 },
      { threadId: "" },
      { hostId: "local" },
      { untrusted: 1 },
      { connectionGen: 0 },
      { body: "text" },
      { command: "cmd" },
    ])
      expect(notify?.({}, { ...event, ...invalid })).toEqual({ ok: false });
    expect(notify?.({}, event)).toEqual({ ok: true });
    expect(report?.({}, counts)).toEqual({ ok: true });
    expect(h.dockBadges.at(-1)).toBe("6");
    win?.events.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    win?.events.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    expect(h.dockBadges.at(-1)).toBe("6");
    win?.events.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(h.dockBadges.at(-1)).toBe("3");
    expect(report?.({}, counts)).toEqual({ ok: true });
    win?.events.emit("destroyed");
    expect(h.dockBadges.at(-1)).toBe("3");
    expect(report?.({}, counts)).toEqual({ ok: true });
    expect(JSON.stringify(h.trayRenders.at(-1)?.menu)).toContain("2 approvals · 1 question");
    report?.({}, { ...counts, pendingApprovals: 1, pendingQuestions: 2 });
    expect(JSON.stringify(h.trayRenders.at(-1)?.menu)).toContain("1 approval · 2 questions");
    await vi.advanceTimersByTimeAsync(181000);
    expect(win?.destroyed).toBe(false);
    await h.shell.reconnectHost("studio");
    expect(h.dockBadges.at(-1)).toBe("3");
    expect(report?.({}, counts)).toEqual({ ok: false });
    expect(notify?.({}, event)).toEqual({ ok: false });
    await h.shell.disconnectHost("studio");
    await vi.advanceTimersByTimeAsync(181000);
    expect(win?.destroyed).toBe(true);
    await h.shell.handleTrayAction(formatSelectHostTrayAction("studio"));
    expect(h.windows).toHaveLength(2);
    expect(h.windows[1]?.visible).toBe(false);
    expect(h.shell.getHostsSnapshot().activeHostId).toBe("studio");
  } finally {
    vi.useRealTimers();
    await h.shell.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
