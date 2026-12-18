import type { DaemonStatusSnapshot } from "@anyprojects/contracts";

/**
 * Typed renderer bridge (Electron preload). This module must stay free of Node-only imports: it
 * only depends on structural `ipcRenderer` / `contextBridge` shapes so it can be bundled into a
 * sandboxed preload script.
 */

export const DESKTOP_BRIDGE_GLOBAL = "anyprojectsDesktop";

export const DESKTOP_IPC_CHANNELS = {
  getStatus: "anyprojects:desktop:get-status",
  getLocalWsToken: "anyprojects:desktop:get-local-ws-token",
  pickRepositoryDirectories: "anyprojects:desktop:pick-repository-directories",
  drainAndInstallUpdate: "anyprojects:desktop:drain-and-install-update",
  cancelDrain: "anyprojects:desktop:cancel-drain",
  forceInterruptAndDrain: "anyprojects:desktop:force-interrupt-and-drain",
  /** main -> renderer: `DesktopStatusPayload` whenever daemon/update state changes. */
  status: "anyprojects:desktop:status",
  /** main -> renderer: `DesktopNavigateRequest` after a notification click. */
  navigate: "anyprojects:desktop:navigate",
} as const;

export type DesktopUpdateStatus =
  | { readonly kind: "none" }
  | { readonly kind: "available"; readonly version: string }
  | { readonly kind: "in_progress"; readonly version: string; readonly stage: string };

export interface DesktopStatusPayload {
  readonly daemon: DaemonStatusSnapshot | null;
  readonly online: boolean;
  readonly update: DesktopUpdateStatus;
}

export interface DesktopNavigateRequest {
  readonly projectId: string | null;
  readonly threadId: string | null;
  readonly notificationId: string;
}

export interface DesktopActionResult {
  readonly ok: boolean;
  readonly message?: string;
}

export interface DesktopDirectoryPickerOptions {
  readonly defaultPath?: string;
  readonly multiple?: boolean;
  readonly title?: string;
}

export interface DesktopDirectoryPickerResult {
  readonly cancelled: boolean;
  readonly paths: readonly string[];
  readonly error?: boolean;
}

/** API exposed to the renderer as `window.anyprojectsDesktop`. */
export interface AnyProjectsDesktopBridge {
  getStatus(): Promise<DesktopStatusPayload>;
  getLocalWsToken(): Promise<string | null>;
  pickRepositoryDirectories(
    options?: DesktopDirectoryPickerOptions,
  ): Promise<DesktopDirectoryPickerResult>;
  drainAndInstallUpdate(): Promise<DesktopActionResult>;
  cancelDrain(): Promise<DesktopActionResult>;
  forceInterruptAndDrain(reason?: string): Promise<DesktopActionResult>;
  onStatus(listener: (status: DesktopStatusPayload) => void): () => void;
  onNavigate(listener: (request: DesktopNavigateRequest) => void): () => void;
}

type IpcListener = (event: unknown, payload: unknown) => void;

export interface IpcRendererLike {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(channel: string, listener: IpcListener): unknown;
  removeListener(channel: string, listener: IpcListener): unknown;
}

export interface ContextBridgeLike {
  exposeInMainWorld(key: string, api: unknown): void;
}

function subscribe<T>(
  ipc: IpcRendererLike,
  channel: string,
  listener: (payload: T) => void,
): () => void {
  const wrapped: IpcListener = (_event, payload) => listener(payload as T);
  ipc.on(channel, wrapped);
  return () => {
    ipc.removeListener(channel, wrapped);
  };
}

export function createDesktopBridge(ipc: IpcRendererLike): AnyProjectsDesktopBridge {
  return {
    getStatus: () => ipc.invoke(DESKTOP_IPC_CHANNELS.getStatus) as Promise<DesktopStatusPayload>,
    getLocalWsToken: () =>
      ipc.invoke(DESKTOP_IPC_CHANNELS.getLocalWsToken) as Promise<string | null>,
    pickRepositoryDirectories: (options) =>
      ipc.invoke(
        DESKTOP_IPC_CHANNELS.pickRepositoryDirectories,
        options,
      ) as Promise<DesktopDirectoryPickerResult>,
    drainAndInstallUpdate: () =>
      ipc.invoke(DESKTOP_IPC_CHANNELS.drainAndInstallUpdate) as Promise<DesktopActionResult>,
    cancelDrain: () => ipc.invoke(DESKTOP_IPC_CHANNELS.cancelDrain) as Promise<DesktopActionResult>,
    forceInterruptAndDrain: (reason) =>
      ipc.invoke(
        DESKTOP_IPC_CHANNELS.forceInterruptAndDrain,
        reason,
      ) as Promise<DesktopActionResult>,
    onStatus: (listener) => subscribe(ipc, DESKTOP_IPC_CHANNELS.status, listener),
    onNavigate: (listener) => subscribe(ipc, DESKTOP_IPC_CHANNELS.navigate, listener),
  };
}

/** Preload entry: `exposeDesktopBridge(contextBridge, ipcRenderer)`. */
export function exposeDesktopBridge(
  contextBridge: ContextBridgeLike,
  ipc: IpcRendererLike,
): AnyProjectsDesktopBridge {
  const bridge = createDesktopBridge(ipc);
  contextBridge.exposeInMainWorld(DESKTOP_BRIDGE_GLOBAL, bridge);
  return bridge;
}
