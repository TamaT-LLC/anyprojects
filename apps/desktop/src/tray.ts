import type { DaemonStatusSnapshot } from "@anyprojects/contracts";

/**
 * Tray residency. `buildTrayPresentation` is a pure function of the daemon status and update
 * state; `TrayController` pushes the result into a host-injected `TrayHost` (Electron `Tray`).
 */

export type TrayActionId =
  | "open_window"
  | "start_daemon"
  | "restart_daemon"
  | "drain_and_update"
  | "cancel_drain"
  | "force_interrupt_drain"
  | "quit_ui"
  | "stop_daemon_and_quit";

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

export type TrayUpdateState =
  | { readonly kind: "none" }
  | { readonly kind: "available"; readonly version: string }
  | { readonly kind: "in_progress"; readonly version: string; readonly stage: string };

export interface TrayState {
  readonly connection: TrayConnection;
  readonly update: TrayUpdateState;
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

function statusItems(connection: TrayConnection): TrayMenuItem[] {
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

function daemonItems(state: TrayState): TrayMenuItem[] {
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
      ? `Drain & Install Update (v${update.version})`
      : "Drain & Install Update";
  return [
    action(
      "restart_daemon",
      restartable ? "Restart Server Daemon" : "Restart Server Daemon (busy)",
      restartable,
    ),
    action("drain_and_update", drainLabel, running && update.kind === "available"),
  ];
}

export function buildTrayMenu(state: TrayState): TrayMenuItem[] {
  return [
    action("open_window", "Open AnyProjects Window"),
    SEPARATOR,
    ...statusItems(state.connection),
    SEPARATOR,
    ...daemonItems(state),
    SEPARATOR,
    action("quit_ui", "Quit UI (Keep Daemon Running)"),
    action("stop_daemon_and_quit", "Stop Daemon & Quit", state.update.kind !== "in_progress"),
  ];
}

export function buildTrayPresentation(state: TrayState): TrayPresentation {
  const pending =
    state.connection.kind === "online" ? pendingAttentionCount(state.connection.status) : 0;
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
  if (a.kind !== b.kind) {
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

  update(patch: Partial<TrayState>): void {
    if (this.disposed) {
      return;
    }
    const nextConnection = patch.connection ?? this.state.connection;
    const nextUpdate = patch.update ?? this.state.update;
    if (
      isSameTrayConnection(this.state.connection, nextConnection) &&
      isSameTrayUpdate(this.state.update, nextUpdate)
    ) {
      return;
    }
    this.state = { connection: nextConnection, update: nextUpdate };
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
