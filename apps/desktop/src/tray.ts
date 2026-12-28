import {
  type DaemonStatusSnapshot,
  type DesktopHostAttention,
  type DesktopHostsSnapshot,
  type DesktopTunnelState,
  describeDesktopHostTransport,
  LOCAL_DESKTOP_HOST_ID,
  type UiLocale,
  updateDeferralLabel,
} from "@anyprojects/contracts";
import type { DesktopUpdateStatus as TrayUpdateState } from "./preload.js";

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
  readonly connected: boolean;
  readonly attentionCount: number;
  readonly pendingApprovals: number;
  readonly pendingQuestions: number;
}

export interface TrayHostSwitcherState {
  readonly hosts: readonly TrayHostOption[];
  readonly activeHostId: string;
  readonly activeHostName: string;
  readonly isRemote: boolean;
  readonly tunnelState: DesktopTunnelState;
  readonly errorMessage?: string;
}

/** 表示ホストの情報だけを取り出し、トレイに認証情報を保持しない。 */
export function buildTrayHostSwitcher(
  snapshot: DesktopHostsSnapshot,
  attention: ReadonlyMap<string, DesktopHostAttention> = new Map(),
): TrayHostSwitcherState {
  return {
    hosts: snapshot.hosts.map((host) => {
      const connected =
        snapshot.connections?.some((c) => c.hostId === host.id && c.phase === "ready") ?? false;
      const counts = connected ? attention.get(host.id) : undefined;
      const pendingApprovals = counts?.pendingApprovals ?? 0;
      const pendingQuestions = counts?.pendingQuestions ?? 0;
      return {
        connected,
        pendingApprovals,
        pendingQuestions,
        attentionCount: pendingApprovals + pendingQuestions,
        id: host.id,
        name: host.name,
        isLocal: host.isLocal,
        detail: describeDesktopHostTransport(host.transport),
      };
    }),
    activeHostId: snapshot.activeHostId,
    activeHostName: snapshot.endpoint.hostName,
    isRemote: !snapshot.endpoint.isLocal,
    tunnelState: snapshot.endpoint.tunnelState,
    ...(snapshot.endpoint.errorMessage ? { errorMessage: snapshot.endpoint.errorMessage } : {}),
  };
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

function describeTitle(state: TrayState, locale: UiLocale = "en"): string {
  const switcher = state.hostSwitcher;
  if (switcher?.isRemote) {
    if (switcher.tunnelState === "starting") {
      return "SSH…";
    }
    if (switcher.tunnelState === "error") {
      return locale === "ja" ? "リモート！" : "Remote!";
    }
    return locale === "ja" ? "リモート" : "Remote";
  }
  const { connection } = state;
  if (connection.kind === "connecting") {
    return "…";
  }
  if (connection.kind === "offline") {
    return locale === "ja" ? "オフライン" : "Offline";
  }
  const { status } = connection;
  if (status.phase === "draining") {
    return locale === "ja" ? "処理完了待ち…" : "Draining…";
  }
  if (status.phase === "shutting_down") {
    return locale === "ja" ? "停止中…" : "Stopping…";
  }
  if (status.safeMode) {
    return locale === "ja" ? "セーフモード" : "Safe Mode";
  }
  return status.activeWorkerCount > 0 ? `${status.activeWorkerCount}` : "";
}

function pendingAttentionCount(status: DaemonStatusSnapshot): number {
  return status.pendingPermissionCount + (status.pendingElicitationCount ?? 0);
}

function describeSeverity(state: TrayState): TraySeverity {
  const switcher = state.hostSwitcher;
  if (switcher?.isRemote) {
    if (switcher.tunnelState === "error") return "warning";
    return switcher.hosts.some((h) => h.attentionCount > 0) ? "attention" : "normal";
  }
  const { connection } = state;
  if (connection.kind !== "online") {
    return connection.kind === "offline" ? "offline" : "normal";
  }
  if (connection.status.safeMode || connection.status.phase !== "running") {
    return "warning";
  }
  return switcher?.hosts.some((h) => h.attentionCount > 0) ||
    pendingAttentionCount(connection.status) > 0
    ? "attention"
    : "normal";
}

function describePhase(status: DaemonStatusSnapshot, locale: UiLocale = "en"): string {
  switch (status.phase) {
    case "running":
      return status.safeMode
        ? locale === "ja"
          ? "セーフモード"
          : "Safe Mode"
        : locale === "ja"
          ? "実行中"
          : "Running";
    case "draining":
      return status.activeTurnCount === 0
        ? locale === "ja"
          ? "処理完了"
          : "Drain complete"
        : locale === "ja"
          ? `処理完了待ち（残り ${status.activeTurnCount} ターン）`
          : `Draining (waiting for ${plural(status.activeTurnCount, "turn")})`;
    case "shutting_down":
      return locale === "ja" ? "終了中" : "Shutting down";
  }
}

function describeTooltip(state: TrayState, locale: UiLocale = "en"): string {
  const switcher = state.hostSwitcher;
  if (switcher?.isRemote) {
    if (switcher.tunnelState === "starting") {
      return locale === "ja"
        ? `${APP_NAME} — ${switcher.activeHostName} に接続中…`
        : `${APP_NAME} — connecting to remote host ${switcher.activeHostName}…`;
    }
    if (switcher.tunnelState === "error") {
      const reason = switcher.errorMessage ? ` (${switcher.errorMessage})` : "";
      return locale === "ja"
        ? `${APP_NAME} — ${switcher.activeHostName} の接続エラー${reason}`
        : `${APP_NAME} — remote host ${switcher.activeHostName} error${reason}`;
    }
    return locale === "ja"
      ? `${APP_NAME} — リモート：${switcher.activeHostName}`
      : `${APP_NAME} — Remote: ${switcher.activeHostName}`;
  }
  const { connection } = state;
  if (connection.kind === "connecting") {
    return locale === "ja"
      ? `${APP_NAME} — デーモンに接続中…`
      : `${APP_NAME} — connecting to daemon…`;
  }
  if (connection.kind === "offline") {
    const reason = connection.reason ? ` (${connection.reason})` : "";
    return locale === "ja"
      ? `${APP_NAME} — デーモンはオフラインです${reason}`
      : `${APP_NAME} — daemon offline${reason}`;
  }
  const { status } = connection;
  if (locale === "ja")
    return `${APP_NAME} — ${describePhase(status, locale)} v${status.version} · ${japaneseCounts(status)}`;
  const parts = [
    `${describePhase(status, locale)} v${status.version}`,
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

function japaneseCounts(status: DaemonStatusSnapshot) {
  return `稼働中の Worker ${status.activeWorkerCount} · ターン ${status.activeTurnCount} · 承認待ち ${status.pendingPermissionCount} · 質問 ${status.pendingElicitationCount ?? 0}`;
}
function statusItems(state: TrayState, locale: UiLocale = "en"): TrayMenuItem[] {
  const switcher = state.hostSwitcher;
  if (switcher?.isRemote) {
    const items: TrayMenuItem[] = [
      {
        kind: "status",
        id: "status.remote_host",
        label:
          locale === "ja"
            ? `リモートホスト：${switcher.activeHostName}`
            : `Remote Host: ${switcher.activeHostName}`,
      },
    ];
    if (switcher.tunnelState === "starting") {
      items.push({
        kind: "status",
        id: "status.remote_tunnel",
        label: locale === "ja" ? "SSH トンネルを開始中…" : "Starting SSH tunnel…",
      });
    } else if (switcher.tunnelState === "connected") {
      items.push({
        kind: "status",
        id: "status.remote_tunnel",
        label: locale === "ja" ? "SSH トンネル接続済み" : "SSH tunnel connected",
      });
    } else if (switcher.tunnelState === "error") {
      items.push({
        kind: "status",
        id: "status.remote_tunnel",
        label: switcher.errorMessage
          ? locale === "ja"
            ? `接続エラー：${switcher.errorMessage}`
            : `Connection error: ${switcher.errorMessage}`
          : locale === "ja"
            ? "接続エラー"
            : "Connection error",
      });
    }
    return items;
  }
  const { connection } = state;
  if (connection.kind === "connecting") {
    return [
      {
        kind: "status",
        id: "status.connection",
        label: locale === "ja" ? "デーモンに接続中…" : "Connecting to daemon…",
      },
    ];
  }
  if (connection.kind === "offline") {
    return [
      {
        kind: "status",
        id: "status.connection",
        label: locale === "ja" ? "デーモンはオフラインです" : "Daemon Offline",
      },
    ];
  }
  const { status } = connection;
  const elicitCount = status.pendingElicitationCount ?? 0;
  const countsLabel =
    locale === "ja"
      ? japaneseCounts(status)
      : elicitCount > 0
        ? `Active Workers: ${status.activeWorkerCount} · Turns: ${status.activeTurnCount} · Permissions: ${status.pendingPermissionCount} · Questions: ${elicitCount}`
        : `Active Workers: ${status.activeWorkerCount} · Turns: ${status.activeTurnCount} · Permissions: ${status.pendingPermissionCount}`;
  const items: TrayMenuItem[] = [
    { kind: "status", id: "status.phase", label: describePhase(status, locale) },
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
      label:
        locale === "ja"
          ? "セーフモード：クラッシュが続いたため自動実行を停止しました"
          : "Safe Mode: automation paused after repeated crashes",
    });
  }
  return items;
}

function hostSwitcherItems(
  switcher: TrayHostSwitcherState | undefined,
  locale: UiLocale = "en",
): TrayMenuItem[] {
  if (!switcher) {
    return [];
  }
  const items: TrayMenuItem[] = [
    SEPARATOR,
    { kind: "status", id: "hosts.header", label: locale === "ja" ? "ホスト" : "Hosts" },
  ];
  for (const host of switcher.hosts) {
    const active = host.id === switcher.activeHostId;
    const prefix = active ? "✓ " : "   ";
    const counts =
      locale === "ja"
        ? `承認 ${host.pendingApprovals}・質問 ${host.pendingQuestions}`
        : `${plural(host.pendingApprovals, "approval")} · ${plural(host.pendingQuestions, "question")}`;
    const suffix =
      (host.detail ? ` (${host.detail})` : "") +
      (host.connected
        ? ` — ${counts}`
        : host.isLocal
          ? locale === "ja"
            ? " — オフライン"
            : " — Offline"
          : "");
    items.push(
      action(formatSelectHostTrayAction(host.id), `${prefix}${host.name}${suffix}`, !active),
    );
  }
  items.push(
    action("open_hosts", locale === "ja" ? "リモートホストを管理…" : "Manage Remote Hosts…"),
  );
  return items;
}

const updateStageNames: Readonly<Record<string, string>> = {
  idle: "待機中",
  validating: "事前確認中",
  draining: "処理完了待ち",
  shutting_down: "終了中",
  applying: "適用中",
  restarting: "再起動中",
  verifying: "検証中",
  rolling_back: "以前のバージョンに復元中",
  recovering: "復旧中",
};
function daemonItems(state: TrayState, locale: UiLocale = "en"): TrayMenuItem[] {
  const switcher = state.hostSwitcher;
  if (switcher?.isRemote) {
    return [
      action(
        "reconnect_host",
        locale === "ja" ? "リモートホストに再接続" : "Reconnect Remote Host",
      ),
      action(
        formatSelectHostTrayAction(LOCAL_DESKTOP_HOST_ID),
        locale === "ja" ? "この Mac（ローカル）に切り替え" : "Switch to This Mac (Local)",
      ),
      ...daemonItems({ connection: state.connection, update: state.update }, locale).filter(
        (item) =>
          (item.kind === "status" && item.id === "update.reinstall") ||
          (item.kind === "action" &&
            ["check_updates", "drain_and_update", "cancel_drain", "toggle_auto"].includes(item.id)),
      ),
    ];
  }
  const { connection, update } = state;
  const updating = update.kind === "in_progress";
  // 復元に失敗すると、接続が切れたり最後の状態が draining のまま残ったりする。
  const reinstall: TrayMenuItem | null =
    update.kind === "available" && update.manualUpdate === "rollback_failed"
      ? {
          kind: "status",
          id: "update.reinstall",
          label:
            locale === "ja"
              ? "AnyProjects を再インストールしてください"
              : "Reinstall AnyProjects manually",
        }
      : null;
  if (connection.kind !== "online") {
    return [
      ...(reinstall ? [reinstall] : []),
      action("start_daemon", locale === "ja" ? "デーモンを起動" : "Start Server Daemon", !updating),
    ];
  }
  const { status } = connection;
  if (updating) {
    return [
      action(
        "drain_and_update",
        locale === "ja"
          ? `v${update.version} に更新中（${updateStageNames[update.stage] ?? update.stage}）`
          : `Updating to v${update.version}… (${update.stage})`,
        false,
      ),
    ];
  }
  if (status.phase === "draining") {
    return [
      ...(reinstall ? [reinstall] : []),
      action("cancel_drain", locale === "ja" ? "待機を解除" : "Cancel Drain"),
      action(
        "force_interrupt_drain",
        locale === "ja"
          ? `実行中の ${status.activeTurnCount} ターンを中断して待機を終了`
          : `Interrupt ${plural(status.activeTurnCount, "Active Turn")} & Finish Drain`,
        status.activeTurnCount > 0,
      ),
    ];
  }
  const running = status.phase === "running";
  // Restarting kills in-flight turns, so it is only offered when nothing is running.
  const restartable = running && status.activeTurnCount === 0;
  const manualLabel =
    update.kind === "available" && update.manualUpdate
      ? update.manualUpdate === "translocated"
        ? locale === "ja"
          ? "AnyProjects.app を /Applications に移動して更新"
          : "Move AnyProjects.app to /Applications to update"
        : update.manualUpdate === "apt"
          ? locale === "ja"
            ? `v${update.version} を apt または .deb で更新`
            : `v${update.version} available via apt or .deb`
          : locale === "ja"
            ? `v${update.version} は手動で更新してください`
            : `v${update.version} available for manual download`
      : null;
  const drainLabel =
    update.kind === "available"
      ? update.source === "local_bundle"
        ? locale === "ja"
          ? "処理完了後に新しいローカルビルドを適用して再起動"
          : "Apply New Local Build (Drain & Restart)"
        : locale === "ja"
          ? `処理完了後に v${update.version} に更新して再起動`
          : `Update to v${update.version} (Drain & Restart)`
      : locale === "ja"
        ? "処理完了後に更新をインストール"
        : "Drain & Install Update";
  return [
    action(
      "restart_daemon",
      restartable
        ? locale === "ja"
          ? "デーモンを再起動"
          : "Restart Server Daemon"
        : locale === "ja"
          ? "デーモンを再起動（処理中）"
          : "Restart Server Daemon (busy)",
      restartable,
    ),
    ...(update.bootVersion
      ? [
          action(
            "check_updates",
            update.checking
              ? locale === "ja"
                ? "確認中…"
                : "Checking…"
              : locale === "ja"
                ? "更新を確認…"
                : "Check for Updates…",
            !update.checking && !reinstall,
          ),
          action(
            "toggle_auto",
            `${update.autoApplyLocalBuilds ? "✓ " : ""}${locale === "ja" ? "アイドル時にローカルビルドを自動適用" : "Auto-apply local builds when idle"}`,
          ),
          {
            kind: "status" as const,
            id: "update.version",
            label: `v${update.bootVersion} · ${update.bootBuildId}`,
          },
          ...(update.deferredReason
            ? [
                {
                  kind: "status" as const,
                  id: "update.deferred",
                  label: updateDeferralLabel(update.deferredReason, locale),
                },
              ]
            : []),
          ...(update.error
            ? [{ kind: "status" as const, id: "update.error", label: update.error.slice(0, 120) }]
            : []),
        ]
      : []),
    reinstall ??
      (manualLabel
        ? { kind: "status", id: "update.manual", label: manualLabel }
        : action(
            "drain_and_update",
            drainLabel,
            running && !update.checking && update.kind === "available",
          )),
  ];
}

export function buildTrayMenu(state: TrayState, locale: UiLocale = "en"): TrayMenuItem[] {
  const isRemote = state.hostSwitcher?.isRemote === true;
  const quitItems: TrayMenuItem[] = isRemote
    ? [action("quit_ui", locale === "ja" ? "AnyProjects を終了" : "Quit AnyProjects")]
    : [
        action(
          "quit_ui",
          locale === "ja" ? "画面を閉じる（デーモンは継続）" : "Quit UI (Keep Daemon Running)",
        ),
        action(
          "stop_daemon_and_quit",
          locale === "ja" ? "デーモンを停止して終了" : "Stop Daemon & Quit",
          state.update.kind !== "in_progress",
        ),
      ];
  return [
    action("open_window", locale === "ja" ? "AnyProjects を開く" : "Open AnyProjects Window"),
    SEPARATOR,
    ...statusItems(state, locale),
    ...hostSwitcherItems(state.hostSwitcher, locale),
    SEPARATOR,
    ...daemonItems(state, locale),
    SEPARATOR,
    ...quitItems,
  ];
}

export function buildTrayPresentation(state: TrayState, locale: UiLocale = "en"): TrayPresentation {
  const pending =
    (state.hostSwitcher?.hosts.reduce((sum, h) => sum + (h.isLocal ? 0 : h.attentionCount), 0) ??
      0) +
    (state.connection.kind === "online" ? pendingAttentionCount(state.connection.status) : 0);
  return {
    title: describeTitle(state, locale),
    tooltip: describeTooltip(state, locale),
    badge: pending > 0 ? String(pending) : null,
    severity: describeSeverity(state),
    menu: buildTrayMenu(state, locale),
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
    a.manualUpdate !== b.manualUpdate ||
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
      left.connected !== right.connected ||
      left.attentionCount !== right.attentionCount ||
      left.pendingApprovals !== right.pendingApprovals ||
      left.pendingQuestions !== right.pendingQuestions ||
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
    private locale: UiLocale = "en",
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

  setLocale(locale: UiLocale) {
    if (!this.disposed && this.locale !== locale) {
      this.locale = locale;
      this.render();
    }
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
    this.presentation = buildTrayPresentation(this.state, this.locale);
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
