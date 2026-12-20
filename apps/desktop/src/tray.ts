import {
  type DaemonStatusSnapshot,
  type DesktopTunnelState,
  LOCAL_DESKTOP_HOST_ID,
  type DesktopUpdateStatus as TrayUpdateState,
} from "@anyprojects/contracts";

/**
 * Tray residency. `buildTrayPresentation` is a pure function of the daemon status, update state,
 * and active host state; `TrayController` pushes the result into a host-injected `TrayHost`.
 */

export const TRAY_SELECT_HOST_PREFIX = "select_host:" as const;

export type TraySelectHostActionId = `${typeof TRAY_SELECT_HOST_PREFIX}${string}`;

export type TrayActionId =
  | "open_window"
  | "open_hosts"
  | "reconnect_host"
  | "start_daemon"
  | "restart_daemon"
  | "check_updates"
  | "toggle_auto"
  | "drain_and_update"
  | "cancel_drain"
  | "force_interrupt_drain"
  | "quit_ui"
  | "stop_daemon_and_quit"
  | TraySelectHostActionId;

export function formatSelectHostTrayAction(hostId: string): TraySelectHostActionId {
  return `${TRAY_SELECT_HOST_PREFIX}${hostId}`;
}

export function parseSelectHostTrayAction(id: TrayActionId): string | null {
  return id.startsWith(TRAY_SELECT_HOST_PREFIX) ? id.slice(TRAY_SELECT_HOST_PREFIX.length) : null;
}

export type TrayMenuItem =
  | {
      readonly kind: "action";
      readonly id: TrayActionId;
      readonly label: string;
      readonly enabled: boolean;
    }
  | { readonly kind: "status"; readonly id: string; readonly label: string }
  | { readonly kind: "separator" };

export type TrayConnection =
  | { readonly kind: "connecting" }
  | { readonly kind: "online"; readonly status: DaemonStatusSnapshot }
  | { readonly kind: "offline"; readonly reason?: string };

export type { TrayUpdateState };

export interface TrayHostOption {
  readonly id: string;
  readonly name: string;
  readonly isLocal: boolean;
  readonly detail?: string;
}

export interface TrayHostSwitcherState {
  readonly hosts: readonly TrayHostOption[];
  readonly activeHostId: string;
  readonly activeHostName: string;
  readonly isRemote: boolean;
  readonly tunnelState: DesktopTunnelState;
  readonly errorMessage?: string;
}

export interface TrayState {
  readonly connection: TrayConnection;
  readonly update: TrayUpdateState;
  readonly hostSwitcher?: TrayHostSwitcherState;
}

export type TraySeverity = "normal" | "attention" | "warning" | "offline";

export interface TrayPresentation {
  readonly title: string;
  readonly tooltip: string;
  /** Pending-permission count (dock/tray badge); `null` hides the badge. */
  readonly badge: string | null;
  readonly severity: TraySeverity;
  readonly menu: readonly TrayMenuItem[];
}

export const INITIAL_TRAY_STATE: TrayState = {
  connection: { kind: "connecting" },
  update: { kind: "none" },
};

const APP_NAME = "AnyProjects";
const SEPARATOR: TrayMenuItem = { kind: "separator" };

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function action(id: TrayActionId, label: string, enabled = true): TrayMenuItem {
  return { kind: "action", id, label, enabled };
}

function describeTitle(state: TrayState): string {
  const switcher = state.hostSwitcher;
  if (switcher?.isRemote) {
    if (switcher.tunnelState === "starting") {
      return "SSH…";
    }
    if (switcher.tunnelState === "error") {
      return "Remote!";
    }
    return "Remote";
  }
  const { connection } = state;
  if (connection.kind === "connecting") {
    return "…";
  }
  if (connection.kind === "offline") {
    return "Offline";
  }
  const { status } = connection;
  if (status.phase === "draining") {
    return "Draining…";
  }
  if (status.phase === "shutting_down") {
    return "Stopping…";
  }
  if (status.safeMode) {
    return "Safe Mode";
  }
  return status.activeWorkerCount > 0 ? `${status.activeWorkerCount}` : "";
}

function pendingAttentionCount(status: DaemonStatusSnapshot): number {
  return status.pendingPermissionCount + (status.pendingElicitationCount ?? 0);
}

function describeSeverity(state: TrayState): TraySeverity {
  const switcher = state.hostSwitcher;
  if (switcher?.isRemote) {
    return switcher.tunnelState === "error" ? "warning" : "normal";
  }
  const { connection } = state;
  if (connection.kind !== "online") {
    return connection.kind === "offline" ? "offline" : "normal";
  }
  if (connection.status.safeMode || connection.status.phase !== "running") {
    return "warning";
  }
  return pendingAttentionCount(connection.status) > 0 ? "attention" : "normal";
}

function describePhase(status: DaemonStatusSnapshot): string {
  switch (status.phase) {
    case "running":
      return status.safeMode ? "Safe Mode" : "Running";
    case "draining":
      return status.activeTurnCount === 0
        ? "Drain complete"
        : `Draining (waiting for ${plural(status.activeTurnCount, "turn")})`;
    case "shutting_down":
      return "Shutting down";
  }
}

function describeTooltip(state: TrayState): string {
  const switcher = state.hostSwitcher;
  if (switcher?.isRemote) {
    if (switcher.tunnelState === "starting") {
      return `${APP_NAME} — connecting to remote host ${switcher.activeHostName}…`;
    }
    if (switcher.tunnelState === "error") {
      const reason = switcher.errorMessage ? ` (${switcher.errorMessage})` : "";
      return `${APP_NAME} — remote host ${switcher.activeHostName} error${reason}`;
    }
    return `${APP_NAME} — Remote: ${switcher.activeHostName}`;
  }
  const { connection } = state;
  if (connection.kind === "connecting") {
    return `${APP_NAME} — connecting to daemon…`;
  }
  if (connection.kind === "offline") {
    const reason = connection.reason ? ` (${connection.reason})` : "";
    return `${APP_NAME} — daemon offline${reason}`;
  }
  const { status } = connection;
  const parts = [
    `${describePhase(status)} v${status.version}`,
    plural(status.activeWorkerCount, "active worker"),
    plural(status.activeTurnCount, "turn"),
  ];
  if (status.pendingPermissionCount > 0) {
    parts.push(`${plural(status.pendingPermissionCount, "permission")} pending`);
  }
  const elicitCount = status.pendingElicitationCount ?? 0;
  if (elicitCount > 0) {
    parts.push(`${plural(elicitCount, "question")} pending`);
  }
  return `${APP_NAME} — ${parts.join(" · ")}`;
}

function statusItems(state: TrayState): TrayMenuItem[] {
  const switcher = state.hostSwitcher;
  if (switcher?.isRemote) {
    const items: TrayMenuItem[] = [
      {
        kind: "status",
        id: "status.remote_host",
        label: `Remote Host: ${switcher.activeHostName}`,
      },
    ];
    if (switcher.tunnelState === "starting") {
      items.push({ kind: "status", id: "status.remote_tunnel", label: "Starting SSH tunnel…" });
    } else if (switcher.tunnelState === "connected") {
      items.push({ kind: "status", id: "status.remote_tunnel", label: "SSH tunnel connected" });
    } else if (switcher.tunnelState === "error") {
      items.push({
        kind: "status",
        id: "status.remote_tunnel",
        label: switcher.errorMessage
          ? `Connection error: ${switcher.errorMessage}`
          : "Connection error",
      });
    }
    return items;
  }
  const { connection } = state;
  if (connection.kind === "connecting") {
    return [{ kind: "status", id: "status.connection", label: "Connecting to daemon…" }];
  }
  if (connection.kind === "offline") {
    return [{ kind: "status", id: "status.connection", label: "Daemon Offline" }];
  }
  const { status } = connection;
  const elicitCount = status.pendingElicitationCount ?? 0;
  const countsLabel =
    elicitCount > 0
      ? `Active Workers: ${status.activeWorkerCount} · Turns: ${status.activeTurnCount} · Permissions: ${status.pendingPermissionCount} · Questions: ${elicitCount}`
      : `Active Workers: ${status.activeWorkerCount} · Turns: ${status.activeTurnCount} · Permissions: ${status.pendingPermissionCount}`;
  const items: TrayMenuItem[] = [
    { kind: "status", id: "status.phase", label: describePhase(status) },
    {
      kind: "status",
      id: "status.counts",
      label: countsLabel,
    },
  ];
  if (status.safeMode) {
    items.push({
      kind: "status",
      id: "status.safe_mode",
      label: "Safe Mode: automation paused after repeated crashes",
    });
  }
  return items;
}

function hostSwitcherItems(switcher: TrayHostSwitcherState | undefined): TrayMenuItem[] {
  if (!switcher) {
    return [];
  }
  const items: TrayMenuItem[] = [SEPARATOR, { kind: "status", id: "hosts.header", label: "Hosts" }];
  for (const host of switcher.hosts) {
    const active = host.id === switcher.activeHostId;
    const prefix = active ? "✓ " : "   ";
    const suffix = host.detail ? ` (${host.detail})` : "";
    items.push(
      action(formatSelectHostTrayAction(host.id), `${prefix}${host.name}${suffix}`, !active),
    );
  }
  items.push(action("open_hosts", "Manage Remote Hosts…"));
  return items;
}

function daemonItems(state: TrayState): TrayMenuItem[] {
  const switcher = state.hostSwitcher;
  if (switcher?.isRemote) {
    return [
      action("reconnect_host", "Reconnect Remote Host"),
      action(formatSelectHostTrayAction(LOCAL_DESKTOP_HOST_ID), "Switch to This Mac (Local)"),
    ];
  }
  const { connection, update } = state;
  const updating = update.kind === "in_progress";
  if (connection.kind !== "online") {
    return [action("start_daemon", "Start Server Daemon", !updating)];
  }
  const { status } = connection;
  if (updating) {
    return [action("drain_and_update", `Updating to v${update.version}… (${update.stage})`, false)];
  }
  if (status.phase === "draining") {
    return [
      action("cancel_drain", "Cancel Drain"),
      action(
        "force_interrupt_drain",
        `Interrupt ${plural(status.activeTurnCount, "Active Turn")} & Finish Drain`,
        status.activeTurnCount > 0,
      ),
    ];
  }
  const running = status.phase === "running";
  // Restarting kills in-flight turns, so it is only offered when nothing is running.
  const restartable = running && status.activeTurnCount === 0;
  const drainLabel =
    update.kind === "available"
      ? update.source === "local_bundle"
        ? "Apply New Local Build (Drain & Restart)"
        : `Update to v${update.version} (Drain & Restart)`
      : "Drain & Install Update";
  return [
    action(
      "restart_daemon",
      restartable ? "Restart Server Daemon" : "Restart Server Daemon (busy)",
      restartable,
    ),
    ...(update.bootVersion
      ? [
          action(
            "check_updates",
            update.checking ? "Checking…" : "Check for Updates…",
            !update.checking,
          ),
          action(
            "toggle_auto",
            `${update.autoApplyLocalBuilds ? "✓ " : ""}Auto-apply local builds when idle`,
          ),
          {
            kind: "status" as const,
            id: "update.version",
            label: `v${update.bootVersion} · ${update.bootBuildId}`,
          },
          ...(update.error
            ? [{ kind: "status" as const, id: "update.error", label: update.error.slice(0, 120) }]
            : []),
        ]
      : []),
    action(
      "drain_and_update",
      drainLabel,
      running && !update.checking && update.kind === "available",
    ),
  ];
}

export function buildTrayMenu(state: TrayState): TrayMenuItem[] {
  const isRemote = state.hostSwitcher?.isRemote === true;
  const quitItems: TrayMenuItem[] = isRemote
    ? [action("quit_ui", "Quit AnyProjects")]
    : [
        action("quit_ui", "Quit UI (Keep Daemon Running)"),
        action("stop_daemon_and_quit", "Stop Daemon & Quit", state.update.kind !== "in_progress"),
      ];
  return [
    action("open_window", "Open AnyProjects Window"),
    SEPARATOR,
    ...statusItems(state),
    ...hostSwitcherItems(state.hostSwitcher),
    SEPARATOR,
    ...daemonItems(state),
    SEPARATOR,
    ...quitItems,
  ];
}

export function buildTrayPresentation(state: TrayState): TrayPresentation {
  const pending =
    !state.hostSwitcher?.isRemote && state.connection.kind === "online"
      ? pendingAttentionCount(state.connection.status)
      : 0;
  return {
    title: describeTitle(state),
    tooltip: describeTooltip(state),
    badge: pending > 0 ? String(pending) : null,
    severity: describeSeverity(state),
    menu: buildTrayMenu(state),
  };
}

/** Host side of the tray (Electron `Tray` + `Menu`, or a fake in tests). */
export interface TrayHost {
  render(presentation: TrayPresentation, onAction: (id: TrayActionId) => void): void;
  destroy(): void;
}

function isSameDaemonStatus(a: DaemonStatusSnapshot, b: DaemonStatusSnapshot): boolean {
  return (
    a === b ||
    (a.phase === b.phase &&
      a.pid === b.pid &&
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
      a.pendingUpdateVersion === b.pendingUpdateVersion)
  );
}

function isSameTrayConnection(a: TrayConnection, b: TrayConnection): boolean {
  if (a === b) {
    return true;
  }
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === "connecting") {
    return true;
  }
  if (a.kind === "offline" && b.kind === "offline") {
    return a.reason === b.reason;
  }
  if (a.kind === "online" && b.kind === "online") {
    return isSameDaemonStatus(a.status, b.status);
  }
  return false;
}

function isSameTrayUpdate(a: TrayUpdateState, b: TrayUpdateState): boolean {
  if (a === b) {
    return true;
  }
  if (
    a.kind !== b.kind ||
    a.source !== b.source ||
    a.error !== b.error ||
    a.checking !== b.checking ||
    a.bootVersion !== b.bootVersion ||
    a.autoApplyLocalBuilds !== b.autoApplyLocalBuilds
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

function isSameHostSwitcher(
  a: TrayHostSwitcherState | undefined,
  b: TrayHostSwitcherState | undefined,
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  if (
    a.activeHostId !== b.activeHostId ||
    a.activeHostName !== b.activeHostName ||
    a.isRemote !== b.isRemote ||
    a.tunnelState !== b.tunnelState ||
    a.errorMessage !== b.errorMessage ||
    a.hosts.length !== b.hosts.length
  ) {
    return false;
  }
  for (let i = 0; i < a.hosts.length; i += 1) {
    const left = a.hosts[i];
    const right = b.hosts[i];
    if (
      !left ||
      !right ||
      left.id !== right.id ||
      left.name !== right.name ||
      left.isLocal !== right.isLocal ||
      left.detail !== right.detail
    ) {
      return false;
    }
  }
  return true;
}

export class TrayController {
  private state: TrayState = INITIAL_TRAY_STATE;
  private presentation: TrayPresentation = buildTrayPresentation(INITIAL_TRAY_STATE);
  private disposed = false;
  private readonly handleAction: (id: TrayActionId) => void;

  constructor(
    private readonly host: TrayHost,
    private readonly onAction: (id: TrayActionId) => void,
  ) {
    this.handleAction = (id) => {
      if (!this.disposed) {
        this.onAction(id);
      }
    };
    this.render();
  }

  get current(): TrayState {
    return this.state;
  }

  get currentPresentation(): TrayPresentation {
    return this.presentation;
  }

  setStatus(status: DaemonStatusSnapshot): void {
    this.update({ connection: { kind: "online", status } });
  }

  setOffline(reason?: string): void {
    this.update({ connection: reason ? { kind: "offline", reason } : { kind: "offline" } });
  }

  setUpdate(update: TrayUpdateState): void {
    this.update({ update });
  }

  setHostSwitcher(hostSwitcher: TrayHostSwitcherState | undefined): void {
    this.update(hostSwitcher ? { hostSwitcher } : {});
  }

  update(patch: Partial<TrayState>): void {
    if (this.disposed) {
      return;
    }
    const nextConnection = patch.connection ?? this.state.connection;
    const nextUpdate = patch.update ?? this.state.update;
    const nextHostSwitcher = "hostSwitcher" in patch ? patch.hostSwitcher : this.state.hostSwitcher;
    if (
      isSameTrayConnection(this.state.connection, nextConnection) &&
      isSameTrayUpdate(this.state.update, nextUpdate) &&
      isSameHostSwitcher(this.state.hostSwitcher, nextHostSwitcher)
    ) {
      return;
    }
    this.state = {
      connection: nextConnection,
      update: nextUpdate,
      ...(nextHostSwitcher ? { hostSwitcher: nextHostSwitcher } : {}),
    };
    this.render();
  }

  private render(): void {
    this.presentation = buildTrayPresentation(this.state);
    this.host.render(this.presentation, this.handleAction);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.host.destroy();
  }
}
