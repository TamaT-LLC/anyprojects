import type {
  GithubCiSubscriptionConfig,
  GithubPrSubscriptionConfig,
  GithubPrSubscriptionEvent,
} from "@anyprojects/contracts";
import { runWithConcurrency } from "../git/checkpoint.js";
import type { CommandRunner } from "../git/pr.js";

/** A normalized external event before it is turned into a trigger payload. */
export interface ExternalEvent {
  readonly causeKey?: string;
  readonly headOid?: string;
  readonly authorLogin?: string;
  readonly prNumber?: number;
  readonly headTime?: number;
  /** Unique id within its stream (PR number, comment id, run id, ...). */
  readonly id: string;
  readonly createdAtMs: number;
  readonly dedupeKey: string;
  readonly summary: string;
  readonly body: string;
  readonly url?: string;
}

/**
 * Per-stream progress: fire only events with `createdAtMs >= since` whose id is not in `ids`.
 * `ids` is bounded to {@link MAX_CURSOR_IDS} most recent entries.
 */
export interface StreamCursor {
  readonly since: number;
  readonly ids: readonly string[];
}

export const MAX_CURSOR_IDS = 200;
const MAX_BODY_CHARS = 8_000;
const GH_TIMEOUT_MS = 30_000;
const COMMENTS_PAGE_SIZE = 50;
const MAX_COMMENT_PAGES = 20;
const PR_LIST_LIMIT = 50;
const RUN_LIST_LIMIT = 20;

export function initialStreamCursor(createdAt: number): StreamCursor {
  return { since: createdAt, ids: [] };
}

export function parseStreamCursor(value: unknown, createdAt: number): StreamCursor {
  if (!isRecord(value)) {
    return initialStreamCursor(createdAt);
  }
  const since = typeof value.since === "number" ? value.since : createdAt;
  const ids = Array.isArray(value.ids)
    ? value.ids.filter((id): id is string => typeof id === "string")
    : [];
  return { since, ids: ids.slice(-MAX_CURSOR_IDS) };
}

export function isEventNew(cursor: StreamCursor, event: ExternalEvent): boolean {
  return event.createdAtMs >= cursor.since && !cursor.ids.includes(event.id);
}

/**
 * Records `event` as seen. `advanceSince: false` keeps the watermark (used for push streams
 * such as Slack, where deliveries may arrive slightly out of order).
 */
export function advanceStreamCursor(
  cursor: StreamCursor,
  event: ExternalEvent,
  advanceSince = true,
): StreamCursor {
  const ids = [...cursor.ids.filter((id) => id !== event.id), event.id].slice(-MAX_CURSOR_IDS);
  return { since: advanceSince ? Math.max(cursor.since, event.createdAtMs) : cursor.since, ids };
}

/** New events of a stream in chronological order. */
export function selectNewEvents(
  cursor: StreamCursor,
  events: readonly ExternalEvent[],
): ExternalEvent[] {
  const seenIds = events.length > 1 && cursor.ids.length > 4 ? new Set<string>(cursor.ids) : null;
  const fresh: ExternalEvent[] = [];
  for (const event of events) {
    if (event.createdAtMs < cursor.since) {
      continue;
    }
    if (seenIds ? seenIds.has(event.id) : cursor.ids.includes(event.id)) {
      continue;
    }
    fresh.push(event);
  }
  fresh.sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));
  return fresh;
}

export interface GhContext {
  readonly runner: CommandRunner;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== "string") {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function loginOf(value: unknown): string {
  return isRecord(value) ? (asString(value.login) ?? "unknown") : "unknown";
}

export function truncateBody(text: string): string {
  return text.length > MAX_BODY_CHARS ? `${text.slice(0, MAX_BODY_CHARS)}\n…(truncated)` : text;
}

export async function runGhJson(ctx: GhContext, args: readonly string[]): Promise<unknown> {
  const result = await ctx.runner("gh", args, {
    cwd: ctx.cwd,
    env: ctx.env,
    timeoutMs: GH_TIMEOUT_MS,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout).trim() || `exit code ${result.exitCode}`;
    throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${detail}`);
  }
  try {
    return JSON.parse(result.stdout.trim() || "null");
  } catch {
    throw new Error(`gh ${args.slice(0, 2).join(" ")} returned invalid JSON`);
  }
}

async function runGhJsonArray(ctx: GhContext, args: readonly string[]): Promise<unknown[]> {
  const parsed = await runGhJson(ctx, args);
  if (!Array.isArray(parsed)) {
    throw new Error(`gh ${args.slice(0, 2).join(" ")} returned a non-array response`);
  }
  return parsed;
}

interface PullRequestSummary {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly headOid?: string;
  readonly author: string;
  readonly createdAtMs: number;
  readonly baseRefName: string;
  readonly state: string;
}

interface PullRequestMeta {
  readonly state: string;
  readonly baseRefName: string;
}

async function listPullRequests(
  ctx: GhContext,
  repo: string,
  options: { readonly state: "open" | "all"; readonly baseBranch: string | null },
): Promise<PullRequestSummary[]> {
  const rows = await runGhJsonArray(ctx, [
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    options.state,
    ...(options.baseBranch ? ["--base", options.baseBranch] : []),
    "--limit",
    String(PR_LIST_LIMIT),
    "--json",
    "number,title,url,author,createdAt,updatedAt,baseRefName,state,headRefOid",
  ]);
  const prs: PullRequestSummary[] = [];
  for (const row of rows) {
    if (!isRecord(row)) {
      continue;
    }
    const number = asNumber(row.number);
    const createdAtMs = parseTimestamp(row.createdAt);
    if (number === null || createdAtMs === null) {
      continue;
    }
    prs.push({
      number,
      title: asString(row.title) ?? "",
      url: asString(row.url) ?? "",
      author: loginOf(row.author),
      ...(typeof row.headRefOid === "string" ? { headOid: row.headRefOid } : {}),
      createdAtMs,
      baseRefName: asString(row.baseRefName) ?? "",
      state: (asString(row.state) ?? "OPEN").toUpperCase(),
    });
  }
  return prs;
}

export async function listOpenPullRequests(
  ctx: GhContext,
  repo: string,
): Promise<PullRequestSummary[]> {
  return listPullRequests(ctx, repo, { state: "open", baseBranch: null });
}

function openedEvents(repo: string, prs: readonly PullRequestSummary[]): ExternalEvent[] {
  return prs.map((pr) => ({
    id: String(pr.number),
    createdAtMs: pr.createdAtMs,
    authorLogin: pr.author,
    prNumber: pr.number,
    causeKey: `pr:${repo}#${pr.number}`,
    ...(pr.headOid ? { headOid: pr.headOid } : {}),
    dedupeKey: `github_pr:${repo}#${pr.number}:opened`,
    summary: `PR #${pr.number} opened in ${repo} by ${pr.author}: ${pr.title}`,
    body: truncateBody(
      `Pull request #${pr.number} "${pr.title}" opened by ${pr.author} targeting ${pr.baseRefName}.\n${pr.url}`,
    ),
    ...(pr.url ? { url: pr.url } : {}),
  }));
}

const PULL_NUMBER_FROM_API_URL = /\/pulls\/(\d+)$/;
const PULL_NUMBER_FROM_HTML_URL = /\/pull\/(\d+)/;

function prNumberFrom(url: string | null, pattern: RegExp): number | null {
  const match = url === null ? null : pattern.exec(url);
  return match?.[1] === undefined ? null : Number(match[1]);
}

async function commentEvents(
  ctx: GhContext,
  repo: string,
  kind: "review_comment" | "issue_comment",
  cursor?: StreamCursor,
): Promise<Array<ExternalEvent & { readonly prNumber: number }>> {
  const endpoint = kind === "review_comment" ? "pulls/comments" : "issues/comments";
  const pageUrl = (page: number, perPage = COMMENTS_PAGE_SIZE) =>
    `repos/${repo}/${endpoint}?sort=created&direction=desc&per_page=${perPage}&page=${page}`;
  const events: Array<ExternalEvent & { readonly prNumber: number }> = [];
  const pageRowIds: Array<Set<number>> = [];
  let reachedBoundary = false;
  for (let page = 1; page <= MAX_COMMENT_PAGES; page += 1) {
    const rows = await runGhJsonArray(ctx, ["api", pageUrl(page)]);
    const rowIds = new Set<number>();
    let oldestRowCreatedAtMs: number | null = null;
    for (const row of rows) {
      if (!isRecord(row)) {
        continue;
      }
      const id = asNumber(row.id);
      if (id !== null) {
        rowIds.add(id);
      }
      const createdAtMs = parseTimestamp(row.created_at);
      if (
        createdAtMs !== null &&
        (oldestRowCreatedAtMs === null || createdAtMs < oldestRowCreatedAtMs)
      ) {
        oldestRowCreatedAtMs = createdAtMs;
      }
      const htmlUrl = asString(row.html_url);
      const prNumber =
        kind === "review_comment"
          ? prNumberFrom(asString(row.pull_request_url), PULL_NUMBER_FROM_API_URL)
          : prNumberFrom(htmlUrl, PULL_NUMBER_FROM_HTML_URL);
      // Issue comments on plain issues (html_url without `/pull/`) are ignored.
      if (id === null || createdAtMs === null || prNumber === null) {
        continue;
      }
      const author = loginOf(row.user);
      const path = asString(row.path);
      const label = kind === "review_comment" ? "Review comment" : "Comment";
      events.push({
        id: String(id),
        prNumber,
        authorLogin: author,
        causeKey: `pr:${repo}#${prNumber}`,
        createdAtMs,
        dedupeKey: `github_pr:${repo}:${kind}:${id}`,
        summary: `${label} on ${repo}#${prNumber} by ${author}${path ? ` (${path})` : ""}`,
        body: truncateBody(asString(row.body) ?? ""),
        ...(htmlUrl ? { url: htmlUrl } : {}),
      });
    }
    pageRowIds.push(rowIds);
    if (rows.length < COMMENTS_PAGE_SIZE) {
      reachedBoundary = true;
      break;
    }
    if (
      cursor !== undefined &&
      oldestRowCreatedAtMs !== null &&
      oldestRowCreatedAtMs < cursor.since
    ) {
      reachedBoundary = true;
      break;
    }
  }
  if (!reachedBoundary) {
    const nextRows = await runGhJsonArray(ctx, ["api", pageUrl(MAX_COMMENT_PAGES + 1)]);
    const nextIds = new Set<number>();
    let newestNextCreatedAtMs: number | null = null;
    for (const row of nextRows) {
      if (!isRecord(row)) {
        continue;
      }
      const id = asNumber(row.id);
      if (id !== null) {
        nextIds.add(id);
      }
      const createdAtMs = parseTimestamp(row.created_at);
      if (
        createdAtMs !== null &&
        (newestNextCreatedAtMs === null || createdAtMs > newestNextCreatedAtMs)
      ) {
        newestNextCreatedAtMs = createdAtMs;
      }
    }
    pageRowIds.push(nextIds);
    if (
      nextRows.length === 0 ||
      (cursor !== undefined &&
        newestNextCreatedAtMs !== null &&
        newestNextCreatedAtMs < cursor.since)
    ) {
      reachedBoundary = true;
    }
  }
  if (!reachedBoundary) {
    throw new Error(
      `comment pagination exceeded ${MAX_COMMENT_PAGES} pages before reaching cursor boundary`,
    );
  }
  const seenPageIds = new Set<number>();
  for (const pageIds of pageRowIds.slice(0, MAX_COMMENT_PAGES)) {
    for (const id of pageIds) {
      if (seenPageIds.has(id)) {
        throw new Error(
          "comment pagination returned duplicate ids across pages; retrying next poll",
        );
      }
      seenPageIds.add(id);
    }
  }
  if (pageRowIds.length > 1) {
    // Keep already-fetched pages in memory and verify prior pages in paired per_page=100 batches
    // (bounded concurrency) instead of N-1 serial per_page=50 re-fetches.
    const verifyCount = pageRowIds.length - 1;
    const batches: Array<{
      readonly startIdx: number;
      readonly endIdx: number;
      readonly url: string;
    }> = [];
    for (let startIdx = 0; startIdx < verifyCount; startIdx += 2) {
      const hasPair = startIdx + 1 < verifyCount;
      const endIdx = hasPair ? startIdx + 1 : startIdx;
      const url = hasPair
        ? pageUrl(startIdx / 2 + 1, COMMENTS_PAGE_SIZE * 2)
        : pageUrl(startIdx + 1, COMMENTS_PAGE_SIZE);
      batches.push({ startIdx, endIdx, url });
    }
    const verifiedByBatch = new Map<number, Set<number>>();
    await runWithConcurrency(batches, 4, async (batch, batchIdx) => {
      const verifyRows = await runGhJsonArray(ctx, ["api", batch.url]);
      const verifyIds = new Set<number>();
      for (const row of verifyRows) {
        if (!isRecord(row)) {
          continue;
        }
        const id = asNumber(row.id);
        if (id !== null) {
          verifyIds.add(id);
        }
      }
      verifiedByBatch.set(batchIdx, verifyIds);
    });
    // Scan backward over already-fetched pages in memory without additional gh api calls.
    const laterIds = new Set<number>();
    const lastIds = pageRowIds[pageRowIds.length - 1];
    if (lastIds) {
      for (const id of lastIds) {
        laterIds.add(id);
      }
    }
    for (let batchIdx = batches.length - 1; batchIdx >= 0; batchIdx -= 1) {
      const batch = batches[batchIdx];
      const verifyIds = verifiedByBatch.get(batchIdx);
      if (!batch || !verifyIds) {
        continue;
      }
      for (let idx = batch.endIdx; idx >= batch.startIdx; idx -= 1) {
        const prevIds = pageRowIds[idx];
        if (!prevIds) {
          continue;
        }
        for (const id of prevIds) {
          if (!verifyIds.has(id) && !laterIds.has(id)) {
            throw new Error("comment pagination shifted between pages; retrying next poll");
          }
        }
      }
      for (let idx = batch.endIdx; idx >= batch.startIdx; idx -= 1) {
        const coveredIds = pageRowIds[idx];
        if (coveredIds) {
          for (const id of coveredIds) {
            laterIds.add(id);
          }
        }
      }
    }
  }
  return events;
}

/** Events per configured stream; a stream whose fetch failed carries its error instead. */
export type StreamFetchResult =
  | {
      readonly stream: string;
      readonly events: readonly ExternalEvent[];
      readonly latestHead?: CiHead;
    }
  | { readonly stream: string; readonly error: string };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function resolvePullRequestMeta(
  ctx: GhContext,
  repo: string,
  prNumber: number,
  cache: Map<number, PullRequestMeta>,
): Promise<PullRequestMeta> {
  const cached = cache.get(prNumber);
  if (cached) {
    return cached;
  }
  const parsed = await runGhJson(ctx, [
    "pr",
    "view",
    String(prNumber),
    "--repo",
    repo,
    "--json",
    "state,baseRefName",
  ]);
  if (!isRecord(parsed)) {
    throw new Error(`could not resolve PR metadata for ${repo}#${prNumber}`);
  }
  const baseRefName = asString(parsed.baseRefName);
  const state = asString(parsed.state);
  if (baseRefName === null || state === null) {
    throw new Error(`incomplete PR metadata for ${repo}#${prNumber}`);
  }
  const meta: PullRequestMeta = {
    state: state.toUpperCase(),
    baseRefName,
  };
  cache.set(prNumber, meta);
  return meta;
}

export async function fetchGithubPrStreams(
  ctx: GhContext,
  config: GithubPrSubscriptionConfig,
  cursors?: ReadonlyMap<string, StreamCursor>,
): Promise<StreamFetchResult[]> {
  const kinds = [...new Set<GithubPrSubscriptionEvent>(config.events)];
  const baseBranch = config.baseBranch?.trim() || null;
  const prMetaCache = new Map<number, PullRequestMeta>();
  const prMetaInFlight = new Map<number, Promise<PullRequestMeta>>();
  const resolveMetaDedup = (prNumber: number): Promise<PullRequestMeta> => {
    const cached = prMetaCache.get(prNumber);
    if (cached) {
      return Promise.resolve(cached);
    }
    const existing = prMetaInFlight.get(prNumber);
    if (existing) {
      return existing;
    }
    const pending = resolvePullRequestMeta(ctx, config.repo, prNumber, prMetaCache).finally(() => {
      prMetaInFlight.delete(prNumber);
    });
    prMetaInFlight.set(prNumber, pending);
    return pending;
  };

  type RawKindFetch =
    | {
        readonly kind: "opened";
        readonly ok: true;
        readonly prs: PullRequestSummary[];
      }
    | {
        readonly kind: "opened";
        readonly ok: false;
        readonly error: string;
      }
    | {
        readonly kind: "review_comment" | "issue_comment";
        readonly ok: true;
        readonly events: Array<ExternalEvent & { readonly prNumber: number }>;
      }
    | {
        readonly kind: "review_comment" | "issue_comment";
        readonly ok: false;
        readonly error: string;
      };

  const rawFetches = await Promise.all(
    kinds.map(async (kind): Promise<RawKindFetch> => {
      if (kind === "opened") {
        try {
          // Include closed/merged PRs so PRs opened and merged between polls still emit `opened`.
          const prs = await listPullRequests(ctx, config.repo, { state: "all", baseBranch });
          for (const pr of prs) {
            prMetaCache.set(pr.number, { state: pr.state, baseRefName: pr.baseRefName });
          }
          return { kind, ok: true, prs };
        } catch (err) {
          return { kind, ok: false, error: errorMessage(err) };
        }
      }
      try {
        const events = await commentEvents(ctx, config.repo, kind, cursors?.get(kind));
        return { kind, ok: true, events };
      } catch (err) {
        return { kind, ok: false, error: errorMessage(err) };
      }
    }),
  );

  const results: StreamFetchResult[] = [];
  for (const fetched of rawFetches) {
    if (fetched.kind === "opened") {
      if (!fetched.ok) {
        results.push({ stream: fetched.kind, error: fetched.error });
        continue;
      }
      const matchingPrs = fetched.prs.filter(
        (pr) => baseBranch === null || pr.baseRefName === baseBranch,
      );
      results.push({ stream: fetched.kind, events: openedEvents(config.repo, matchingPrs) });
      continue;
    }
    if (!fetched.ok) {
      results.push({ stream: fetched.kind, error: fetched.error });
      continue;
    }
    if (baseBranch === null) {
      results.push({ stream: fetched.kind, events: fetched.events });
      continue;
    }
    // With a base-branch filter, resolve each comment's PR state and base branch directly
    // (with per-poll caching and bounded concurrency) instead of relying on a capped 50-PR list.
    const streamCursor = cursors?.get(fetched.kind);
    const seenIds =
      streamCursor && fetched.events.length > 1 && streamCursor.ids.length > 4
        ? new Set<string>(streamCursor.ids)
        : null;
    const candidates = streamCursor
      ? fetched.events.filter(
          (event) =>
            event.createdAtMs >= streamCursor.since &&
            !(seenIds ? seenIds.has(event.id) : streamCursor.ids.includes(event.id)),
        )
      : fetched.events;
    try {
      const uniquePrNumbers = [...new Set(candidates.map((event) => event.prNumber))];
      const uncachedPrNumbers = uniquePrNumbers.filter((prNumber) => !prMetaCache.has(prNumber));
      await runWithConcurrency(uncachedPrNumbers, 4, async (prNumber) => {
        await resolveMetaDedup(prNumber);
      });
      const filtered: ExternalEvent[] = [];
      for (const event of candidates) {
        const meta = prMetaCache.get(event.prNumber) ?? (await resolveMetaDedup(event.prNumber));
        if (meta.state === "OPEN" && meta.baseRefName === baseBranch) {
          filtered.push(event);
        }
      }
      results.push({ stream: fetched.kind, events: filtered });
    } catch (err) {
      results.push({ stream: fetched.kind, error: errorMessage(err) });
    }
  }
  return results;
}

async function resolvePrHeadBranch(ctx: GhContext, repo: string, prNumber: number) {
  const parsed = await runGhJson(ctx, [
    "pr",
    "view",
    String(prNumber),
    "--repo",
    repo,
    "--json",
    "headRefName",
  ]);
  const branch = isRecord(parsed) ? asString(parsed.headRefName) : null;
  if (!branch) {
    throw new Error(`could not resolve head branch of ${repo}#${prNumber}`);
  }
  return branch;
}

async function resolveRepoDefaultBranch(ctx: GhContext, repo: string): Promise<string> {
  const parsed = await runGhJson(ctx, ["repo", "view", repo, "--json", "defaultBranchRef"]);
  const defaultBranchRef = isRecord(parsed) ? parsed.defaultBranchRef : null;
  const branch = isRecord(defaultBranchRef) ? asString(defaultBranchRef.name) : null;
  if (!branch) {
    throw new Error(`could not resolve default branch of ${repo}`);
  }
  return branch;
}

interface CiHead {
  key: string;
  oid: string;
  time: number;
}
export async function fetchGithubCiFailures(
  ctx: GhContext,
  config: GithubCiSubscriptionConfig,
): Promise<{ events: ExternalEvent[]; latestHead?: CiHead }> {
  const explicitBranch = config.branch?.trim() || null;
  const branch =
    explicitBranch ??
    (config.prNumber
      ? await resolvePrHeadBranch(ctx, config.repo, config.prNumber)
      : await resolveRepoDefaultBranch(ctx, config.repo));
  const workflowNames = [
    ...new Set((config.workflowNames ?? []).map((name) => name.trim()).filter(Boolean)),
  ];
  const workflowQueries: ReadonlyArray<string | null> =
    workflowNames.length > 0 ? workflowNames : [null];
  const batches = await Promise.all(
    workflowQueries.map((workflowName) =>
      runGhJsonArray(ctx, [
        "run",
        "list",
        "--repo",
        config.repo,
        "--status",
        "failure",
        "--limit",
        String(RUN_LIST_LIMIT),
        "--json",
        "databaseId,name,workflowName,headBranch,headSha,conclusion,createdAt,updatedAt,url,event",
        "--branch",
        branch,
        ...(workflowName !== null ? ["--workflow", workflowName] : []),
      ]),
    ),
  );
  // A newer successful or in-flight run also supersedes older failures.
  const recent = await runGhJsonArray(ctx, [
    "run",
    "list",
    "--repo",
    config.repo,
    "--branch",
    branch,
    "--limit",
    "1",
    "--json",
    "headSha,headBranch,createdAt",
  ]);
  let latestHead: CiHead | undefined;
  for (const row of recent) {
    if (!isRecord(row) || (row.headBranch && row.headBranch !== branch)) continue;
    const oid = asString(row.headSha),
      time = parseTimestamp(row.createdAt);
    if (oid && time !== null && (!latestHead || time > latestHead.time))
      latestHead = { key: `ci:${config.repo}:${branch}`, oid, time };
  }
  const rows: unknown[] = [];
  for (const batch of batches) {
    rows.push(...batch);
  }
  const seenRunIds = new Set<number>();
  const events: ExternalEvent[] = [];
  for (const row of rows) {
    if (!isRecord(row)) {
      continue;
    }
    if ("conclusion" in row && row.conclusion !== "failure") continue;
    const runId = asNumber(row.databaseId);
    // A run that started before the cursor but failed after it is still new: prefer updatedAt.
    const createdAtMs = parseTimestamp(row.updatedAt) ?? parseTimestamp(row.createdAt);
    const workflowName = asString(row.workflowName) ?? "";
    if (runId === null || createdAtMs === null || seenRunIds.has(runId)) {
      continue;
    }
    seenRunIds.add(runId);
    if (workflowNames.length > 0 && !workflowNames.includes(workflowName)) {
      continue;
    }
    const headBranch = asString(row.headBranch) ?? "";
    if (headBranch && headBranch !== branch) {
      continue;
    }
    const url = asString(row.url) ?? "";
    const name = asString(row.name) ?? workflowName;
    events.push({
      id: String(runId),
      createdAtMs,
      causeKey: `ci:${config.repo}:${branch}`,
      headTime: parseTimestamp(row.createdAt) ?? createdAtMs,
      ...(typeof row.headSha === "string" ? { headOid: row.headSha } : {}),
      ...(config.prNumber ? { prNumber: config.prNumber } : {}),
      ...(isRecord(row.actor) ? { authorLogin: loginOf(row.actor) } : {}),
      dedupeKey: `github_ci:${config.repo}:run:${runId}`,
      summary: `CI failed in ${config.repo}: ${workflowName || name} on ${headBranch || "unknown branch"}`,
      body: truncateBody(
        [
          `Workflow: ${workflowName}`,
          `Run: ${name}`,
          `Branch: ${headBranch}`,
          `Commit: ${asString(row.headSha) ?? ""}`,
          `Conclusion: ${asString(row.conclusion) ?? "failure"}`,
          `Event: ${asString(row.event) ?? ""}`,
          url,
        ].join("\n"),
      ),
      ...(url ? { url } : {}),
    });
  }
  return { events, ...(latestHead ? { latestHead } : {}) };
}
