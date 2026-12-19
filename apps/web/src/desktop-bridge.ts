import type {
  DesktopHostMutationResult,
  DesktopHostsSnapshot,
  UpsertDesktopHostInput,
} from "@anyprojects/contracts";

export const DESKTOP_REMOTE_BOOT_QUERY_PARAM = "desktopRemote";

export interface DesktopHostsBridge {
  getHosts(): Promise<DesktopHostsSnapshot>;
  selectHost(hostId: string): Promise<DesktopHostMutationResult>;
  upsertHost(input: UpsertDesktopHostInput): Promise<DesktopHostMutationResult>;
  removeHost(hostId: string): Promise<DesktopHostMutationResult>;
  reconnectHost(): Promise<DesktopHostMutationResult>;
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
