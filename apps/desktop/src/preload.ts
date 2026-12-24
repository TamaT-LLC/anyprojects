import type {
  DaemonStatusSnapshot,
  DesktopHostAttention,
  DesktopHostEndpoint,
  DesktopHostEvent,
  DesktopHostMutationResult,
  DesktopHostsSnapshot,
  DesktopNavigateRequest,
  UpdateDetails as SharedUpdateDetails,
  DesktopUpdateStatus as SharedUpdateStatus,
  UiLocalePreference,
  UpsertDesktopHostInput,
} from "@anyprojects/contracts";

// 手動更新の案内は Desktop のみで生成し、デーモンのプロトコルには載せない。
export type ManualUpdate = "apt" | "readonly" | "signature";
export type UpdateDetails = SharedUpdateDetails & { readonly manualUpdate?: ManualUpdate };
export type DesktopUpdateStatus = SharedUpdateStatus & UpdateDetails;

/**
 * Typed renderer bridge (Electron preload). This module must stay free of Node-only imports: it
 * only depends on structural `ipcRenderer` / `contextBridge` shapes so it can be bundled into a
 * sandboxed preload script.
 */

export const DESKTOP_BRIDGE_GLOBAL = "anyprojectsDesktop";

export const DESKTOP_IPC_CHANNELS = {
  getStatus: "anyprojects:desktop:get-status",
  getLocalWsToken: "anyprojects:desktop:get-local-ws-token",
  notifyHostEvent: "anyprojects:desktop:notify-host-event",
  reportHostAttention: "anyprojects:desktop:report-host-attention",
  getHosts: "anyprojects:desktop:get-hosts",
  connectHost: "anyprojects:desktop:connect-host",
  disconnectHost: "anyprojects:desktop:disconnect-host",
  getHostEndpoint: "anyprojects:desktop:get-host-endpoint",
  selectConnectedHost: "anyprojects:desktop:select-connected-host",
  selectHost: "anyprojects:desktop:select-host",
  upsertHost: "anyprojects:desktop:upsert-host",
  removeHost: "anyprojects:desktop:remove-host",
  reconnectHost: "anyprojects:desktop:reconnect-host",
  pickRepositoryDirectories: "anyprojects:desktop:pick-repository-directories",
  checkForUpdates: "anyprojects:desktop:check-for-updates",
  setLocalePreference: "anyprojects:desktop:locale",
  setAutoApplyLocalBuilds: "anyprojects:desktop:auto-apply-local-builds",
  setUnsavedDraftState: "anyprojects:desktop:set-unsaved-draft-state",
  drainAndInstallUpdate: "anyprojects:desktop:drain-and-install-update",
  cancelDrain: "anyprojects:desktop:cancel-drain",
  forceInterruptAndDrain: "anyprojects:desktop:force-interrupt-and-drain",
  /** main -> renderer: `DesktopStatusPayload` whenever daemon/update state changes. */
  status: "anyprojects:desktop:status",
  /** main -> renderer: `DesktopNavigateRequest` after a notification click. */
  navigate: "anyprojects:desktop:navigate",
  /** main -> renderer: `DesktopHostsSnapshot` whenever host list, active host, or SSH tunnel changes. */
  hostsChanged: "anyprojects:desktop:hosts-changed",
  /** main -> renderer: asks the renderer to open the desktop host manager dialog. */
  openHostsManager: "anyprojects:desktop:open-hosts-manager",
} as const;

export interface DesktopStatusPayload {
  readonly localePreference?: UiLocalePreference;
  readonly daemon: DaemonStatusSnapshot | null;
  readonly online: boolean;
  readonly update: DesktopUpdateStatus;
}

export type { DesktopNavigateRequest };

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
  readonly rendererSandboxed: boolean;
  readonly htmlFrameGuarded: boolean;
  getStatus(): Promise<DesktopStatusPayload>;
  getLocalWsToken(hostId: string): Promise<string | null>;
  notifyHostEvent(event: DesktopHostEvent): Promise<DesktopActionResult>;
  reportHostAttention(attention: DesktopHostAttention): Promise<DesktopActionResult>;
  getHosts(): Promise<DesktopHostsSnapshot>;
  connectHost(hostId: string): Promise<DesktopHostMutationResult>;
  disconnectHost(hostId: string): Promise<DesktopHostMutationResult>;
  getHostEndpoint(hostId: string): Promise<DesktopHostEndpoint | null>;
  selectConnectedHost(hostId: string, connectionGen: number): Promise<DesktopHostMutationResult>;
  selectHost(hostId: string): Promise<DesktopHostMutationResult>;
  upsertHost(input: UpsertDesktopHostInput): Promise<DesktopHostMutationResult>;
  removeHost(hostId: string): Promise<DesktopHostMutationResult>;
  reconnectHost(hostId?: string): Promise<DesktopHostMutationResult>;
  pickRepositoryDirectories(
    options?: DesktopDirectoryPickerOptions,
  ): Promise<DesktopDirectoryPickerResult>;
  checkForUpdates(): Promise<DesktopActionResult>;
  setLocalePreference?(preference: UiLocalePreference): Promise<DesktopActionResult>;
  setAutoApplyLocalBuilds(enabled: boolean): Promise<DesktopActionResult>;
  setUnsavedDraftState?(hasUnsavedDrafts: boolean): Promise<DesktopActionResult>;
  drainAndInstallUpdate(): Promise<DesktopActionResult>;
  cancelDrain(): Promise<DesktopActionResult>;
  forceInterruptAndDrain(reason?: string): Promise<DesktopActionResult>;
  onStatus(listener: (status: DesktopStatusPayload) => void): () => void;
  onNavigate(listener: (request: DesktopNavigateRequest) => void): () => void;
  onHostsChanged(listener: (snapshot: DesktopHostsSnapshot) => void): () => void;
  onOpenHostsManager(listener: () => void): () => void;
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

export function sandboxDisabledByEnv(value: string | undefined) {
  const flag = value?.trim();
  return !!flag && flag !== "0";
}

export function rendererSandboxed(runtime: {
  sandboxed?: boolean;
  argv: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
}) {
  return (
    runtime.sandboxed === true &&
    !sandboxDisabledByEnv(runtime.env["ELECTRON_DISABLE_SANDBOX"]) &&
    !runtime.argv.some((arg) => arg === "--no-sandbox" || arg === "--anyprojects-unsafe-renderer")
  );
}

export const HTML_FRAME_GUARD_ARG = "--anyprojects-html-frame-guard";

export function htmlFrameGuarded(
  runtime: Parameters<typeof rendererSandboxed>[0] & { platform: string },
) {
  return (
    runtime.platform === "darwin" &&
    rendererSandboxed(runtime) &&
    runtime.argv.includes(HTML_FRAME_GUARD_ARG)
  );
}

export function createDesktopBridge(ipc: IpcRendererLike): AnyProjectsDesktopBridge {
  return {
    rendererSandboxed: rendererSandboxed(process),
    htmlFrameGuarded: htmlFrameGuarded(process),
    getStatus: () => ipc.invoke(DESKTOP_IPC_CHANNELS.getStatus) as Promise<DesktopStatusPayload>,
    getLocalWsToken: (hostId) =>
      ipc.invoke(DESKTOP_IPC_CHANNELS.getLocalWsToken, hostId) as Promise<string | null>,
    notifyHostEvent: (event) =>
      ipc.invoke(DESKTOP_IPC_CHANNELS.notifyHostEvent, event) as Promise<DesktopActionResult>,
    reportHostAttention: (attention) =>
      ipc.invoke(
        DESKTOP_IPC_CHANNELS.reportHostAttention,
        attention,
      ) as Promise<DesktopActionResult>,
    getHosts: () => ipc.invoke(DESKTOP_IPC_CHANNELS.getHosts) as Promise<DesktopHostsSnapshot>,
    connectHost: (id) =>
      ipc.invoke(DESKTOP_IPC_CHANNELS.connectHost, id) as Promise<DesktopHostMutationResult>,
    disconnectHost: (id) =>
      ipc.invoke(DESKTOP_IPC_CHANNELS.disconnectHost, id) as Promise<DesktopHostMutationResult>,
    getHostEndpoint: (id) =>
      ipc.invoke(DESKTOP_IPC_CHANNELS.getHostEndpoint, id) as Promise<DesktopHostEndpoint | null>,
    selectConnectedHost: (hostId, connectionGen) =>
      ipc.invoke(
        DESKTOP_IPC_CHANNELS.selectConnectedHost,
        hostId,
        connectionGen,
      ) as Promise<DesktopHostMutationResult>,
    selectHost: (hostId) =>
      ipc.invoke(DESKTOP_IPC_CHANNELS.selectHost, hostId) as Promise<DesktopHostMutationResult>,
    upsertHost: (input) =>
      ipc.invoke(DESKTOP_IPC_CHANNELS.upsertHost, input) as Promise<DesktopHostMutationResult>,
    removeHost: (hostId) =>
      ipc.invoke(DESKTOP_IPC_CHANNELS.removeHost, hostId) as Promise<DesktopHostMutationResult>,
    reconnectHost: (hostId) =>
      ipc.invoke(DESKTOP_IPC_CHANNELS.reconnectHost, hostId) as Promise<DesktopHostMutationResult>,
    pickRepositoryDirectories: (options) =>
      ipc.invoke(
        DESKTOP_IPC_CHANNELS.pickRepositoryDirectories,
        options,
      ) as Promise<DesktopDirectoryPickerResult>,
    checkForUpdates: () =>
      ipc.invoke(DESKTOP_IPC_CHANNELS.checkForUpdates) as Promise<DesktopActionResult>,
    setLocalePreference: (value: UiLocalePreference) =>
      ipc.invoke(DESKTOP_IPC_CHANNELS.setLocalePreference, value) as Promise<DesktopActionResult>,
    setAutoApplyLocalBuilds: (enabled: boolean) =>
      ipc.invoke(
        DESKTOP_IPC_CHANNELS.setAutoApplyLocalBuilds,
        enabled,
      ) as Promise<DesktopActionResult>,
    setUnsavedDraftState: (hasUnsavedDrafts: boolean) =>
      ipc.invoke(
        DESKTOP_IPC_CHANNELS.setUnsavedDraftState,
        hasUnsavedDrafts,
      ) as Promise<DesktopActionResult>,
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
    onHostsChanged: (listener) => subscribe(ipc, DESKTOP_IPC_CHANNELS.hostsChanged, listener),
    onOpenHostsManager: (listener) =>
      subscribe<unknown>(ipc, DESKTOP_IPC_CHANNELS.openHostsManager, () => listener()),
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
