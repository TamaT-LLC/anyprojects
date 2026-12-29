import type {
  ArenaGroup,
  ArenaPreviewResult,
  DiffFileEntry,
  HtmlArtifactSummary,
  MediaArtifact,
  MediaDeliveryMode,
  Permission,
  PermissionDecision,
  Project,
  ProjectRepository,
  PullRequestInfo,
  RemoteAuthContext,
  RepositoryVerificationSpec,
  ReviewVerdict,
  SafeModeState,
  Thread,
  ThreadDiffPayload,
  ThreadWorktreeInfo,
  TimelineItem,
  ToolCallItem,
  Turn,
  VerificationRun,
} from "@anyprojects/contracts";
import {
  isCommandAllowedForAuthContext,
  isHidden,
  resolveEffectivePermissionMode,
} from "@anyprojects/contracts";
import {
  ArrowLeft,
  Code2,
  Columns2,
  FileText,
  Maximize2,
  MessageSquare,
  Minimize2,
  Monitor,
  PanelTop,
  RefreshCw,
  Smartphone,
  Trash2,
  UnfoldVertical,
} from "lucide";
import {
  createEffect,
  createMemo,
  createSelector,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
  untrack,
} from "solid-js";
import { t as tr } from "../i18n/index.js";
import { partitionPendingPermissionsByTrust } from "./inspector-helpers.js";
import { PermissionCard, singleClick } from "./PermissionCard.js";
import { Button, Notice } from "./ui/index.js";
import "../arena.css";
import type { ObservePreviews, PreviewMode } from "../arena-preview.js";
import { isLocalPreviewConnection, recordedChecks } from "../arena-preview.js";
import {
  type ArenaAdoptionStrategy,
  type ArenaWorkerEntry,
  buildArenaWorkerEntries,
  computeArenaDiffTotals,
  isArenaAdoptionDisabled,
  isArenaDiffStale,
  outcome,
  resolveTerminalFetchKey,
  reviewCautions,
} from "../arena-review.js";
import { detectShikiLang } from "../diff-parser.js";
import {
  deriveThreadEvidenceState,
  isAdoptionAllowedForThread,
  resolveThreadRepositoryForEvidence,
  type ThreadEvidenceState,
} from "../evidence.js";
import {
  createGithubFileResolver,
  type FilePreviewTarget,
  type LocalFileReference,
} from "../file-references.js";
import type { MediaSessionManager } from "../media-session.js";
import { THREAD_LABEL } from "../project-activity.js";
import { getSharedShikiHighlightClient, type ShikiHighlightClient } from "../shiki-client.js";
import type { CommandErrorNotice } from "../store.js";
import { startupStatus } from "../thread-startup.js";
import { ArenaDecision } from "./ArenaDecision.js";
import { ArenaPreview, createPreviewBridge } from "./ArenaPreview.js";
import { UnifiedFilePatch } from "./DiffViewer.js";
import { statusBadgeStyle } from "./diff-draft.js";
import { ENGINE_META } from "./EngineBadge.js";
import { EvidenceCard } from "./EvidenceCard.js";
import { HtmlArtifactCard } from "./HtmlArtifactCard.js";
import { Icon } from "./Icon.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";
import { MediaGallery, useMediaContext } from "./MediaGallery.js";
import { repositoryName } from "./RepositoryControls.js";
import { Badge } from "./ui/index.js";

const EMPTY_TOOL_CALLS: readonly ToolCallItem[] = [];

// Existing consumers import these helpers from this module.
export {
  type ArenaAdoptionStrategy,
  type ArenaDiffTotals,
  type ArenaWorkerEntry,
  buildArenaWorkerEntries,
  compareTurnsNewestFirst,
  computeArenaDiffTotals,
  isArenaAdoptionDisabled,
  isArenaDiffStale,
  resolveTerminalFetchKey,
} from "../arena-review.js";

type DecisionRequest = { readonly sent: boolean; readonly commandId: string };

export interface ArenaSplitViewProps {
  readonly pendingPermissions?: readonly Permission[];
  readonly project?: Project | undefined;
  readonly authContext?: RemoteAuthContext;
  readonly nowMs?: number;
  readonly canResolvePermissions?: boolean;
  readonly canUpdateThreadPermissionMode?: boolean;
  readonly onResolvePermission?: (id: string, decision: PermissionDecision) => void;
  readonly onBatchResolve?: (ids: readonly string[], decision: PermissionDecision) => void;
  readonly onApproveArenaAndEnableAutoTrusted?: (
    workerIds: readonly string[],
    ids: readonly string[],
  ) => void;
  readonly repositories: readonly ProjectRepository[];
  readonly pulls?: readonly PullRequestInfo[] | undefined;
  readonly onPreviewFile?: ((target: FilePreviewTarget) => void) | undefined;
  readonly arena: ArenaGroup;
  readonly requestHtmlArtifact?: (item: HtmlArtifactSummary) => Promise<string>;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly turns: Readonly<Record<string, Turn>>;
  readonly diffs: Readonly<Record<string, ThreadDiffPayload>>;
  readonly diffLoading: Readonly<Record<string, boolean>>;
  readonly diffError?: Readonly<Record<string, string | null>>;
  readonly diffReceivedCount?: Readonly<Record<string, number>>;
  readonly worktrees?: Readonly<Record<string, ThreadWorktreeInfo>>;
  readonly safeMode: SafeModeState;
  readonly canPreview: boolean;
  readonly observePreviews: ObservePreviews;
  readonly onPreparePreview: (threadId: string) => void;
  readonly items: Readonly<Record<string, TimelineItem>>;
  readonly timeline?: Readonly<Record<string, readonly string[]>>;
  readonly historyLoadingByThread?: Readonly<Record<string, boolean>> | undefined;
  readonly wsUrl: string;
  readonly onOpenInbox: () => void;
  readonly lastError: CommandErrorNotice | null;
  readonly isConnected: boolean;
  readonly canManage: boolean;
  readonly onBackToChat: () => void;
  readonly onSelectThread: (threadId: string) => void;
  readonly onRequestDiff: (threadId: string) => boolean;
  readonly onAdoptWinner: (
    arenaGroupId: string,
    winnerThreadId: string,
    strategy: ArenaAdoptionStrategy,
  ) => DecisionRequest | undefined;
  readonly onDiscardArena: (arenaGroupId: string) => DecisionRequest | undefined;
  readonly onDismissError: () => void;
  readonly highlightClient?: ShikiHighlightClient;
  readonly verificationSpecs?: Readonly<Record<string, RepositoryVerificationSpec>> | undefined;
  readonly verificationRuns?: Readonly<Record<string, VerificationRun>> | undefined;
  readonly reviewVerdicts?: Readonly<Record<string, ReviewVerdict>> | undefined;
  readonly canRunVerification?: boolean | undefined;
  readonly onRunVerification?:
    | ((threadId: string, baseTarget?: "local" | "remote") => void)
    | undefined;
}

function CandidateCode(props: {
  readonly entry: ArenaWorkerEntry;
  readonly isDiffStale: boolean;
  readonly isConnected: boolean;
  readonly onRequestDiff: (threadId: string) => boolean;
  readonly highlightClient: ShikiHighlightClient;
}) {
  const [selectedFilePath, setSelectedFilePath] = createSignal<string | null>(null);

  const files = createMemo<readonly DiffFileEntry[]>(() => props.entry.diff?.files ?? []);
  const totals = createMemo(() => computeArenaDiffTotals(props.entry.diff));

  const activeFile = createMemo<DiffFileEntry | undefined>(() => {
    const list = files();
    if (list.length === 0) {
      return undefined;
    }
    const chosen = selectedFilePath();
    if (chosen) {
      const match = list.find((f) => f.path === chosen);
      if (match) {
        return match;
      }
    }
    return list[0];
  });
  const isSelectedFile = createSelector(() => activeFile()?.path);

  return (
    <div class="flex flex-1 flex-col gap-2.5 p-3.5">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2 font-mono text-xs">
          <span class="ap-ink-muted">
            {tr(totals().fileCount === 1 ? "{count} file" : "{count} files", {
              count: totals().fileCount,
            })}
          </span>
          <span class="ap-ink-success">+{totals().additions}</span>
          <span class="ap-ink-danger">-{totals().deletions}</span>
        </div>
        <button
          type="button"
          disabled={!props.isConnected || props.entry.diffLoading}
          onClick={() => props.onRequestDiff(props.entry.threadId)}
          class="rounded border ap-line-strong ap-fill-raised px-2 py-0.5 text-xs font-medium ap-ink-default ap-hover-fill-raised disabled:opacity-50"
        >
          {props.entry.diffLoading ? tr("Loading…") : tr("Refresh Diff")}
        </button>
      </div>

      <Show when={props.entry.diffError}>
        {(errMsg) => (
          <div
            role="alert"
            class="flex items-center justify-between gap-2 rounded border ap-line-danger ap-fill-danger-surface px-2.5 py-1.5 text-xs ap-ink-danger"
          >
            <span class="min-w-0 truncate">{errMsg()}</span>
            <button
              type="button"
              disabled={!props.isConnected || props.entry.diffLoading}
              onClick={() => props.onRequestDiff(props.entry.threadId)}
              class="shrink-0 rounded border ap-line-danger ap-fill-danger-surface px-2 py-0.5 text-xs font-medium ap-ink-danger ap-hover-fill-danger-surface disabled:opacity-50"
            >
              {tr("Retry Diff")}
            </button>
          </div>
        )}
      </Show>

      <Show when={props.isDiffStale}>
        <div
          role="status"
          data-arena-diff-stale={props.entry.threadId}
          class="rounded border ap-line-privileged ap-fill-privileged-surface px-2.5 py-1.5 text-xs ap-ink-privileged"
        >
          {tr(
            "Diff is from an earlier turn/checkpoint — refresh or wait for the latest turn diff before adopting.",
          )}
        </div>
      </Show>

      <Show when={props.entry.diff?.truncated}>
        <div class="rounded border ap-line-privileged ap-fill-privileged-surface px-2 py-1 text-xs ap-ink-privileged">
          {tr("Diff output truncated for size safety. Inspect full diff locally before adopting.")}
        </div>
      </Show>

      <Show
        when={files().length > 0}
        fallback={
          <div class="rounded-lg border border-dashed ap-line-subtle ap-fill-well px-3 py-4 text-center text-xs ap-ink-muted">
            {props.entry.diffLoading
              ? tr("Loading checkpoint diff…")
              : props.entry.diff
                ? tr("No file changes yet")
                : tr("Click Refresh Diff to inspect candidate patch")}
          </div>
        }
      >
        <div class="flex flex-wrap gap-1">
          <For each={files()}>
            {(file) => {
              const badge = () => statusBadgeStyle(file.status);
              const selected = () => isSelectedFile(file.path);
              return (
                <button
                  type="button"
                  aria-pressed={selected()}
                  onClick={() => setSelectedFilePath(file.path)}
                  class={`inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-xs transition-colors ${
                    selected()
                      ? "ap-line-accent ap-fill-raised ap-ink-default"
                      : "ap-line-subtle ap-fill-well ap-ink-muted ap-hover-ink-default"
                  }`}
                >
                  <span
                    class={`inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border text-xs font-bold ${badge().cls}`}
                  >
                    {badge().label}
                  </span>
                  <span class="min-w-0 truncate">{file.path}</span>
                </button>
              );
            }}
          </For>
        </div>

        <Show when={activeFile()}>
          {(file) => (
            <div class="overflow-hidden rounded-lg border ap-line-subtle ap-fill-well">
              <div class="flex items-center justify-between border-b ap-line-subtle ap-fill-panel px-2.5 py-1">
                <span class="truncate font-mono text-xs ap-ink-default">{file().path}</span>
                <span class="shrink-0 font-mono text-xs uppercase ap-ink-muted">
                  {detectShikiLang(file().path)}
                </span>
              </div>
              <UnifiedFilePatch file={file()} highlightClient={props.highlightClient} />
            </div>
          )}
        </Show>
      </Show>
    </div>
  );
}

type View = "preview" | "summary" | "code";
const views = [
  {
    id: "preview",
    get label() {
      return tr("Preview");
    },
    icon: PanelTop,
  },
  {
    id: "summary",
    get label() {
      return tr("Summary");
    },
    icon: FileText,
  },
  {
    id: "code",
    get label() {
      return tr("Code");
    },
    icon: Code2,
  },
] as const;
const modes = [
  {
    id: "fit",
    get label() {
      return tr("Fit to pane");
    },
    icon: Columns2,
  },
  {
    id: "desktop",
    get label() {
      return tr("Desktop · 1280 px");
    },
    icon: Monitor,
  },
  {
    id: "mobile",
    get label() {
      return tr("Mobile · 390 px");
    },
    icon: Smartphone,
  },
] as const;

function CandidateSummary(props: {
  entry: ArenaWorkerEntry;
  checks: ReturnType<typeof recordedChecks>;
  historyLoading?: boolean | undefined;
  evidence?: ThreadEvidenceState | undefined;
  isConnected?: boolean | undefined;
  canRunVerification?: boolean | undefined;
  onRunVerification?: ((baseTarget?: "local" | "remote") => void) | undefined;
  htmlArtifacts?: readonly HtmlArtifactSummary[] | undefined;
  mediaArtifacts?: readonly MediaArtifact[] | undefined;
  chatOutput?: string | undefined;
  latestTurnId?: string | undefined;
  onPreviewFile?: ((target: FilePreviewTarget) => void) | undefined;
  resolveFileReferenceUrl?: ((file: LocalFileReference) => string | null) | undefined;
  requestHtmlArtifact?: ((item: HtmlArtifactSummary) => Promise<string>) | undefined;
  mediaSession?: MediaSessionManager | undefined;
  mediaDeliveryMode?: MediaDeliveryMode | undefined;
  onCode: () => void;
}) {
  const totals = createMemo(() => computeArenaDiffTotals(props.entry.diff));
  const hasArtifacts = () =>
    (props.htmlArtifacts?.length ?? 0) > 0 || (props.mediaArtifacts?.length ?? 0) > 0;
  const sameAsChatOutput = createMemo(() => {
    const text = props.chatOutput?.trim();
    return Boolean(text && text === outcome(props.entry).trim());
  });
  const showChatResponse = createMemo(() => {
    const text = props.chatOutput?.trim();
    return Boolean(text && !sameAsChatOutput());
  });
  return (
    <div
      class="ap-scroll flex min-h-0 flex-1 flex-col overflow-y-auto"
      style={{ background: "var(--bg-canvas)" }}
    >
      <div
        class="ap-result"
        style={{
          flex: "none",
          overflow: "visible",
          "padding-bottom": showChatResponse() || sameAsChatOutput() ? "0" : undefined,
        }}
      >
        <Show when={props.evidence}>
          {(ev) => (
            <div class="mb-2.5">
              <EvidenceCard
                threadId={props.entry.threadId}
                evidence={ev()}
                isConnected={props.isConnected ?? true}
                canRunVerification={props.canRunVerification}
                isTurnActive={props.entry.hasActiveTurn}
                onRunVerification={props.onRunVerification}
              />
            </div>
          )}
        </Show>
        <h3>{tr("What changed")}</h3>
        <Show when={!sameAsChatOutput()}>
          <p>{outcome(props.entry)}</p>
          <For each={reviewCautions(props.entry, props.checks)}>
            {(item) => (
              <Notice tone="caution" class="mt-2">
                {item.detail}
              </Notice>
            )}
          </For>
          <Show when={props.entry.thread?.finishNextSteps}>
            <h3>{tr("Next step")}</h3>
            <p>{props.entry.thread?.finishNextSteps}</p>
          </Show>
        </Show>
      </div>
      <Show when={sameAsChatOutput()}>
        <div class="px-5" data-arena-chat-response="true">
          <MarkdownRenderer
            text={props.chatOutput ?? ""}
            turnId={props.latestTurnId}
            onPreviewFile={props.onPreviewFile}
            resolveFileReferenceUrl={props.resolveFileReferenceUrl}
            mediaArtifacts={props.mediaArtifacts}
            mediaSession={props.mediaSession}
            mediaDeliveryMode={props.mediaDeliveryMode}
          />
        </div>
      </Show>
      <Show when={showChatResponse()}>
        <section class="px-5 pt-5" data-arena-chat-response="true">
          <h3 class="mb-1.5 text-xs font-medium ap-ink-muted">{tr("Chat response")}</h3>
          <MarkdownRenderer
            text={props.chatOutput ?? ""}
            turnId={props.latestTurnId}
            onPreviewFile={props.onPreviewFile}
            resolveFileReferenceUrl={props.resolveFileReferenceUrl}
            mediaArtifacts={props.mediaArtifacts}
            mediaSession={props.mediaSession}
            mediaDeliveryMode={props.mediaDeliveryMode}
          />
        </section>
      </Show>
      <div
        class="ap-result"
        style={{
          flex: "none",
          overflow: "visible",
          "padding-top": showChatResponse() || sameAsChatOutput() ? undefined : "0",
        }}
      >
        <Show when={sameAsChatOutput()}>
          <For each={reviewCautions(props.entry, props.checks)}>
            {(item) => (
              <Notice tone="caution" class="mb-2">
                {item.detail}
              </Notice>
            )}
          </For>
          <Show when={props.entry.thread?.finishNextSteps}>
            <h3>{tr("Next step")}</h3>
            <p>{props.entry.thread?.finishNextSteps}</p>
          </Show>
        </Show>
        <Show when={hasArtifacts()}>
          <h3>{tr("Attached artifacts")}</h3>
          <For each={props.htmlArtifacts ?? []}>
            {(artifact) => (
              <HtmlArtifactCard
                artifact={artifact}
                request={props.requestHtmlArtifact}
                ready={props.isConnected ?? true}
              />
            )}
          </For>
          <Show when={(props.mediaArtifacts?.length ?? 0) > 0}>
            <MediaGallery
              artifacts={props.mediaArtifacts ?? []}
              mediaSession={props.mediaSession}
              mediaDeliveryMode={props.mediaDeliveryMode}
            />
          </Show>
        </Show>
        <h3>{tr("Checks in this run")}</h3>
        <Show
          when={props.checks.length}
          fallback={
            <Show
              when={props.historyLoading}
              fallback={<p class="ap-secondary">{tr("No check commands recorded.")}</p>}
            >
              <p class="ap-secondary" role="status" data-history-loading="true">
                {tr("Loading history…")}
              </p>
            </Show>
          }
        >
          <For each={props.checks}>
            {(check) => (
              <div class="ap-check-line">
                <code>{check.inputSummary}</code>
                <span
                  style={{ color: check.status === "failed" ? "var(--privileged-fg)" : undefined }}
                >
                  {check.status === "completed" ? tr("Ran") : tr(check.status)}
                </span>
              </div>
            )}
          </For>
          <p class="ap-secondary">{tr("Open the conversation to verify the output.")}</p>
        </Show>
        <Show when={props.entry.diff}>
          <h3>{tr("Scope")}</h3>
          <button type="button" class="ap-link" onClick={props.onCode}>
            {tr(
              totals().fileCount === 1
                ? "{count} file · +{added} −{removed} · View code"
                : "{count} files · +{added} −{removed} · View code",
              { count: totals().fileCount, added: totals().additions, removed: totals().deletions },
            )}
          </button>
        </Show>
      </div>
    </div>
  );
}

function adoptionReason(
  entry: ArenaWorkerEntry,
  stale: boolean,
  props: ArenaSplitViewProps,
  evidence: ThreadEvidenceState | undefined,
): string | null {
  if (!props.canManage) return tr("Full access is required to choose a version.");
  if (!props.isConnected) return tr("Reconnect to choose a version.");
  if (entry.thread?.status === "awaiting_permission") return tr("Waiting for approval.");
  if (entry.hasActiveTurn) return tr("Still working.");
  if (!entry.latestTurn || entry.thread?.status === "queued") return tr("Waiting to start.");
  if (!entry.hasAdoptableWorktree) return tr("No branch available to adopt.");
  if (entry.diffLoading) return tr("Checking changes…");
  if (!entry.diff || entry.diffError || stale) return tr("Changes need refreshing.");
  if (evidence && !isAdoptionAllowedForThread(evidence)) {
    return evidence.adoptDisabledReason ?? tr("Verification required before adopting.");
  }
  return null;
}

export function ArenaSplitView(props: ArenaSplitViewProps) {
  const workspace = () => props.arena.repoId === null;
  const media = useMediaContext();
  const repository = () => props.repositories.find((r) => r.id === props.arena.repoId);
  const target = () => {
    if (workspace()) return tr("Isolated Workspace");
    const repo = repository();
    return repo ? repositoryName(repo, props.repositories) : tr("Disconnected repository");
  };
  const highlightClient = () => props.highlightClient ?? getSharedShikiHighlightClient();

  const entries = createMemo(() =>
    buildArenaWorkerEntries(
      props.arena,
      props.threads,
      props.turns,
      props.diffs,
      props.diffLoading,
      props.worktrees,
      props.diffError,
    ),
  );
  const entriesById = createMemo<Record<string, ArenaWorkerEntry>>(() => {
    const map: Record<string, ArenaWorkerEntry> = {};
    for (const entry of entries()) {
      map[entry.threadId] = entry;
    }
    return map;
  });

  const isFinalized = createMemo(
    () => props.arena.status === "adopted" || props.arena.status === "discarded",
  );

  const pending = createMemo(() =>
    isFinalized()
      ? []
      : (props.pendingPermissions ?? []).filter(
          (p) => p.status === "pending" && props.arena.workerThreadIds.includes(p.threadId),
        ),
  );
  const pendingByTrust = createMemo(() => partitionPendingPermissionsByTrust(pending()));
  const trustedIds = createMemo(() => pendingByTrust().batchIds);
  const canResolve = () =>
    !!(
      props.isConnected &&
      props.canResolvePermissions &&
      props.authContext &&
      isCommandAllowedForAuthContext("ResolvePermission", props.authContext)
    );
  const eligibleWorkers = createMemo(() =>
    entries().flatMap(({ thread, latestTurn }) => {
      if (
        thread?.role !== "worker" ||
        thread.projectId !== props.arena.projectId ||
        thread.readOnly ||
        thread.status === "archived" ||
        isHidden(thread) ||
        latestTurn?.trustLevel === "untrusted" ||
        pending().some(
          (p) => p.threadId === thread.id && (p.trustLevel !== "trusted" || p.privileged),
        )
      )
        return [];
      return [thread];
    }),
  );
  const canUpgrade = () =>
    props.canUpdateThreadPermissionMode &&
    props.authContext &&
    isCommandAllowedForAuthContext("UpdateThreadPermissionMode", props.authContext) &&
    eligibleWorkers().some(
      (t) => resolveEffectivePermissionMode(props.project, t) !== "auto_trusted",
    );
  const inFlightFetchByWorker = new Map<
    string,
    { readonly key: string; readonly baselineCount: number }
  >();
  const [fetchedKeys, setFetchedKeys] = createSignal<Readonly<Record<string, string>>>({});
  const failedKeyByWorker = new Map<string, string>();
  let trackedArenaId: string | null = null;

  const workerIndexById = createMemo(() => {
    const map = new Map<string, number>();
    const ids = props.arena.workerThreadIds;
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i];
      if (id !== undefined) {
        map.set(id, i);
      }
    }
    return map;
  });

  const handleRequestDiff = (workerId: string): boolean => {
    failedKeyByWorker.delete(workerId);
    const baselineCount = props.diffReceivedCount?.[workerId] ?? 0;
    const latestTurn = entriesById()[workerId]?.latestTurn;
    const key = resolveTerminalFetchKey(latestTurn) ?? "manual";
    const sent = props.onRequestDiff(workerId);
    if (sent) {
      inFlightFetchByWorker.set(workerId, { key, baselineCount });
    }
    return sent;
  };

  // Auto-request diffs for arena candidates when uncached or after a turn reaches a terminal state.
  // Distinguishes in-flight requests from completed responses so failures/timeouts keep retryability.
  createEffect(() => {
    if (workspace()) return;
    const arenaId = props.arena.id;
    let currentFetched = untrack(fetchedKeys);
    if (trackedArenaId !== arenaId || !props.isConnected) {
      inFlightFetchByWorker.clear();
      if (Object.keys(currentFetched).length > 0) {
        setFetchedKeys({});
        currentFetched = {};
      }
      failedKeyByWorker.clear();
      trackedArenaId = arenaId;
      if (!props.isConnected) {
        return;
      }
    }
    const byId = entriesById();
    for (const workerId of props.arena.workerThreadIds) {
      const inFlight = inFlightFetchByWorker.get(workerId);
      const receivedCount = props.diffReceivedCount?.[workerId] ?? 0;
      const isLoading = Boolean(props.diffLoading[workerId]);
      let fetchedForWorker = currentFetched[workerId];
      if (inFlight) {
        if (receivedCount > inFlight.baselineCount) {
          inFlightFetchByWorker.delete(workerId);
          fetchedForWorker = inFlight.key;
          setFetchedKeys((prev) => ({ ...prev, [workerId]: inFlight.key }));
          failedKeyByWorker.delete(workerId);
        } else if (!isLoading) {
          inFlightFetchByWorker.delete(workerId);
          failedKeyByWorker.set(workerId, inFlight.key);
        }
      }

      if (isLoading || inFlightFetchByWorker.has(workerId)) {
        continue;
      }

      const terminalKey = resolveTerminalFetchKey(byId[workerId]?.latestTurn);
      const desiredKey =
        props.diffs[workerId] === undefined ? (terminalKey ?? "initial") : terminalKey;
      if (desiredKey === null) {
        continue;
      }
      if (fetchedForWorker === desiredKey || failedKeyByWorker.get(workerId) === desiredKey) {
        continue;
      }
      if (props.onRequestDiff(workerId)) {
        inFlightFetchByWorker.set(workerId, { key: desiredKey, baselineCount: receivedCount });
      }
    }
  });

  const [chosenView, setView] = createSignal<View>();
  const [mode, setMode] = createSignal<PreviewMode>("fit");
  const [synced, setSynced] = createSignal(true);
  const [version, refresh] = createSignal(0);
  const [sources, setSources] = createSignal<readonly ArenaPreviewResult[]>();
  const [attachments, attach] = createSignal<Record<string, string | undefined>>({});
  const [expanded, setExpanded] = createSignal<number | null>(null);
  const [single, setSingle] = createSignal(0);
  const [pair, setPair] = createSignal([0, 1]);
  const [decision, setDecision] = createSignal<
    { threadId: string; revision: string } | "discard" | "close"
  >();
  const [pendingId, setPendingId] = createSignal<string>();
  const selected = createMemo(() => {
    const target = decision();
    return target && typeof target !== "string" ? entriesById()[target.threadId] : undefined;
  });
  const mediaArtifactsByWorker = createMemo(() => {
    const map = new Map<string, MediaArtifact[]>();
    const all = media?.mediaArtifacts();
    if (!all) return map;
    const indexMap = workerIndexById();
    for (const artifact of Object.values(all)) {
      if (!indexMap.has(artifact.threadId)) continue;
      const list = map.get(artifact.threadId);
      if (list) list.push(artifact);
      else map.set(artifact.threadId, [artifact]);
    }
    return map;
  });
  const htmlArtifactsByWorker = createMemo(() => {
    const map = new Map<string, HtmlArtifactSummary[]>();
    const itemsRecord = props.items;
    const timelineRecord = props.timeline;
    const isHtmlItem = (item: TimelineItem | undefined): item is HtmlArtifactSummary =>
      item?.kind === "html" || item?.kind === "htmlArtifact" || item?.kind === "interactive";
    if (timelineRecord) {
      for (const workerId of props.arena.workerThreadIds) {
        const itemIds = timelineRecord[workerId];
        if (!itemIds || itemIds.length === 0) continue;
        let list: HtmlArtifactSummary[] | undefined;
        for (const itemId of itemIds) {
          const item = itemsRecord[itemId];
          if (!isHtmlItem(item) || item.threadId !== workerId) continue;
          if (!list) {
            list = [];
            map.set(workerId, list);
          }
          list.push(item);
        }
      }
      return map;
    }
    const indexMap = workerIndexById();
    for (const item of Object.values(itemsRecord)) {
      if (!isHtmlItem(item) || !indexMap.has(item.threadId)) continue;
      const list = map.get(item.threadId);
      if (list) list.push(item);
      else map.set(item.threadId, [item]);
    }
    return map;
  });
  const hasMcpArtifacts = createMemo(() =>
    props.arena.workerThreadIds.some(
      (id) =>
        (mediaArtifactsByWorker().get(id)?.length ?? 0) > 0 ||
        (htmlArtifactsByWorker().get(id)?.length ?? 0) > 0,
    ),
  );
  const fileResolverByWorker = createMemo(() => {
    const map = new Map<string, (file: LocalFileReference) => string | null>();
    const pulls = props.pulls ?? [];
    for (const workerId of props.arena.workerThreadIds) {
      map.set(
        workerId,
        createGithubFileResolver(props.repositories, pulls, props.worktrees?.[workerId]),
      );
    }
    return map;
  });
  const chatOutputByWorker = createMemo(() => {
    const map = new Map<string, string>();
    const itemsRecord = props.items;
    const timelineRecord = props.timeline;
    const byId = entriesById();
    for (const workerId of props.arena.workerThreadIds) {
      const latestTurnId = byId[workerId]?.latestTurn?.id;
      const candidateItems: TimelineItem[] = [];
      const itemIds = timelineRecord?.[workerId];
      if (itemIds && itemIds.length > 0) {
        for (const itemId of itemIds) {
          const item = itemsRecord[itemId];
          if (item && item.threadId === workerId) candidateItems.push(item);
        }
      } else {
        for (const item of Object.values(itemsRecord)) {
          if (item.threadId === workerId) candidateItems.push(item);
        }
      }
      const assistantMessages = candidateItems.filter(
        (item): item is Extract<TimelineItem, { kind: "message" }> =>
          item.kind === "message" && item.role === "assistant" && item.text.trim().length > 0,
      );
      if (assistantMessages.length === 0) continue;
      const selectedMessages = latestTurnId
        ? assistantMessages.filter((item) => item.turnId === latestTurnId)
        : assistantMessages;
      if (selectedMessages.length === 0) continue;
      map.set(workerId, selectedMessages.map((item) => item.text.trim()).join("\n\n---\n\n"));
    }
    return map;
  });
  const canSeePreview = () => props.isConnected && props.canPreview && !isFinalized();
  const sourceFor = (threadId: string) => sources()?.find((item) => item.threadId === threadId);
  const hasSite = createMemo(
    () =>
      !isFinalized() &&
      (sources()?.some((item) => item.kind !== "unavailable") ||
        Object.values(attachments()).some(Boolean) ||
        hasMcpArtifacts()),
  );
  const view = createMemo<View>(() =>
    workspace() && (!chosenView() || chosenView() === "code")
      ? "summary"
      : isFinalized() || !props.canPreview
        ? chosenView() === "code"
          ? "code"
          : "summary"
        : (chosenView() ??
          (canSeePreview() && (sources() === undefined || hasSite()) ? "preview" : "summary")),
  );
  const pairIds = () => pair().map((index) => props.arena.workerThreadIds[index] ?? "");
  const interactive = () =>
    pairIds().some((id) => sourceFor(id)?.kind === "site" || !!attachments()[id]);
  const isScrollablePreview = (id: string) => {
    if (attachments()[id]) return false;
    const kind = sourceFor(id)?.kind;
    if (
      kind === "site" ||
      kind === "image" ||
      kind === "markdown" ||
      kind === "table" ||
      kind === "data"
    ) {
      return true;
    }
    if (!kind || kind === "unavailable") {
      return (
        (mediaArtifactsByWorker().get(id)?.length ?? 0) > 0 ||
        (htmlArtifactsByWorker().get(id)?.length ?? 0) > 0 ||
        (chatOutputByWorker().get(id)?.length ?? 0) > 0
      );
    }
    return false;
  };
  const syncable = () => pairIds().every((id) => isScrollablePreview(id));
  const bridge = createPreviewBridge(() => synced() && syncable());
  const reviewable = () => props.canManage && props.isConnected && !isFinalized() && !pendingId();
  const letter = (index: number) => String.fromCharCode(65 + index);
  const label = (entry: ArenaWorkerEntry) => ENGINE_META[entry.engine].label;
  const stateLabel = (entry: ArenaWorkerEntry) =>
    entry.isWinner ? tr("Adopted") : THREAD_LABEL[entry.thread?.status ?? "queued"];
  const labelFor = (entry: ArenaWorkerEntry) =>
    `${letter(workerIndexById().get(entry.threadId) ?? -1)} · ${label(entry)}`;
  const allRunsList = createMemo(() => Object.values(props.verificationRuns ?? {}));
  const allVerdictsList = createMemo(() => Object.values(props.reviewVerdicts ?? {}));
  const hasEvidenceContext = () =>
    props.verificationSpecs !== undefined || props.verificationRuns !== undefined;
  const evidenceFor = (workerId: string): ThreadEvidenceState | undefined => {
    if (workspace() || !hasEvidenceContext()) return undefined;
    const thread = props.threads[workerId];
    if (!thread) return undefined;
    const repo = resolveThreadRepositoryForEvidence(thread, props.repositories);
    const spec = repo ? props.verificationSpecs?.[repo.id] : undefined;
    return deriveThreadEvidenceState({
      thread,
      repository: repo,
      verificationSpec: spec,
      runs: allRunsList(),
      verdicts: allVerdictsList(),
      latestTurn: entriesById()[workerId]?.latestTurn,
    });
  };
  const stale = (entry: ArenaWorkerEntry) =>
    isArenaDiffStale(entry, fetchedKeys()[entry.threadId] ?? null);
  const isAnswerOnlyComparison = createMemo(
    () =>
      !workspace() &&
      props.arena.status === "ready" &&
      entries().length > 0 &&
      entries().every(
        (entry) =>
          !entry.hasActiveTurn &&
          !!entry.thread &&
          !entry.diffLoading &&
          !entry.diffError &&
          !entry.diff?.truncated &&
          entry.diff?.files.length === 0 &&
          !stale(entry),
      ),
  );
  const locked = (entry: ArenaWorkerEntry) => {
    if (workspace())
      return (
        !reviewable() ||
        !props.isConnected ||
        isFinalized() ||
        entry.hasActiveTurn ||
        entry.thread?.status !== "completed"
      );
    const ev = evidenceFor(entry.threadId);
    return (
      !reviewable() ||
      isArenaAdoptionDisabled({
        isConnected: props.isConnected,
        isFinalized: isFinalized(),
        entry,
        isDiffStale: stale(entry),
        ...(ev ? { adoptAllowedByEvidence: isAdoptionAllowedForThread(ev) } : {}),
      })
    );
  };
  const revision = (entry: ArenaWorkerEntry) =>
    JSON.stringify([
      entry.latestTurn?.id,
      entry.latestTurn?.status,
      entry.thread?.revision,
      entry.diff?.headRef,
      props.diffReceivedCount?.[entry.threadId],
      props.worktrees?.[entry.threadId]?.branchName,
    ]);
  const validDecision = () => {
    const target = decision();
    const entry = selected();
    if (target === "close") return reviewable() && isAnswerOnlyComparison();
    if (target === "discard") return reviewable();
    return Boolean(
      (workspace() || repository()) &&
        entry &&
        target &&
        !locked(entry) &&
        target.revision === revision(entry),
    );
  };
  const confirm = (strategy: ArenaAdoptionStrategy) => {
    if (!validDecision()) return;
    const entry = selected();
    const request = entry
      ? props.onAdoptWinner(props.arena.id, entry.threadId, strategy)
      : props.onDiscardArena(props.arena.id);
    setDecision(undefined);
    if (request?.sent) setPendingId(request.commandId);
  };
  const toolCallsByWorker = createMemo(() => {
    const map = new Map<string, ToolCallItem[]>();
    const itemsRecord = props.items;
    const timelineRecord = props.timeline;
    if (timelineRecord) {
      const workerIds = props.arena.workerThreadIds;
      for (let i = 0; i < workerIds.length; i += 1) {
        const workerId = workerIds[i];
        if (!workerId) continue;
        const itemIds = timelineRecord[workerId];
        if (!itemIds || itemIds.length === 0) continue;
        let list: ToolCallItem[] | undefined;
        for (let j = 0; j < itemIds.length; j += 1) {
          const itemId = itemIds[j];
          if (!itemId) continue;
          const item = itemsRecord[itemId];
          if (item?.kind !== "toolCall") continue;
          if (!list) {
            list = [];
            map.set(workerId, list);
          }
          list.push(item);
        }
      }
      return map;
    }
    const indexMap = workerIndexById();
    const keys = Object.keys(itemsRecord);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (!key) continue;
      const item = itemsRecord[key];
      if (item?.kind !== "toolCall" || !indexMap.has(item.threadId)) {
        continue;
      }
      const list = map.get(item.threadId);
      if (list) {
        list.push(item);
      } else {
        map.set(item.threadId, [item]);
      }
    }
    return map;
  });
  const selectedChecks = createMemo(() => {
    const entry = selected();
    if (!entry) {
      return [];
    }
    return recordedChecks(
      toolCallsByWorker().get(entry.threadId) ?? EMPTY_TOOL_CALLS,
      entry.threadId,
      entry.latestTurn?.id,
    );
  });
  const availableViews = createMemo(() =>
    views.filter(
      (v) =>
        (v.id !== "preview" || (props.canPreview && !isFinalized())) &&
        (v.id !== "code" || !workspace()),
    ),
  );
  const previewKey = createMemo(() =>
    canSeePreview()
      ? JSON.stringify([
          props.arena.id,
          version(),
          ...entries().map((e) => [
            e.threadId,
            props.worktrees?.[e.threadId]?.worktreePath,
            resolveTerminalFetchKey(e.latestTurn),
          ]),
        ])
      : null,
  );
  createEffect(
    on(previewKey, (key) => {
      setSources(key ? undefined : []);
      if (key) onCleanup(props.observePreviews(props.arena.id, setSources));
      else attach({});
    }),
  );
  createEffect(
    on(
      () => props.arena.id,
      () => {
        setView(undefined);
        setSingle(0);
        setPair([0, 1]);
        setExpanded(null);
        setDecision(undefined);
        setPendingId(undefined);
        attach({});
      },
    ),
  );
  createEffect(() => {
    if (isFinalized() || !props.isConnected || !props.canManage) {
      setDecision(undefined);
      setPendingId(undefined);
    }
    // Solid can merge successive errors into the same store object.
    const failedId = props.lastError?.commandId;
    if (failedId && failedId === pendingId()) setPendingId(undefined);
  });
  function selectPair(side: number, index: number) {
    setPair((prev) => {
      const next = [...prev];
      if (next[1 - side] === index) next[1 - side] = prev[side] ?? 0;
      next[side] = index;
      return next;
    });
    setExpanded(null);
    setSingle(index);
  }

  return (
    <div class="ap-arena flex min-h-0 min-w-0 flex-1 flex-col" data-mode={view()}>
      {/* Safe Mode Alert Banner */}
      <Show when={props.safeMode.active}>
        <div class="flex items-center justify-between border-b ap-line-privileged ap-fill-privileged-surface px-4 py-2 text-xs ap-ink-privileged">
          <div class="flex items-center gap-2">
            <span class="rounded ap-fill-privileged-surface px-1.5 py-0.5 font-mono text-xs font-bold uppercase ap-ink-privileged">
              {tr("Safe Mode")}
            </span>
            <span>
              {props.safeMode.reason ?? tr("Automatic work is paused. Check Settings for details.")}
            </span>
          </div>
        </div>
      </Show>

      {/* Command Error Banner */}
      <Show when={props.lastError}>
        {(err) => (
          <div
            role="alert"
            data-command-error="true"
            class="flex items-center justify-between border-b ap-line-danger ap-fill-danger-surface px-4 py-2 text-xs ap-ink-danger"
          >
            <div class="flex min-w-0 items-center gap-2">
              <span class="rounded ap-fill-danger-surface px-1.5 py-0.5 font-mono text-xs uppercase ap-ink-danger">
                {err().code}
              </span>
              <span class="break-words">{err().message}</span>
            </div>
            <button
              type="button"
              onClick={props.onDismissError}
              class="ml-3 shrink-0 rounded px-1.5 py-0.5 text-xs ap-ink-danger ap-hover-fill-danger-surface"
            >
              {tr("Dismiss")}
            </button>
          </div>
        )}
      </Show>

      <header class="ap-compare-tools">
        <button
          type="button"
          class="ap-icon"
          aria-label={tr("Back to Chat")}
          title={tr("Back to chat")}
          onClick={props.onBackToChat}
        >
          <Icon name={ArrowLeft} size={16} />
          <span class="ap-wide-label">{tr("Chat")}</span>
        </button>
        <fieldset class="ap-segment" aria-label={tr("Compare by")}>
          <For each={availableViews()}>
            {(item) => (
              <button
                type="button"
                aria-pressed={view() === item.id}
                onClick={() => setView(item.id)}
              >
                <Icon name={item.icon} size={15} />
                {item.label}
              </button>
            )}
          </For>
        </fieldset>
        <Show when={view() === "preview" && canSeePreview()}>
          <div class="ap-preview-tools">
            <Show when={interactive()}>
              <fieldset class="ap-segment" aria-label={tr("Preview width")}>
                <For each={modes}>
                  {(size) => (
                    <button
                      type="button"
                      aria-pressed={mode() === size.id}
                      onClick={() => setMode(size.id)}
                      aria-label={size.label}
                      title={size.label}
                    >
                      <Icon name={size.icon} size={16} />
                    </button>
                  )}
                </For>
              </fieldset>
            </Show>
            <Show when={interactive() || syncable()}>
              <button
                type="button"
                class="ap-icon"
                disabled={!syncable()}
                aria-label={tr("Sync scroll")}
                aria-pressed={syncable() && synced()}
                title={
                  syncable()
                    ? tr("Sync scroll position between previews")
                    : tr("Requires two scrollable previews")
                }
                onClick={() => setSynced((value) => !value)}
              >
                <Icon name={UnfoldVertical} size={15} />
                <span class="ap-wide-label">{tr("Sync scroll")}</span>
              </button>
            </Show>
            <button
              type="button"
              class="ap-icon"
              aria-label={tr("Reload previews")}
              title={tr("Look for updated previews")}
              onClick={() => refresh((n) => n + 1)}
            >
              <Icon name={RefreshCw} size={15} />
            </button>
          </div>
        </Show>
        <Show when={!isFinalized() && props.canManage}>
          <button
            type="button"
            class="ap-icon ap-discard"
            aria-label={tr("Discard Arena")}
            title={tr("Discard comparison…")}
            disabled={!reviewable()}
            onClick={() => setDecision("discard")}
          >
            <Icon name={Trash2} size={15} />
          </button>
        </Show>
      </header>
      <Show when={pending().length}>
        <div class="mx-3 flex flex-wrap items-center gap-2 rounded-lg border ap-line-privileged ap-fill-privileged-surface px-3 py-2 text-xs">
          <span class="mr-auto">
            {tr(
              pending().length === 1
                ? "{count} approval request waiting in this comparison"
                : "{count} approval requests waiting in this comparison",
              { count: pending().length },
            )}
            <Show when={pendingByTrust().privilegedCount > 0}>
              <span data-privileged-excluded="true" class="block">
                {tr("Privileged commands excluded from bulk approval: {count}", {
                  count: pendingByTrust().privilegedCount,
                })}
              </span>
            </Show>
            <Show when={pendingByTrust().untrusted.length > 0}>
              {tr(
                pendingByTrust().untrusted.length === 1
                  ? " · {count} external request needs individual approval"
                  : " · {count} external requests need individual approval",
                { count: pendingByTrust().untrusted.length },
              )}
            </Show>
          </span>
          <Show when={canResolve() && trustedIds().length > 0}>
            <button
              type="button"
              class="rounded-lg border px-3 py-1.5"
              onClick={singleClick(() => props.onBatchResolve?.(trustedIds(), "approved"))}
            >
              {tr("Approve all ({p0})", { p0: trustedIds().length })}
            </button>
            <Show when={canUpgrade()}>
              <button
                type="button"
                class="rounded-lg border ap-line-success ap-fill-success-surface px-3 py-1.5"
                onClick={singleClick(() =>
                  props.onApproveArenaAndEnableAutoTrusted?.(
                    eligibleWorkers().map((t) => t.id),
                    trustedIds(),
                  ),
                )}
              >
                {tr("Approve all & Auto (Trusted)")}
              </button>
            </Show>
          </Show>
        </div>
      </Show>
      <details class="ap-compare-prompt ap-scroll">
        <summary>
          <span>
            {isFinalized()
              ? props.arena.status === "adopted"
                ? tr("Adopted")
                : tr("Discarded")
              : tr("{p0} versions", { p0: entries().length })}
          </span>
          <span title={repository()?.rootPath}>
            <strong>{target()}</strong> · {props.arena.prompt}
          </span>
        </summary>
        <p>
          <Show when={!workspace()} fallback={<strong>{tr("Isolated Workspace")}</strong>}>
            {tr("Same starting commit")}{" "}
            <code>{props.arena.baseCommit.slice(0, 8) || tr("unavailable")}</code>
          </Show>{" "}
          {tr("· Shared context v{p0}", { p0: props.arena.contextVersion })}
        </p>
      </details>
      <Show when={reviewable() && isAnswerOnlyComparison()}>
        <div class="flex flex-wrap items-center justify-between gap-2 ap-fill-accent-surface px-4 py-2 text-sm ap-ink-default">
          {tr("No file changes in this comparison — review the answers and close when done")}
          <Button type="button" variant="primary" onClick={() => setDecision("close")}>
            {tr("Done · Close comparison")}
          </Button>
        </div>
      </Show>
      <Show when={!hasSite() && !isFinalized() && view() === "summary" && sources()}>
        <div class="ap-no-preview">
          {!props.canPreview
            ? tr("Previews are available on the host computer.")
            : !props.isConnected
              ? tr("Previews are offline.")
              : tr("No web preview available.")}
          <Show when={canSeePreview()}>
            <button type="button" class="ap-link" onClick={() => setView("preview")}>
              {tr("Set up a preview")}
            </button>
          </Show>
        </div>
      </Show>
      <Show when={pendingId()}>
        <div role="status" class="ap-no-preview">
          {tr("Applying your decision…")}
        </div>
      </Show>
      <div class="ap-single-bar">
        <fieldset
          class="ap-single-picker ap-segment ap-switch-track"
          aria-label={tr("Switch version")}
          style={{ "--column": single() }}
        >
          <For each={props.arena.workerThreadIds}>
            {(id, index) => (
              <button
                type="button"
                aria-pressed={single() === index()}
                onClick={() => {
                  if (!pair().includes(index()))
                    selectPair(pair().indexOf(single()) === 1 ? 1 : 0, index());
                  else {
                    setExpanded(null);
                    setSingle(index());
                  }
                }}
                aria-label={tr("View {p0} · {p1}", {
                  p0: letter(index()),
                  p1: ENGINE_META[entriesById()[id]?.engine ?? "claude"].label,
                })}
              >
                {letter(index())}
              </button>
            )}
          </For>
        </fieldset>
        <Show when={entries()[single()]}>
          {(entry) => (
            <>
              <div class="flex-1 min-w-0">
                <strong class="block truncate text-sm">{label(entry())}</strong>
                <span class="ap-version-state block truncate">{stateLabel(entry())}</span>
              </div>
              <button
                type="button"
                class="ap-icon"
                aria-label={tr("Open conversation for {p0}", { p0: labelFor(entry()) })}
                title={tr("Open conversation")}
                onClick={() => props.onSelectThread(entry().threadId)}
              >
                <Icon name={MessageSquare} size={15} />
              </button>
            </>
          )}
        </Show>
      </div>

      <div class="ap-comparison ap-scroll" data-view={view()}>
        <For each={props.arena.workerThreadIds}>
          {(workerId, index) => (
            <Show when={entriesById()[workerId]}>
              {(entry) => {
                const workerEvidence = createMemo(() => evidenceFor(workerId));
                const reason = () =>
                  workspace()
                    ? null
                    : adoptionReason(entry(), stale(entry()), props, workerEvidence());
                const checks = createMemo(() =>
                  recordedChecks(
                    toolCallsByWorker().get(workerId) ?? EMPTY_TOOL_CALLS,
                    workerId,
                    entry().latestTurn?.id,
                  ),
                );
                const warnings = createMemo(() =>
                  workspace() ? [] : reviewCautions(entry(), checks()),
                );
                const large = () => expanded() === index();
                const toggleFocus = () => {
                  setExpanded(large() ? null : index());
                  setSingle(index());
                };
                return (
                  <article
                    data-arena-worker-id={workerId}
                    data-arena-engine={entry().engine}
                    data-arena-winner={entry().isWinner ? "true" : "false"}
                    data-single={single() === index() ? "true" : "false"}
                    data-in-pair={
                      (expanded() === null ? pair().includes(index()) : large()) ? "true" : "false"
                    }
                    aria-label={labelFor(entry())}
                    style={{ order: pair().indexOf(index()) }}
                  >
                    <header class="ap-version-head">
                      <Show
                        when={
                          entries().length > 2 && expanded() === null && pair().includes(index())
                        }
                        fallback={
                          <>
                            <span class="ap-version-letter">{letter(index())}</span>
                            <strong>{label(entry())}</strong>
                          </>
                        }
                      >
                        <select
                          class="ap-engine-select"
                          aria-label={
                            pair()[0] === index() ? tr("Left version") : tr("Right version")
                          }
                          onChange={(ev) => {
                            const target = Number(ev.currentTarget.value);
                            ev.currentTarget.value = String(index());
                            const side = pair().indexOf(index());
                            selectPair(side, target);
                            const name = side === 0 ? tr("Left version") : tr("Right version");
                            queueMicrotask(() =>
                              document
                                .querySelector<HTMLSelectElement>(
                                  `.ap-engine-select[aria-label="${name}"]`,
                                )
                                ?.focus({ preventScroll: true }),
                            );
                          }}
                        >
                          <For each={props.arena.workerThreadIds}>
                            {(id, option) => (
                              <option value={option()} selected={option() === index()}>
                                {letter(option())} ·{" "}
                                {ENGINE_META[entriesById()[id]?.engine ?? "claude"].label}
                              </option>
                            )}
                          </For>
                        </select>
                      </Show>
                      <Show
                        when={startupStatus(entry().thread)}
                        fallback={<span class="ap-version-state">{stateLabel(entry())}</span>}
                      >
                        {(status) => (
                          <Badge
                            data-thread-startup={status().phase}
                            tone={status().phase === "launch_failed" ? "danger" : "accent"}
                          >
                            {status().label}
                          </Badge>
                        )}
                      </Show>
                      <button
                        type="button"
                        class="ap-icon"
                        aria-label={tr("Open conversation for {p0}", { p0: labelFor(entry()) })}
                        title={tr("Open conversation")}
                        onClick={() => props.onSelectThread(workerId)}
                      >
                        <Icon name={MessageSquare} size={15} />
                      </button>
                      <button
                        type="button"
                        class="ap-icon ap-expand-version"
                        aria-label={
                          large()
                            ? tr("Compare side by side")
                            : tr("Expand {p0}", { p0: labelFor(entry()) })
                        }
                        title={large() ? tr("Compare side by side") : tr("Expand version")}
                        onClick={toggleFocus}
                      >
                        <Show when={large()} fallback={<Icon name={Maximize2} size={15} />}>
                          <Icon name={Minimize2} size={15} />
                        </Show>
                      </button>
                    </header>
                    <Show
                      when={
                        props.onResolvePermission && pending().some((p) => p.threadId === workerId)
                      }
                    >
                      <div class="ap-scroll ap-arena-file-limit shrink-0 overflow-y-auto">
                        <For each={pending().filter((p) => p.threadId === workerId)}>
                          {(permission) => (
                            <PermissionCard
                              permission={permission}
                              thread={entry().thread}
                              project={props.project}
                              authContext={props.authContext}
                              nowMs={props.nowMs}
                              worktreePath={props.worktrees?.[workerId]?.worktreePath}
                              canResolvePermissions={canResolve()}
                              canUpdateThreadPermissionMode={false}
                              onApproveAndEnableAutoWorktree={undefined}
                              onResolvePermission={(id, decision) =>
                                props.onResolvePermission?.(id, decision)
                              }
                            />
                          )}
                        </For>
                      </div>
                    </Show>
                    <Show when={startupStatus(entry().thread) && view() === "code"}>
                      <p role="status" class="px-3 py-2 text-sm">
                        {outcome(entry())}
                      </p>
                    </Show>
                    <div class="ap-version-view" hidden={view() !== "preview"}>
                      <Show when={!isFinalized()}>
                        <ArenaPreview
                          label={labelFor(entry())}
                          canManage={props.canManage}
                          result={sourceFor(workerId)}
                          loading={canSeePreview() && !sources()}
                          connected={props.isConnected}
                          local={
                            props.authContext?.mode !== "remote" &&
                            isLocalPreviewConnection(
                              props.wsUrl,
                              typeof window === "undefined" ? undefined : window.location,
                            )
                          }
                          canPrepare={
                            props.canManage &&
                            !!entry().thread &&
                            !entry().hasActiveTurn &&
                            !!props.worktrees?.[workerId]
                          }
                          startedAt={entry().latestTurn?.startedAt}
                          mode={mode()}
                          bridge={bridge}
                          attached={attachments()[workerId]}
                          version={version()}
                          reserved={[
                            props.wsUrl,
                            window.location.href,
                            ...Object.entries(attachments()).flatMap(([id, url]) =>
                              url && id !== workerId ? [url] : [],
                            ),
                          ]}
                          mediaArtifacts={mediaArtifactsByWorker().get(workerId)}
                          htmlArtifacts={htmlArtifactsByWorker().get(workerId)}
                          chatOutput={chatOutputByWorker().get(workerId)}
                          latestTurnId={entry().latestTurn?.id}
                          onPreviewFile={props.onPreviewFile}
                          resolveFileReferenceUrl={fileResolverByWorker().get(workerId)}
                          requestHtmlArtifact={props.requestHtmlArtifact}
                          mediaSession={media?.mediaSession}
                          mediaDeliveryMode={media?.mediaDeliveryMode()}
                          onAttach={(url) => attach((prev) => ({ ...prev, [workerId]: url }))}
                          onPrepare={() => props.onPreparePreview(workerId)}
                          onReload={() => refresh((n) => n + 1)}
                        />
                      </Show>
                    </div>
                    <Show when={view() === "summary"}>
                      <Show
                        when={!workspace()}
                        fallback={
                          <div
                            class="ap-scroll flex min-h-0 flex-1 flex-col overflow-y-auto"
                            style={{ background: "var(--bg-canvas)" }}
                          >
                            <div
                              class="ap-result"
                              style={{
                                flex: "none",
                                overflow: "visible",
                                "padding-bottom": "12px",
                              }}
                            >
                              <strong>{tr("Isolated Workspace")}</strong>
                              <Show when={startupStatus(entry().thread)}>
                                <p>{outcome(entry())}</p>
                              </Show>
                              <Show
                                when={
                                  !startupStatus(entry().thread) && entry().thread?.finishSummary
                                }
                              >
                                <p class="whitespace-pre-wrap">{entry().thread?.finishSummary}</p>
                              </Show>
                            </div>
                            <div
                              class="flex flex-col gap-3 px-5 pb-5"
                              data-workspace-summary-body="true"
                            >
                              <For each={props.timeline?.[workerId] ?? []}>
                                {(id) => {
                                  const item = props.items[id];
                                  if (!item || item.threadId !== workerId) return null;
                                  if (item.kind === "message" && item.role === "assistant")
                                    return (
                                      <MarkdownRenderer
                                        text={item.text}
                                        streaming={item.status === "streaming"}
                                        turnId={item.turnId}
                                        onPreviewFile={props.onPreviewFile}
                                        resolveFileReferenceUrl={fileResolverByWorker().get(
                                          workerId,
                                        )}
                                        mediaSession={media?.mediaSession}
                                        mediaDeliveryMode={media?.mediaDeliveryMode()}
                                      />
                                    );
                                  if (
                                    item.kind === "html" ||
                                    item.kind === "htmlArtifact" ||
                                    item.kind === "interactive"
                                  )
                                    return (
                                      <HtmlArtifactCard
                                        artifact={item}
                                        request={props.requestHtmlArtifact}
                                        ready={props.isConnected}
                                      />
                                    );
                                  return null;
                                }}
                              </For>
                              <MediaGallery
                                artifacts={Object.values(media?.mediaArtifacts() ?? {}).filter(
                                  (a) => a.threadId === workerId,
                                )}
                                mediaSession={media?.mediaSession}
                                mediaDeliveryMode={media?.mediaDeliveryMode()}
                              />
                            </div>
                          </div>
                        }
                      >
                        <CandidateSummary
                          entry={entry()}
                          checks={checks()}
                          historyLoading={Boolean(props.historyLoadingByThread?.[workerId])}
                          evidence={workerEvidence()}
                          isConnected={props.isConnected}
                          canRunVerification={props.canRunVerification}
                          onRunVerification={
                            props.onRunVerification
                              ? (baseTarget) => props.onRunVerification?.(workerId, baseTarget)
                              : undefined
                          }
                          htmlArtifacts={htmlArtifactsByWorker().get(workerId)}
                          mediaArtifacts={mediaArtifactsByWorker().get(workerId)}
                          chatOutput={chatOutputByWorker().get(workerId)}
                          latestTurnId={entry().latestTurn?.id}
                          onPreviewFile={props.onPreviewFile}
                          resolveFileReferenceUrl={fileResolverByWorker().get(workerId)}
                          requestHtmlArtifact={props.requestHtmlArtifact}
                          mediaSession={media?.mediaSession}
                          mediaDeliveryMode={media?.mediaDeliveryMode()}
                          onCode={() => setView("code")}
                        />
                      </Show>
                    </Show>
                    <Show when={view() === "code"}>
                      <div class="ap-version-code ap-scroll">
                        <CandidateCode
                          entry={entry()}
                          isDiffStale={stale(entry())}
                          highlightClient={highlightClient()}
                          isConnected={props.isConnected}
                          onRequestDiff={handleRequestDiff}
                        />
                      </div>
                    </Show>
                    <footer class="ap-version-footer">
                      <div>
                        <Show when={view() !== "summary" && warnings()[0]}>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            style={{ color: "var(--privileged-fg)" }}
                            onClick={() => setView("summary")}
                          >
                            {warnings()[0]?.label}
                            {warnings().length > 1 ? ` +${warnings().length - 1}` : ""}
                          </Button>
                        </Show>
                        <Show when={view() === "preview"}>
                          <button
                            type="button"
                            class="ap-brief"
                            title={tr("Read full summary")}
                            onClick={() => setView("summary")}
                          >
                            {outcome(entry())}
                          </button>
                        </Show>
                        <Show when={view() !== "preview"}>
                          <button
                            type="button"
                            class="ap-link"
                            onClick={() => props.onSelectThread(workerId)}
                          >
                            {tr("Open conversation")}
                          </button>
                        </Show>
                        <Show when={!isFinalized() && reason()}>
                          <div class="ap-choose-reason">
                            {reason()}
                            <Show when={entry().thread?.status === "awaiting_permission"}>
                              <button type="button" class="ap-link" onClick={props.onOpenInbox}>
                                {tr("Open inbox")}
                              </button>
                            </Show>
                            <Show
                              when={
                                props.isConnected &&
                                !entry().diffLoading &&
                                (stale(entry()) || entry().diffError)
                              }
                            >
                              <button
                                type="button"
                                class="ap-link"
                                onClick={() => handleRequestDiff(workerId)}
                              >
                                {tr("Retry")}
                              </button>
                            </Show>
                          </div>
                        </Show>
                      </div>
                      <Show when={!isFinalized() && props.canManage}>
                        <Button
                          type="button"
                          data-arena-adopt={workerId}
                          variant="primary"
                          disabled={locked(entry())}
                          aria-label={
                            workspace()
                              ? tr("Select this result")
                              : tr("Choose {p0}", { p0: labelFor(entry()) })
                          }
                          aria-haspopup="dialog"
                          onClick={() => {
                            setDecision({ threadId: workerId, revision: revision(entry()) });
                          }}
                        >
                          {workspace()
                            ? tr("Select this result")
                            : tr("Choose {p0}", { p0: letter(index()) })}
                        </Button>
                      </Show>
                    </footer>
                  </article>
                );
              }}
            </Show>
          )}
        </For>
      </div>

      <Show when={decision()}>
        <ArenaDecision
          workspace={workspace()}
          entry={selected()}
          discard={decision() === "discard" || decision() === "close"}
          close={decision() === "close"}
          count={entries().length}
          labelFor={labelFor}
          repositoryPath={repository()?.rootPath}
          branch={props.worktrees?.[selected()?.threadId ?? ""]?.baseBranch}
          attached={!!attachments()[selected()?.threadId ?? ""]}
          preview={sourceFor(selected()?.threadId ?? "")}
          checks={selectedChecks()}
          evidence={(() => {
            const picked = selected();
            return picked ? evidenceFor(picked.threadId) : undefined;
          })()}
          isConnected={props.isConnected}
          canRunVerification={props.canRunVerification}
          onRunVerification={
            selected() && props.onRunVerification
              ? (baseTarget) => {
                  const picked = selected();
                  if (picked) {
                    props.onRunVerification?.(picked.threadId, baseTarget);
                  }
                }
              : undefined
          }
          valid={validDecision()}
          onClose={() => setDecision(undefined)}
          onConfirm={confirm}
        />
      </Show>
    </div>
  );
}
