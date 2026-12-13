import { homedir, userInfo } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  type BrowserWindowLike,
  type ConfirmRequest,
  createAnyProjectsDesktopShell,
  type DesktopLogger,
  type ElectronAppLike,
  type ElectronHost,
  type IpcMainLike,
} from "./electron-shell.js";
import type { NativeNotificationSpec, NotificationHost } from "./notifications.js";
import type { TrayActionId, TrayHost, TrayMenuItem, TrayPresentation } from "./tray.js";

/**
 * Thin Electron runtime entry. `electron` is loaded dynamically so this workspace typechecks,
 * lints and tests on Linux CI without the Electron binary; only the structural subset below is
 * used.
 */

const ELECTRON_MODULE_ID = "electron";

interface ElectronMenuTemplateItem {
  readonly type?: "separator";
  readonly label?: string;
  readonly enabled?: boolean;
  readonly click?: () => void;
}

interface ElectronTrayLike {
  setTitle(title: string): void;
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
    getAppPath(): string;
    readonly isPackaged: boolean;
  };
  readonly ipcMain: IpcMainLike;
  readonly BrowserWindow: new (options: Record<string, unknown>) => BrowserWindowLike;
  readonly Tray: new (image: unknown) => ElectronTrayLike;
  readonly Menu: { buildFromTemplate(template: ElectronMenuTemplateItem[]): unknown };
  readonly nativeImage: { createEmpty(): unknown };
  readonly Notification: (new (
    options: Record<string, unknown>,
  ) => ElectronNotificationLike) & {
    isSupported(): boolean;
  };
  readonly dialog: {
    showMessageBox(options: Record<string, unknown>): Promise<{ readonly response: number }>;
  };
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
  const tray = new electron.Tray(electron.nativeImage.createEmpty());
  return {
    render(presentation: TrayPresentation, onAction) {
      tray.setTitle(presentation.title || "AnyProjects");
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

export function createElectronHost(electron: ElectronModuleLike): ElectronHost {
  return {
    app: electron.app,
    ipcMain: electron.ipcMain,
    notifications: createElectronNotificationHost(electron),
    createWindow: ({ preloadPath, title }) =>
      new electron.BrowserWindow({
        title,
        width: 1280,
        height: 860,
        show: false,
        webPreferences: {
          preload: preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      }),
    createTray: () => createElectronTrayHost(electron),
    async confirm(request: ConfirmRequest) {
      const { response } = await electron.dialog.showMessageBox({
        type: "warning",
        message: request.message,
        detail: request.detail,
        buttons: [request.confirmLabel, "Cancel"],
        defaultId: 1,
        cancelId: 1,
      });
      return response === 0;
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

/** Starts the desktop shell inside the Electron main process (macOS only). */
export async function main(): Promise<void> {
  if (process.platform !== "darwin") {
    consoleLogger.error("the AnyProjects desktop shell currently supports macOS (launchd) only");
    process.exitCode = 1;
    return;
  }
  const electron = await loadElectron();
  const appPath = electron.app.getAppPath();
  const env = process.env;
  const { shell } = createAnyProjectsDesktopShell({
    host: createElectronHost(electron),
    homeDir: homedir(),
    uid: userInfo().uid,
    electronExecutablePath: process.execPath,
    serverEntryPath: env["ANYPROJECTS_SERVER_ENTRY"] ?? path.join(appPath, "server", "cli.js"),
    preloadPath: path.join(appPath, "desktop", "preload.cjs"),
    rendererBaseUrl:
      env["ANYPROJECTS_RENDERER_URL"] ??
      pathToFileURL(path.join(appPath, "web", "index.html")).toString(),
    applyUpdate: async (version) => {
      throw new Error(`no update installer configured for v${version}`);
    },
    env,
    startHidden: env["ANYPROJECTS_START_HIDDEN"] === "1",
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
