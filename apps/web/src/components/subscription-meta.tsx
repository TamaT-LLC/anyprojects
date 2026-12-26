import {
  getGithubPrOneShotWatch,
  parseGithubPrWatchRun,
  resolveSubscriptionConfigTrustLevel,
  resolveSubscriptionTrustLevel,
  type SubscriptionConfig,
  type SubscriptionRecord,
  type SubscriptionSource,
} from "@anyprojects/contracts";
import { t as tr } from "../i18n/index.js";
import { Badge } from "./ui/index.js";

export interface CreateSubscriptionInput {
  readonly name: string;
  readonly config: SubscriptionConfig;
  readonly enabled: boolean;
}

export function formatSubscriptionSourceLabel(source: SubscriptionSource): string {
  switch (source) {
    case "github_pr":
      return "GitHub PR";
    case "github_ci":
      return "GitHub CI";
    case "slack":
      return "Slack";
    case "cron":
      return "Cron";
  }
}

/** External sources always resolve to `untrusted` (contracts single source of truth). */
export function isExternalSubscriptionSource(source: SubscriptionSource): boolean {
  return resolveSubscriptionTrustLevel(source) === "untrusted";
}

export function isUntrustedSubscription(record: Pick<SubscriptionRecord, "trustLevel" | "config">) {
  return (
    record.trustLevel === "untrusted" ||
    resolveSubscriptionConfigTrustLevel(record.config) === "untrusted"
  );
}

export function countEnabledSubscriptions(records: readonly SubscriptionRecord[]): number {
  let count = 0;
  for (let i = 0; i < records.length; i += 1) {
    if (records[i]?.enabled) {
      count += 1;
    }
  }
  return count;
}

export function SubscriptionSourceBadge(props: { readonly source: SubscriptionSource }) {
  return (
    <Badge
      tone={props.source === "cron" ? "success" : "accent"}
      data-subscription-source={props.source}
    >
      {formatSubscriptionSourceLabel(props.source)}
    </Badge>
  );
}

export type PrWatchStatus = "watching" | "completed" | "expired" | "stopped";

/** Status of a one-shot PR watch, or `null` for a recurring subscription. */
export function getPrWatchStatus(
  record: Pick<SubscriptionRecord, "config" | "enabled" | "lastTriggeredAt" | "cursorStateJson">,
): PrWatchStatus | null {
  if (!getGithubPrOneShotWatch(record.config)) return null;
  if (record.enabled) return "watching";
  if (record.lastTriggeredAt === null) return "stopped";
  // The last poll may pass the deadline and still find a result, so ask why it fired, not when.
  return parseGithubPrWatchRun(record.cursorStateJson)?.firedReason === "expired"
    ? "expired"
    : "completed";
}

function formatPrWatchStatus(status: PrWatchStatus): string {
  switch (status) {
    case "watching":
      return tr("Watching");
    case "completed":
      return tr("Completed");
    case "expired":
      return tr("Expired");
    case "stopped":
      return tr("Stopped");
  }
}

export function PrWatchBadge(props: { readonly prNumber: number; readonly status: PrWatchStatus }) {
  return (
    <Badge
      tone={props.status === "watching" ? "success" : "neutral"}
      data-pr-watch-status={props.status}
    >
      {tr("One-shot PR #{p0}", { p0: props.prNumber })} · {formatPrWatchStatus(props.status)}
    </Badge>
  );
}

export function UntrustedBadge(props: { readonly title?: string }) {
  return (
    <Badge
      tone="untrusted"
      data-untrusted-badge="true"
      title={props.title ?? tr("External source: every triggered action requires human approval")}
      class="shrink-0"
    >
      {tr("UNTRUSTED")}
    </Badge>
  );
}
