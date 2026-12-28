import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";
import {
  type DaemonStatusSnapshot,
  type DesktopHostAttention,
  type DesktopHostEndpoint,
  type DesktopHostEvent,
  type DesktopHostMutationResult,
  type DesktopHostsSnapshot,
  type DesktopNotificationEvent,
  isUiLocalePreference,
  LOCAL_DESKTOP_HOST_ID,
  LOCAL_DESKTOP_HOST_NAME,
  LOCAL_WS_TOKEN_PREFIX,
  LOCAL_WS_TOKEN_QUERY_PARAM,
  resolveUiLocale,
  type UiLocale,
  type UiLocalePreference,
  type UpsertDesktopHostInput,
} from "@anyprojects/contracts";
import type { AutoUpdater } from "./auto-updater.js";
import { DEFAULT_DAEMON_WS_PORT } from "./constants.js";
import { ControlClient, type ControlClientError, type DaemonControl } from "./control-client.js";
import { HostConnectionManager } from "./host-connections.js";
import {
  buildLocalDesktopHostSummary,
  createSafeStorageVault,
  DesktopHostStore,
  type SafeStorageLike,
} from "./host-store.js";
import {
  defaultAppDataDir,
  defaultLaunchAgentPaths,
  type LaunchAgentConfig,
  LaunchdAgentManager,
} from "./launchd.js";
import { LinuxDaemonManager } from "./linux-daemon.js";
import { linuxControlPath } from "./linux-endpoints.js";
import { LocalPortAllocator } from "./local-port-allocator.js";
import { type EnvLike, resolveLoginShellPath } from "./login-shell.js";
import {
  type NotificationHost,
  type NotificationNavigationTarget,
  NotificationRouter,
} from "./notifications.js";
import {
  DESKTOP_IPC_CHANNELS,
  type DesktopActionResult,
  type DesktopDirectoryPickerOptions,
  type DesktopDirectoryPickerResult,
  type DesktopNavigateRequest,
  type DesktopStatusPayload,
} from "./preload.js";
import type { SshTunnelManager, SshTunnelStatusUpdate } from "./ssh-tunnel.js";
import {
  buildTrayHostSwitcher,
  parseSelectHostTrayAction,
  type TrayActionId,
  TrayController,
  type TrayHost,
  type TrayUpdateState,
} from "./tray.js";
import type { UpdateLogger } from "./update-logger.js";
import {
  createLaunchdServiceController,
  type DaemonServiceController,
  DrainSafeUpdateCoordinator,
  type UpdateProgress,
  type UpdateResult,
} from "./updater.js";
import { WindowsDaemonManager } from "./windows-daemon.js";
import { windowsControlPath } from "./windows-endpoints.js";

/**
 * Electron main-process wiring. Every Electron API is reached through the structural
 * `ElectronHost` interface so this module typechecks and unit-tests without the `electron`
 * package; `electron-main.ts` adapts the real module at runtime.
 */

export const DEFAULT_RECONNECT_DELAY_MS = 2_000;
export const LOCAL_WS_TOKEN_FILE_NAME = "local-ws.token";
export const DESKTOP_REMOTE_BOOT_QUERY_PARAM = "desktopRemote";

/** Reads `<dataDir>/local-ws.token` when present and validly prefixed with `apl_`. */
export function readLocalWsToken(dataDir: string): string | null {
  try {
    const raw = readFileSync(path.join(dataDir, LOCAL_WS_TOKEN_FILE_NAME), "utf8").trim();
    if (
      raw.startsWith(LOCAL_WS_TOKEN_PREFIX) &&
      raw.length > LOCAL_WS_TOKEN_PREFIX.length &&
      !/\s/.test(raw)
    ) {
      return raw;
    }
    return null;
  } catch {
    return null;
  }
}

export interface PreventableEvent {
  preventDefault(): void;
}

function printable(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= max &&
    value.trim().length > 0 &&
    !Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  );
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function hostPayload(raw: unknown): DesktopHostAttention | DesktopHostEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  const {
    hostId,
    connectionGen,
    pendingApprovals,
    pendingQuestions,
    eventId,
    kind,
    projectId,
    threadId,
    projectName,
    threadTitle,
    untrusted,
  } = data;
  if (!printable(hostId, 128) || hostId === LOCAL_DESKTOP_HOST_ID || !validCount(connectionGen))
    return null;
  const only = (...keys: string[]) =>
    Object.keys(data).every(
      (key) => key === "hostId" || key === "connectionGen" || keys.includes(key),
    );
  if (
    only("pendingApprovals", "pendingQuestions") &&
    validCount(pendingApprovals) &&
    validCount(pendingQuestions) &&
    validCount(pendingApprovals + pendingQuestions)
  )
    return { hostId, connectionGen, pendingApprovals, pendingQuestions };
  if (
    only("eventId", "kind", "projectId", "threadId", "projectName", "threadTitle", "untrusted") &&
    (kind === "approval" || kind === "question" || kind === "completed" || kind === "failed") &&
    printable(eventId, 512) &&
    printable(projectId, 128) &&
    printable(threadId, 128) &&
    printable(projectName, 256) &&
    printable(threadTitle, 256) &&
    (untrusted === undefined || typeof untrusted === "boolean")
  )
    return {
      hostId,
      connectionGen,
      eventId,
      kind,
      projectId,
      threadId,
      projectName,
      threadTitle,
      ...(untrusted === undefined ? {} : { untrusted }),
    };
  return null;
}

export const DEFAULT_HIDDEN_WINDOW_UNLOAD_MS = 3 * 60_000;
const MAX_HIDDEN_WINDOW_UNLOAD_MS = 2_147_483_647;

interface NavigationFrame {
  readonly url: string;
  readonly parent: NavigationFrame | null;
}

export interface FrameNavigation {
  readonly isMainFrame: boolean;
  readonly url: string;
  readonly frame: NavigationFrame | null;
}

export interface WebContentsLike {
  send(channel: string, payload: unknown): void;
  isLoading?(): boolean;
  once?(event: "did-finish-load" | "did-fail-load", listener: () => void): void;
  on?(
    event: "will-frame-navigate",
    listener: (details: PreventableEvent & FrameNavigation) => void,
  ): void;
  on?(
    event: "will-navigate" | "will-redirect",
    listener: (event: PreventableEvent, url: string) => void,
  ): void;
  on?(
    event: "did-start-navigation",
    listener: (details: { isMainFrame: boolean; isSameDocument: boolean }) => void,
  ): void;
  on?(event: "destroyed", listener: () => void): void;
  setWindowOpenHandler?(
    handler: (details: { readonly url: string }) => { readonly action: "deny" | "allow" },
  ): void;
}

export interface BrowserWindowLike {
  show(): void;
  hide(): void;
  focus(): void;
  isVisible?(): boolean;
  isDestroyed(): boolean;
  destroy?(): void;
  loadURL(url: string): Promise<void>;
  on(event: "close", listener: (event: PreventableEvent) => void): void;
  readonly webContents: WebContentsLike;
}

export interface ElectronAppLike {
  getLocale?(): string;
  whenReady(): Promise<unknown>;
  on(
    event: "before-quit" | "activate" | "window-all-closed" | "second-instance",
    listener: (event: PreventableEvent) => void,
  ): void;
  relaunch?(options?: { args?: readonly string[]; execPath?: string }): void;
  quit(): void;
  requestSingleInstanceLock(): boolean;
  readonly dock?: { setBadge(text: string): void };
}

export interface IpcMainLike {
  handle(channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void;
  removeHandler(channel: string): void;
}

export interface ConfirmRequest {
  readonly message: string;
  readonly detail: string;
  readonly cancelLabel?: string;
  readonly confirmLabel: string;
}

export interface DirectoryPickRequest extends DesktopDirectoryPickerOptions {
  readonly parentWindow?: BrowserWindowLike | null;
}

export interface ElectronHost {
  readonly app: ElectronAppLike;
  readonly ipcMain: IpcMainLike;
  readonly notifications: NotificationHost;
  createWindow(options: {
    readonly preloadPath: string;
    readonly title: string;
    readonly allowedUrl?: string;
  }): BrowserWindowLike;
  trayAvailable?(): Promise<boolean>;
  createTray(): TrayHost;
  /** Native confirmation dialog; when absent, destructive actions proceed without prompting. */
  confirm?(request: ConfirmRequest): Promise<boolean>;
  /** Native folder picker dialog; when absent, returns cancelled. */
  pickDirectories?(request: DirectoryPickRequest): Promise<DesktopDirectoryPickerResult>;
}

export interface DesktopLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

const silentLogger: DesktopLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export interface DesktopDaemonService {
  ensureRunning(config: LaunchAgentConfig): Promise<unknown>;
  kickstart(options?: { readonly kill?: boolean }): Promise<void>;
  bootout(): Promise<void>;
}

export interface AnyProjectsDesktopShellOptions {
  readonly localeFile?: string;
  readonly host: ElectronHost;
  readonly control: DaemonControl & { close?(): Promise<void> };
  readonly daemon: DesktopDaemonService;
  readonly buildLaunchConfig: () => Promise<LaunchAgentConfig>;
  readonly updateLogger?: UpdateLogger;
  readonly auto?: AutoUpdater;
  readonly disablePolling?: boolean;
  readonly updater: DrainSafeUpdateCoordinator;
  readonly preloadPath: string;
  readonly resolveRendererUrl: (status: DaemonStatusSnapshot | null) => string;
  readonly getLocalWsToken?: () => string | null;
  readonly hostStore?: DesktopHostStore;
  readonly createSshTunnelManager?: (
    onStateChange: (update: SshTunnelStatusUpdate) => void,
    allocator: LocalPortAllocator,
  ) => SshTunnelManager;
  readonly defaultWsPort?: number;
  readonly startHidden?: boolean;
  /** Destroy hidden BrowserWindow after this idle duration (ms) to reclaim Chromium RAM. `null` or `<= 0` disables unloading. */
  readonly hiddenWindowUnloadMs?: number | null;
  readonly reconnectDelayMs?: number;
  readonly logger?: DesktopLogger;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Appends `?port=<wsPort>` (and `&localToken=<token>` when available) for the local daemon. */
export function buildRendererUrl(
  baseUrl: string,
  wsPort: number,
  localWsToken?: string | null,
): string {
  const url = new URL(baseUrl);
  url.searchParams.delete(DESKTOP_REMOTE_BOOT_QUERY_PARAM);
  url.searchParams.set("port", String(wsPort));
  if (typeof localWsToken === "string" && localWsToken.length > 0) {
    url.searchParams.set(LOCAL_WS_TOKEN_QUERY_PARAM, localWsToken);
  } else {
    url.searchParams.delete(LOCAL_WS_TOKEN_QUERY_PARAM);
  }
  return url.toString();
}

/** Strips local port/token query params and marks initial boot for IPC-driven remote host handoff. */
export function buildRemoteBootRendererUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.searchParams.delete("port");
  url.searchParams.delete(LOCAL_WS_TOKEN_QUERY_PARAM);
  url.searchParams.delete("token");
  url.searchParams.set(DESKTOP_REMOTE_BOOT_QUERY_PARAM, "1");
  return url.toString();
}

function isSameDaemonStatus(
  a: DaemonStatusSnapshot | null,
  b: DaemonStatusSnapshot | null,
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return (
    a.phase === b.phase &&
    a.pid === b.pid &&
    a.buildId === b.buildId &&
    a.version === b.version &&
    a.protocolVersion === b.protocolVersion &&
    a.startedAt === b.startedAt &&
    a.wsPort === b.wsPort &&
    a.safeMode === b.safeMode &&
    a.activeTurnCount === b.activeTurnCount &&
    a.pendingPermissionCount === b.pendingPermissionCount &&
    (a.pendingElicitationCount ?? 0) === (b.pendingElicitationCount ?? 0) &&
    a.activeWorkerCount === b.activeWorkerCount &&
    a.drainReason === b.drainReason &&
    a.drainStartedAt === b.drainStartedAt &&
    a.pendingUpdateVersion === b.pendingUpdateVersion
  );
}

function isSameDesktopUpdateStatus(a: TrayUpdateState, b: TrayUpdateState): boolean {
  if (a === b) {
    return true;
  }
  if (
    a.kind !== b.kind ||
    a.source !== b.source ||
    a.buildId !== b.buildId ||
    a.deferredReason !== b.deferredReason ||
    a.bootBuildId !== b.bootBuildId ||
    a.bootVersion !== b.bootVersion ||
    a.checking !== b.checking ||
    a.lastCheckedAt !== b.lastCheckedAt ||
    a.error !== b.error ||
    a.autoApplyLocalBuilds !== b.autoApplyLocalBuilds ||
    a.manualUpdate !== b.manualUpdate
  ) {
    return false;
  }
  if (a.kind === "none") {
    return true;
  }
  if (a.kind === "available" && b.kind === "available") {
    return a.version === b.version;
  }
  if (a.kind === "in_progress" && b.kind === "in_progress") {
    return a.version === b.version && a.stage === b.stage;
  }
  return false;
}

function isSameDesktopStatusPayload(a: DesktopStatusPayload, b: DesktopStatusPayload): boolean {
  return (
    a.online === b.online &&
    a.localePreference === b.localePreference &&
    isSameDaemonStatus(a.daemon, b.daemon) &&
    isSameDesktopUpdateStatus(a.update, b.update)
  );
}

export class AnyProjectsDesktopShell {
  private window: BrowserWindowLike | null = null;
  private localePreference: UiLocalePreference = "system";
  private locale: UiLocale = "en";
  private resolveLanguage(value: UiLocalePreference) {
    return resolveUiLocale(
      value,
      process.env["VITEST"]
        ? "en-US"
        : (this.options.host.app.getLocale?.() ?? Intl.DateTimeFormat().resolvedOptions().locale),
    );
  }
  private tray: TrayController | null = null;
  private status: DaemonStatusSnapshot | null = null;
  private online = false;
  private update: TrayUpdateState = { kind: "none" };
  private availableVersion: string | null = null;
  private quitting = false;
  private updateTimer?: NodeJS.Timeout;
  private hiddenWindowUnloadTimer: NodeJS.Timeout | undefined;
  private readonly hiddenWindowUnloadMs: number | null;
  private hasUnsavedRendererDrafts: boolean | undefined;
  private readonly pendingWindowMessages = new Map<string, unknown>();
  private waitingForWindowLoad: BrowserWindowLike | null = null;
  private stopped = false;
  private connectedOnce = false;
  private readonly router: NotificationRouter;
  private readonly logger: DesktopLogger;
  private readonly hostStore: DesktopHostStore | null;
  private readonly connections: HostConnectionManager | null;
  private disposal: Promise<void> | null = null;
  private quitPending: Promise<void> | null = null;
  private canQuit = false;
  private localToken: string | null = null;
  private localGen = 0;
  private readonly defaultWsPort: number;
  private loadedRendererUrl: string | null = null;
  private lastBroadcastWindow: BrowserWindowLike | null = null;
  private lastBroadcastStatus: DesktopStatusPayload | null = null;
  private readonly remoteAttention = new Map<string, DesktopHostAttention>();
  private lastDockBadge: string | null = null;
  private wakeReconnect: (() => void) | null = null;
  private connectLoop: Promise<void> | null = null;
  private localLoopGen = 0;
  private closeSubscription: (() => Promise<void>) | null = null;
  private resolveInitialStatusWait: (() => void) | null = null;
  private hostSnapshotSeq = 0;
  private hostTransitionQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: AnyProjectsDesktopShellOptions) {
    this.logger = options.logger ?? silentLogger;
    this.defaultWsPort = options.defaultWsPort ?? DEFAULT_DAEMON_WS_PORT;
    this.hostStore = options.hostStore ?? null;
    this.connections = this.hostStore
      ? new HostConnectionManager({
          store: this.hostStore,
          allocator: new LocalPortAllocator(() => this.status?.wsPort ?? this.defaultWsPort),
          changed: () => this.hostsChanged(),
          ...(options.createSshTunnelManager
            ? { createTunnel: options.createSshTunnelManager }
            : {}),
        })
      : null;
    this.router = new NotificationRouter({
      locale: () => this.locale,
      host: options.host.notifications,
      localHostLabel: () =>
        this.multipleConnected()
          ? this.locale === "ja"
            ? "この Mac"
            : LOCAL_DESKTOP_HOST_NAME
          : undefined,
      onNavigate: (target) => this.navigateTo(target),
    });
    const rawUnloadMs = options.hiddenWindowUnloadMs;
    this.hiddenWindowUnloadMs =
      rawUnloadMs === undefined
        ? DEFAULT_HIDDEN_WINDOW_UNLOAD_MS
        : rawUnloadMs !== null && Number.isFinite(rawUnloadMs) && rawUnloadMs > 0
          ? Math.min(Math.floor(rawUnloadMs), MAX_HIDDEN_WINDOW_UNLOAD_MS)
          : null;
  }

  get isQuitting(): boolean {
    return this.quitting;
  }

  get daemonStatus(): DaemonStatusSnapshot | null {
    return this.status;
  }

  get statusPayload(): DesktopStatusPayload {
    return {
      daemon: this.status,
      online: this.online,
      update: this.update,
      localePreference: this.localePreference,
    };
  }

  /** Boots the UI shell. Returns `false` when another UI instance already owns the lock. */
  async start(): Promise<boolean> {
    const { app } = this.options.host;
    if (!app.requestSingleInstanceLock()) {
      app.quit();
      return false;
    }
    const readyPromise = app.whenReady();
    // 更新処理中の別インスタンスが保持する退避版を消さないよう、ロック取得後に初期化する。
    try {
      await this.options.auto?.initialize();
    } catch (error) {
      void readyPromise.catch(() => undefined);
      throw error;
    }
    const next = this.options.auto?.windowsExecutable;
    if (next && app.relaunch) {
      void readyPromise.catch(() => undefined);
      app.relaunch({ execPath: next, args: [] });
      app.quit();
      return false;
    }

    const trayAvailablePromise = this.options.host.trayAvailable
      ? this.options.host.trayAvailable()
      : undefined;
    const ensureDaemonPromise = this.runEnsureDaemon();

    const [, hasTray] = await Promise.all([
      readyPromise,
      trayAvailablePromise ?? Promise.resolve(true),
    ]);
    if (this.stopped) {
      return true;
    }

    if (this.options.localeFile) {
      try {
        const saved = readFileSync(this.options.localeFile, "utf8").trim();
        if (isUiLocalePreference(saved)) this.localePreference = saved;
      } catch {
        /* 初回起動時はシステム言語を使う */
      }
    }
    this.locale = this.resolveLanguage(this.localePreference);

    app.on("before-quit", (event) => {
      if (this.canQuit) return;
      event.preventDefault();
      void this.quitUi();
    });
    app.on("activate", () => this.openWindow());
    app.on("second-instance", () => this.openWindow());
    app.on("window-all-closed", () => {
      if (!this.tray && !this.options.host.trayAvailable && !this.quitting) app.quit();
    });
    if (hasTray) {
      try {
        this.tray = new TrayController(
          this.options.host.createTray(),
          (id) => {
            void this.handleTrayAction(id);
          },
          this.locale,
        );
      } catch (error) {
        if (!this.options.host.trayAvailable) throw error;
        this.logger.warn(`Tray unavailable: ${describeError(error)}`);
      }
    }
    this.registerIpc();
    if (this.options.auto) {
      this.setAvailableUpdate(null);
      if (!this.options.disablePolling) {
        const firstReleaseCheck = Date.now() + 30_000;
        this.updateTimer = setInterval(() => {
          const last = this.options.auto?.details.lastCheckedAt;
          const due = last == null ? firstReleaseCheck : last + 4 * 60 * 60 * 1000;
          void this.checkUpdates(Date.now() >= due);
        }, 15_000).unref();
      }
    }
    this.syncTrayHostSwitcher();
    const localBoot = this.isLocalDisplayed();
    if (!localBoot) {
      void this.connections?.selectHost(this.getActiveHostId());
      if (!this.stopped) this.openWindow(!!this.tray && !!this.options.startHidden);
    }
    const startControl = async () => {
      const ensureResult = await ensureDaemonPromise;
      if (this.stopped) return;
      if (!ensureResult.ok) this.tray?.setOffline(`daemon: ${ensureResult.error}`);
      const initialStatusSettled = new Promise<void>((resolve) => {
        this.resolveInitialStatusWait = resolve;
      });
      this.startLocalConnectLoop();
      if (localBoot && (!this.tray || !this.options.startHidden)) {
        await initialStatusSettled;
        if (!this.stopped) this.openWindow();
      } else if (this.options.auto && !this.options.disablePolling) {
        void initialStatusSettled.then(() => this.checkUpdates(false));
      }
    };
    if (localBoot) await startControl();
    else void startControl();
    return true;
  }

  private async runEnsureDaemon(): Promise<
    { readonly ok: true } | { readonly ok: false; readonly error: string }
  > {
    try {
      const started = await this.options.updater.tryStartDaemon(async () => {
        const config = await this.options.buildLaunchConfig();
        await this.options.daemon.ensureRunning(config);
      });
      return started ? { ok: true } : { ok: false, error: "Update in progress" };
    } catch (error) {
      const message = describeError(error);
      this.logger.error(`failed to start daemon: ${message}`);
      return { ok: false, error: message };
    }
  }

  /** 実行中のターンを中断せずにデーモンを起動する。 */
  async ensureDaemon(): Promise<boolean> {
    if (this.options.updater.busy) return false;
    const result = await this.runEnsureDaemon();
    if (this.options.updater.busy) return false;
    if (!result.ok) {
      this.tray?.setOffline(`daemon: ${result.error}`);
      return false;
    }
    return true;
  }

  openWindow(hidden = false): void {
    this.clearHiddenWindowUnloadTimer();
    if (this.options.auto && !this.options.disablePolling) void this.checkUpdates(false);
    const existing = this.window;
    if (existing && !existing.isDestroyed()) {
      existing.show();
      existing.focus();
      return;
    }
    const baseUrl = this.options.resolveRendererUrl(this.status);
    const rendererUrl = !this.isLocalDisplayed() ? buildRemoteBootRendererUrl(baseUrl) : baseUrl;
    const window = this.options.host.createWindow({
      preloadPath: this.options.preloadPath,
      title: "AnyProjects",
      allowedUrl: rendererUrl,
    });
    window.on("close", (event) => {
      // 通知購読を保ち、トレイがない Linux でもランチャーから再表示できるようにする。
      // After an idle grace period in the background, unload the hidden renderer to reclaim RAM.
      if (!this.quitting && (this.tray || this.options.host.trayAvailable)) {
        event.preventDefault();
        window.hide();
        this.scheduleHiddenWindowUnload(window);
      }
    });
    this.window = window;
    const clearAttention = () => {
      if (this.window !== window || this.stopped) return;
      this.remoteAttention.clear();
      this.updateDockBadge();
    };
    window.webContents.on?.("destroyed", clearAttention);
    window.webContents.on?.("did-start-navigation", (details) => {
      if (this.window === window && details.isMainFrame && !details.isSameDocument) {
        this.hasUnsavedRendererDrafts = undefined;
        clearAttention();
      }
    });
    this.loadedRendererUrl = null;
    this.lastBroadcastWindow = null;
    this.lastBroadcastStatus = null;
    this.hasUnsavedRendererDrafts = undefined;
    this.clearPendingWindowMessages();
    this.loadRenderer(window, rendererUrl);
    if (hidden) window.hide();
    else {
      window.show();
      window.focus();
    }
  }

  private loadRenderer(window: BrowserWindowLike, rendererUrl: string): void {
    if (this.loadedRendererUrl === rendererUrl) return;
    this.hasUnsavedRendererDrafts = undefined;
    this.loadedRendererUrl = rendererUrl;
    window.loadURL(rendererUrl).catch((error: unknown) => {
      this.logger.error(`failed to load renderer: ${describeError(error)}`);
    });
  }

  private clearHiddenWindowUnloadTimer(): void {
    if (this.hiddenWindowUnloadTimer !== undefined) {
      clearTimeout(this.hiddenWindowUnloadTimer);
      this.hiddenWindowUnloadTimer = undefined;
    }
  }

  private scheduleHiddenWindowUnload(targetWindow: BrowserWindowLike): void {
    this.clearHiddenWindowUnloadTimer();
    if (
      this.stopped ||
      this.quitting ||
      this.hasUnsavedRendererDrafts ||
      this.hasActiveRemoteConnections() ||
      this.hiddenWindowUnloadMs === null ||
      typeof targetWindow.destroy !== "function"
    ) {
      return;
    }
    this.hiddenWindowUnloadTimer = setTimeout(() => {
      this.hiddenWindowUnloadTimer = undefined;
      if (
        this.stopped ||
        this.quitting ||
        this.hasActiveRemoteConnections() ||
        this.hasUnsavedRendererDrafts
      ) {
        return;
      }
      if (this.window !== targetWindow || targetWindow.isDestroyed()) {
        return;
      }
      if (targetWindow.isVisible?.() === true) {
        return;
      }
      this.window = null;
      this.loadedRendererUrl = null;
      this.lastBroadcastWindow = null;
      this.lastBroadcastStatus = null;
      this.hasUnsavedRendererDrafts = undefined;
      this.clearPendingWindowMessages();
      targetWindow.destroy?.();
      this.logger.info("unloaded idle hidden window to reclaim memory");
    }, this.hiddenWindowUnloadMs).unref();
  }

  private clearPendingWindowMessages(): void {
    this.pendingWindowMessages.clear();
    this.waitingForWindowLoad = null;
  }

  private sendToWindow(channel: string, payload: unknown): void {
    const window = this.window;
    if (!window || window.isDestroyed()) {
      return;
    }
    if (window.webContents.isLoading?.() && typeof window.webContents.once === "function") {
      this.pendingWindowMessages.set(channel, payload);
      if (this.waitingForWindowLoad !== window) {
        this.waitingForWindowLoad = window;
        window.webContents.once("did-finish-load", () => {
          if (this.waitingForWindowLoad !== window) {
            return;
          }
          this.waitingForWindowLoad = null;
          if (this.window !== window || window.isDestroyed()) {
            this.pendingWindowMessages.clear();
            return;
          }
          const queued = [...this.pendingWindowMessages.entries()];
          this.pendingWindowMessages.clear();
          for (const [queuedChannel, queuedPayload] of queued) {
            window.webContents.send(queuedChannel, queuedPayload);
          }
        });
        window.webContents.once("did-fail-load", () => {
          if (this.waitingForWindowLoad === window) {
            this.clearPendingWindowMessages();
          }
        });
      }
      return;
    }
    window.webContents.send(channel, payload);
  }

  async checkUpdates(github: boolean, manual = false): Promise<DesktopActionResult> {
    const auto = this.options.auto;
    if (
      !auto ||
      this.stopped ||
      !this.isLocalControlActive() ||
      this.options.updater.busy ||
      auto.details.checking
    )
      return { ok: false, message: "Update check unavailable" };
    try {
      const apply = await auto.check(
        () => this.options.control.getStatus(),
        github,
        manual,
        () => this.setAvailableUpdate(auto.version),
        (relaunch) => this.updateGuard(relaunch),
      );
      if (
        apply &&
        !this.updateGuard(
          auto.details.source === "github_release" ||
            auto.details.bootBuildId !== auto.details.buildId,
        ) &&
        !this.stopped &&
        this.isLocalControlActive() &&
        auto.details.autoApplyLocalBuilds
      )
        await this.runUpdate(true);
      return { ok: true };
    } catch (error) {
      this.logger.warn(`Update check failed: ${describeError(error)}`);
      return { ok: false, message: describeError(error) };
    }
  }

  /** Called by the auto-update integration when a downloaded update is ready to install. */
  setAvailableUpdate(version: string | null): void {
    this.availableVersion = this.options.auto?.manualGuidance ? null : version;
    if (this.update.kind !== "in_progress") {
      this.setUpdateState(version ? { kind: "available", version } : { kind: "none" });
    }
  }

  async runUpdate(idleOnly = false): Promise<UpdateResult | null> {
    const version = this.availableVersion;
    if (
      !version ||
      this.options.updater.busy ||
      this.options.auto?.details.checking ||
      !this.isLocalControlActive() ||
      this.stopped
    ) {
      return null;
    }
    const { auto, updateLogger } = this.options;
    auto?.clearError();
    const details = auto?.details;
    updateLogger?.("start", {
      version,
      buildId: details?.buildId,
      fromVersion: details?.bootVersion,
      fromBuildId: details?.bootBuildId,
      source: details?.source,
    });
    const result = await this.options.updater.runUpdate(version, idleOnly);
    updateLogger?.("result", {
      version,
      outcome: result.outcome === "cancelled" ? result.reason : result.outcome,
      ...(result.outcome === "failed"
        ? {
            error: result.message,
            rollback: result.rolledBack,
            daemonRecovered: result.daemonRecovered,
          }
        : {}),
    });
    if (result.outcome === "completed") {
      const relaunch =
        auto &&
        (auto.details.source === "github_release" ||
          auto.details.bootBuildId !== auto.details.buildId);
      await auto?.completed().catch((error) => {
        updateLogger?.("cleanup-failed", { error });
        this.logger.warn(String(error));
      });
      this.availableVersion = null;
      this.setUpdateState({ kind: "none" });
      this.logger.info(`updated daemon to v${version}`);
      if (relaunch) {
        // ドレイン中に接続や入力が始まった場合もウィンドウを維持する。
        const reason = idleOnly || result.relaunchOnly ? this.updateGuard(true) : undefined;
        if (reason && details?.buildId) {
          this.applyStatus(result.status);
          this.wakeReconnect?.();
          await auto.check(
            () => Promise.resolve(result.status),
            false,
            false,
            () => this.setAvailableUpdate(auto.version),
            () => reason,
          );
          return result;
        }
        const image =
          process.platform === "win32"
            ? auto?.windowsExecutable
            : process.platform === "linux"
              ? process.env["APPIMAGE"]
              : process.platform === "darwin"
                ? process.execPath
                : undefined;
        if (image) this.options.host.app.relaunch?.({ execPath: image, args: [] });
        else this.options.host.app.relaunch?.();
        await this.quitUi();
      } else if (auto) {
        this.applyStatus(result.status);
        const window = this.window;
        const reason = this.updateGuard(false);
        if (reason && details?.buildId) {
          updateLogger?.("renderer-reload-skipped", {
            buildId: details.buildId,
            deferredReason: reason,
            staleDaemonOnly: true,
            relaunchRequired: false,
          });
        }
        if (window && !window.isDestroyed() && this.isLocalDisplayed() && !reason) {
          this.loadedRendererUrl = null;
          this.loadRenderer(window, this.options.resolveRendererUrl(result.status));
        }
      }
    } else {
      if (result.outcome === "failed") {
        auto?.failed(result.message);
      } else if (result.reason === "no_longer_idle") {
        auto?.resetIdle();
      } else {
        auto?.failed(
          result.reason === "drain_timeout"
            ? "Active turns did not finish in time. The update was cancelled."
            : undefined,
        );
      }
      if (auto?.manualGuidance) this.availableVersion = null;
      this.setUpdateState({ kind: "available", version });
      this.logger.warn(
        `update to v${version} ${result.outcome}: ${result.outcome === "failed" ? result.message : result.reason}`,
      );
    }
    this.wakeReconnect?.();
    return result;
  }

  async cancelDrain(): Promise<DesktopActionResult> {
    if (this.options.updater.busy) {
      return { ok: this.options.updater.cancel() };
    }
    try {
      this.applyStatus(await this.options.control.cancelDrain());
      return { ok: true };
    } catch (error) {
      return { ok: false, message: describeError(error) };
    }
  }

  /** Explicit user action only: interrupts in-flight turns so a pending drain can finish. */
  async forceInterruptAndDrain(reason = "user_force_interrupt"): Promise<DesktopActionResult> {
    const confirmed = await this.confirm({
      message:
        this.locale === "ja" ? "実行中のターンを中断しますか？" : "Interrupt active agent turns?",
      detail:
        this.locale === "ja"
          ? "処理完了待ちを終了するため、実行中のターンをキャンセルします。"
          : "In-flight turns are cancelled so the daemon can finish draining.",
      ...(this.locale === "ja" ? { cancelLabel: "キャンセル" } : {}),
      confirmLabel: this.locale === "ja" ? "ターンを中断" : "Interrupt Turns",
    });
    if (!confirmed) {
      return { ok: false, message: "cancelled by user" };
    }
    if (this.options.updater.busy) {
      return { ok: this.options.updater.forceInterrupt(reason) };
    }
    try {
      this.applyStatus(await this.options.control.forceInterruptAndDrain({ reason }));
      return { ok: true };
    } catch (error) {
      return { ok: false, message: describeError(error) };
    }
  }

  /** UI だけを終了し、デーモンは動かし続ける。 */
  quitUi(): Promise<void> {
    this.quitting = true;
    this.quitPending ??= this.finishQuit();
    return this.quitPending;
  }

  private async finishQuit(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.dispose(),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            this.logger.warn("Desktop cleanup timed out.");
            resolve();
          }, 5000);
        }),
      ]);
    } catch (error) {
      this.logger.warn(describeError(error));
    } finally {
      clearTimeout(timer);
      this.canQuit = true;
      this.options.host.app.quit();
    }
  }

  /** Drains gracefully (never silently interrupting turns), stops the daemon, then quits. */
  async stopDaemonAndQuit(): Promise<DesktopActionResult> {
    if (this.options.updater.busy) return { ok: false, message: "Update in progress" };
    if (this.online && this.status) {
      const result = await this.options.updater.drainAndStop("quit");
      if (result.outcome !== "stopped") {
        this.wakeReconnect?.();
        const message =
          result.outcome === "cancelled" ? `stop cancelled (${result.reason})` : result.message;
        this.logger.warn(`stop daemon: ${message}`);
        return { ok: false, message };
      }
    }
    try {
      await this.options.daemon.bootout();
    } catch (error) {
      this.logger.warn(`daemon stop failed: ${describeError(error)}`);
    }
    await this.quitUi();
    return { ok: true };
  }

  async restartDaemon(): Promise<DesktopActionResult> {
    if (this.status && this.status.activeTurnCount > 0) {
      return { ok: false, message: "turns are running; drain first" };
    }
    try {
      const started = await this.options.updater.tryStartDaemon(() =>
        this.options.daemon.kickstart({ kill: true }),
      );
      if (!started) return { ok: false, message: "Update in progress" };
      this.wakeReconnect?.();
      return { ok: true };
    } catch (error) {
      return { ok: false, message: describeError(error) };
    }
  }

  openHostsManager(): void {
    this.openWindow();
    this.sendToWindow(DESKTOP_IPC_CHANNELS.openHostsManager, {});
  }

  getHostsSnapshot(): DesktopHostsSnapshot {
    const hosts = this.hostStore
      ? this.hostStore.listSummaries()
      : [buildLocalDesktopHostSummary()];
    const activeHostId = this.getActiveHostId();
    const endpoint =
      this.connections && !this.isLocalDisplayed()
        ? this.connections.displayEndpoint(activeHostId)
        : this.localEndpoint();
    return {
      hosts,
      activeHostId,
      endpoint,
      snapshotSeq: this.hostSnapshotSeq,
      connections: [
        {
          hostId: LOCAL_DESKTOP_HOST_ID,
          phase: this.isLocalControlActive() && this.online ? "ready" : "disconnected",
          connectionGen: this.localGen,
        },
        ...(this.connections?.list() ?? []),
      ],
    };
  }

  getHostEndpoint(id: string): DesktopHostEndpoint | null {
    if (this.stopped) return null;
    if (id === LOCAL_DESKTOP_HOST_ID)
      return this.isLocalControlActive() && this.online ? this.localEndpoint() : null;
    return this.connections?.getHostEndpoint(id) ?? null;
  }

  private async mutateHost(
    action: (manager: HostConnectionManager) => Promise<DesktopHostMutationResult>,
  ): Promise<DesktopHostMutationResult> {
    if (this.stopped || !this.connections)
      return { ok: false, message: "Remote hosts are not configured or the desktop is stopping." };
    const previous = this.getActiveHostId();
    const result = await action(this.connections);
    if (previous !== this.getActiveHostId()) this.hostsChanged();
    if (!result.ok) return result;
    return { ...result, snapshot: this.getHostsSnapshot() };
  }

  async selectHost(hostId: string): Promise<DesktopHostMutationResult> {
    if (hostId === LOCAL_DESKTOP_HOST_ID && !this.connections)
      return { ok: true, hostId, snapshot: this.getHostsSnapshot() };
    return this.mutateHost((manager) => manager.selectHost(hostId));
  }

  async selectConnectedHost(
    hostId: string,
    connectionGen: number,
  ): Promise<DesktopHostMutationResult> {
    if (hostId === LOCAL_DESKTOP_HOST_ID) {
      if (this.stopped || !this.online || this.localGen !== connectionGen) {
        return {
          ok: false,
          code: "invalid_host",
          message: "Local connection is no longer current.",
        };
      }
      return this.selectHost(LOCAL_DESKTOP_HOST_ID);
    }
    return this.mutateHost((manager) => manager.selectConnectedHost(hostId, connectionGen));
  }

  connectHost(hostId: string): Promise<DesktopHostMutationResult> {
    return this.mutateHost((manager) => manager.connectHost(hostId));
  }

  disconnectHost(hostId: string): Promise<DesktopHostMutationResult> {
    return this.mutateHost((manager) => manager.disconnectHost(hostId));
  }

  upsertHost(input: UpsertDesktopHostInput): Promise<DesktopHostMutationResult> {
    return this.mutateHost((manager) => manager.upsertHost(input));
  }

  async removeHost(hostId: string): Promise<DesktopHostMutationResult> {
    const result = await this.mutateHost((manager) => manager.removeHost(hostId));
    if (result.ok) this.router.forgetHost(hostId);
    return result;
  }

  async reconnectHost(hostId = this.getActiveHostId()): Promise<DesktopHostMutationResult> {
    if (hostId !== LOCAL_DESKTOP_HOST_ID)
      return this.mutateHost((manager) => manager.reconnectHost(hostId));
    if (!this.isLocalControlActive() || this.stopped)
      return { ok: false, code: "invalid_host", message: "Local control is inactive." };
    if (this.options.updater.busy) return { ok: false, message: "Update in progress" };
    await this.enqueueHostTransition(() => this.transitionLocalControl());
    return { ok: true, hostId, snapshot: this.getHostsSnapshot() };
  }

  async handleTrayAction(id: TrayActionId): Promise<void> {
    const selectedHostId = parseSelectHostTrayAction(id);
    if (selectedHostId !== null) {
      const selected = await this.selectHost(selectedHostId);
      if (
        !this.stopped &&
        (this.connections?.list().length ?? 0) > 0 &&
        (!this.window || this.window.isDestroyed())
      )
        this.openWindow(true);
      if (selected.code === "connection_limit") this.openHostsManager();
      return;
    }
    switch (id) {
      case "open_window":
        this.openWindow();
        return;
      case "open_hosts":
        this.openHostsManager();
        return;
      case "reconnect_host":
        await this.reconnectHost();
        return;
      case "start_daemon":
        if (await this.ensureDaemon()) {
          this.wakeReconnect?.();
        }
        return;
      case "restart_daemon":
        await this.restartDaemon();
        return;
      case "check_updates":
        await this.checkUpdates(true, true);
        break;
      case "toggle_auto":
        await this.setAuto(!this.options.auto?.details.autoApplyLocalBuilds);
        break;
      case "drain_and_update":
        await this.runUpdate();
        return;
      case "cancel_drain":
        await this.cancelDrain();
        return;
      case "force_interrupt_drain":
        await this.forceInterruptAndDrain();
        return;
      case "quit_ui":
        await this.quitUi();
        return;
      case "stop_daemon_and_quit":
        await this.stopDaemonAndQuit();
        return;
    }
  }

  /** Mirrors drain-updater progress into the tray / renderer. */
  handleUpdateProgress(progress: UpdateProgress): void {
    if (progress.status) {
      this.applyStatus(progress.status);
    }
    if (progress.version && progress.stage !== "idle") {
      this.setUpdateState({
        kind: "in_progress",
        version: progress.version,
        stage: progress.stage,
      });
    }
  }

  /** Feeds one daemon notification (push or poll) through dedup + OS notification routing. */
  handleNotification(event: DesktopNotificationEvent): void {
    if (!this.isLocalControlActive()) {
      return;
    }
    this.router.route(event);
  }

  applyStatus(status: DaemonStatusSnapshot): void {
    const previousStatus = this.status;
    const wasOnline = this.online;
    const previousPort = previousStatus?.wsPort;
    this.status = status;
    this.online = true;
    if (!this.isLocalControlActive()) {
      return;
    }
    this.tray?.setStatus(status);
    this.updateDockBadge();
    if (!wasOnline || !isSameDaemonStatus(previousStatus, status)) {
      this.broadcastStatus();
    }
    const token = this.options.getLocalWsToken?.() ?? null;
    if (!wasOnline || previousPort !== status.wsPort || token !== this.localToken) {
      this.localToken = token;
      this.localGen++;
      this.hostsChanged();
    }
  }

  dispose(): Promise<void> {
    this.disposal ??= this.disposeOnce();
    return this.disposal;
  }

  private async disposeOnce(): Promise<void> {
    this.stopped = true;
    clearInterval(this.updateTimer);
    this.clearHiddenWindowUnloadTimer();
    this.clearPendingWindowMessages();
    this.lastBroadcastWindow = null;
    this.lastBroadcastStatus = null;
    this.settleInitialStatusWait();
    const cleanup = Promise.all([this.stopLocalConnectLoop(), this.connections?.dispose()]);
    for (const channel of [
      DESKTOP_IPC_CHANNELS.checkForUpdates,
      DESKTOP_IPC_CHANNELS.setLocalePreference,
      DESKTOP_IPC_CHANNELS.setAutoApplyLocalBuilds,
      DESKTOP_IPC_CHANNELS.setUnsavedDraftState,
      DESKTOP_IPC_CHANNELS.getStatus,
      DESKTOP_IPC_CHANNELS.getLocalWsToken,
      DESKTOP_IPC_CHANNELS.notifyHostEvent,
      DESKTOP_IPC_CHANNELS.reportHostAttention,
      DESKTOP_IPC_CHANNELS.getHosts,
      DESKTOP_IPC_CHANNELS.connectHost,
      DESKTOP_IPC_CHANNELS.disconnectHost,
      DESKTOP_IPC_CHANNELS.getHostEndpoint,
      DESKTOP_IPC_CHANNELS.selectConnectedHost,
      DESKTOP_IPC_CHANNELS.selectHost,
      DESKTOP_IPC_CHANNELS.upsertHost,
      DESKTOP_IPC_CHANNELS.removeHost,
      DESKTOP_IPC_CHANNELS.reconnectHost,
      DESKTOP_IPC_CHANNELS.pickRepositoryDirectories,
      DESKTOP_IPC_CHANNELS.drainAndInstallUpdate,
      DESKTOP_IPC_CHANNELS.cancelDrain,
      DESKTOP_IPC_CHANNELS.forceInterruptAndDrain,
    ]) {
      this.options.host.ipcMain.removeHandler(channel);
    }
    await cleanup;
    await this.options.control.close?.().catch(() => undefined);
    this.tray?.dispose();
  }

  private async confirm(request: ConfirmRequest): Promise<boolean> {
    return this.options.host.confirm ? this.options.host.confirm(request) : true;
  }

  async pickRepositoryDirectories(rawOptions?: unknown): Promise<DesktopDirectoryPickerResult> {
    if (!this.options.host.pickDirectories) {
      return { cancelled: true, paths: [] };
    }
    const opts =
      typeof rawOptions === "object" && rawOptions !== null
        ? (rawOptions as Record<string, unknown>)
        : {};
    const defaultPath =
      typeof opts["defaultPath"] === "string" && opts["defaultPath"].trim().length > 0
        ? opts["defaultPath"]
        : undefined;
    const multiple = opts["multiple"] === true;
    const title =
      typeof opts["title"] === "string" && opts["title"].trim().length > 0
        ? opts["title"]
        : undefined;
    const parentWindow = this.window && !this.window.isDestroyed() ? this.window : null;
    try {
      return await this.options.host.pickDirectories({
        ...(defaultPath ? { defaultPath } : {}),
        multiple,
        ...(title ? { title } : {}),
        parentWindow,
      });
    } catch (error) {
      this.logger.warn(`failed to open native directory picker: ${describeError(error)}`);
      return { cancelled: true, paths: [], error: true };
    }
  }

  private getActiveHostId(): string {
    return this.hostStore ? this.hostStore.getActiveHostId() : LOCAL_DESKTOP_HOST_ID;
  }

  private isLocalDisplayed(): boolean {
    return this.getActiveHostId() === LOCAL_DESKTOP_HOST_ID;
  }

  private isLocalControlActive(): boolean {
    return !this.stopped;
  }

  private localEndpoint(): DesktopHostEndpoint {
    const wsPort = this.status?.wsPort ?? this.defaultWsPort;
    return {
      connectionGen: this.localGen,
      hostId: LOCAL_DESKTOP_HOST_ID,
      hostName: LOCAL_DESKTOP_HOST_NAME,
      isLocal: true,
      wsUrl: `ws://127.0.0.1:${wsPort}/ws`,
      pairingToken: null,
      localToken: this.options.getLocalWsToken?.() ?? null,
      trustedWsOrigins: [],
      allowTailscaleWss: false,
      tunnelState: "not_applicable",
    };
  }

  private hostsChanged(): void {
    if (this.stopped) return;
    this.hostSnapshotSeq++;
    if (this.hasActiveRemoteConnections()) this.clearHiddenWindowUnloadTimer();
    else if (
      this.window &&
      !this.window.isDestroyed() &&
      this.window.isVisible?.() === false &&
      this.hiddenWindowUnloadTimer === undefined
    )
      this.scheduleHiddenWindowUnload(this.window);
    this.updateDockBadge();
    this.broadcastHosts();
  }

  private enqueueHostTransition<T>(task: () => Promise<T>): Promise<T> {
    const next = this.hostTransitionQueue.then(task, task);
    this.hostTransitionQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async transitionLocalControl(): Promise<void> {
    if (this.stopped || this.options.updater.busy) return;
    await this.ensureDaemon();
    if (this.stopped || this.options.updater.busy) return;
    this.wakeReconnect?.();
    this.startLocalConnectLoop();
    this.localGen++;
    this.hostsChanged();
  }

  private updateGuard(relaunch: boolean) {
    if (relaunch && this.hasActiveRemoteConnections()) return "active_remote_host";
    if (!this.window || this.window.isDestroyed() || (!relaunch && !this.isLocalDisplayed()))
      return;
    if (this.hasUnsavedRendererDrafts === undefined) return "draft_check_failed";
    if (this.hasUnsavedRendererDrafts) return "unsaved_drafts";
    try {
      if (this.window.webContents.isLoading?.()) return "draft_check_failed";
    } catch {
      return "draft_check_failed";
    }
    return;
  }
  private hasActiveRemoteConnections(): boolean {
    return (
      this.connections?.list().some((c) => c.phase === "ready" || c.phase === "connecting") ?? false
    );
  }

  private multipleConnected(): boolean {
    return (
      (this.connections?.list().filter((c) => c.phase === "ready").length ?? 0) +
        Number(this.online) >=
      2
    );
  }

  private localAttention(): DesktopHostAttention {
    return {
      hostId: LOCAL_DESKTOP_HOST_ID,
      connectionGen: this.localGen,
      pendingApprovals: this.online ? (this.status?.pendingPermissionCount ?? 0) : 0,
      pendingQuestions: this.online ? (this.status?.pendingElicitationCount ?? 0) : 0,
    };
  }

  private updateDockBadge(): void {
    const local = this.localAttention();
    let total = local.pendingApprovals + local.pendingQuestions;
    for (const [id, value] of this.remoteAttention) {
      if (this.getHostEndpoint(id)?.connectionGen !== value.connectionGen)
        this.remoteAttention.delete(id);
      else total += value.pendingApprovals + value.pendingQuestions;
    }
    const badge = total > 0 ? String(total) : "";
    if (this.lastDockBadge !== badge) {
      this.lastDockBadge = badge;
      this.options.host.app.dock?.setBadge(badge);
    }
    this.syncTrayHostSwitcher();
  }

  private receiveHostReport(raw: unknown, notification: boolean): DesktopActionResult {
    const payload = hostPayload(raw);
    if (!payload) return { ok: false };
    const endpoint = this.getHostEndpoint(payload.hostId);
    if (!endpoint || endpoint.connectionGen !== payload.connectionGen) return { ok: false };
    if ("eventId" in payload) {
      if (!notification) return { ok: false };
      this.router.routeHostEvent(payload, {
        hostName: endpoint.hostName,
        showHost: this.multipleConnected(),
      });
    } else {
      if (notification) return { ok: false };
      this.remoteAttention.set(payload.hostId, payload);
      this.updateDockBadge();
    }
    return { ok: true };
  }

  private syncTrayHostSwitcher(): void {
    if (!this.tray || !this.hostStore) {
      return;
    }
    this.tray.setHostSwitcher(
      buildTrayHostSwitcher(
        this.getHostsSnapshot(),
        new Map(this.remoteAttention).set(LOCAL_DESKTOP_HOST_ID, this.localAttention()),
      ),
    );
  }

  private broadcastHosts(): void {
    const window = this.window;
    if (window && !window.isDestroyed()) {
      window.webContents.send(DESKTOP_IPC_CHANNELS.hostsChanged, this.getHostsSnapshot());
    }
  }

  private startLocalConnectLoop(): void {
    if (this.stopped || this.connectLoop !== null) {
      return;
    }
    const gen = ++this.localLoopGen;
    this.connectLoop = this.runConnectLoop(gen).finally(() => {
      if (this.localLoopGen === gen) {
        this.connectLoop = null;
      }
    });
  }

  private async stopLocalConnectLoop(): Promise<void> {
    this.localLoopGen += 1;
    this.wakeReconnect?.();
    await this.closeSubscription?.().catch(() => undefined);
    const loop = this.connectLoop;
    this.connectLoop = null;
    await loop?.catch(() => undefined);
  }

  private setOffline(reason: string): void {
    const wasOnline = this.online;
    this.online = false;
    if (this.isLocalControlActive()) {
      this.tray?.setOffline(reason);
      if (wasOnline) {
        this.hostsChanged();
        this.broadcastStatus();
      }
    }
  }

  private setUpdateState(update: TrayUpdateState): void {
    const next: TrayUpdateState = { ...update, ...this.options.auto?.details };
    if (isSameDesktopUpdateStatus(this.update, next)) {
      return;
    }
    this.update = next;
    this.tray?.setUpdate(this.update);
    this.broadcastStatus();
  }

  private broadcastStatus(): void {
    const window = this.window;
    if (!window || window.isDestroyed()) {
      return;
    }
    const payload = this.statusPayload;
    if (
      this.lastBroadcastWindow === window &&
      this.lastBroadcastStatus !== null &&
      isSameDesktopStatusPayload(this.lastBroadcastStatus, payload)
    ) {
      return;
    }
    this.lastBroadcastWindow = window;
    this.lastBroadcastStatus = payload;
    window.webContents.send(DESKTOP_IPC_CHANNELS.status, payload);
  }

  private navigateTo(target: NotificationNavigationTarget): void {
    this.openWindow();
    const request: DesktopNavigateRequest = {
      hostId: target.hostId,
      projectId: target.projectId,
      threadId: target.threadId,
      notificationId: target.eventId,
    };
    this.sendToWindow(DESKTOP_IPC_CHANNELS.navigate, request);
  }

  private async setAuto(enabled: unknown): Promise<DesktopActionResult> {
    if (typeof enabled !== "boolean" || !this.options.auto || !this.isLocalControlActive())
      return { ok: false, message: "Invalid update setting" };
    const result = await this.options.auto.setEnabled(enabled);
    this.setAvailableUpdate(this.options.auto.version);
    return result;
  }
  private registerIpc(): void {
    const { ipcMain } = this.options.host;
    ipcMain.handle(DESKTOP_IPC_CHANNELS.checkForUpdates, () => this.checkUpdates(true, true));
    ipcMain.handle(DESKTOP_IPC_CHANNELS.setLocalePreference, (_, value): DesktopActionResult => {
      if (!isUiLocalePreference(value)) return { ok: false, message: "Invalid locale" };
      this.localePreference = value;
      this.locale = this.resolveLanguage(value);
      this.tray?.setLocale(this.locale);
      if (this.options.localeFile) {
        try {
          mkdirSync(path.dirname(this.options.localeFile), { recursive: true, mode: 0o700 });
          writeFileSync(this.options.localeFile, value, { mode: 0o600 });
        } catch {
          return { ok: false, message: "Could not save locale" };
        }
      }
      return { ok: true };
    });
    ipcMain.handle(DESKTOP_IPC_CHANNELS.setAutoApplyLocalBuilds, (_, enabled) =>
      this.setAuto(enabled),
    );
    ipcMain.handle(
      DESKTOP_IPC_CHANNELS.setUnsavedDraftState,
      (event, hasUnsaved): DesktopActionResult => {
        if (
          !this.window ||
          this.window.isDestroyed() ||
          (event &&
            typeof event === "object" &&
            "sender" in event &&
            event.sender !== this.window.webContents)
        )
          return { ok: false, message: "Inactive renderer" };
        if (typeof hasUnsaved !== "boolean") {
          return { ok: false, message: "Invalid draft state" };
        }
        this.hasUnsavedRendererDrafts = hasUnsaved;
        if (hasUnsaved) {
          this.clearHiddenWindowUnloadTimer();
        } else if (
          this.window &&
          !this.window.isDestroyed() &&
          this.window.isVisible?.() === false &&
          this.hiddenWindowUnloadTimer === undefined
        ) {
          this.scheduleHiddenWindowUnload(this.window);
        }
        return { ok: true };
      },
    );
    ipcMain.handle(DESKTOP_IPC_CHANNELS.getStatus, () => this.statusPayload);
    ipcMain.handle(DESKTOP_IPC_CHANNELS.getLocalWsToken, (_event, id) => {
      if (typeof id !== "string") return null;
      // 起動時は control の接続前に WS が 4401 を返すことがある。
      if (id === LOCAL_DESKTOP_HOST_ID) {
        if (this.stopped || !this.isLocalControlActive()) return null;
        return this.options.getLocalWsToken?.() ?? null;
      }
      return this.getHostEndpoint(id)?.localToken ?? null;
    });
    ipcMain.handle(DESKTOP_IPC_CHANNELS.getHostEndpoint, (_event, id) =>
      typeof id === "string" ? this.getHostEndpoint(id) : null,
    );
    ipcMain.handle(DESKTOP_IPC_CHANNELS.notifyHostEvent, (_, payload) =>
      this.receiveHostReport(payload, true),
    );
    ipcMain.handle(DESKTOP_IPC_CHANNELS.reportHostAttention, (_, payload) =>
      this.receiveHostReport(payload, false),
    );
    ipcMain.handle(DESKTOP_IPC_CHANNELS.getHosts, () => this.getHostsSnapshot());
    for (const action of ["selectHost", "connectHost", "disconnectHost", "removeHost"] as const) {
      ipcMain.handle(DESKTOP_IPC_CHANNELS[action], (_event, id) =>
        typeof id === "string"
          ? this[action](id)
          : { ok: false, code: "invalid_host", message: "Invalid host ID." },
      );
    }
    ipcMain.handle(DESKTOP_IPC_CHANNELS.selectConnectedHost, (_event, id, gen) =>
      typeof id === "string" && typeof gen === "number" && Number.isSafeInteger(gen) && gen >= 0
        ? this.selectConnectedHost(id, gen)
        : { ok: false, code: "invalid_host", message: "Invalid host or connection generation." },
    );
    ipcMain.handle(DESKTOP_IPC_CHANNELS.upsertHost, (_event, input) =>
      typeof input === "object" && input !== null
        ? this.upsertHost(input as UpsertDesktopHostInput)
        : ({
            ok: false,
            message: "Invalid host configuration.",
          } satisfies DesktopHostMutationResult),
    );
    ipcMain.handle(DESKTOP_IPC_CHANNELS.reconnectHost, (_event, id) =>
      id === undefined || typeof id === "string"
        ? this.reconnectHost(id)
        : { ok: false, code: "invalid_host", message: "Invalid host ID." },
    );
    ipcMain.handle(DESKTOP_IPC_CHANNELS.pickRepositoryDirectories, (_event, options) =>
      this.pickRepositoryDirectories(options),
    );
    ipcMain.handle(DESKTOP_IPC_CHANNELS.drainAndInstallUpdate, (): DesktopActionResult => {
      const message = this.options.auto?.manualGuidance;
      if (message && this.isLocalControlActive()) return { ok: false, message };
      if (
        !this.availableVersion ||
        this.options.auto?.details.checking ||
        !this.isLocalControlActive()
      ) {
        return { ok: false, message: "no update available" };
      }
      if (this.options.updater.busy) {
        return { ok: false, message: "a drain is already in progress" };
      }
      void this.runUpdate();
      return { ok: true };
    });
    ipcMain.handle(DESKTOP_IPC_CHANNELS.cancelDrain, () => this.cancelDrain());
    ipcMain.handle(DESKTOP_IPC_CHANNELS.forceInterruptAndDrain, (_event, reason) =>
      this.forceInterruptAndDrain(typeof reason === "string" && reason ? reason : undefined),
    );
  }

  private sleepUntilWoken(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.wakeReconnect = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakeReconnect = done;
    });
  }

  private settleInitialStatusWait(): void {
    if (this.resolveInitialStatusWait) {
      this.resolveInitialStatusWait();
      this.resolveInitialStatusWait = null;
    }
  }

  private async catchUpNotifications(afterId: string | null): Promise<void> {
    const { events, cursor } = await this.options.control.pollNotifications({
      afterId,
    });
    if (this.connectedOnce) {
      this.router.routeBatch(events, cursor);
    } else {
      this.router.prime(events, cursor);
    }
    this.connectedOnce = true;
  }

  /** Keeps one notification/status subscription alive, reconnecting with a fixed delay. */
  private async runConnectLoop(gen: number): Promise<void> {
    const delay = this.options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    const isActive = (): boolean => !this.stopped && this.localLoopGen === gen;
    while (isActive()) {
      try {
        const status = await this.options.control.getStatus();
        if (!isActive()) {
          break;
        }
        this.applyStatus(status);
        this.settleInitialStatusWait();
        const cursorBeforeSubscribe = this.router.lastEventId;
        const subscription = await this.options.control.subscribeNotifications(
          (event) => {
            if (isActive()) {
              this.handleNotification(event);
            }
          },
          (nextStatus) => {
            if (isActive()) {
              this.applyStatus(nextStatus);
            }
          },
        );
        if (!isActive()) {
          await subscription.close().catch(() => undefined);
          break;
        }
        this.closeSubscription = () => subscription.close();
        let closeError: ControlClientError | null = null;
        try {
          // Poll after subscribing using the pre-subscribe cursor so pushes in between never skip backlog.
          if (isActive()) {
            await this.catchUpNotifications(cursorBeforeSubscribe);
          }
          if (isActive()) {
            closeError = await subscription.closed;
          }
        } finally {
          this.closeSubscription = null;
          await subscription.close().catch(() => undefined);
        }
        if (isActive() && !this.options.updater.busy) {
          this.setOffline(closeError ? closeError.message : "control socket closed");
        }
      } catch (error) {
        this.settleInitialStatusWait();
        this.closeSubscription = null;
        if (isActive() && !this.options.updater.busy) {
          this.setOffline(describeError(error));
        }
      }
      if (isActive()) {
        await this.sleepUntilWoken(delay);
      }
    }
    this.settleInitialStatusWait();
  }
}

export interface CreateDesktopShellOptions {
  readonly host: ElectronHost;
  readonly homeDir: string;
  readonly uid: number;
  /** Electron binary that runs the daemon with `ELECTRON_RUN_AS_NODE=1`. */
  readonly electronExecutablePath: string;
  readonly serverEntryPath: string;
  readonly preloadPath: string;
  /** Renderer entry (e.g. `file://…/web/index.html`); `?port=` is appended automatically. */
  readonly rendererBaseUrl: string;
  readonly updateLogger?: UpdateLogger;
  readonly auto?: AutoUpdater;
  readonly disablePolling?: boolean;
  readonly applyUpdate: (version: string) => Promise<void>;
  readonly rollbackUpdate?: (version: string) => Promise<void>;
  readonly dataDir?: string;
  readonly wsPort?: number;
  readonly env?: EnvLike;
  readonly extraDaemonEnv?: Readonly<Record<string, string>>;
  readonly startHidden?: boolean;
  readonly hiddenWindowUnloadMs?: number | null;
  readonly logger?: DesktopLogger;
  readonly readLocalWsToken?: () => string | null;
  readonly safeStorage?: SafeStorageLike | null;
  readonly hostStore?: DesktopHostStore;
}

export interface DesktopShellComponents {
  readonly shell: AnyProjectsDesktopShell;
  readonly control: ControlClient;
  readonly launchd: LaunchdAgentManager | LinuxDaemonManager | WindowsDaemonManager;
  readonly updater: DrainSafeUpdateCoordinator;
  readonly service: DaemonServiceController;
  readonly hostStore: DesktopHostStore;
}

/** OS ごとのデーモン管理、制御クライアント、更新処理と UI を接続する。 */
export function createAnyProjectsDesktopShell(
  options: CreateDesktopShellOptions,
): DesktopShellComponents {
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ?? defaultAppDataDir(options.homeDir, process.platform, env);
  const wsPort = options.wsPort ?? DEFAULT_DAEMON_WS_PORT;
  const getLocalWsToken = options.readLocalWsToken ?? (() => readLocalWsToken(dataDir));
  const hostStore =
    options.hostStore ??
    new DesktopHostStore({
      dataDir,
      vault: createSafeStorageVault(options.safeStorage ?? null),
    });
  const paths = defaultLaunchAgentPaths(options.homeDir, dataDir, {
    uid: options.uid,
    platform: process.platform,
  });

  const control = new ControlClient({
    dataDir,
    socketPath: paths.controlSocketPath,
    ...(process.platform === "linux" || process.platform === "win32"
      ? {
          createSocket: (fallback: string) => {
            const target =
              process.platform === "win32"
                ? windowsControlPath(dataDir)
                : linuxControlPath(dataDir, env["XDG_RUNTIME_DIR"], options.uid, fallback);
            return target ? createConnection(target) : null;
          },
        }
      : {}),
  });
  const daemonEnv: Record<string, string> = {};
  if (process.platform === "linux") {
    for (const key of ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"]) {
      const value = env[key];
      if (value) daemonEnv[key] = value;
    }
  }
  const logging = options.updateLogger ? { updateLogger: options.updateLogger } : {};
  const manager =
    process.platform === "linux"
      ? new LinuxDaemonManager(
          options.homeDir,
          control,
          env["APPIMAGE"]
            ? env["APPDIR"] || path.dirname(options.electronExecutablePath)
            : undefined,
        )
      : process.platform === "win32"
        ? new WindowsDaemonManager(control)
        : new LaunchdAgentManager({ uid: options.uid, plistPath: paths.plistPath, ...logging });
  const buildLaunchConfig = async (): Promise<LaunchAgentConfig> => ({
    electronExecutablePath: options.electronExecutablePath,
    serverEntryPath: options.serverEntryPath,
    dataDir,
    wsPort,
    resolvedPath: await resolveLoginShellPath(options.env ? { env: options.env } : {}),
    stdoutPath: paths.stdoutPath,
    stderrPath: paths.stderrPath,
    extraEnv: { ...daemonEnv, ...options.extraDaemonEnv },
  });
  const service =
    manager instanceof LinuxDaemonManager || manager instanceof WindowsDaemonManager
      ? manager
      : createLaunchdServiceController({
          manager,
          buildConfig: buildLaunchConfig,
        });
  let shell: AnyProjectsDesktopShell | null = null;
  const updater = new DrainSafeUpdateCoordinator({
    ...logging,
    control,
    service,
    applyUpdate: options.applyUpdate,
    ...(options.auto
      ? {
          validateUpdate: options.auto.validate.bind(options.auto),
          canRollback: () => options.auto?.canRollback ?? false,
          canRestartAfterFailure: () => options.auto?.canRestartAfterFailure ?? false,
        }
      : {}),
    requireVersionMatch: !!options.auto,
    matchesBuild: (status) => !options.auto || options.auto.matchesBuild(status),
    ...(options.rollbackUpdate ? { rollbackUpdate: options.rollbackUpdate } : {}),
    onProgress: (progress) => shell?.handleUpdateProgress(progress),
  });
  shell = new AnyProjectsDesktopShell({
    ...logging,
    localeFile: path.join(dataDir, "desktop-locale"),
    host: options.host,
    control,
    daemon: manager,
    buildLaunchConfig,
    updater,
    ...(options.auto ? { auto: options.auto, disablePolling: !!options.disablePolling } : {}),
    preloadPath: options.preloadPath,
    resolveRendererUrl: (status) =>
      buildRendererUrl(options.rendererBaseUrl, status?.wsPort ?? wsPort, getLocalWsToken()),
    getLocalWsToken,
    hostStore,
    defaultWsPort: wsPort,
    ...(options.startHidden !== undefined ? { startHidden: options.startHidden } : {}),
    ...(options.hiddenWindowUnloadMs !== undefined
      ? { hiddenWindowUnloadMs: options.hiddenWindowUnloadMs }
      : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  });
  return { shell, control, launchd: manager, updater, service, hostStore };
}
