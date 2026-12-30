import {
  ALL_ENGINE_IDS,
  computeRemainingPercent,
  ENGINE_QUOTA_WARNING_USED_PERCENT,
  type EngineAccountsState,
  type EngineAuthStatus,
  type EngineCircuitStatus,
  type EngineId,
  type EngineQuotaMeter,
  type EngineQuotaPool,
  type EngineUsageEntry,
  type EngineUsageSnapshot,
  isMeterResetExpired,
} from "@anyprojects/contracts";
import { RefreshCw, X } from "lucide";
import { createEffect, createMemo, For, on, onCleanup, onMount, Show, useContext } from "solid-js";
import {
  formatCompactTokens,
  formatCurrencyAmount,
  formatPercentLeft,
  formatPercentUsed,
  formatResetTimestamp,
  formatUpdatedTime,
  formatWindowShortLabel,
} from "../engine-usage.js";
import { HostLabelContext } from "../host-label.js";
import { t as tr } from "../i18n/index.js";
import { dismissSheet } from "../motion.js";
import type { WorkspaceWsClient } from "../ws-client.js";
import { EngineAuthDetails } from "./EngineAuth.js";
import { ENGINE_META, ProviderIcon } from "./EngineBadge.js";
import { EngineLogin, engineLoginKey, loginError } from "./EngineLogin.js";
import { Icon } from "./Icon.js";
import { resolveEffectiveCircuitState } from "./inspector-helpers.js";
import { Badge, Button, Card, Notice } from "./ui/index.js";

export function formatConsumptionSummary(c: EngineUsageEntry["consumption"] | undefined) {
  if (!c || (c.turnsLast24h === 0 && c.turnsLast7d === 0)) {
    return tr("No turns via AnyProjects in 7d");
  }
  const tok24 = formatCompactTokens(c.totalTokensLast24h);
  const parts: string[] = [];
  if (c.turnsLast24h > 0) {
    parts.push(
      tok24
        ? tr("{count} turns · {tokens} tok (24h)", { count: c.turnsLast24h, tokens: tok24 })
        : tr("{count} turns (24h)", { count: c.turnsLast24h }),
    );
  }
  if (c.turnsLast7d > c.turnsLast24h) {
    parts.push(tr("{count} turns (7d)", { count: c.turnsLast7d }));
  }
  if (c.totalTokensLast7d === null) parts.push(tr("tokens unreported"));
  return tr("Via AnyProjects: {p0}", { p0: parts.join(" · ") });
}

export interface EngineUsagePopoverProps {
  readonly authClient?: WorkspaceWsClient | undefined;
  readonly hostId?: string;
  readonly activeHostId?: string;
  readonly hostName?: string | undefined;
  readonly anchor: HTMLElement | null;
  readonly usage: EngineUsageSnapshot | null;
  readonly engineCircuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly nowMs: number;
  readonly isConnected: boolean;
  readonly canRefresh: boolean;
  readonly onRefresh: (engine?: EngineId) => void;
  readonly onClose: () => void;
}

function MeterBarRow(props: {
  readonly meter: EngineQuotaMeter;
  readonly poolLabel: string | null;
  readonly isModelSpecific: boolean;
  readonly nowMs: number;
}) {
  const expired = () => isMeterResetExpired(props.meter, props.nowMs);
  const usedPercent = () => props.meter.usedPercent;
  const remainingPercent = () => {
    const used = usedPercent();
    return used !== null ? computeRemainingPercent(used) : null;
  };
  const tone = (): "neutral" | "warning" | "limited" => {
    if (expired()) return "neutral";
    const used = usedPercent();
    if (used === null) return "neutral";
    if (props.meter.status === "exceeded" || used >= 100) return "limited";
    if (props.meter.status === "warning" || used >= ENGINE_QUOTA_WARNING_USED_PERCENT) {
      return "warning";
    }
    return "neutral";
  };
  const rowTitle = () => {
    if (props.isModelSpecific && props.poolLabel) {
      return props.poolLabel;
    }
    return formatWindowShortLabel(props.meter);
  };
  const resetText = () => formatResetTimestamp(props.meter.resetsAt, props.nowMs);
  const tooltip = () => {
    const used = usedPercent();
    if (used === null) return rowTitle();
    return `${rowTitle()}: ${formatPercentUsed(used)} (${formatPercentLeft(used)})`;
  };

  return (
    <div class="flex flex-col gap-1" data-tone={tone()} title={tooltip()}>
      <div class="ap-usage-meter-head">
        <span class="ap-usage-meter-label">{rowTitle()}</span>
        <span class="inline-flex shrink-0 items-baseline gap-1.5">
          <Show
            when={(() => {
              const v = usedPercent();
              return v !== null ? { value: v } : null;
            })()}
            fallback={
              <Show when={props.meter.remaining !== null && props.meter.unit ? props.meter : null}>
                {(m) => <span>{formatCurrencyAmount(m().remaining ?? 0, m().unit ?? "")}</span>}
              </Show>
            }
          >
            {(pct) => (
              <Show
                when={!expired()}
                fallback={<span class="ap-usage-unconfirmed">{tr("Unconfirmed")}</span>}
              >
                <strong class="ap-usage-meter-pct">{formatPercentLeft(pct().value)}</strong>
              </Show>
            )}
          </Show>
          <Show when={resetText()}>
            {(reset) => <span class="ap-usage-meter-reset">{reset()}</span>}
          </Show>
        </span>
      </div>
      <Show
        when={(() => {
          if (expired()) return null;
          const v = remainingPercent();
          return v !== null ? { value: v } : null;
        })()}
      >
        {(rem) => (
          <div class="ap-usage-track" aria-hidden="true">
            <div
              class="ap-usage-fill"
              data-tone={tone()}
              style={{ width: `${Math.max(2, Math.min(100, rem().value))}%` }}
            />
          </div>
        )}
      </Show>
    </div>
  );
}

function BalanceMeterRow(props: {
  readonly pool: EngineQuotaPool;
  readonly meter: EngineQuotaMeter;
}) {
  const label = () => props.pool.label ?? props.meter.label ?? tr("Credits");
  const valueText = () => {
    const unit = props.meter.unit;
    if (props.meter.used !== null && props.meter.limit !== null && unit) {
      return `${formatCurrencyAmount(props.meter.used, unit)} / ${formatCurrencyAmount(props.meter.limit, unit)}`;
    }
    if (props.meter.remaining !== null && unit) {
      return tr("{amount} left", { amount: formatCurrencyAmount(props.meter.remaining, unit) });
    }
    return null;
  };
  return (
    <Show when={valueText()}>
      {(text) => (
        <div class="ap-usage-balance">
          <span>{label()}</span>
          <span class="font-mono">{text()}</span>
        </div>
      )}
    </Show>
  );
}

function EngineUsageCard(props: {
  readonly engine: EngineId;
  readonly accounts: EngineAccountsState | undefined;
  readonly auth: EngineAuthStatus | undefined;
  readonly actions: EngineUsageSnapshot["authActions"];
  readonly request: WorkspaceWsClient["requestEngineAuth"] | undefined;
  readonly disabled: boolean;
  readonly entry: EngineUsageEntry | undefined;
  readonly circuit: EngineCircuitStatus | undefined;
  readonly refreshing: boolean;
  readonly nowMs: number;
}) {
  const circuitState = createMemo(() => resolveEffectiveCircuitState(props.circuit, props.nowMs));
  const percentPools = createMemo(() =>
    (props.entry?.pools ?? []).filter(
      (pool) =>
        pool.state !== "unavailable" &&
        pool.poolId !== "pay_as_you_go" &&
        pool.poolId !== "extra_usage" &&
        pool.meters.some((m) => m.usedPercent !== null),
    ),
  );
  const balanceEntries = createMemo(() => {
    const rows: Array<{ pool: EngineQuotaPool; meter: EngineQuotaMeter }> = [];
    for (const pool of props.entry?.pools ?? []) {
      if (pool.state === "unavailable") continue;
      for (const meter of pool.meters) {
        if (
          meter.usedPercent === null &&
          meter.unit !== null &&
          (meter.remaining !== null || (meter.used !== null && meter.limit !== null))
        ) {
          rows.push({ pool, meter });
        } else if (
          (pool.poolId === "pay_as_you_go" || pool.poolId === "extra_usage") &&
          meter.unit !== null &&
          meter.used !== null &&
          meter.limit !== null
        ) {
          rows.push({ pool, meter });
        }
      }
    }
    return rows;
  });

  const circuitStatusLabel = () => {
    const st = circuitState();
    if (st === "open") {
      const limitKind = props.circuit?.limitKind ?? "quota";
      if (limitKind === "overloaded") return tr("Overloaded");
      if (limitKind === "rate_limit") return tr("Rate limited");
      return tr("Usage limit reached");
    }
    if (st === "half_open") {
      return tr("Ready to retry");
    }
    return null;
  };

  const circuitResetNote = () => {
    if (circuitState() !== "open") return null;
    const providerReset = formatResetTimestamp(
      props.circuit?.providerResetsAt ?? null,
      props.nowMs,
    );
    if (providerReset) return providerReset;
    const cooldown = props.circuit?.cooldownUntil ?? null;
    if (cooldown !== null && cooldown > props.nowMs) {
      const timeStr = new Date(cooldown).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      return tr("Retry after {p0}", { p0: timeStr });
    }
    return null;
  };

  const consumption = () => props.entry?.consumption;
  const consumptionSummary = () => formatConsumptionSummary(consumption());

  const modelRows = () => consumption()?.byModel ?? [];

  return (
    <Card
      padding="sm"
      class="ap-usage-card"
      data-usage-engine={props.engine}
      data-circuit-state={circuitState()}
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="inline-flex min-w-0 items-center gap-1.5">
          <ProviderIcon engine={props.engine} />
          <span class="ap-usage-title">{ENGINE_META[props.engine].label}</span>
          <Show when={props.entry?.planLabel}>
            {(plan) => <Badge class="block max-w-30 truncate">{plan()}</Badge>}
          </Show>
        </div>
        <div class="inline-flex shrink-0 items-center gap-1.5">
          <Show when={props.refreshing}>
            <span class="ap-usage-syncing">{tr("Syncing…")}</span>
          </Show>
          <Show when={circuitStatusLabel()}>
            {(label) => (
              <Badge
                tone={circuitState() === "open" ? "danger" : "privileged"}
                data-state={circuitState()}
                title={props.circuit?.lastError ?? label()}
              >
                {label()}
              </Badge>
            )}
          </Show>
        </div>
      </div>

      <Show when={props.auth}>
        {(auth) => (
          <EngineAuthDetails
            engine={props.engine}
            accounts={props.accounts}
            auth={auth()}
            actions={props.actions}
            request={props.request}
            disabled={props.disabled}
          />
        )}
      </Show>
      <Show when={circuitResetNote()}>
        {(note) => (
          <Notice tone="danger" role="status">
            {note()}
          </Notice>
        )}
      </Show>

      <Show
        when={percentPools().length > 0}
        fallback={
          <p class="ap-usage-no-quota">
            {props.refreshing
              ? tr("Checking provider quota…")
              : props.entry?.quotaError
                ? tr("Quota check failed — showing local activity")
                : tr("Quota not reported by CLI")}
          </p>
        }
      >
        <div class="flex flex-col gap-1.5">
          <For each={percentPools()}>
            {(pool) => (
              <For each={pool.meters.filter((m) => m.usedPercent !== null)}>
                {(meter) => (
                  <MeterBarRow
                    meter={meter}
                    poolLabel={pool.label}
                    isModelSpecific={pool.modelHint !== null}
                    nowMs={props.nowMs}
                  />
                )}
              </For>
            )}
          </For>
        </div>
      </Show>

      <Show when={balanceEntries().length > 0}>
        <div class="flex flex-col gap-1 pt-0.5">
          <For each={balanceEntries()}>
            {(item) => <BalanceMeterRow pool={item.pool} meter={item.meter} />}
          </For>
        </div>
      </Show>

      <div class="ap-usage-consumption">
        <Show
          when={modelRows().length > 0}
          fallback={<span class="ap-usage-consumption-text">{consumptionSummary()}</span>}
        >
          <details class="ap-usage-models-details">
            <summary class="ap-usage-consumption-summary">
              <span>{consumptionSummary()}</span>
              <span class="ap-usage-models-count">
                {modelRows().length} {modelRows().length === 1 ? "model" : "models"}
              </span>
            </summary>
            <div class="mt-1.5 flex flex-col gap-1 pl-0.5">
              <For each={modelRows()}>
                {(row) => {
                  const tok7 = formatCompactTokens(row.totalTokensLast7d);
                  return (
                    <div class="flex items-center justify-between gap-2">
                      <span class="truncate" title={row.model ?? tr("Default")}>
                        {row.model ?? tr("Default")}
                      </span>
                      <span class="font-mono shrink-0">
                        {row.turnsLast24h > 0
                          ? `${row.turnsLast24h}t / 24h`
                          : `${row.turnsLast7d}t / 7d`}
                        {tok7 ? ` · ${tok7}` : ""}
                      </span>
                    </div>
                  );
                }}
              </For>
            </div>
          </details>
        </Show>
      </div>
    </Card>
  );
}

export function EngineUsagePopover(props: EngineUsagePopoverProps) {
  let dialog!: HTMLDialogElement;
  const client = createMemo(() => (props.usage?.authActions ? props.authClient : undefined));
  const result = () => client()?.engineAuth();
  const hostLabel = useContext(HostLabelContext);
  const hostId = () => props.hostId ?? "local";
  const active = () => hostId() === (props.activeHostId ?? hostId());
  const session = () => result()?.session;
  const currentKey = () => {
    const current = session();
    return current && active() && client()?.workspaceVerified()
      ? engineLoginKey(hostId(), current.sessionId)
      : null;
  };
  createEffect(
    on(
      () =>
        active() &&
        props.isConnected &&
        client()?.workspaceVerified() &&
        client()?.isMobileWorkspaceCurrent() &&
        client(),
      (connected) => {
        if (connected) connected.requestEngineAuth({ kind: "resume" });
      },
    ),
  );
  const request: WorkspaceWsClient["requestEngineAuth"] = (action) => {
    if (
      action.kind === "logout" &&
      !window.confirm(
        tr("Sign out of {p0} on {p1}?", {
          p0: ENGINE_META[action.engine].label,
          p1: props.hostName ?? tr("Local"),
        }),
      )
    )
      return;
    if (active() && client()?.workspaceVerified()) client()?.requestEngineAuth(action);
  };
  const isRefreshing = () =>
    (props.usage?.refreshingEngines.length ?? 0) > 0 ||
    ALL_ENGINE_IDS.some((id) => props.usage?.auth?.[id]?.checking);

  onMount(() => {
    const place = () => {
      const mobile = window.matchMedia("(width < 640px)").matches;
      if (mobile || !props.anchor || !props.anchor.isConnected) {
        dialog.style.removeProperty("--usage-left");
        dialog.style.removeProperty("--usage-top");
        dialog.style.removeProperty("--usage-bottom");
        dialog.style.removeProperty("--usage-max-h");
        return;
      }
      const rect = props.anchor.getBoundingClientRect();
      const above = rect.top > window.innerHeight - rect.bottom;
      const room = above ? rect.top - 16 : window.innerHeight - rect.bottom - 16;
      const left = Math.max(10, Math.min(rect.left, window.innerWidth - 368));
      dialog.style.setProperty("--usage-left", `${left}px`);
      dialog.style.setProperty("--usage-max-h", `${Math.max(240, Math.min(560, room))}px`);
      if (above) {
        dialog.style.setProperty("--usage-top", "auto");
        dialog.style.setProperty("--usage-bottom", `${window.innerHeight - rect.top + 8}px`);
      } else {
        dialog.style.setProperty("--usage-top", `${rect.bottom + 8}px`);
        dialog.style.setProperty("--usage-bottom", "auto");
      }
    };

    dialog.showModal();
    place();
    window.addEventListener("resize", place);
    window.visualViewport?.addEventListener("resize", place);
    onCleanup(() => {
      window.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("resize", place);
      if (dialog.open) {
        dialog.close();
      }
    });
  });

  const latestFetchedAt = createMemo(() => {
    const engines = props.usage?.engines;
    if (!engines) return null;
    let latest: number | null = null;
    for (const id of ALL_ENGINE_IDS) {
      const ts = engines[id]?.quotaFetchedAt ?? null;
      if (ts !== null && (latest === null || ts > latest)) {
        latest = ts;
      }
    }
    return latest;
  });

  return (
    <dialog
      ref={dialog}
      class="ap-usage-dialog"
      aria-label={tr("Engine usage")}
      onCancel={(ev) => {
        ev.preventDefault();
        props.onClose();
      }}
      onPointerDown={(ev) => {
        if (ev.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        if (
          ev.clientX < rect.left ||
          ev.clientX > rect.right ||
          ev.clientY < rect.top ||
          ev.clientY > rect.bottom
        ) {
          ev.preventDefault();
          dismissSheet(dialog, props.onClose);
        }
      }}
    >
      <header class="ap-usage-header">
        <div class="flex min-w-0 items-baseline gap-2">
          <h2 class="ap-usage-title">{tr("Engine usage")}</h2>
          <span class="ap-usage-updated">
            {isRefreshing()
              ? tr("Updating…")
              : latestFetchedAt()
                ? tr("Updated {p0}", { p0: formatUpdatedTime(latestFetchedAt()) })
                : tr("Local activity")}
          </span>
        </div>
        <div class="inline-flex items-center gap-0.5">
          <Show when={props.canRefresh}>
            <Button
              variant="ghost"
              size="icon"
              aria-label={tr("Refresh usage and sign-in status")}
              data-refresh-engine-usage=""
              title={tr("Refresh usage and sign-in status")}
              disabled={!props.isConnected || isRefreshing()}
              onClick={() => props.onRefresh()}
            >
              <Icon name={RefreshCw} size={14} class={isRefreshing() ? "animate-spin" : ""} />
            </Button>
          </Show>
          <Button
            variant="ghost"
            size="icon"
            aria-label={tr("Close engine usage")}
            title={tr("Close")}
            onClick={(ev) => (ev.detail ? dismissSheet(dialog, props.onClose) : props.onClose())}
          >
            <Icon name={X} size={15} />
          </Button>
        </div>
      </header>

      <div class="ap-usage-list ap-scroll">
        <Show when={props.hostName}>
          {(name) => <div class="ap-usage-host">{tr("Connected host: {p0}", { p0: name() })}</div>}
        </Show>
        <Show when={result()?.failure}>
          {(failure) => (
            <p class="ap-login-error" role="alert">
              {loginError(failure())}
            </p>
          )}
        </Show>
        <Show when={session()} keyed>
          {(session) => (
            <EngineLogin
              session={session}
              hostId={hostId()}
              currentKey={currentKey}
              hostLabel={hostLabel()?.name}
              request={request}
              ready={props.isConnected && !!client()?.canSendEngineAuth()}
              pending={!!client()?.authRequestId()}
              dismiss={() => client()?.clearEngineAuth()}
            />
          )}
        </Show>
        <Show when={!result()?.session}>
          <For each={ALL_ENGINE_IDS}>
            {(engineId) => (
              <EngineUsageCard
                engine={engineId}
                accounts={props.usage?.accounts?.[engineId]}
                actions={props.usage?.authActions}
                request={client() ? request : undefined}
                disabled={!props.isConnected || !!client()?.authRequestId()}
                auth={props.usage?.auth?.[engineId]}
                entry={props.usage?.engines[engineId]}
                circuit={props.engineCircuits[engineId]}
                refreshing={props.usage?.refreshingEngines.includes(engineId) ?? false}
                nowMs={props.nowMs}
              />
            )}
          </For>
        </Show>
      </div>
    </dialog>
  );
}
