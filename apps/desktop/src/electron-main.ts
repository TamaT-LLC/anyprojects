import { existsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AutoUpdater, bundleRoot, readBuild } from "./auto-updater.js";
import { runCommand } from "./command-runner.js";
import {
  type BrowserWindowLike,
  type ConfirmRequest,
  createAnyProjectsDesktopShell,
  type DesktopLogger,
  type ElectronAppLike,
  type ElectronHost,
  type FrameNavigation,
  type IpcMainLike,
  type WebContentsLike,
} from "./electron-shell.js";
import type { SafeStorageLike } from "./host-store.js";
import { defaultAppDataDir } from "./launchd.js";
import type { NativeNotificationSpec, NotificationHost } from "./notifications.js";
import { HTML_FRAME_GUARD_ARG, sandboxDisabledByEnv } from "./preload.js";
import type { TrayActionId, TrayHost, TrayMenuItem, TrayPresentation } from "./tray.js";
import { type ElectronNativeImageFactoryLike, loadTrayNativeImage } from "./tray-icon.js";
import { createUpdateLogger } from "./update-logger.js";

/**
 * Thin Electron runtime entry. `electron` is loaded dynamically so this workspace typechecks,
 * lints and tests on Linux CI without the Electron binary; only the structural subset below is
 * used.
 */

const ELECTRON_MODULE_ID = "electron";

interface ElectronMenuTemplateItem {
  readonly role?: string;
  readonly submenu?: ElectronMenuTemplateItem[];
  readonly type?: "separator";
  readonly label?: string;
  readonly enabled?: boolean;
  readonly click?: () => void;
}

interface ElectronTrayLike {
  setTitle?(title: string): void;
  setToolTip(tooltip: string): void;
  setContextMenu(menu: unknown): void;
  destroy(): void;
}

interface ElectronNotificationLike {
  on(event: "click", listener: () => void): void;
  show(): void;
}

interface ElectronModuleLike {
  readonly app: ElectronAppLike & {
    readonly commandLine?: { hasSwitch(name: string): boolean };
    setAppUserModelId?(id: string): void;
    getAppPath(): string;
    readonly isPackaged: boolean;
    readonly dock?: { setIcon(icon: string): void };
  };
  readonly ipcMain: IpcMainLike;
  readonly BrowserWindow: new (options: Record<string, unknown>) => BrowserWindowLike;
  readonly Tray: new (image: unknown) => ElectronTrayLike;
  readonly Menu: {
    buildFromTemplate(template: ElectronMenuTemplateItem[]): unknown;
    setApplicationMenu?(menu: unknown): void;
  };
  readonly nativeImage: ElectronNativeImageFactoryLike;
  readonly Notification: (new (
    options: Record<string, unknown>,
  ) => ElectronNotificationLike) & {
    isSupported(): boolean;
  };
  readonly dialog: {
    showMessageBox(options: Record<string, unknown>): Promise<{ readonly response: number }>;
    showOpenDialog(
      windowOrOptions: BrowserWindowLike | Record<string, unknown>,
      options?: Record<string, unknown>,
    ): Promise<{ readonly canceled: boolean; readonly filePaths: readonly string[] }>;
  };
  readonly shell?: {
    openExternal(url: string): Promise<void>;
  };
  readonly safeStorage?: SafeStorageLike;
}

/**
 * Only the packaged renderer `file:` HTML entrypoint or the exact dev-server `http(s)` origin
 * may navigate inside a preload-attached `BrowserWindow`.
 */
export function isTrustedAppNavigationUrl(
  targetUrl: string,
  allowedUrl: string | undefined,
): boolean {
  if (!allowedUrl) {
    return false;
  }
  let target: URL;
  let allowed: URL;
  try {
    target = new URL(targetUrl);
    allowed = new URL(allowedUrl);
  } catch {
    return false;
  }
  if (allowed.protocol === "file:") {
    return target.protocol === "file:" && target.pathname === allowed.pathname;
  }
  if (allowed.protocol === "http:" || allowed.protocol === "https:") {
    return (
      target.protocol === allowed.protocol &&
      target.origin === allowed.origin &&
      target.origin !== "null"
    );
  }
  return false;
}

export function isSafeExternalUrl(targetUrl: string): boolean {
  try {
    const parsed = new URL(targetUrl);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

const MAX_FRAME_DEPTH = 256;

export function allowFrameNavigation(details: FrameNavigation): boolean {
  // メインフレームは既存の will-navigate が判定する。
  if (details.isMainFrame) return true;
  const { frame, url } = details;
  if (frame && !frame.parent) return false;
  if (url === "about:srcdoc") return true;
  if (!frame) return false;

  let depth = 0;
  for (let current: FrameNavigation["frame"] = frame; current; current = current.parent) {
    if (++depth > MAX_FRAME_DEPTH) return false;
    if (/^about:srcdoc(?:[?#]|$)/i.test(current.url.trim())) return false;
  }
  if (frame.parent && frame.parent.parent !== null) return true;
  if (url === "about:blank") return true;
  try {
    const { protocol, hostname } = new URL(url);
    return (
      (protocol === "http:" || protocol === "https:") &&
      (hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1")
    );
  } catch {
    return false;
  }
}

function attachWindowNavigationGuards(
  webContents: WebContentsLike,
  allowedUrl: string | undefined,
  shell: ElectronModuleLike["shell"] | undefined,
): void {
  const openInExternalBrowser = (url: string): void => {
    if (shell && isSafeExternalUrl(url)) {
      void shell.openExternal(url).catch(() => undefined);
    }
  };
  webContents.setWindowOpenHandler?.((details) => {
    openInExternalBrowser(details.url);
    return { action: "deny" };
  });
  // ガード登録に失敗したウィンドウには renderer を読み込ませない。
  if (!webContents.on) throw new Error("Missing WebContents navigation events");
  webContents.on("will-frame-navigate", (details) => {
    if (!allowFrameNavigation(details)) details.preventDefault();
  });
  webContents.on("will-navigate", (event, url) => {
    if (!isTrustedAppNavigationUrl(url, allowedUrl)) {
      event.preventDefault();
      openInExternalBrowser(url);
    }
  });
  webContents.on("will-redirect", (event, url) => {
    if (!isTrustedAppNavigationUrl(url, allowedUrl)) {
      event.preventDefault();
    }
  });
}

function toMenuTemplate(
  items: readonly TrayMenuItem[],
  onAction: (id: TrayActionId) => void,
): ElectronMenuTemplateItem[] {
  return items.map((item): ElectronMenuTemplateItem => {
    if (item.kind === "separator") {
      return { type: "separator" };
    }
    if (item.kind === "status") {
      return { label: item.label, enabled: false };
    }
    return { label: item.label, enabled: item.enabled, click: () => onAction(item.id) };
  });
}

function createElectronTrayHost(electron: ElectronModuleLike): TrayHost {
  const icon =
    process.platform === "linux" ? resolveAppIconPath(electron.app.getAppPath()) : undefined;
  const { image, hasIcon } = icon
    ? { image: icon, hasIcon: true }
    : loadTrayNativeImage(electron.nativeImage, electron.app.getAppPath());
  const tray = new electron.Tray(image);
  return {
    render(presentation: TrayPresentation, onAction) {
      tray.setTitle?.(hasIcon ? "" : presentation.title || "AnyProjects");
      tray.setToolTip(presentation.tooltip);
      tray.setContextMenu(
        electron.Menu.buildFromTemplate(toMenuTemplate(presentation.menu, onAction)),
      );
    },
    destroy() {
      tray.destroy();
    },
  };
}

function createElectronNotificationHost(electron: ElectronModuleLike): NotificationHost {
  return {
    isSupported: () => electron.Notification.isSupported(),
    show(spec: NativeNotificationSpec, handlers) {
      const notification = new electron.Notification({
        title: spec.title,
        ...(spec.subtitle ? { subtitle: spec.subtitle } : {}),
        body: spec.body,
        silent: spec.silent,
        urgency: spec.urgency,
        timeoutType: spec.urgency === "critical" ? "never" : "default",
      });
      notification.on("click", handlers.onClick);
      notification.show();
    },
  };
}

function resolveAppIconPath(appPath: string): string | undefined {
  const candidate = path.join(appPath, "web", "anyprojects.png");
  return existsSync(candidate) ? candidate : undefined;
}

export function createElectronHost(electron: ElectronModuleLike): ElectronHost {
  const icon = resolveAppIconPath(electron.app.getAppPath());
  return {
    app: electron.app,
    ipcMain: electron.ipcMain,
    notifications: createElectronNotificationHost(electron),
    createWindow: ({ preloadPath, title, allowedUrl }) => {
      const win = new electron.BrowserWindow({
        ...(icon ? { icon } : {}),
        title,
        width: 1280,
        height: 860,
        show: false,
        webPreferences: {
          preload: preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          ...(electron.app.commandLine?.hasSwitch("no-sandbox") ||
          sandboxDisabledByEnv(process.env["ELECTRON_DISABLE_SANDBOX"])
            ? { additionalArguments: ["--anyprojects-unsafe-renderer"] }
            : process.platform === "darwin"
              ? { additionalArguments: [HTML_FRAME_GUARD_ARG] }
              : {}),
        },
      });
      attachWindowNavigationGuards(win.webContents, allowedUrl, electron.shell);
      return win;
    },
    createTray: () => {
      if (icon) {
        try {
          electron.app.dock?.setIcon(icon);
        } catch (error) {
          consoleLogger.warn(`failed to set dock icon from ${icon}: ${String(error)}`);
        }
      }
      return createElectronTrayHost(electron);
    },
    async confirm(request: ConfirmRequest) {
      const { response } = await electron.dialog.showMessageBox({
        type: "warning",
        message: request.message,
        detail: request.detail,
        buttons: [request.confirmLabel, request.cancelLabel ?? "Cancel"],
        defaultId: 1,
        cancelId: 1,
      });
      return response === 0;
    },
    async pickDirectories(request) {
      const properties: string[] = ["openDirectory"];
      if (request.multiple) {
        properties.push("multiSelections");
      }
      const dialogOptions: Record<string, unknown> = {
        properties,
        ...(request.title ? { title: request.title } : {}),
        ...(request.defaultPath && existsSync(request.defaultPath)
          ? { defaultPath: request.defaultPath }
          : {}),
      };
      const result =
        request.parentWindow && !request.parentWindow.isDestroyed()
          ? await electron.dialog.showOpenDialog(request.parentWindow, dialogOptions)
          : await electron.dialog.showOpenDialog(dialogOptions);
      return {
        cancelled: result.canceled,
        paths: result.canceled ? [] : [...result.filePaths],
      };
    },
  };
}

const consoleLogger: DesktopLogger = {
  info: (message) => console.info(`[anyprojects-desktop] ${message}`),
  warn: (message) => console.warn(`[anyprojects-desktop] ${message}`),
  error: (message) => console.error(`[anyprojects-desktop] ${message}`),
};

async function loadElectron(): Promise<ElectronModuleLike> {
  const specifier: string = ELECTRON_MODULE_ID;
  const loaded: unknown = await import(specifier);
  const candidate = (loaded as { default?: unknown }).default ?? loaded;
  return candidate as ElectronModuleLike;
}

async function hasLinuxTray() {
  try {
    const result = await runCommand(
      "gdbus",
      [
        "call",
        "--session",
        "--dest",
        "org.kde.StatusNotifierWatcher",
        "--object-path",
        "/StatusNotifierWatcher",
        "--method",
        "org.freedesktop.DBus.Properties.Get",
        "org.kde.StatusNotifierWatcher",
        "IsStatusNotifierHostRegistered",
      ],
      { timeoutMs: 2000 },
    );
    return result.exitCode === 0 && result.stdout.includes("<true>");
  } catch {
    return false;
  }
}
export async function main(): Promise<void> {
  if (
    process.platform !== "darwin" &&
    process.platform !== "linux" &&
    process.platform !== "win32"
  ) {
    consoleLogger.error(
      "the AnyProjects desktop shell currently supports macOS, Linux and Windows",
    );
    process.exitCode = 1;
    return;
  }
  const electron = await loadElectron();
  if (process.platform === "win32") electron.app.setAppUserModelId?.("com.tamat.anyprojects");
  if (process.platform === "linux" || process.platform === "win32") {
    await electron.app.whenReady();
    electron.Menu.setApplicationMenu?.(
      electron.Menu.buildFromTemplate([
        { label: "AnyProjects", submenu: [{ role: "quit" }] },
        { role: "editMenu" },
        { role: "viewMenu" },
        { role: "windowMenu" },
      ]),
    );
  }
  const appPath = electron.app.getAppPath();
  const env = process.env;
  const root = bundleRoot(process.execPath);
  const dataDir = defaultAppDataDir(homedir());
  const updateLogger = createUpdateLogger(dataDir);
  let auto: AutoUpdater | undefined;
  if (
    root &&
    appPath ===
      path.join(root, process.platform !== "darwin" ? "resources/app" : "Contents/Resources/app") &&
    !env["ANYPROJECTS_SERVER_ENTRY"] &&
    !env["ANYPROJECTS_RENDERER_URL"]
  ) {
    try {
      auto = new AutoUpdater({
        root,
        dataDir,
        updateLogger,
        boot: await readBuild(root),
        repo: env["ANYPROJECTS_UPDATE_REPO"] ?? "TamaT-LLC/anyprojects",
        arch: process.arch,
      });
    } catch (error) {
      updateLogger("initialization-failed", { root, error });
      consoleLogger.warn(String(error));
    }
  }
  const rawHiddenUnloadMs = env["ANYPROJECTS_HIDDEN_WINDOW_UNLOAD_MS"];
  const hiddenWindowUnloadMs =
    rawHiddenUnloadMs !== undefined && /^\d+$/.test(rawHiddenUnloadMs)
      ? Number.parseInt(rawHiddenUnloadMs, 10) === 0
        ? null
        : Number.parseInt(rawHiddenUnloadMs, 10)
      : undefined;
  const { shell } = createAnyProjectsDesktopShell({
    dataDir,
    updateLogger,
    host: {
      ...createElectronHost(electron),
      ...(process.platform === "linux" ? { trayAvailable: hasLinuxTray } : {}),
    },
    homeDir: homedir(),
    uid: userInfo().uid,
    electronExecutablePath: process.execPath,
    serverEntryPath: env["ANYPROJECTS_SERVER_ENTRY"] ?? path.join(appPath, "server", "cli.js"),
    preloadPath: path.join(appPath, "desktop", "preload.cjs"),
    rendererBaseUrl:
      env["ANYPROJECTS_RENDERER_URL"] ??
      pathToFileURL(path.join(appPath, "web", "index.html")).toString(),
    ...(auto
      ? {
          auto,
          disablePolling: env["ANYPROJECTS_DISABLE_AUTO_UPDATE"] === "1",
          rollbackUpdate: auto.rollback.bind(auto),
        }
      : {}),
    applyUpdate: async (version) => {
      if (!auto) throw new Error("Updates unavailable outside packaged builds");
      await auto.apply(version);
    },
    env,
    safeStorage: electron.safeStorage ?? null,
    startHidden: env["ANYPROJECTS_START_HIDDEN"] === "1",
    ...(hiddenWindowUnloadMs !== undefined ? { hiddenWindowUnloadMs } : {}),
    logger: consoleLogger,
  });
  await shell.start();
}

/** `process.type` is `"browser"` only in the Electron main process (not Node, not the daemon). */
function isElectronMainProcess(): boolean {
  return (process as { readonly type?: string }).type === "browser";
}

if (isElectronMainProcess()) {
  main().catch((error: unknown) => {
    consoleLogger.error(`desktop shell failed to start: ${String(error)}`);
    process.exitCode = 1;
  });
}
