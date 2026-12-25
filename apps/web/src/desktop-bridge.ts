import {
  type DesktopHostAttention,
  type DesktopHostEndpoint,
  type DesktopHostEvent,
  type DesktopHostMutationResult,
  type DesktopHostsSnapshot,
  type DesktopHostTransport,
  type DesktopNavigateRequest,
  type DesktopUpdateStatus,
  describeDesktopHostTransport,
  LOCAL_DESKTOP_HOST_NAME,
  type UpsertDesktopHostInput,
} from "@anyprojects/contracts";
import { t as tr } from "./i18n/index.js";

export const DESKTOP_REMOTE_BOOT_QUERY_PARAM = "desktopRemote";

export interface DesktopHostsBridge {
  notifyHostEvent?(event: DesktopHostEvent): Promise<{ ok: boolean }>;
  reportHostAttention?(value: DesktopHostAttention): Promise<{ ok: boolean }>;
  onNavigate?(listener: (request: DesktopNavigateRequest) => void): () => void;
  getLocalWsToken(hostId: string): Promise<string | null>;
  getHosts(): Promise<DesktopHostsSnapshot>;
  connectHost(hostId: string): Promise<DesktopHostMutationResult>;
  disconnectHost(hostId: string): Promise<DesktopHostMutationResult>;
  getHostEndpoint(hostId: string): Promise<DesktopHostEndpoint | null>;
  selectConnectedHost(hostId: string, connectionGen: number): Promise<DesktopHostMutationResult>;
  selectHost(hostId: string): Promise<DesktopHostMutationResult>;
  upsertHost(input: UpsertDesktopHostInput): Promise<DesktopHostMutationResult>;
  removeHost(hostId: string): Promise<DesktopHostMutationResult>;
  reconnectHost(hostId?: string): Promise<DesktopHostMutationResult>;
  onHostsChanged(listener: (snapshot: DesktopHostsSnapshot) => void): () => void;
  onOpenHostsManager(listener: () => void): () => void;
}

/** Returns the desktop host-switching bridge when running inside the Electron shell. */
export function getDesktopHostsBridge(): DesktopHostsBridge | null {
  if (typeof window === "undefined") {
    return null;
  }
  const raw = (window as { anyprojectsDesktop?: Partial<DesktopHostsBridge> }).anyprojectsDesktop;
  if (
    !raw ||
    typeof raw.getHosts !== "function" ||
    typeof raw.selectHost !== "function" ||
    typeof raw.upsertHost !== "function" ||
    typeof raw.removeHost !== "function" ||
    typeof raw.reconnectHost !== "function" ||
    typeof raw.onHostsChanged !== "function" ||
    typeof raw.onOpenHostsManager !== "function"
  ) {
    return null;
  }
  return raw as DesktopHostsBridge;
}

/** `true` when Electron launched the renderer targeting a non-local host via IPC handoff. */
export function hasDesktopRemoteBootParam(search?: string): boolean {
  const rawSearch =
    search !== undefined
      ? search
      : typeof window !== "undefined" && window.location
        ? window.location.search
        : "";
  if (!rawSearch) {
    return false;
  }
  return new URLSearchParams(rawSearch).get(DESKTOP_REMOTE_BOOT_QUERY_PARAM) === "1";
}

interface UpdateBridge {
  getStatus(): Promise<{ update: DesktopUpdateStatus }>;
  onStatus(handler: (value: { update: DesktopUpdateStatus }) => void): () => void;
  checkForUpdates(): Promise<unknown>;
  setAutoApplyLocalBuilds(enabled: boolean): Promise<unknown>;
  drainAndInstallUpdate(): Promise<{ readonly ok: boolean; readonly message?: string }>;
}
export function getUpdateBridge() {
  const api =
    typeof window === "undefined"
      ? null
      : (window as { anyprojectsDesktop?: UpdateBridge }).anyprojectsDesktop;
  return api &&
    typeof api.getStatus === "function" &&
    typeof api.onStatus === "function" &&
    typeof api.checkForUpdates === "function" &&
    typeof api.setAutoApplyLocalBuilds === "function" &&
    typeof api.drainAndInstallUpdate === "function"
    ? api
    : null;
}

/** Notifies the Electron shell whether the renderer currently holds unsaved drafts. */
export function reportDesktopUnsavedDraftState(hasUnsavedDrafts: boolean): void {
  if (typeof window === "undefined") {
    return;
  }
  const api = (
    window as {
      anyprojectsDesktop?: { setUnsavedDraftState?(hasUnsavedDrafts: boolean): Promise<unknown> };
    }
  ).anyprojectsDesktop;
  if (typeof api?.setUnsavedDraftState === "function") {
    void api.setUnsavedDraftState(hasUnsavedDrafts).catch(() => undefined);
  }
}

/** Localizes the built-in local host display name while preserving custom remote names. */
export function formatDesktopHostDisplayName(host: {
  readonly isLocal: boolean;
  readonly name: string;
}): string {
  if (host.isLocal && host.name === LOCAL_DESKTOP_HOST_NAME) {
    return tr("This Mac");
  }
  return host.name;
}

/** Localizes the local daemon transport label while preserving remote SSH/WS descriptors. */
export function formatDesktopHostTransportLabel(transport: DesktopHostTransport): string {
  if (transport.kind === "local") {
    return tr("Local daemon");
  }
  return describeDesktopHostTransport(transport);
}
