import { readFileSync } from "node:fs";
import path from "node:path";
import {
  type DaemonStatusSnapshot,
  type DesktopNotificationEvent,
  LOCAL_WS_TOKEN_PREFIX,
  LOCAL_WS_TOKEN_QUERY_PARAM,
} from "@anyprojects/contracts";
import { DEFAULT_DAEMON_WS_PORT } from "./constants.js";
import { ControlClient, type ControlClientError, type DaemonControl } from "./control-client.js";
import {
  defaultAppDataDir,
  defaultLaunchAgentPaths,
  type LaunchAgentConfig,
  LaunchdAgentManager,
} from "./launchd.js";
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
import { type TrayActionId, TrayController, type TrayHost, type TrayUpdateState } from "./tray.js";
import {
  createLaunchdServiceController,
  type DaemonServiceController,
  DrainSafeUpdateCoordinator,
  type UpdateProgress,
  type UpdateResult,
} from "./updater.js";

/**
 * Electron main-process wiring. Every Electron API is reached through the structural
 * `ElectronHost` interface so this module typechecks and unit-tests without the `electron`
 * package; `electron-main.ts` adapts the real module at runtime.
 */

export const DEFAULT_RECONNECT_DELAY_MS = 2_000;
export const LOCAL_WS_TOKEN_FILE_NAME = "local-ws.token";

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

export interface WebContentsLike {
  send(channel: string, payload: unknown): void;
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
  isDestroyed(): boolean;
  loadURL(url: string): Promise<void>;
  on(event: "close", listener: (event: PreventableEvent) => void): void;
  readonly webContents: WebContentsLike;
}

export interface ElectronAppLike {
  whenReady(): Promise<unknown>;
  on(event: "before-quit" | "activate" | "window-all-closed", listener: () => void): void;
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
  readonly host: ElectronHost;
  readonly control: DaemonControl & { close?(): Promise<void> };
  readonly daemon: DesktopDaemonService;
  readonly buildLaunchConfig: () => Promise<LaunchAgentConfig>;
  readonly updater: DrainSafeUpdateCoordinator;
  readonly preloadPath: string;
  readonly resolveRendererUrl: (status: DaemonStatusSnapshot | null) => string;
  readonly getLocalWsToken?: () => string | null;
  readonly startHidden?: boolean;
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
  url.searchParams.set("port", String(wsPort));
  if (typeof localWsToken === "string" && localWsToken.length > 0) {
    url.searchParams.set(LOCAL_WS_TOKEN_QUERY_PARAM, localWsToken);
  } else {
    url.searchParams.delete(LOCAL_WS_TOKEN_QUERY_PARAM);
  }
  return url.toString();
}

export class AnyProjectsDesktopShell {
  private window: BrowserWindowLike | null = null;
  private tray: TrayController | null = null;
  private status: DaemonStatusSnapshot | null = null;
  private online = false;
  private update: TrayUpdateState = { kind: "none" };
  private availableVersion: string | null = null;
  private quitting = false;
  private stopped = false;
  private connectedOnce = false;
  private readonly router: NotificationRouter;
  private readonly logger: DesktopLogger;
  private loadedRendererUrl: string | null = null;
  private lastDockBadge: string | null = null;
  private wakeReconnect: (() => void) | null = null;
  private connectLoop: Promise<void> | null = null;
  private closeSubscription: (() => Promise<void>) | null = null;
  private resolveInitialStatusWait: (() => void) | null = null;

  constructor(private readonly options: AnyProjectsDesktopShellOptions) {
    this.logger = options.logger ?? silentLogger;
    this.router = new NotificationRouter({
      host: options.host.notifications,
      onNavigate: (target) => this.navigateTo(target),
    });
  }

  get isQuitting(): boolean {
    return this.quitting;
  }

  get daemonStatus(): DaemonStatusSnapshot | null {
    return this.status;
  }

  get statusPayload(): DesktopStatusPayload {
    return { daemon: this.status, online: this.online, update: this.update };
  }

  /** Boots the UI shell. Returns `false` when another UI instance already owns the lock. */
  async start(): Promise<boolean> {
    const { app } = this.options.host;
    if (!app.requestSingleInstanceLock()) {
      app.quit();
      return false;
    }
    await app.whenReady();
    app.on("before-quit", () => {
      this.quitting = true;
    });
    app.on("activate", () => this.openWindow());
    // Hiding to the tray means windows are rarely closed, but never auto-quit when they are.
    app.on("window-all-closed", () => undefined);
    this.tray = new TrayController(this.options.host.createTray(), (id) => {
      void this.handleTrayAction(id);
    });
    this.registerIpc();
    await this.ensureDaemon();
    const initialStatusSettled = new Promise<void>((resolve) => {
      this.resolveInitialStatusWait = resolve;
    });
    this.connectLoop = this.runConnectLoop();
    if (!this.options.startHidden) {
      await initialStatusSettled;
      if (!this.stopped) {
        this.openWindow();
      }
    }
    return true;
  }

  /** Writes the LaunchAgent plist and bootstraps the daemon if it is not running. */
  async ensureDaemon(): Promise<boolean> {
    try {
      await this.options.daemon.ensureRunning(await this.options.buildLaunchConfig());
      return true;
    } catch (error) {
      this.logger.error(`failed to start daemon via launchd: ${describeError(error)}`);
      this.tray?.setOffline(`launchd: ${describeError(error)}`);
      return false;
    }
  }

  openWindow(): void {
    const existing = this.window;
    if (existing && !existing.isDestroyed()) {
      existing.show();
      existing.focus();
      return;
    }
    const rendererUrl = this.options.resolveRendererUrl(this.status);
    const window = this.options.host.createWindow({
      preloadPath: this.options.preloadPath,
      title: "AnyProjects",
      allowedUrl: rendererUrl,
    });
    window.on("close", (event) => {
      // Closing the window only hides it: the launchd daemon (and its agents) keep running.
      if (!this.quitting) {
        event.preventDefault();
        window.hide();
      }
    });
    this.window = window;
    this.loadedRendererUrl = rendererUrl;
    window.loadURL(rendererUrl).catch((error: unknown) => {
      this.logger.error(`failed to load renderer: ${describeError(error)}`);
    });
    window.show();
    window.focus();
  }

  /** Called by the auto-update integration when a downloaded update is ready to install. */
  setAvailableUpdate(version: string | null): void {
    this.availableVersion = version;
    if (this.update.kind !== "in_progress") {
      this.setUpdateState(version ? { kind: "available", version } : { kind: "none" });
    }
  }

  async runUpdate(): Promise<UpdateResult | null> {
    const version = this.availableVersion;
    if (!version || this.options.updater.busy) {
      return null;
    }
    const result = await this.options.updater.runUpdate(version);
    if (result.outcome === "completed") {
      this.availableVersion = null;
      this.setUpdateState({ kind: "none" });
      this.logger.info(`updated daemon to v${version}`);
    } else {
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
      message: "Interrupt active agent turns?",
      detail: "In-flight turns are cancelled so the daemon can finish draining.",
      confirmLabel: "Interrupt Turns",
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

  /** Quits the UI process only; the daemon keeps running under launchd. */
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
      this.logger.warn(`launchctl bootout failed: ${describeError(error)}`);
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

  async handleTrayAction(id: TrayActionId): Promise<void> {
    switch (id) {
      case "open_window":
        this.openWindow();
        return;
      case "start_daemon":
        if (await this.ensureDaemon()) {
          this.wakeReconnect?.();
        }
        return;
      case "restart_daemon":
        await this.restartDaemon();
        return;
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
    this.router.route(event);
  }

  applyStatus(status: DaemonStatusSnapshot): void {
    this.status = status;
    this.online = true;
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
    this.broadcastStatus();
  }

  async dispose(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.settleInitialStatusWait();
    this.wakeReconnect?.();
    await this.closeSubscription?.().catch(() => undefined);
    await this.connectLoop?.catch(() => undefined);
    for (const channel of [
      DESKTOP_IPC_CHANNELS.getStatus,
      DESKTOP_IPC_CHANNELS.getLocalWsToken,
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

  private setOffline(reason: string): void {
    this.online = false;
    this.tray?.setOffline(reason);
    this.broadcastStatus();
  }

  private setUpdateState(update: TrayUpdateState): void {
    this.update = update;
    this.tray?.setUpdate(update);
    this.broadcastStatus();
  }

  private broadcastStatus(): void {
    const window = this.window;
    if (window && !window.isDestroyed()) {
      window.webContents.send(DESKTOP_IPC_CHANNELS.status, this.statusPayload);
    }
  }

  private navigateTo(target: NotificationNavigationTarget): void {
    this.openWindow();
    const request: DesktopNavigateRequest = {
      projectId: target.projectId,
      threadId: target.threadId,
      notificationId: target.eventId,
    };
    this.window?.webContents.send(DESKTOP_IPC_CHANNELS.navigate, request);
  }

  private registerIpc(): void {
    const { ipcMain } = this.options.host;
    ipcMain.handle(DESKTOP_IPC_CHANNELS.getStatus, () => this.statusPayload);
    ipcMain.handle(DESKTOP_IPC_CHANNELS.getLocalWsToken, () =>
      this.options.getLocalWsToken ? this.options.getLocalWsToken() : null,
    );
    ipcMain.handle(DESKTOP_IPC_CHANNELS.pickRepositoryDirectories, (_event, options) =>
      this.pickRepositoryDirectories(options),
    );
    ipcMain.handle(DESKTOP_IPC_CHANNELS.drainAndInstallUpdate, (): DesktopActionResult => {
      if (!this.availableVersion) {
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
  private async runConnectLoop(): Promise<void> {
    const delay = this.options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    while (!this.stopped) {
      try {
        this.applyStatus(await this.options.control.getStatus());
        this.settleInitialStatusWait();
        const cursorBeforeSubscribe = this.router.lastEventId;
        const subscription = await this.options.control.subscribeNotifications(
          (event) => this.handleNotification(event),
          (status) => this.applyStatus(status),
        );
        this.closeSubscription = () => subscription.close();
        let closeError: ControlClientError | null = null;
        try {
          // Poll after subscribing using the pre-subscribe cursor so pushes in between never skip backlog.
          if (!this.stopped) {
            await this.catchUpNotifications(cursorBeforeSubscribe);
          }
          if (!this.stopped) {
            closeError = await subscription.closed;
          }
        } finally {
          this.closeSubscription = null;
          await subscription.close().catch(() => undefined);
        }
        if (!this.stopped && !this.options.updater.busy) {
          this.setOffline(closeError ? closeError.message : "control socket closed");
        }
      } catch (error) {
        this.settleInitialStatusWait();
        this.closeSubscription = null;
        if (!this.stopped && !this.options.updater.busy) {
          this.setOffline(describeError(error));
        }
      }
      if (!this.stopped) {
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
  readonly applyUpdate: (version: string) => Promise<void>;
  readonly rollbackUpdate?: (version: string) => Promise<void>;
  readonly dataDir?: string;
  readonly wsPort?: number;
  readonly env?: EnvLike;
  readonly extraDaemonEnv?: Readonly<Record<string, string>>;
  readonly startHidden?: boolean;
  readonly logger?: DesktopLogger;
  readonly readLocalWsToken?: () => string | null;
}

export interface DesktopShellComponents {
  readonly shell: AnyProjectsDesktopShell;
  readonly control: ControlClient;
  readonly launchd: LaunchdAgentManager;
  readonly updater: DrainSafeUpdateCoordinator;
  readonly service: DaemonServiceController;
}

/** Production composition: launchd manager + control.sock client + drain updater + shell. */
export function createAnyProjectsDesktopShell(
  options: CreateDesktopShellOptions,
): DesktopShellComponents {
  const dataDir = options.dataDir ?? defaultAppDataDir(options.homeDir);
  const wsPort = options.wsPort ?? DEFAULT_DAEMON_WS_PORT;
  const getLocalWsToken = options.readLocalWsToken ?? (() => readLocalWsToken(dataDir));
  const paths = defaultLaunchAgentPaths(options.homeDir, dataDir, {
    uid: options.uid,
    platform: process.platform,
  });
  const launchd = new LaunchdAgentManager({ uid: options.uid, plistPath: paths.plistPath });
  const control = new ControlClient({ socketPath: paths.controlSocketPath });
  const buildLaunchConfig = async (): Promise<LaunchAgentConfig> => ({
    electronExecutablePath: options.electronExecutablePath,
    serverEntryPath: options.serverEntryPath,
    dataDir,
    wsPort,
    resolvedPath: await resolveLoginShellPath(options.env ? { env: options.env } : {}),
    stdoutPath: paths.stdoutPath,
    stderrPath: paths.stderrPath,
    ...(options.extraDaemonEnv ? { extraEnv: options.extraDaemonEnv } : {}),
  });
  const service = createLaunchdServiceController({
    manager: launchd,
    buildConfig: buildLaunchConfig,
  });
  let shell: AnyProjectsDesktopShell | null = null;
  const updater = new DrainSafeUpdateCoordinator({
    control,
    service,
    applyUpdate: options.applyUpdate,
    ...(options.rollbackUpdate ? { rollbackUpdate: options.rollbackUpdate } : {}),
    onProgress: (progress) => shell?.handleUpdateProgress(progress),
  });
  shell = new AnyProjectsDesktopShell({
    host: options.host,
    control,
    daemon: launchd,
    buildLaunchConfig,
    updater,
    preloadPath: options.preloadPath,
    resolveRendererUrl: (status) =>
      buildRendererUrl(options.rendererBaseUrl, status?.wsPort ?? wsPort, getLocalWsToken()),
    getLocalWsToken,
    ...(options.startHidden !== undefined ? { startHidden: options.startHidden } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  });
  return { shell, control, launchd, updater, service };
}
