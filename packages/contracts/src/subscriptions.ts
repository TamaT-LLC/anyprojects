import type { TrustLevel } from "./domain.js";

/**
 * Phase 5 Subscriptions (docs/01-product-spec.md §2.7, docs/02 §3.1 `subscriptions`).
 *
 * External event sources that wake the Coordinator autonomously. Every source that carries
 * text authored outside this machine (PR comments, CI logs, Slack messages) is ALWAYS
 * `untrusted`; only `cron` (whose prompt is authored locally by the user) may be `trusted`.
 */
export type SubscriptionSource = "github_pr" | "github_ci" | "slack" | "cron";

export const ALL_SUBSCRIPTION_SOURCES: readonly SubscriptionSource[] = [
  "github_pr",
  "github_ci",
  "slack",
  "cron",
] as const;

export const DEFAULT_SUBSCRIPTION_POLL_INTERVAL_SECONDS = 60;

export type GithubPrSubscriptionEvent = "opened" | "review_comment" | "issue_comment";

export interface GithubPrSubscriptionConfig {
  readonly source: "github_pr";
  /** `owner/name` passed to `gh --repo`. */
  readonly repo: string;
  readonly events: readonly GithubPrSubscriptionEvent[];
  /** Only PRs targeting this base branch; `null` = any base. */
  readonly baseBranch?: string | null;
  readonly pollIntervalSeconds?: number;
}

export interface GithubCiSubscriptionConfig {
  readonly source: "github_ci";
  /** `owner/name` passed to `gh --repo`. */
  readonly repo: string;
  /** Watch CI on this branch; `null` = derive from `prNumber` or default branch. */
  readonly branch?: string | null;
  readonly prNumber?: number | null;
  /** Restrict to these workflow names; empty/omitted = all workflows. */
  readonly workflowNames?: readonly string[];
  readonly pollIntervalSeconds?: number;
}

export interface SlackSubscriptionConfig {
  readonly source: "slack";
  /** Slack channel ID (e.g. `C0123456789`). Tokens are never stored in config. */
  readonly channelId: string;
  /** `true` = only messages mentioning the bot user trigger. */
  readonly mentionOnly: boolean;
  /** Optional case-insensitive keyword filter applied after `mentionOnly`. */
  readonly keywords?: readonly string[];
}

export interface CronSubscriptionConfig {
  readonly source: "cron";
  /** Standard 5-field cron expression (`minute hour day-of-month month day-of-week`). */
  readonly schedule: string;
  /** Locally authored prompt delivered to the Coordinator when the schedule fires. */
  readonly prompt: string;
  /** IANA timezone; `null`/omitted = daemon local time. */
  readonly timezone?: string | null;
  /** Cron is `trusted` by default; set `"untrusted"` to force the human approval gate. */
  readonly trustLevel?: TrustLevel;
}

export type SubscriptionConfig =
  | GithubPrSubscriptionConfig
  | GithubCiSubscriptionConfig
  | SlackSubscriptionConfig
  | CronSubscriptionConfig;

export interface SubscriptionRecord {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly source: SubscriptionSource;
  readonly config: SubscriptionConfig;
  /** Opaque watcher cursor (e.g. last seen comment id / Slack ts). */
  readonly cursorStateJson: string | null;
  readonly enabled: boolean;
  readonly trustLevel: TrustLevel;
  readonly lastTriggeredAt: number | null;
  readonly lastError: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Normalized payload produced by a watcher when an external event fires. */
export interface SubscriptionTriggerPayload {
  readonly subscriptionId: string;
  readonly source: SubscriptionSource;
  /** Stable key per external event (e.g. `github_pr:owner/name#12:comment:345`). */
  readonly dedupeKey: string;
  readonly summary: string;
  /** Raw external text. MUST be treated as untrusted data unless `trustLevel === "trusted"`. */
  readonly body: string;
  readonly url?: string;
  readonly trustLevel: TrustLevel;
}

/**
 * Single source of truth for subscription trust.
 *
 * - `github_pr` / `github_ci` / `slack` ALWAYS resolve to `"untrusted"`; `requested` is ignored
 *   so a config can never downgrade the gate.
 * - `cron` resolves to `"trusted"` unless `"untrusted"` is explicitly requested.
 */
export function resolveSubscriptionTrustLevel(
  source: SubscriptionSource,
  requested?: TrustLevel,
): TrustLevel {
  switch (source) {
    case "github_pr":
    case "github_ci":
    case "slack":
      return "untrusted";
    case "cron":
      return requested === "untrusted" ? "untrusted" : "trusted";
  }
}

/** Resolves the trust level for a full config (reads `CronSubscriptionConfig.trustLevel`). */
export function resolveSubscriptionConfigTrustLevel(config: SubscriptionConfig): TrustLevel {
  return config.source === "cron"
    ? resolveSubscriptionTrustLevel(config.source, config.trustLevel)
    : resolveSubscriptionTrustLevel(config.source);
}

const SUBSCRIPTION_SOURCE_SET: ReadonlySet<string> = new Set(ALL_SUBSCRIPTION_SOURCES);

export function isSubscriptionSource(value: unknown): value is SubscriptionSource {
  return typeof value === "string" && SUBSCRIPTION_SOURCE_SET.has(value);
}

interface CronFieldSpec {
  readonly min: number;
  readonly max: number;
}

const CRON_FIELD_SPECS: readonly CronFieldSpec[] = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12 },
  { min: 0, max: 7 },
];

const CRON_ATOM_PATTERN = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/;

function isValidCronAtom(atom: string, spec: CronFieldSpec): boolean {
  const match = CRON_ATOM_PATTERN.exec(atom);
  if (!match) {
    return false;
  }
  const startRaw = match[2];
  const endRaw = match[3];
  const stepRaw = match[4];
  if (stepRaw !== undefined && Number(stepRaw) < 1) {
    return false;
  }
  if (startRaw === undefined) {
    return true;
  }
  const start = Number(startRaw);
  const end = endRaw === undefined ? start : Number(endRaw);
  return start >= spec.min && end <= spec.max && start <= end;
}

function isValidCronField(field: string, spec: CronFieldSpec): boolean {
  if (field.length === 0) {
    return false;
  }
  let comma = field.indexOf(",");
  if (comma === -1) {
    return isValidCronAtom(field, spec);
  }
  let start = 0;
  while (comma !== -1) {
    if (!isValidCronAtom(field.slice(start, comma), spec)) {
      return false;
    }
    start = comma + 1;
    comma = field.indexOf(",", start);
  }
  return isValidCronAtom(field.slice(start), spec);
}

function isJsWhitespace(code: number): boolean {
  if (code <= 0x20) {
    return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  }
  if (code < 0xa0) {
    return false;
  }
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/** Validates a standard numeric 5-field cron expression (no names, no `@` macros). */
export function isValidCronExpression(expression: string): boolean {
  const len = expression.length;
  let pos = 0;
  let fieldIndex = 0;
  while (pos < len) {
    // Skip ECMAScript `\s` whitespace (ASCII fast path + full Unicode whitespace parity).
    while (pos < len && isJsWhitespace(expression.charCodeAt(pos))) {
      pos += 1;
    }
    if (pos >= len) {
      break;
    }
    if (fieldIndex >= CRON_FIELD_SPECS.length) {
      return false;
    }
    const start = pos;
    while (pos < len && !isJsWhitespace(expression.charCodeAt(pos))) {
      pos += 1;
    }
    const spec = CRON_FIELD_SPECS[fieldIndex];
    if (!spec || !isValidCronField(expression.slice(start, pos), spec)) {
      return false;
    }
    fieldIndex += 1;
  }
  return fieldIndex === CRON_FIELD_SPECS.length;
}
