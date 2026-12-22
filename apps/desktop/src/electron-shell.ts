import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";
import {
  type DaemonStatusSnapshot,
  type DesktopActiveEndpoint,
  type DesktopHostMutationResult,
  type DesktopHostsSnapshot,
  type DesktopNotificationEvent,
  describeDesktopHostTransport,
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
import { SshTunnelManager, type SshTunnelStatusUpdate } from "./ssh-tunnel.js";
import {
  parseSelectHostTrayAction,
  type TrayActionId,
  TrayController,
  type TrayHost,
  type TrayHostSwitcherState,
  type TrayUpdateState,
} from "./tray.js";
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

export const DEFAULT_HIDDEN_WINDOW_UNLOAD_MS = 3 * 60_000;
const MAX_HIDDEN_WINDOW_UNLOAD_MS = 2_147_483_647;

export interface WebContentsLike {
  send(channel: string, payload: unknown): void;
  isLoading?(): boolean;
  once?(event: "did-finish-load" | "did-fail-load", listener: () => void): void;
  on?(
    event: "will-navigate" | "will-redirect",
    listener: (event: PreventableEvent, url: string) => void,
  ): void;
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
    listener: () => void,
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
  readonly auto?: AutoUpdater;
  readonly disablePolling?: boolean;
  readonly updater: DrainSafeUpdateCoordinator;
  readonly preloadPath: string;
  readonly resolveRendererUrl: (status: DaemonStatusSnapshot | null) => string;
  readonly getLocalWsToken?: () => string | null;
  readonly hostStore?: DesktopHostStore;
  readonly createSshTunnelManager?: (
    onStateChange: (update: SshTunnelStatusUpdate) => void,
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

function extractOrigin(wsUrl: string): string[] {
  try {
    const parsed = new URL(wsUrl);
    return parsed.origin && parsed.origin !== "null" ? [parsed.origin] : [];
  } catch {
    return [];
  }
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
  private hasUnsavedRendererDrafts = false;
  private readonly pendingWindowMessages = new Map<string, unknown>();
  private waitingForWindowLoad: BrowserWindowLike | null = null;
  private stopped = false;
  private connectedOnce = false;
  private readonly router: NotificationRouter;
  private readonly logger: DesktopLogger;
  private readonly hostStore: DesktopHostStore | null;
  private readonly sshTunnel: SshTunnelManager | null;
  private readonly defaultWsPort: number;
  private loadedRendererUrl: string | null = null;
  private lastBroadcastWindow: BrowserWindowLike | null = null;
  private lastBroadcastStatus: DesktopStatusPayload | null = null;
  private lastDockBadge: string | null = null;
  private wakeReconnect: (() => void) | null = null;
  private connectLoop: Promise<void> | null = null;
  private localLoopGen = 0;
  private closeSubscription: (() => Promise<void>) | null = null;
  private resolveInitialStatusWait: (() => void) | null = null;
  private hostSnapshotSeq = 0;
  private sshState: SshTunnelStatusUpdate | null = null;
  private hostTransitionQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: AnyProjectsDesktopShellOptions) {
    this.logger = options.logger ?? silentLogger;
    this.defaultWsPort = options.defaultWsPort ?? DEFAULT_DAEMON_WS_PORT;
    this.hostStore = options.hostStore ?? null;
    this.sshTunnel = this.hostStore
      ? (options.createSshTunnelManager?.((update) => this.handleSshTunnelUpdate(update)) ??
        new SshTunnelManager({
          onStateChange: (update) => this.handleSshTunnelUpdate(update),
        }))
      : null;
    this.router = new NotificationRouter({
      locale: () => this.locale,
      host: options.host.notifications,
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
    const ensureDaemonPromise = !this.isRemoteHostActive() ? this.runEnsureDaemon() : null;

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

    app.on("before-quit", () => {
      this.quitting = true;
      this.clearHiddenWindowUnloadTimer();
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
    if (this.isRemoteHostActive()) {
      await this.activateActiveRemoteHost();
      if ((!this.tray || !this.options.startHidden) && !this.stopped) {
        this.openWindow();
      }
      return true;
    }
    const ensureResult = await (ensureDaemonPromise ?? this.runEnsureDaemon());
    if (!ensureResult.ok) {
      this.tray?.setOffline(`daemon: ${ensureResult.error}`);
    }
    if (this.stopped || this.isRemoteHostActive()) {
      return true;
    }
    const initialStatusSettled = new Promise<void>((resolve) => {
      this.resolveInitialStatusWait = resolve;
    });
    this.startLocalConnectLoop();
    if (!this.tray || !this.options.startHidden) {
      await initialStatusSettled;
      if (!this.stopped && !this.isRemoteHostActive()) {
        this.openWindow();
      }
    } else if (this.options.auto && !this.options.disablePolling) {
      void initialStatusSettled.then(() => this.checkUpdates(false));
    }
    return true;
  }

  private async runEnsureDaemon(): Promise<
    { readonly ok: true } | { readonly ok: false; readonly error: string }
  > {
    try {
      await this.options.daemon.ensureRunning(await this.options.buildLaunchConfig());
      return { ok: true };
    } catch (error) {
      const message = describeError(error);
      this.logger.error(`failed to start daemon: ${message}`);
      return { ok: false, error: message };
    }
  }

  /** 実行中のターンを中断せずにデーモンを起動する。 */
  async ensureDaemon(): Promise<boolean> {
    const result = await this.runEnsureDaemon();
    if (!result.ok) {
      this.tray?.setOffline(`daemon: ${result.error}`);
      return false;
    }
    return true;
  }

  openWindow(): void {
    this.clearHiddenWindowUnloadTimer();
    if (this.options.auto && !this.options.disablePolling) void this.checkUpdates(false);
    const existing = this.window;
    if (existing && !existing.isDestroyed()) {
      existing.show();
      existing.focus();
      return;
    }
    const baseUrl = this.options.resolveRendererUrl(this.status);
    const rendererUrl = this.isRemoteHostActive() ? buildRemoteBootRendererUrl(baseUrl) : baseUrl;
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
    this.loadedRendererUrl = rendererUrl;
    this.lastBroadcastWindow = null;
    this.lastBroadcastStatus = null;
    this.hasUnsavedRendererDrafts = false;
    this.clearPendingWindowMessages();
    window.loadURL(rendererUrl).catch((error: unknown) => {
      this.logger.error(`failed to load renderer: ${describeError(error)}`);
    });
    window.show();
    window.focus();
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
      this.hiddenWindowUnloadMs === null ||
      typeof targetWindow.destroy !== "function"
    ) {
      return;
    }
    this.hiddenWindowUnloadTimer = setTimeout(() => {
      this.hiddenWindowUnloadTimer = undefined;
      if (this.stopped || this.quitting || this.hasUnsavedRendererDrafts) {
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
      this.hasUnsavedRendererDrafts = false;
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
      this.isRemoteHostActive() ||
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
      );
      if (apply && !this.stopped && !this.isRemoteHostActive() && auto.details.autoApplyLocalBuilds)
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
      this.isRemoteHostActive() ||
      this.stopped
    ) {
      return null;
    }
    const result = await this.options.updater.runUpdate(version, idleOnly);
    if (result.outcome === "completed") {
      const auto = this.options.auto;
      const relaunch =
        auto &&
        (auto.details.source === "github_release" ||
          auto.details.bootBuildId !== auto.details.buildId);
      await auto?.completed().catch((error) => this.logger.warn(String(error)));
      this.availableVersion = null;
      this.setUpdateState({ kind: "none" });
      this.logger.info(`updated daemon to v${version}`);
      if (relaunch) {
        const image =
          process.platform === "win32"
            ? auto?.windowsExecutable
            : process.platform === "linux"
              ? process.env["APPIMAGE"]
              : undefined;
        if (image) this.options.host.app.relaunch?.({ execPath: image, args: [] });
        else this.options.host.app.relaunch?.();
        await this.quitUi();
      } else if (auto) {
        this.loadedRendererUrl = null;
        this.applyStatus(result.status);
      }
    } else {
      if (result.outcome === "cancelled" && result.reason === "no_longer_idle") {
        this.options.auto?.resetIdle();
      } else {
        this.options.auto?.failed(result.outcome === "failed" ? result.message : undefined);
      }
      this.setUpdateState({ kind: "available", version });
      this.logger.warn(`update to v${version} ${result.outcome}: ${JSON.stringify(result)}`);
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
  async quitUi(): Promise<void> {
    this.quitting = true;
    await this.dispose();
    this.options.host.app.quit();
  }

  /** Drains gracefully (never silently interrupting turns), stops the daemon, then quits. */
  async stopDaemonAndQuit(): Promise<DesktopActionResult> {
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
      await this.options.daemon.kickstart({ kill: true });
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
    const endpoint = this.resolveActiveEndpoint(activeHostId);
    return {
      hosts,
      activeHostId,
      endpoint,
      snapshotSeq: this.hostSnapshotSeq,
    };
  }

  async selectHost(hostId: string): Promise<DesktopHostMutationResult> {
    if (!this.hostStore) {
      if (hostId === LOCAL_DESKTOP_HOST_ID) {
        return { ok: true, hostId, snapshot: this.getHostsSnapshot() };
      }
      return { ok: false, message: "Remote hosts are not configured in this desktop shell." };
    }
    const hostStore = this.hostStore;
    const previousHostId = hostStore.getActiveHostId();
    const result = hostStore.selectHost(hostId);
    if (!result.ok) {
      return { ok: false, message: result.error };
    }
    return this.enqueueHostTransition(async () => {
      if (this.stopped) {
        return { ok: false, message: "Desktop shell is shutting down." };
      }
      const currentActive = hostStore.getActiveHostId();
      if (currentActive !== hostId) {
        return { ok: true, hostId: currentActive, snapshot: this.getHostsSnapshot() };
      }
      if (hostId !== previousHostId || hostId !== LOCAL_DESKTOP_HOST_ID) {
        await this.transitionActiveHost(hostId);
      } else {
        this.hostSnapshotSeq += 1;
        this.syncTrayHostSwitcher();
        this.broadcastHosts();
      }
      return { ok: true, hostId: hostStore.getActiveHostId(), snapshot: this.getHostsSnapshot() };
    });
  }

  async upsertHost(input: UpsertDesktopHostInput): Promise<DesktopHostMutationResult> {
    if (!this.hostStore) {
      return { ok: false, message: "Remote hosts are not configured in this desktop shell." };
    }
    const hostStore = this.hostStore;
    const result = hostStore.upsertHost(input);
    if (!result.ok) {
      return { ok: false, message: result.error };
    }
    this.sshTunnel?.invalidateCachedToken(result.host.id);
    return this.enqueueHostTransition(async () => {
      if (this.stopped) {
        return { ok: false, message: "Desktop shell is shutting down." };
      }
      const activeHostId = hostStore.getActiveHostId();
      if (activeHostId === result.host.id) {
        await this.transitionActiveHost(activeHostId);
      } else {
        this.hostSnapshotSeq += 1;
        this.syncTrayHostSwitcher();
        this.broadcastHosts();
      }
      return { ok: true, hostId: result.host.id, snapshot: this.getHostsSnapshot() };
    });
  }

  async removeHost(hostId: string): Promise<DesktopHostMutationResult> {
    if (!this.hostStore) {
      return { ok: false, message: "Remote hosts are not configured in this desktop shell." };
    }
    const hostStore = this.hostStore;
    const result = hostStore.removeHost(hostId);
    if (!result.ok) {
      return { ok: false, message: result.error };
    }
    this.sshTunnel?.invalidateCachedToken(hostId);
    return this.enqueueHostTransition(async () => {
      if (this.stopped) {
        return { ok: false, message: "Desktop shell is shutting down." };
      }
      if (result.activeHostChanged && hostStore.getActiveHostId() === LOCAL_DESKTOP_HOST_ID) {
        await this.transitionActiveHost(LOCAL_DESKTOP_HOST_ID);
      } else {
        this.hostSnapshotSeq += 1;
        this.syncTrayHostSwitcher();
        this.broadcastHosts();
      }
      return {
        ok: true,
        hostId: hostStore.getActiveHostId(),
        snapshot: this.getHostsSnapshot(),
      };
    });
  }

  async reconnectHost(): Promise<DesktopHostMutationResult> {
    return this.enqueueHostTransition(async () => {
      if (this.stopped) {
        return { ok: false, message: "Desktop shell is shutting down." };
      }
      const activeHostId = this.getActiveHostId();
      if (activeHostId === LOCAL_DESKTOP_HOST_ID) {
        await this.ensureDaemon();
        if (this.stopped || this.isRemoteHostActive()) {
          return { ok: true, hostId: this.getActiveHostId(), snapshot: this.getHostsSnapshot() };
        }
        this.wakeReconnect?.();
        this.hostSnapshotSeq += 1;
        this.broadcastHosts();
        return { ok: true, hostId: activeHostId, snapshot: this.getHostsSnapshot() };
      }
      await this.activateActiveRemoteHost({ forceRefreshToken: true });
      return { ok: true, hostId: activeHostId, snapshot: this.getHostsSnapshot() };
    });
  }

  async handleTrayAction(id: TrayActionId): Promise<void> {
    const selectedHostId = parseSelectHostTrayAction(id);
    if (selectedHostId !== null) {
      await this.selectHost(selectedHostId);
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
    if (this.isRemoteHostActive()) {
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
    if (this.isRemoteHostActive()) {
      return;
    }
    this.tray?.setStatus(status);
    const pendingAttention = status.pendingPermissionCount + (status.pendingElicitationCount ?? 0);
    const nextBadge = pendingAttention > 0 ? String(pendingAttention) : "";
    if (this.lastDockBadge !== nextBadge) {
      this.lastDockBadge = nextBadge;
      this.options.host.app.dock?.setBadge(nextBadge);
    }
    const window = this.window;
    if (window && !window.isDestroyed()) {
      const nextUrl = this.options.resolveRendererUrl(status);
      if (this.loadedRendererUrl !== nextUrl) {
        this.loadedRendererUrl = nextUrl;
        window.loadURL(nextUrl).catch((error: unknown) => {
          this.logger.error(`failed to reload renderer: ${describeError(error)}`);
        });
      }
    }
    if (!wasOnline || !isSameDaemonStatus(previousStatus, status)) {
      this.broadcastStatus();
    }
    if (previousPort !== status.wsPort) {
      this.hostSnapshotSeq += 1;
      this.broadcastHosts();
    }
  }

  async dispose(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    clearInterval(this.updateTimer);
    this.clearHiddenWindowUnloadTimer();
    this.clearPendingWindowMessages();
    this.lastBroadcastWindow = null;
    this.lastBroadcastStatus = null;
    this.settleInitialStatusWait();
    await this.stopLocalConnectLoop();
    await this.sshTunnel?.dispose().catch(() => undefined);
    for (const channel of [
      DESKTOP_IPC_CHANNELS.checkForUpdates,
      DESKTOP_IPC_CHANNELS.setLocalePreference,
      DESKTOP_IPC_CHANNELS.setAutoApplyLocalBuilds,
      DESKTOP_IPC_CHANNELS.setUnsavedDraftState,
      DESKTOP_IPC_CHANNELS.getStatus,
      DESKTOP_IPC_CHANNELS.getLocalWsToken,
      DESKTOP_IPC_CHANNELS.getHosts,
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

  private isRemoteHostActive(): boolean {
    return this.getActiveHostId() !== LOCAL_DESKTOP_HOST_ID;
  }

  private resolveActiveEndpoint(activeHostId: string): DesktopActiveEndpoint {
    if (activeHostId === LOCAL_DESKTOP_HOST_ID || !this.hostStore) {
      const wsPort = this.status?.wsPort ?? this.defaultWsPort;
      return {
        hostId: LOCAL_DESKTOP_HOST_ID,
        hostName: LOCAL_DESKTOP_HOST_NAME,
        isLocal: true,
        wsUrl: `ws://127.0.0.1:${wsPort}/ws`,
        pairingToken: null,
        localToken: this.options.getLocalWsToken ? this.options.getLocalWsToken() : null,
        trustedWsOrigins: [],
        allowTailscaleWss: false,
        tunnelState: "not_applicable",
      };
    }

    const creds = this.hostStore.resolveCredentials(activeHostId);
    if (!creds) {
      const wsPort = this.status?.wsPort ?? this.defaultWsPort;
      return {
        hostId: LOCAL_DESKTOP_HOST_ID,
        hostName: LOCAL_DESKTOP_HOST_NAME,
        isLocal: true,
        wsUrl: `ws://127.0.0.1:${wsPort}/ws`,
        pairingToken: null,
        localToken: this.options.getLocalWsToken ? this.options.getLocalWsToken() : null,
        trustedWsOrigins: [],
        allowTailscaleWss: false,
        tunnelState: "not_applicable",
      };
    }

    const { host, token, tokenKind } = creds;
    if (host.transport.kind === "ws") {
      return {
        hostId: host.id,
        hostName: host.name,
        isLocal: false,
        wsUrl: host.transport.wsUrl,
        pairingToken: tokenKind === "pairing_token" ? token : null,
        localToken: tokenKind === "local_token" ? token : null,
        trustedWsOrigins: extractOrigin(host.transport.wsUrl),
        allowTailscaleWss: true,
        tunnelState: "not_applicable",
      };
    }

    const activeTunnel = this.sshState?.hostId === host.id ? this.sshState : null;
    const pairingToken = tokenKind === "pairing_token" ? token : null;
    const localToken =
      tokenKind === "local_token" ? token : (activeTunnel?.fetchedLocalToken ?? null);

    return {
      hostId: host.id,
      hostName: host.name,
      isLocal: false,
      wsUrl: activeTunnel?.wsUrl ?? null,
      pairingToken,
      localToken,
      trustedWsOrigins: [],
      allowTailscaleWss: false,
      tunnelState: activeTunnel?.state ?? "starting",
      ...(activeTunnel?.errorMessage ? { errorMessage: activeTunnel.errorMessage } : {}),
    };
  }

  private handleSshTunnelUpdate(update: SshTunnelStatusUpdate): void {
    if (this.stopped || this.getActiveHostId() !== update.hostId) {
      return;
    }
    this.sshState = update;
    this.hostSnapshotSeq += 1;
    this.syncTrayHostSwitcher();
    this.broadcastHosts();
  }

  private async activateActiveRemoteHost(
    options: { readonly forceRefreshToken?: boolean } = {},
  ): Promise<void> {
    if (!this.hostStore) {
      return;
    }
    const activeHostId = this.hostStore.getActiveHostId();
    if (activeHostId === LOCAL_DESKTOP_HOST_ID) {
      return;
    }
    const creds = this.hostStore.resolveCredentials(activeHostId);
    if (!creds) {
      return;
    }
    if (creds.host.transport.kind === "ssh" && this.sshTunnel) {
      this.sshState = {
        hostId: creds.host.id,
        state: "starting",
        wsUrl: null,
        fetchedLocalToken: null,
      };
      this.hostSnapshotSeq += 1;
      this.syncTrayHostSwitcher();
      this.broadcastHosts();
      await this.sshTunnel.activate(creds.host.id, creds.host.transport, {
        needAutoLocalToken: creds.token === null && creds.host.transport.fetchRemoteLocalToken,
        ...(options.forceRefreshToken ? { forceRefreshToken: true } : {}),
      });
      return;
    }
    this.sshState = null;
    await this.sshTunnel?.stop();
    this.hostSnapshotSeq += 1;
    this.syncTrayHostSwitcher();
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

  private async transitionActiveHost(hostId: string): Promise<void> {
    if (hostId === LOCAL_DESKTOP_HOST_ID) {
      this.sshState = null;
      await this.sshTunnel?.stop();
      if (this.stopped || this.isRemoteHostActive()) {
        return;
      }
      this.hostSnapshotSeq += 1;
      this.syncTrayHostSwitcher();
      if (this.status) {
        this.tray?.setStatus(this.status);
      }
      await this.ensureDaemon();
      if (this.stopped || this.isRemoteHostActive()) {
        return;
      }
      this.startLocalConnectLoop();
      this.broadcastHosts();
      return;
    }
    await this.stopLocalConnectLoop();
    if (this.stopped || this.getActiveHostId() !== hostId) {
      return;
    }
    if (this.lastDockBadge !== "") {
      this.lastDockBadge = "";
      this.options.host.app.dock?.setBadge("");
    }
    await this.activateActiveRemoteHost();
  }

  private syncTrayHostSwitcher(): void {
    if (!this.tray || !this.hostStore) {
      return;
    }
    const snapshot = this.getHostsSnapshot();
    const switcher: TrayHostSwitcherState = {
      hosts: snapshot.hosts.map((host) => ({
        id: host.id,
        name: host.name,
        isLocal: host.isLocal,
        detail: describeDesktopHostTransport(host.transport),
      })),
      activeHostId: snapshot.activeHostId,
      activeHostName: snapshot.endpoint.hostName,
      isRemote: !snapshot.endpoint.isLocal,
      tunnelState: snapshot.endpoint.tunnelState,
      ...(snapshot.endpoint.errorMessage ? { errorMessage: snapshot.endpoint.errorMessage } : {}),
    };
    this.tray.setHostSwitcher(switcher);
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
    if (!this.isRemoteHostActive()) {
      this.tray?.setOffline(reason);
      if (wasOnline) {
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
      projectId: target.projectId,
      threadId: target.threadId,
      notificationId: target.eventId,
    };
    this.sendToWindow(DESKTOP_IPC_CHANNELS.navigate, request);
  }

  private async setAuto(enabled: unknown): Promise<DesktopActionResult> {
    if (typeof enabled !== "boolean" || !this.options.auto || this.isRemoteHostActive())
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
      (_, hasUnsaved): DesktopActionResult => {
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
    ipcMain.handle(DESKTOP_IPC_CHANNELS.getLocalWsToken, () => {
      if (this.isRemoteHostActive()) {
        return this.resolveActiveEndpoint(this.getActiveHostId()).localToken;
      }
      return this.options.getLocalWsToken ? this.options.getLocalWsToken() : null;
    });
    ipcMain.handle(DESKTOP_IPC_CHANNELS.getHosts, () => this.getHostsSnapshot());
    ipcMain.handle(DESKTOP_IPC_CHANNELS.selectHost, (_event, hostId) =>
      typeof hostId === "string"
        ? this.selectHost(hostId)
        : ({ ok: false, message: "Invalid host ID." } satisfies DesktopHostMutationResult),
    );
    ipcMain.handle(DESKTOP_IPC_CHANNELS.upsertHost, (_event, input) =>
      typeof input === "object" && input !== null
        ? this.upsertHost(input as UpsertDesktopHostInput)
        : ({
            ok: false,
            message: "Invalid host configuration.",
          } satisfies DesktopHostMutationResult),
    );
    ipcMain.handle(DESKTOP_IPC_CHANNELS.removeHost, (_event, hostId) =>
      typeof hostId === "string"
        ? this.removeHost(hostId)
        : ({ ok: false, message: "Invalid host ID." } satisfies DesktopHostMutationResult),
    );
    ipcMain.handle(DESKTOP_IPC_CHANNELS.reconnectHost, () => this.reconnectHost());
    ipcMain.handle(DESKTOP_IPC_CHANNELS.pickRepositoryDirectories, (_event, options) =>
      this.pickRepositoryDirectories(options),
    );
    ipcMain.handle(DESKTOP_IPC_CHANNELS.drainAndInstallUpdate, (): DesktopActionResult => {
      const message = this.options.auto?.manualGuidance;
      if (message && !this.isRemoteHostActive()) return { ok: false, message };
      if (
        !this.availableVersion ||
        this.options.auto?.details.checking ||
        this.isRemoteHostActive()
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
        : new LaunchdAgentManager({ uid: options.uid, plistPath: paths.plistPath });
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
    control,
    service,
    applyUpdate: options.applyUpdate,
    ...(options.auto
      ? {
          validateUpdate: options.auto.validate.bind(options.auto),
          canRestartAfterFailure: () => options.auto?.canRestartAfterFailure ?? false,
        }
      : {}),
    requireVersionMatch: !!options.auto,
    matchesBuild: (status) => !options.auto || options.auto.matchesBuild(status),
    ...(options.rollbackUpdate ? { rollbackUpdate: options.rollbackUpdate } : {}),
    onProgress: (progress) => shell?.handleUpdateProgress(progress),
  });
  shell = new AnyProjectsDesktopShell({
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
