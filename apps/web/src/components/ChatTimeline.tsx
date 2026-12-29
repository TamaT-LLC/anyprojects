import type {
  BtwChipItem,
  CoordinatorViolation,
  Elicitation,
  EngineCircuitStatus,
  EngineCommandOption,
  EngineId,
  EngineUsageSnapshot,
  HtmlArtifactSummary,
  MediaArtifact,
  MediaDeliveryMode,
  MessageItem,
  PermissionDecision,
  ProjectRepository,
  RemoteAuthContext,
  SafeModeState,
  SubscriptionRecord,
  Thread,
  ThreadRole,
  ThreadStatus,
  TimelineItem,
  ToolCallItem,
  Turn,
} from "@anyprojects/contracts";
import {
  ALL_PERMISSION_MODES,
  CHAT_SCOPE,
  formatSanitizedToolDiagnostic,
  isPermissionMode,
  isRestartInterruptReason,
  type PermissionMode,
  type Project,
  resolveProjectPermissionMode,
} from "@anyprojects/contracts";
import {
  ArrowUp,
  Blocks,
  BookmarkPlus,
  ChevronDown,
  CodeXml,
  FolderGit2,
  GitBranch,
  GitCompare,
  Lightbulb,
  ListTodo,
  PenLine,
  ScanSearch,
  Shield,
  ShieldAlert,
  Square,
  SquareTerminal,
  Terminal,
} from "lucide";
import {
  batch,
  createEffect,
  createMemo,
  createRenderEffect,
  createSelector,
  createSignal,
  createUniqueId,
  For,
  type JSX,
  lazy,
  on,
  onCleanup,
  onMount,
  Show,
  untrack,
  useContext,
} from "solid-js";
import { unwrap } from "solid-js/store";
import {
  applyComposerCommandToDraft,
  applySlashHintToDraft,
  buildComposerCommandOptions,
  type CommandCatalogSource,
  type ComposerCommandOption,
  extractLeadingTriggerQuery,
  filterComposerCommandOptions,
  prioritizeRecentCommands,
} from "../command-options.js";
import {
  createElicitationDraftManager,
  formatSettledElicitationSummary,
} from "../elicitation-form.js";
import type { FilePreviewTarget, LocalFileReference } from "../file-references.js";
import { HostLabelContext } from "../host-label.js";
import { t as tr } from "../i18n/index.js";
import { resolveTurnMediaArtifact } from "../markdown.js";
import type { MediaSessionManager } from "../media-session.js";
import { isMobileShell } from "../mobile-bridge.js";
import type { ModelHistory } from "../model-options.js";
import { animateNavigation } from "../motion.js";
import { actionRequest, nextProjectAction } from "../project-activity.js";
import { isLiveTurn, runningLabel } from "../running-turn.js";
import {
  getLiveSlashValidationError,
  matchLeadingSlashCommand,
  parseSlashCommand,
  type SlashCommandHint,
  stripLeadingSlashCommandBody,
} from "../slash-commands.js";
import { type CommandErrorNotice, isPrivilegedTerminal } from "../store.js";
import { groupCompletedSteps } from "../timeline-groups.js";
import { toolFailureLabel } from "../tool-diagnostics.js";
import {
  type AttachmentState,
  createAttachments,
  createAttachmentView,
  SentAttachment,
  type Target,
  type Transfer,
} from "./Attachments.js";
import {
  ElicitationPromptDock,
  type ResolveElicitationDockInput,
} from "./ElicitationPromptDock.js";
import { EngineBadge, ThreadStatusDot, ToolCallStatusBadge } from "./EngineBadge.js";
import { HtmlArtifactCard } from "./HtmlArtifactCard.js";
import { Icon } from "./Icon.js";
import {
  type ProjectSettingsUpdateInput,
  permissionModeDescriptions,
  permissionModeLabels,
  resolveEffectiveCircuitState,
} from "./inspector-helpers.js";
import { LazyPanelBoundary } from "./LazyBoundary.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";
import { McpReadinessBanner } from "./McpReadinessBanner.js";
import { MediaGallery, useMediaContext } from "./MediaGallery.js";
import { MobileSyncNotice, type MobileSyncNoticeState } from "./MobileSyncNotice.js";
import { ModelPicker } from "./ModelPicker.js";
import { PermissionCard } from "./PermissionCard.js";
import { NextAction, type ProjectActions, WorkSummary } from "./ProjectActivity.js";
import { RepositorySelect, threadTarget } from "./RepositoryControls.js";
import { TourButton } from "./Tour.js";
import { Badge, type BadgeProps, Button, Card, CodeWell, Dialog, Notice } from "./ui/index.js";
import { type RequestActions, RequestBadge, WorkRequestStrip } from "./WorkRequestStrip.js";

const CompareDialog = lazy(() =>
  import("./CompareDialog.js").then((m) => ({ default: m.CompareDialog })),
);

export const INITIAL_VISIBLE_TIMELINE_ITEMS = 80;
export const MOBILE_INITIAL_VISIBLE_TIMELINE_ITEMS = 60;
export const LOAD_OLDER_TIMELINE_STEP = 80;
export const MAX_CACHED_COMMAND_CATALOG_KEYS = 16;

export function touchLruKeyOrder(
  order: Set<string>,
  key: string,
  maxKeys = MAX_CACHED_COMMAND_CATALOG_KEYS,
): string[] {
  order.delete(key);
  order.add(key);
  const evicted: string[] = [];
  while (order.size > maxKeys) {
    const oldest = order.values().next().value;
    if (oldest === undefined) {
      break;
    }
    order.delete(oldest);
    evicted.push(oldest);
  }
  return evicted;
}

export function applyBoundedRecordUpdate<T>(
  prev: Readonly<Record<string, T>>,
  key: string,
  value: T,
  evictedKeys: readonly string[],
): Record<string, T> {
  const next: Record<string, T> = { ...prev, [key]: value };
  for (let i = 0; i < evictedKeys.length; i += 1) {
    const evicted = evictedKeys[i];
    if (evicted !== undefined && evicted !== key) {
      delete next[evicted];
    }
  }
  return next;
}

const EMPTY_ELICITATIONS: readonly Elicitation[] = [];
const EMPTY_ELICIT_MAP: ReadonlyMap<string, readonly Elicitation[]> = new Map();

interface TurnFooterData {
  readonly turnId: string;
  readonly media?: readonly MediaArtifact[] | undefined;
  readonly elicitations?: readonly Elicitation[] | undefined;
  readonly violations?: readonly CoordinatorViolation[] | undefined;
}

const EMPTY_TURN_FOOTER_MAP: ReadonlyMap<string, TurnFooterData> = new Map();

function areStringListsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function areToolCallGroupsEqual(
  a: readonly ToolCallItem[] | undefined,
  b: readonly ToolCallItem[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.id !== b[i]?.id) return false;
  }
  return true;
}

const commandSourceLabels: Record<ComposerCommandOption["source"], string> = {
  get workspace() {
    return tr("Workspace");
  },
  get project() {
    return tr("Project");
  },
  get user() {
    return tr("User");
  },
  get session() {
    return tr("Session");
  },
  get builtin() {
    return tr("Built-in");
  },
};

const commandCategoryLabels: Record<ComposerCommandOption["category"], string> = {
  get workspace() {
    return tr("Workspace");
  },
  get skill() {
    return tr("Skill");
  },
  get command() {
    return tr("Command");
  },
};

export interface EngineModelDraft {
  readonly model: string;
  readonly effort: string;
}

export interface AppliedEngineConfig {
  readonly model: string | null;
  readonly effort: string | null;
}

export function buildEngineModelDraftKey(threadId: string, engine: EngineId): string {
  return `${threadId}:${engine}`;
}

export function formatMiddleTruncate(value: string, maxLength: number): string {
  if (value.length <= maxLength || maxLength < 5) {
    return value;
  }
  const keep = maxLength - 1;
  const tailLen = Math.ceil(keep * 0.45);
  const headLen = keep - tailLen;
  return `${value.slice(0, headLen)}…${value.slice(value.length - tailLen)}`;
}

export function applySlashCommandToDraft(currentDraft: string, hint: SlashCommandHint): string {
  return applySlashHintToDraft(currentDraft, hint);
}

export function stripLeadingSlashCommand(currentDraft: string): string {
  return stripLeadingSlashCommandBody(currentDraft);
}

export interface SwitchEngineInput {
  readonly engine: EngineId;
  readonly model?: string | null;
  readonly effort?: string | null;
}

export interface BtwSlashSubmitInput {
  readonly repoId?: string | null;
  readonly prompt: string;
  readonly engine?: EngineId;
  readonly readOnly: boolean;
  readonly fromThreadId?: string;
}

export interface ForkSlashSubmitInput {
  readonly engine?: EngineId;
  readonly title?: string;
}

export interface ArenaSlashSubmitInput {
  readonly permissionMode?: PermissionMode | null;
  readonly repoId?: string | null;
  readonly requestPreview?: boolean;
  readonly engines: readonly EngineId[];
  readonly prompt: string;
}

export function shouldShowTurnFailureAlert(
  thread: Pick<Thread, "id"> | undefined,
  activeTurn: Pick<Turn, "threadId" | "status"> | undefined,
  newChat?: boolean,
): boolean {
  return Boolean(
    !newChat &&
      thread &&
      activeTurn &&
      activeTurn.threadId === thread.id &&
      activeTurn.status === "failed",
  );
}

export function shouldShowTurnInterruptedAlert(
  thread: Pick<Thread, "id"> | undefined,
  activeTurn:
    | (Pick<Turn, "threadId" | "status"> & { readonly errorDetail?: string | null })
    | undefined,
  newChat?: boolean,
): boolean {
  if (!newChat && thread && activeTurn && activeTurn.threadId === thread.id) {
    if (activeTurn.status !== "interrupted") {
      return false;
    }
    if (
      activeTurn.errorDetail === "cancelled_by_user" ||
      activeTurn.errorDetail === "worktree_removed"
    ) {
      return false;
    }
    return true;
  }
  return false;
}

export const RESUME_INTERRUPTED_TURN_PROMPT =
  "The previous turn was interrupted. Inspect the worktree and latest progress, then continue and finish the remaining work.";

export function isEmptyCompletedTurn(
  turn:
    | (Pick<Turn, "id" | "threadId" | "status"> & {
        readonly triggerKind?: Turn["triggerKind"];
      })
    | undefined,
  itemIds: readonly string[],
  items: Readonly<Record<string, TimelineItem>>,
  hasTurnMedia: boolean,
): boolean {
  if (turn?.status !== "completed" || hasTurnMedia) {
    return false;
  }
  if (turn.triggerKind !== undefined && turn.triggerKind !== "user") {
    return false;
  }
  let sawUserMessage = false;
  for (const id of itemIds) {
    const item = items[id];
    if (!item || item.kind === "btwChip" || item.turnId !== turn.id) {
      continue;
    }
    if (item.kind !== "message") {
      return false;
    }
    if (item.role === "user") {
      sawUserMessage = true;
    } else if (
      (item.role === "assistant" || item.role === "thought") &&
      item.text.trim().length > 0
    ) {
      return false;
    }
  }
  return sawUserMessage;
}

export function findLastUserPromptForTurn(
  turnId: string | undefined,
  itemIds: readonly string[],
  items: Readonly<Record<string, TimelineItem>>,
): string | null {
  if (!turnId) {
    return null;
  }
  let lastText: string | null = null;
  for (const id of itemIds) {
    const item = items[id];
    if (item?.kind === "message" && item.turnId === turnId && item.role === "user") {
      const trimmed = item.text.trim();
      if (trimmed.length > 0) {
        lastText = trimmed;
      }
    }
  }
  return lastText;
}

export function formatCoordinatorViolationHeading(
  violation: Pick<CoordinatorViolation, "kind" | "revertedFiles">,
  threadRole?: ThreadRole,
): string {
  switch (violation.kind) {
    case "disallowed_tool":
      return threadRole === "worker"
        ? tr("Read-only worker policy blocked tool")
        : tr("Tool blocked by Coordinator policy");
    case "dirty_worktree":
      return violation.revertedFiles && violation.revertedFiles.length > 0
        ? tr("Coordinator edits reverted")
        : tr("Coordinator read-only worktree modified");
    case "wall_clock_exceeded":
      return tr("Coordinator turn time budget exceeded");
  }
}

export function partitionThreadCoordinatorViolations(
  violations: readonly CoordinatorViolation[],
  threadId: string | undefined,
  lastVisibleItemIdByTurn: ReadonlyMap<string, string>,
  options?: {
    readonly suppressUnloadedTurns?: boolean;
    readonly activeTurnId?: string | undefined;
  },
): {
  readonly byTurnId: ReadonlyMap<string, readonly CoordinatorViolation[]>;
  readonly orphan: readonly CoordinatorViolation[];
} {
  const byTurnId = new Map<string, CoordinatorViolation[]>();
  const orphan: CoordinatorViolation[] = [];
  if (!threadId || violations.length === 0) {
    return { byTurnId, orphan };
  }
  const suppressUnloaded = options?.suppressUnloadedTurns === true;
  const activeTurnId = options?.activeTurnId;
  for (const violation of violations) {
    if (violation.threadId !== threadId) {
      continue;
    }
    if (violation.turnId && lastVisibleItemIdByTurn.has(violation.turnId)) {
      const existing = byTurnId.get(violation.turnId);
      if (existing) {
        existing.push(violation);
      } else {
        byTurnId.set(violation.turnId, [violation]);
      }
    } else if (!suppressUnloaded || !violation.turnId || violation.turnId === activeTurnId) {
      orphan.push(violation);
    }
  }
  return { byTurnId, orphan };
}

export interface ChatTimelineProps extends ProjectActions {
  readonly requestActions?: RequestActions;
  unread?: boolean;
  divider?: string | undefined;
  onLeave?: () => void;
  onView?: (id: string, away: boolean) => void;
  readonly registerAction?: (fn: ((action: "commands" | "compare") => void) | undefined) => void;
  readonly openSurface?: (id: string) => void;
  readonly requestHtmlArtifact?: (item: HtmlArtifactSummary) => Promise<string>;
  readonly attachmentState?: AttachmentState;
  readonly elicitationDrafts?: ReturnType<typeof createElicitationDraftManager>;
  readonly project?: Project | undefined;
  readonly canUpdateProjectSettings?: boolean;
  readonly canUpdateThreadPermissionMode?: boolean;
  readonly onUpdateProjectSettings?: (input: ProjectSettingsUpdateInput) => void;
  readonly onUpdateThreadPermissionMode?: (threadId: string, mode: PermissionMode | null) => void;
  readonly newChat?: boolean;
  readonly startingChat?: boolean;
  readonly turnPending?: boolean;
  readonly projectName?: string | undefined;
  readonly showApprovalNotice: boolean;
  readonly startingComparison: boolean;
  readonly onReconnect: () => void;
  readonly projectCount?: number | undefined;
  readonly worktreePath?: string | undefined;
  readonly subscriptionsById?: Readonly<Record<string, SubscriptionRecord>>;
  readonly canResolvePermissions: boolean;
  readonly onResolvePermission: (permissionId: string, decision: PermissionDecision) => void;
  readonly onGrantFolder?: ((permissionId: string, repoId: string) => void) | undefined;
  readonly onApproveAndEnableAutoTrusted?:
    | ((permissionId: string, threadId: string) => void)
    | undefined;
  readonly onApproveAndEnableAutoWorktree: (permissionId: string, threadId: string) => void;
  readonly worktreeBranch?: string | undefined;
  readonly thread: Thread | undefined;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly activeTurn: Turn | undefined;
  readonly turns?: Readonly<Record<string, Turn>>;
  readonly itemIds: readonly string[];
  readonly items: Readonly<Record<string, TimelineItem>>;
  readonly timelineVersion?: number | undefined;
  readonly historyLoading?: boolean | undefined;
  readonly hasMoreHistory?: boolean | undefined;
  readonly loadingOlderHistory?: boolean | undefined;
  readonly olderHistoryError?: string | null | undefined;
  readonly onLoadOlderHistory?: (() => unknown) | undefined;
  readonly pendingMessageIds: ReadonlySet<string>;
  readonly safeMode: SafeModeState;
  readonly engineCircuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly engineUsage?: EngineUsageSnapshot | null;
  readonly onOpenUsage?: (anchor: HTMLElement) => void;
  readonly circuitNowMs?: number;
  readonly autonomousPaused: boolean;
  readonly autonomousTurnsSinceUser: number;
  readonly autonomousPauseReason: string | null;
  readonly coordinatorViolations?: readonly CoordinatorViolation[] | undefined;
  readonly onDismissCoordinatorViolation?: ((violationId: string) => void) | undefined;
  readonly lastError: CommandErrorNotice | null;
  readonly isConnected: boolean;
  readonly mobileSyncNotice?: MobileSyncNoticeState | undefined;
  readonly surfaceTarget?: { threadId: string; id: string } | undefined;
  readonly onSurfaceLocationEnd?: () => void;
  readonly focusComposer: boolean;
  readonly onComposerFocused: () => void;
  readonly hasProjectGoal: boolean;
  readonly loadingProject: boolean;
  readonly onOpenTour: () => void;
  readonly onRequestCreateProject?: (connect: boolean) => void;
  readonly repositories: readonly ProjectRepository[];
  readonly onPreviewFile?: ((target: FilePreviewTarget) => void) | undefined;
  readonly resolveFileReferenceUrl?: ((file: LocalFileReference) => string | null) | undefined;
  readonly transfer?: Transfer | undefined;
  readonly uploadThreadId?: string | undefined;
  readonly onPendingAttachmentsChange?: ((hasPending: boolean) => void) | undefined;
  /** 会話のメッセージを Project のルールにする操作。権限と信頼度の判定は呼び出し側で行う。 */
  readonly canPromoteRule?: ((message: MessageItem) => boolean) | undefined;
  readonly onPromoteRule?: ((message: MessageItem) => void) | undefined;
  readonly onSendPrompt: (
    text: string,
    attachments?: readonly import("@anyprojects/contracts").PromptAttachment[],
    targetWorkRequestId?: string,
  ) => boolean;
  readonly onBtwRequested: (input: BtwSlashSubmitInput) => void;
  readonly onForkThread: (input: ForkSlashSubmitInput) => void;
  readonly onStartArena: (input: ArenaSlashSubmitInput, onSettled?: (ok: boolean) => void) => void;
  readonly mcpReadiness?: import("@anyprojects/contracts").McpReadiness | undefined;
  readonly onResolveMcpReadiness?: (
    threadId: string,
    turnId: string,
    attempt: number,
    action: "retry" | "continue",
  ) => void;
  readonly canFlagSilentTurn?: boolean;
  readonly onFlagSilentTurn?: (target: {
    projectId: string;
    threadId: string;
    turnId: string;
  }) => void;
  readonly onCancelTurn: (turnId: string) => void;
  readonly modelHistory: ModelHistory;
  readonly commandCatalog?: CommandCatalogSource | undefined;
  readonly switchingModel: boolean;
  readonly onSwitchEngine: (input: SwitchEngineInput) => void;
  readonly onResumeAutonomousLoop: () => void;
  readonly onDismissError: () => void;
  readonly draft?: string;
  readonly onDraftChange?: (value: string) => void;
  readonly modelDraftsByKey?: Readonly<Record<string, EngineModelDraft>> | undefined;
  readonly onModelDraftChange?: ((key: string, next: EngineModelDraft | null) => void) | undefined;
  readonly appliedConfigByKey?: Readonly<Record<string, AppliedEngineConfig>> | undefined;
  readonly onAppliedConfigChange?: ((key: string, next: AppliedEngineConfig) => void) | undefined;
  /**
   * Phase 5: `false` when the connection may not issue thread-control commands (remote
   * supervisor scope). Timeline browsing and the autonomous-continue approval stay available.
   */
  readonly canControlThread?: boolean | undefined;
  /** Phase 5: non-null disables prompt submission and explains why (supervisor / drain). */
  readonly composerBlockedReason?: string | null | undefined;
  /** Phase 9: Media artifacts and session for Turn Media Strip & Markdown inline media. */
  readonly mediaArtifacts?: Readonly<Record<string, MediaArtifact>> | undefined;
  readonly mediaDeliveryMode?: MediaDeliveryMode | undefined;
  readonly mediaSession?: MediaSessionManager | undefined;
  /** ACP Form Elicitations (AskUserQuestion / request_user_input / MCP form elicitations). */
  readonly elicitations?: readonly Elicitation[] | undefined;
  readonly authContext?: RemoteAuthContext | undefined;
  readonly isSubmittingElicitation?: boolean | undefined;
  readonly onResolveElicitation?: ((input: ResolveElicitationDockInput) => void) | undefined;
}

export function SilentTurnGroup(props: {
  canFlag?: boolean | undefined;
  group: Map<string, string[]>;
  thread: ChatTimelineProps["thread"];
  turns: ChatTimelineProps["turns"];
  onFlagSilentTurn: ChatTimelineProps["onFlagSilentTurn"];
  renderItem: (id: string) => JSX.Element;
}) {
  return (
    <details data-silent-turn-group="true">
      <summary class="truncate text-xs ap-ink-muted">
        {(props.group.size === 1 &&
          props.turns?.[props.group.keys().next().value ?? ""]?.dispositionHeadline) ||
          tr("Checked {p0} background event(s) · all clear", {
            p0: props.group.size,
          })}
      </summary>
      <For each={[...props.group.keys()]}>
        {(id) => (
          <section class="space-y-2 py-2">
            <For each={props.group.get(id)}>{props.renderItem}</For>
            <Button
              size="sm"
              data-flag-silent-turn={id}
              disabled={props.canFlag === false || props.turns?.[id]?.feedbackRecorded}
              onClick={() => {
                const thread = props.thread;
                if (thread)
                  props.onFlagSilentTurn?.({
                    projectId: thread.projectId,
                    threadId: thread.id,
                    turnId: id,
                  });
              }}
            >
              {tr("Should have notified me")}
            </Button>
          </section>
        )}
      </For>
    </details>
  );
}
export function BackgroundTrigger(props: { trigger: string; item: MessageItem }) {
  return (
    <details
      data-background-trigger={props.trigger}
      data-timeline-item-id={props.item.id}
      data-message-id={props.item.id}
      class="text-xs ap-ink-muted"
    >
      <summary class="cursor-pointer">
        {tr("Background event")} · {props.trigger}
      </summary>
      <div class="whitespace-pre-wrap break-words">{props.item.text}</div>
    </details>
  );
}

function MessageCard(props: {
  requests: readonly import("@anyprojects/contracts").WorkRequestView[] | undefined;
  transfer: Transfer | undefined;
  target: Target | undefined;
  readonly onPreviewFile?: ((target: FilePreviewTarget) => void) | undefined;
  readonly resolveFileReferenceUrl?: ((file: LocalFileReference) => string | null) | undefined;
  item: MessageItem;
  isPendingAck: boolean;
  resolveMediaArtifact?: ((src: string) => MediaArtifact | undefined) | undefined;
  mediaSession?: MediaSessionManager | undefined;
  mediaDeliveryMode?: MediaDeliveryMode | undefined;
  canPromoteRule?: ((message: MessageItem) => boolean) | undefined;
  onPromoteRule?: ((message: MessageItem) => void) | undefined;
}) {
  const isUser = () => props.item.role === "user";
  const isThought = () => props.item.role === "thought";
  const isEmptyInterrupted = () =>
    props.item.status === "interrupted" && props.item.text.trim().length === 0;

  return (
    <Show when={!isEmptyInterrupted()}>
      <Show
        when={!isThought()}
        fallback={
          <div
            data-timeline-item-id={props.item.id}
            data-message-id={props.item.id}
            data-message-role={props.item.role}
            data-message-status={props.item.status}
            class="my-1.5 rounded-lg border ap-line-subtle ap-fill-panel px-3.5 py-2.5"
          >
            <div class="mb-1 flex items-center gap-2 text-xs font-mono ap-ink-subtle">
              <span>{tr("Thought")}</span>
              <Show when={props.item.status === "streaming"}>
                <span class="h-1.5 w-1.5 rounded-full ap-fill-accent animate-pulse" />
              </Show>
            </div>
            <div class="text-sm leading-relaxed ap-ink-muted whitespace-pre-wrap break-words">
              {props.item.text}
            </div>
          </div>
        }
      >
        <div
          data-timeline-item-id={props.item.id}
          data-message-id={props.item.id}
          data-message-role={props.item.role}
          data-message-status={props.item.status}
          tabIndex={-1}
          class={isUser() ? "ap-bubble" : "ap-reply"}
        >
          <div
            class={
              props.requests?.length
                ? "flex flex-wrap items-center gap-2"
                : "flex items-center gap-2"
            }
          >
            <Show when={!isUser()} fallback={<span class="sr-only">{tr("You")}</span>}>
              <span class="ap-author">
                <Icon name={Blocks} size={17} class="ap-ink-accent" />
                AnyProjects
              </span>
            </Show>
            <For each={props.requests}>{(r) => <RequestBadge request={r} />}</For>
            <Show when={props.item.role === "assistant" && props.item.model}>
              {(model) => (
                <span
                  data-reply-model
                  class="min-w-0 truncate font-mono text-xs leading-5 ap-ink-muted"
                  title={model()}
                >
                  {model()}
                </span>
              )}
            </Show>
            <Show when={props.isPendingAck}>
              <Badge tone="neutral" class="font-mono ap-ink-muted">
                {tr("sending…")}
              </Badge>
            </Show>
            <Show when={props.item.status === "streaming"}>
              <Badge tone="accent" class="items-center gap-1 font-mono">
                <span class="h-1.5 w-1.5 rounded-full ap-fill-accent animate-pulse" />
                {tr("streaming")}
              </Badge>
            </Show>
            <Show when={props.item.status === "interrupted"}>
              <Badge tone="privileged" class="font-mono">
                {tr("interrupted")}
              </Badge>
            </Show>
            <Show when={!props.isPendingAck && props.canPromoteRule?.(props.item)}>
              <button
                type="button"
                data-promote-context-rule
                class="ap-promote-rule"
                aria-label={tr("Save as project rule")}
                title={tr("Save as project rule")}
                onClick={() => props.onPromoteRule?.(props.item)}
              >
                <Icon name={BookmarkPlus} size={15} />
              </button>
            </Show>
          </div>

          <For each={props.item.attachments}>
            {(item) => (
              <Show when={props.transfer && props.target}>
                {(target) => (
                  <SentAttachment
                    target={target()}
                    transfer={props.transfer as Transfer}
                    item={item}
                  />
                )}
              </Show>
            )}
          </For>
          {/* Single text field rendered identically during streaming & after completion */}
          <MarkdownRenderer
            text={props.item.text}
            streaming={props.item.status === "streaming"}
            turnId={props.item.turnId}
            resolveMediaArtifact={props.resolveMediaArtifact}
            resolveFileReferenceUrl={props.resolveFileReferenceUrl}
            onPreviewFile={props.onPreviewFile}
            mediaSession={props.mediaSession}
            mediaDeliveryMode={props.mediaDeliveryMode}
          />
        </div>
      </Show>
    </Show>
  );
}

function CoordinatorViolationCard(props: {
  readonly violation: CoordinatorViolation;
  readonly threadRole?: ThreadRole | undefined;
  readonly onDismiss?: ((violationId: string) => void) | undefined;
}) {
  const isBlocked = () => props.violation.kind === "disallowed_tool";
  const isWorkerReadOnly = () => isBlocked() && props.threadRole === "worker";
  return (
    <Notice
      tone={isBlocked() ? "danger" : "caution"}
      role="alert"
      data-coordinator-violation={props.violation.id}
      data-violation-kind={props.violation.kind}
      class="my-2 px-3.5 py-2.5 text-xs"
    >
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <Badge
              tone={isBlocked() ? "danger" : "privileged"}
              class="font-mono font-semibold uppercase"
            >
              {props.violation.kind}
            </Badge>
            <span class="font-semibold">
              {formatCoordinatorViolationHeading(props.violation, props.threadRole)}
            </span>
          </div>
          <p class="mt-1 break-words font-mono text-xs opacity-90">{props.violation.detail}</p>
          <Show when={isBlocked()}>
            <p class="mt-1 text-xs opacity-80">
              {isWorkerReadOnly()
                ? tr(
                    "Read-only workers cannot edit files or run shell commands. Use built-in read/diff MCP tools (git_diff, git_summary, list_files, search_files).",
                  )
                : tr(
                    "Coordinator threads cannot edit files or run shell commands. Delegate them to a worker or use an approved MCP tool.",
                  )}
            </p>
          </Show>
        </div>
        <Show when={props.onDismiss}>
          {(onDismiss) => (
            <Button
              size="sm"
              type="button"
              aria-label={tr("Dismiss policy notice")}
              onClick={() => onDismiss()(props.violation.id)}
              variant="ghost"
              class="shrink-0"
            >
              {tr("Dismiss")}
            </Button>
          )}
        </Show>
      </div>
    </Notice>
  );
}

function SettledElicitationCard(props: { readonly elicitation: Elicitation }) {
  const summary = createMemo(() => formatSettledElicitationSummary(props.elicitation));
  const badgeTone = (): NonNullable<BadgeProps["tone"]> => {
    switch (summary().statusTone) {
      case "emerald":
        return "success";
      case "amber":
        return "privileged";
      case "rose":
        return "danger";
      case "zinc":
        return "neutral";
    }
  };
  return (
    <Card
      padding="sm"
      data-settled-elicitation={props.elicitation.id}
      data-elicitation-status={props.elicitation.status}
      data-elicitation-delivery-status={props.elicitation.deliveryStatus}
      class="my-1.5 ap-line-subtle ap-fill-panel text-xs"
    >
      <div class="space-y-1.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="min-w-0 max-w-full truncate font-medium ap-ink-default">
            {props.elicitation.message || tr("Agent question")}
          </span>
          <Badge tone={badgeTone()} class="shrink-0 font-mono font-semibold uppercase">
            {summary().statusLabel}
          </Badge>
        </div>
        <Show when={summary().rows.length > 0}>
          <dl class="space-y-1 border-t ap-line-subtle pt-1.5 text-xs">
            <For each={summary().rows}>
              {(row) => (
                <div class="flex flex-wrap items-baseline gap-1.5">
                  <dt class="ap-ink-muted">{row.label}:</dt>
                  <dd
                    data-elicitation-answer={row.key}
                    data-redacted={row.isRedacted ? "true" : undefined}
                    class={
                      row.isRedacted
                        ? "font-mono text-xs ap-ink-privileged"
                        : "font-medium ap-ink-default break-words"
                    }
                  >
                    {row.valueText}
                  </dd>
                </div>
              )}
            </For>
          </dl>
        </Show>
        <Show when={summary().deliveryNotice}>
          {(notice) => (
            <Notice
              tone="caution"
              role="note"
              data-elicitation-delivery-notice="true"
              class="px-2 py-1 text-xs"
            >
              {notice()}
            </Notice>
          )}
        </Show>
      </div>
    </Card>
  );
}

function ToolCallCard(props: {
  item: ToolCallItem;
  group: readonly ToolCallItem[] | undefined;
  items: Readonly<Record<string, TimelineItem>>;
  defaultOpen?: boolean | undefined;
  settledByToolCallId?: ReadonlyMap<string, readonly Elicitation[]> | undefined;
}) {
  const [feedback, setFeedback] = createSignal<"Copied" | "Copy failed" | null>(null);
  let reset: AbortSignal | undefined;
  const clear = () => setFeedback(null);
  onCleanup(() => reset?.removeEventListener("abort", clear));
  const copy = async () => {
    const item = props.item;
    try {
      await navigator.clipboard.writeText(
        formatSanitizedToolDiagnostic({
          attribution: item.failureAttribution ?? null,
        }),
      );
      setFeedback("Copied");
    } catch {
      setFeedback("Copy failed");
    }
    reset?.removeEventListener("abort", clear);
    reset = AbortSignal.timeout(2000);
    reset.addEventListener("abort", clear, { once: true });
  };
  const [isOpen, setIsOpen] = createSignal(untrack(() => Boolean(props.defaultOpen)));
  createEffect(
    on(
      () => props.defaultOpen,
      (nextDefault) => {
        if (nextDefault) {
          setIsOpen(true);
        }
      },
      { defer: true },
    ),
  );
  const entryIds = createMemo(
    () => (props.group ? props.group.map((g) => g.id) : [props.item.id]),
    undefined,
    { equals: areStringListsEqual },
  );
  const linkedElicitations = createMemo<readonly Elicitation[]>(() => {
    const map = props.settledByToolCallId;
    if (!map || map.size === 0) return EMPTY_ELICITATIONS;
    const out: Elicitation[] = [];
    for (const callId of entryIds()) {
      const list = map.get(callId);
      if (list) {
        out.push(...list);
      }
    }
    return out.length > 0 ? out : EMPTY_ELICITATIONS;
  });
  return (
    <>
      <details
        class="ap-tool"
        data-timeline-item-id={props.item.id}
        open={isOpen()}
        onToggle={(ev) => setIsOpen(ev.currentTarget.open)}
      >
        <summary>
          <Icon name={Terminal} size={15} />
          <Show
            when={props.group}
            fallback={
              <>
                <span class="truncate">{props.item.toolName}</span>
                <ToolCallStatusBadge status={props.item.status} />
              </>
            }
          >
            {(group) => (
              <span>
                {group().length} {tr("steps completed")}
              </span>
            )}
          </Show>
          <Icon name={ChevronDown} class="ml-auto" size={15} />
        </summary>
        <Show when={isOpen()}>
          <ol class="ap-scroll max-h-60 overflow-auto">
            <For each={entryIds()}>
              {(callId) => {
                const call = () => {
                  const live = props.items[callId];
                  return live?.kind === "toolCall" ? live : props.item;
                };
                return (
                  <li class="break-words whitespace-pre-wrap px-3 py-2 font-mono text-xs ap-ink-default">
                    <strong>{call().toolName}</strong> · {call().toolKind}
                    <div class="break-all mt-1 ap-ink-muted">{call().inputSummary}</div>
                    <Show when={call().outputSummary}>
                      {(output) => (
                        <CodeWell
                          class={`mt-2 rounded border p-2 whitespace-pre-wrap break-all ${
                            call().status === "failed"
                              ? "ap-line-danger ap-fill-danger-surface ap-ink-danger"
                              : "ap-line-strong ap-fill-well ap-ink-default"
                          }`}
                        >
                          {output()}
                        </CodeWell>
                      )}
                    </Show>
                  </li>
                );
              }}
            </For>
          </ol>
        </Show>
      </details>
      <Show when={toolFailureLabel(props.item)}>
        {(label) => (
          <div class="flex min-w-0 flex-wrap items-center justify-between gap-2 px-2 pb-2 text-xs">
            <span class="break-words ap-ink-danger">{label()}</span>
            <Button
              size="sm"
              type="button"
              data-copy-diagnostic=""
              class="shrink-0"
              aria-live="polite"
              onClick={copy}
            >
              {tr(feedback() ?? "Copy diagnostic")}
            </Button>
          </div>
        )}
      </Show>
      <Show when={linkedElicitations().length > 0}>
        <For each={linkedElicitations()}>
          {(elicit) => <SettledElicitationCard elicitation={elicit} />}
        </For>
      </Show>
    </>
  );
}

function btwStatusBadgeTone(status: ThreadStatus): NonNullable<BadgeProps["tone"]> {
  switch (status) {
    case "running":
      return "accent";
    case "completed":
      return "success";
    case "awaiting_permission":
    case "needs_input":
      return "privileged";
    case "failed":
    case "blocked":
      return "danger";
    case "reminded":
      return "accent";
    default:
      return "neutral";
  }
}

function BtwChipCard(props: {
  readonly chip: BtwChipItem;
  readonly workerThread: Thread | undefined;
  readonly onSelectThread: (threadId: string) => void;
}) {
  const engine = () => props.workerThread?.preferredEngine ?? props.chip.engine;
  const readOnly = () => Boolean(props.chip.readOnly ?? props.workerThread?.readOnly);
  const status = (): ThreadStatus => props.workerThread?.status ?? props.chip.status ?? "queued";

  return (
    <Button
      size="sm"
      type="button"
      data-timeline-item-id={props.chip.id}
      data-btw-chip-id={props.chip.id}
      data-btw-worker-id={props.chip.workerThreadId}
      data-btw-readonly={readOnly() ? "true" : "false"}
      aria-label={tr("Open /btw thread: {p0}", { p0: props.chip.title })}
      onClick={() => props.onSelectThread(props.chip.workerThreadId)}
      class="group h-auto w-fit max-w-full flex-wrap justify-start gap-2 py-1.5 whitespace-normal text-left ap-line-accent ap-fill-accent-surface ap-ink-accent"
    >
      <Badge tone="accent" class="font-mono uppercase">
        /btw
      </Badge>
      <Show when={engine()}>{(eng) => <EngineBadge engine={eng()} compact />}</Show>
      <Show when={readOnly()}>
        <Badge tone="accent" class="font-mono uppercase">
          {tr("read-only")}
        </Badge>
      </Show>
      <span class="max-w-80 truncate font-medium ap-ink-default">{props.chip.title}</span>
      <Badge tone={btwStatusBadgeTone(status())} class="items-center gap-1 font-mono uppercase">
        <ThreadStatusDot status={status()} />
        {tr(status())}
      </Badge>
      <span class="ap-ink-accent transition-transform group-hover:translate-x-0.5">→</span>
    </Button>
  );
}

const starters = (hasProjectGoal: boolean) => [
  {
    get title() {
      return tr("Explore code");
    },
    icon: CodeXml,
    draft: "Explain how this project works and point me to the most important files.",
  },
  {
    title: hasProjectGoal ? tr("Plan this goal") : tr("Plan a change"),
    icon: ListTodo,
    draft: hasProjectGoal
      ? "Read the shared project goal and break it into tasks. Show which tasks can run in parallel and wait for my review before editing files."
      : "Help me plan the following change before editing any files: ",
  },
  {
    get title() {
      return tr("Review code");
    },
    icon: ScanSearch,
    draft: "Review the latest commit for regressions and suggest tests for anything at risk.",
  },
];

/** 切断した Worker 自体への送信と、独立した新しい作業の開始を区別する。 */
export function resolveDraftRepository(
  thread: Pick<Thread, "id" | "repoId"> | undefined,
  repositories: readonly Pick<ProjectRepository, "id" | "isPrimary" | "kind">[],
  selected: string | null | undefined,
  text: string,
) {
  const parsed = parseSlashCommand(text);
  const primary = repositories.find((repo) => repo.isPrimary)?.id;
  const inherited = thread?.repoId === undefined ? primary : thread.repoId;
  const repoId = selected === undefined ? inherited : selected;
  const disconnected = !!thread?.repoId && !repositories.some((repo) => repo.id === thread.repoId);
  const needsReconnect =
    disconnected &&
    (parsed.kind === "prompt" ||
      parsed.kind === "fork" ||
      (parsed.kind === "btw" && parsed.fromThreadId === thread.id));
  const isArena =
    parsed.kind === "arena" || (parsed.kind === "error" && parsed.command === "/arena");
  const sideTask =
    parsed.kind === "btw"
      ? !parsed.fromThreadId
      : parsed.kind === "error" &&
        (parsed.command === "/btw" || parsed.command === "/ask") &&
        !/\s--from(?:=|\s|$)/.test(text);
  const git = repositories.filter((r) => r.kind !== "folder");
  const arenaRepoId = repositories.some((r) => r.id === repoId && r.kind === "folder")
    ? git[0]?.id
    : (repoId ?? git.find((r) => r.isPrimary)?.id ?? git[0]?.id);
  const showTarget = isArena
    ? git.length > 0
    : sideTask && (repositories.length > 0 || disconnected || !!repoId);
  return { parsed, repoId, arenaRepoId, isArena, showTarget, needsReconnect };
}

function CommandSurface(props: { sheet: boolean; close: () => void; children: JSX.Element }) {
  let dialog!: HTMLDialogElement;
  onMount(() => {
    if (!props.sheet) return;
    dialog.showModal();
    onCleanup(() => dialog.close());
  });
  return (
    <Show when={props.sheet} fallback={props.children}>
      <dialog
        ref={dialog}
        class="ap-command-sheet"
        aria-label={tr("Commands and skills")}
        onCancel={props.close}
        onPointerDown={(event) => {
          if (event.target === dialog && event.clientY < dialog.getBoundingClientRect().top)
            props.close();
        }}
      >
        <button type="button" class="ap-sheet-close" onClick={props.close}>
          {tr("Close")}
        </button>
        {props.children}
      </dialog>
    </Show>
  );
}

export function ChatTimeline(props: ChatTimelineProps) {
  const hostLabel = useContext(HostLabelContext);
  const elicitationDraftManager = props.elicitationDrafts ?? createElicitationDraftManager();
  if (!props.elicitationDrafts) onCleanup(() => elicitationDraftManager.clearAll());
  const mediaCtx = useMediaContext();
  const allMediaArtifacts = createMemo(
    () => props.mediaArtifacts ?? mediaCtx?.mediaArtifacts() ?? {},
  );
  const effectiveMediaSession = () => props.mediaSession ?? mediaCtx?.mediaSession;
  const effectiveDeliveryMode = () => props.mediaDeliveryMode ?? mediaCtx?.mediaDeliveryMode();
  const [comparing, setComparing] = createSignal(false);
  createEffect(
    on(
      () => props.thread?.id,
      () => setComparing(false),
    ),
  );
  const initialVisibleLimit = () =>
    isMobileShell() ? MOBILE_INITIAL_VISIBLE_TIMELINE_ITEMS : INITIAL_VISIBLE_TIMELINE_ITEMS;
  const [visibleLimit, setVisibleLimit] = createSignal(initialVisibleLimit());
  // Anchor the top rendered item while scrolled away from bottom so live tail appends
  // never evict older items out from under the reader.
  const [pinnedStartId, setPinnedStartId] = createSignal<string | null>(null);
  const resetTimelineWindow = () => {
    batch(() => {
      setPinnedStartId(null);
      setVisibleLimit(initialVisibleLimit());
    });
  };

  const timeline = createMemo(() => {
    const ids = props.itemIds;
    if (props.timelineVersion !== undefined) {
      void props.timelineVersion;
      return untrack(() => groupCompletedSteps(ids, unwrap(props.items)));
    }
    return groupCompletedSteps(ids, props.items);
  });
  const visibleIds = createMemo(() => timeline().visible, undefined, {
    equals: areStringListsEqual,
  });
  const windowedIds = createMemo(
    () => {
      const ids = visibleIds();
      const limit = visibleLimit();
      let startIdx = Math.max(0, ids.length - limit);
      const pinned = pinnedStartId();
      if (pinned !== null) {
        const pinnedIdx = ids.indexOf(pinned);
        if (pinnedIdx !== -1 && pinnedIdx < startIdx) {
          startIdx = pinnedIdx;
        }
      }
      return startIdx === 0 ? ids : ids.slice(startIdx);
    },
    undefined,
    { equals: areStringListsEqual },
  );
  const timelineGroups = createMemo(() => {
    const keys: string[] = [];
    const groups = new Map<string, Map<string, string[]>>();
    let group: Map<string, string[]> | undefined;
    for (const id of windowedIds()) {
      const item = props.items[id];
      const tid = item && "turnId" in item ? item.turnId : null;
      if (!tid || props.turns?.[tid]?.disposition !== "silent") {
        group = undefined;
        keys.push(id);
        continue;
      }
      if (!group) {
        group = new Map();
        const key = `silent:${id}`;
        groups.set(key, group);
        keys.push(key);
      }
      const ids = group.get(tid);
      if (ids) ids.push(id);
      else group.set(tid, [id]);
    }
    return { keys, groups };
  });
  const renderTimelineItem = (itemId: string) => {
    const item = () => props.items[itemId];
    const initialKind = untrack(() => props.items[itemId]?.kind);
    const renderResolved = (resolved: () => TimelineItem) => {
      const kind = initialKind ?? resolved().kind;
      if (kind === "message") {
        const message = () => resolved() as MessageItem;
        const background = () => {
          const item = message();
          if (item.role !== "user") return;
          const turn =
            props.turns?.[item.turnId] ??
            (props.activeTurn?.id === item.turnId ? props.activeTurn : undefined);
          return turn?.triggerKind === "user" ? undefined : turn?.triggerKind;
        };
        return (
          <Show
            when={background()}
            fallback={
              <>
                <Show when={props.divider === itemId}>
                  <div data-unread-divider="true" class="flex items-center gap-2 py-2">
                    <hr class="flex-1 ap-line-accent" />
                    <Badge tone="accent">{tr("New reply")}</Badge>
                    <hr class="flex-1 ap-line-accent" />
                  </div>
                </Show>
                <MessageCard
                  requests={
                    message().role === "user"
                      ? props.activity.requests?.origin.get(itemId)
                      : undefined
                  }
                  transfer={props.transfer}
                  target={attachmentTarget()}
                  item={resolved() as MessageItem}
                  isPendingAck={isPendingMessage(itemId)}
                  resolveFileReferenceUrl={props.resolveFileReferenceUrl}
                  onPreviewFile={props.onPreviewFile}
                  resolveMediaArtifact={(src) =>
                    resolveTurnMediaArtifact(
                      turnMediaByTurnId().get((resolved() as MessageItem).turnId),
                      (resolved() as MessageItem).turnId,
                      src,
                    )
                  }
                  mediaSession={effectiveMediaSession()}
                  mediaDeliveryMode={effectiveDeliveryMode()}
                  canPromoteRule={props.canPromoteRule}
                  onPromoteRule={props.onPromoteRule}
                />
              </>
            }
          >
            {(trigger) => <BackgroundTrigger trigger={trigger()} item={message()} />}
          </Show>
        );
      }
      if (kind === "interactive") {
        const item = () => resolved() as HtmlArtifactSummary;
        return (
          <div class="ap-html-slot" data-timeline-item-id={itemId}>
            <div
              class="ap-html-card"
              data-interactive={itemId}
              data-html-artifact-id={itemId}
              tabIndex={-1}
            >
              <header>
                <strong>{item().title}</strong>
                <span>{tr("Revision {p0}", { p0: String(item().revision) })}</span>
                <Show when={item().submittedRevision === item().revision}>
                  <span>{tr("Submitted")}</span>
                </Show>
                <Show when={item().untrusted}>
                  <span>{tr("Read only")}</span>
                </Show>
                <button
                  type="button"
                  data-open-surface
                  disabled={!props.openSurface}
                  onClick={() => props.openSurface?.(itemId)}
                >
                  {tr("Open surface")}
                </button>
              </header>
            </div>
          </div>
        );
      }
      if (kind === "htmlArtifact" || kind === "html") {
        return (
          <HtmlArtifactCard
            artifact={resolved() as HtmlArtifactSummary}
            request={props.requestHtmlArtifact}
            ready={props.isConnected}
          />
        );
      }
      if (kind === "toolCall") {
        const toolGroup = createMemo(() => timeline().groups.get(itemId), undefined, {
          equals: areToolCallGroupsEqual,
        });
        return (
          <ToolCallCard
            item={resolved() as ToolCallItem}
            group={toolGroup()}
            items={props.items}
            defaultOpen={
              (resolved() as ToolCallItem).status === "failed" &&
              (resolved() as ToolCallItem).turnId === latestTurnId()
            }
            settledByToolCallId={partitionedSettledElicitations().byToolCallId}
          />
        );
      }
      const btwItem = () => resolved() as BtwChipItem;
      return (
        <BtwChipCard
          chip={btwItem()}
          workerThread={props.threads[btwItem().workerThreadId]}
          onSelectThread={props.onSelectThread}
        />
      );
    };
    return (
      <>
        <Show when={item()}>{(resolved) => renderResolved(resolved)}</Show>
        <Show when={turnFooterByItemId().get(itemId)}>
          {(footer) => (
            <>
              <Show when={footer().media}>
                {(mediaList) => (
                  <section
                    aria-label={tr("Turn Media Strip")}
                    data-turn-media-strip={footer().turnId}
                    class="mt-1"
                  >
                    <MediaGallery
                      artifacts={mediaList()}
                      mediaSession={effectiveMediaSession()}
                      mediaDeliveryMode={effectiveDeliveryMode()}
                      label={tr("Turn media attachments")}
                    />
                  </section>
                )}
              </Show>
              <Show when={footer().elicitations}>
                {(settledList) => (
                  <For each={settledList()}>
                    {(elicit) => <SettledElicitationCard elicitation={elicit} />}
                  </For>
                )}
              </Show>
              <Show when={footer().violations}>
                {(violations) => (
                  <For each={violations()}>
                    {(violation) => (
                      <CoordinatorViolationCard
                        violation={violation}
                        threadRole={props.thread?.role}
                        onDismiss={props.onDismissCoordinatorViolation}
                      />
                    )}
                  </For>
                )}
              </Show>
            </>
          )}
        </Show>
        <Show when={isContextBoundary(itemId)}>
          <p
            role="note"
            class="my-5 border-t ap-line-strong pt-3 text-center text-xs leading-relaxed ap-ink-muted"
          >
            {tr("Messages above are saved in your history. The assistant starts fresh here.")}
          </p>
        </Show>
      </>
    );
  };
  const hiddenOlderCount = () => Math.max(0, visibleIds().length - windowedIds().length);
  const latestTurnId = createMemo(() => {
    if (props.activeTurn?.id) {
      return props.activeTurn.id;
    }
    const ids = visibleIds();
    const scan = (itemsMap: Readonly<Record<string, TimelineItem>>) => {
      for (let i = ids.length - 1; i >= 0; i -= 1) {
        const it = itemsMap[ids[i] ?? ""];
        if (it && it.kind !== "btwChip") {
          return it.turnId;
        }
      }
      return undefined;
    };
    if (props.timelineVersion !== undefined) {
      void props.timelineVersion;
      return untrack(() => scan(unwrap(props.items)));
    }
    return scan(props.items);
  });
  const turnMediaByTurnId = createMemo(() => {
    const tid = props.thread?.id;
    const map = new Map<string, MediaArtifact[]>();
    if (!tid) {
      return map;
    }
    for (const artifact of Object.values(allMediaArtifacts())) {
      if (artifact.threadId !== tid || artifact.source.kind !== "turn") {
        continue;
      }
      const list = map.get(artifact.source.turnId);
      if (list) {
        list.push(artifact);
      } else {
        map.set(artifact.source.turnId, [artifact]);
      }
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.createdAt - b.createdAt);
    }
    return map;
  });
  const lastVisibleItemIdByTurn = createMemo(() => {
    const ids = visibleIds();
    const build = (itemsMap: Readonly<Record<string, TimelineItem>>) => {
      const map = new Map<string, string>();
      for (const id of ids) {
        const item = itemsMap[id];
        if (!item) {
          continue;
        }
        if (item.kind !== "btwChip") {
          if (item.kind === "message" && item.role === "thought" && map.has(item.turnId)) {
            continue;
          }
          map.set(item.turnId, id);
        }
      }
      return map;
    };
    if (props.timelineVersion !== undefined) {
      void props.timelineVersion;
      return untrack(() => build(unwrap(props.items)));
    }
    return build(props.items);
  });
  const orphanTurnMediaEntries = createMemo(() => {
    const mediaMap = turnMediaByTurnId();
    if (mediaMap.size === 0) {
      return [];
    }
    const attached = lastVisibleItemIdByTurn();
    const suppressUnloaded = Boolean(props.hasMoreHistory);
    const activeTurnId = props.activeTurn?.id;
    const entries: Array<readonly [string, readonly MediaArtifact[]]> = [];
    for (const [turnId, artifacts] of mediaMap.entries()) {
      if (attached.has(turnId) || artifacts.length === 0) {
        continue;
      }
      if (suppressUnloaded && turnId !== activeTurnId) {
        continue;
      }
      entries.push([turnId, artifacts] as const);
    }
    return entries;
  });
  const threadViolations = createMemo(() =>
    partitionThreadCoordinatorViolations(
      props.coordinatorViolations ?? [],
      props.thread?.id,
      lastVisibleItemIdByTurn(),
      {
        suppressUnloadedTurns: Boolean(props.hasMoreHistory),
        activeTurnId: props.activeTurn?.id,
      },
    ),
  );
  const pendingThreadPermissions = createMemo(() =>
    props.newChat
      ? []
      : props.activity.permissions.filter(
          (p) => p.threadId === props.thread?.id && p.status === "pending",
        ),
  );
  const threadElicitations = createMemo(() => {
    const tid = props.thread?.id;
    if (!tid || props.newChat) {
      return [];
    }
    const list = (props.elicitations ?? []).filter((e) => e.threadId === tid);
    if (list.length <= 1) {
      return list;
    }
    return [...list].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  });
  const pendingThreadElicitations = createMemo(() =>
    threadElicitations().filter((e) => e.status === "pending"),
  );
  const hasPendingSyncElicitation = createMemo(() =>
    pendingThreadElicitations().some((e) => e.delivery === "sync"),
  );
  const partitionedSettledElicitations = createMemo(() => {
    const settled = threadElicitations().filter((e) => e.status !== "pending");
    if (settled.length === 0) {
      return {
        byToolCallId: EMPTY_ELICIT_MAP,
        byTurnId: EMPTY_ELICIT_MAP,
        orphan: EMPTY_ELICITATIONS,
      };
    }
    const byToolCallId = new Map<string, Elicitation[]>();
    const byTurnId = new Map<string, Elicitation[]>();
    const orphan: Elicitation[] = [];
    const canonicalToolCallIdByRef = new Map<string, string>();
    const ids = props.itemIds;
    const indexToolCalls = (itemsMap: Readonly<Record<string, TimelineItem>>) => {
      for (const id of ids) {
        const item = itemsMap[id];
        if (item?.kind === "toolCall") {
          canonicalToolCallIdByRef.set(item.id, item.id);
          if (item.acpToolCallId) {
            canonicalToolCallIdByRef.set(item.acpToolCallId, item.id);
          }
        }
      }
    };
    if (props.timelineVersion !== undefined) {
      void props.timelineVersion;
      untrack(() => indexToolCalls(unwrap(props.items)));
    } else {
      indexToolCalls(props.items);
    }
    const lastByTurn = lastVisibleItemIdByTurn();
    const suppressUnloaded = Boolean(props.hasMoreHistory);
    const activeTurnId = props.activeTurn?.id;
    for (const elicit of settled) {
      const canonicalToolCallId = elicit.toolCallId
        ? canonicalToolCallIdByRef.get(elicit.toolCallId)
        : undefined;
      if (canonicalToolCallId) {
        const existing = byToolCallId.get(canonicalToolCallId);
        if (existing) existing.push(elicit);
        else byToolCallId.set(canonicalToolCallId, [elicit]);
      } else if (lastByTurn.has(elicit.turnId)) {
        const existing = byTurnId.get(elicit.turnId);
        if (existing) existing.push(elicit);
        else byTurnId.set(elicit.turnId, [elicit]);
      } else if (!suppressUnloaded || elicit.turnId === activeTurnId) {
        orphan.push(elicit);
      }
    }
    return { byToolCallId, byTurnId, orphan };
  });
  const turnFooterByItemId = createMemo<ReadonlyMap<string, TurnFooterData>>(() => {
    const mediaMap = turnMediaByTurnId();
    const elicitMap = partitionedSettledElicitations().byTurnId;
    const violationMap = threadViolations().byTurnId;
    if (mediaMap.size === 0 && elicitMap.size === 0 && violationMap.size === 0) {
      return EMPTY_TURN_FOOTER_MAP;
    }
    const lastByTurn = lastVisibleItemIdByTurn();
    const turnIds = new Set<string>([
      ...mediaMap.keys(),
      ...elicitMap.keys(),
      ...violationMap.keys(),
    ]);
    const out = new Map<string, TurnFooterData>();
    for (const turnId of turnIds) {
      const anchorItemId = lastByTurn.get(turnId);
      if (!anchorItemId) continue;
      const media = mediaMap.get(turnId);
      const elicitations = elicitMap.get(turnId);
      const violations = violationMap.get(turnId);
      if (
        (media && media.length > 0) ||
        (elicitations && elicitations.length > 0) ||
        (violations && violations.length > 0)
      ) {
        out.set(anchorItemId, {
          turnId,
          ...(media && media.length > 0 ? { media } : {}),
          ...(elicitations && elicitations.length > 0 ? { elicitations } : {}),
          ...(violations && violations.length > 0 ? { violations } : {}),
        });
      }
    }
    return out.size > 0 ? out : EMPTY_TURN_FOOTER_MAP;
  });
  const isChat = () => props.thread?.role === "chat";
  const contextBoundary = createMemo(() => {
    const start = props.thread?.chatContextStart;
    if (!start || !isChat()) return;
    const ids = visibleIds();
    const findBoundary = (itemsMap: Readonly<Record<string, TimelineItem>>) =>
      ids.findLast((id) => {
        const item = itemsMap[id];
        return (
          item && item.kind !== "btwChip" && item.ordinal !== undefined && item.ordinal < start
        );
      });
    if (props.timelineVersion !== undefined) {
      void props.timelineVersion;
      return untrack(() => findBoundary(unwrap(props.items)));
    }
    return findBoundary(props.items);
  });
  const isContextBoundary = createSelector(contextBoundary);
  const suggestions = createMemo(() =>
    props.newChat
      ? [
          {
            get title() {
              return tr("Brainstorm ideas");
            },
            icon: Lightbulb,
            draft: "Help me brainstorm ideas for ",
          },
          {
            get title() {
              return tr("Write a draft");
            },
            icon: PenLine,
            draft: "Help me write a first draft of ",
          },
          {
            get title() {
              return tr("Make a plan");
            },
            icon: ListTodo,
            draft: "Help me put together a plan for ",
          },
        ]
      : props.repositories.length
        ? starters(props.hasProjectGoal)
        : [
            {
              get title() {
                return tr("Define a goal");
              },
              icon: Blocks,
              draft: "Help me define a clear goal and success criteria for this project: ",
            },
            {
              get title() {
                return tr("Make a plan");
              },
              icon: ListTodo,
              draft: "Break the project into tasks and identify which can run in parallel. ",
            },
            {
              get title() {
                return tr("Research a topic");
              },
              icon: ScanSearch,
              draft: "Research the following question and summarize the evidence: ",
            },
          ],
  );
  const [commandMenu, setShowCommands] = createSignal<boolean | undefined>();
  const [awayFromBottom, setAwayFromBottom] = createSignal(false);
  const isMain = () => props.thread?.role === "coordinator";
  const [replyId, setReplyId] = createSignal<string>();
  const replyTarget = createMemo(() =>
    isMain() && replyId()
      ? props.activity.requests?.all.find((r) => r.id === replyId())
      : undefined,
  );
  const projectMode = () => resolveProjectPermissionMode(props.project);
  const inherits = () => !isMain() && props.thread?.projectId !== CHAT_SCOPE;
  const selectedPermission = () =>
    isMain() ? projectMode() : (props.thread?.permissionMode ?? (inherits() ? "" : "standard"));
  const permissionIcons = {
    standard: Shield,
    auto_worktree: SquareTerminal,
    auto_trusted: ShieldAlert,
  };
  const permissionFieldId = createUniqueId();
  const permissionHelpId = `${permissionFieldId}-help`;
  const effectivePermission = () => selectedPermission() || projectMode();
  const permissionTitle = () =>
    (isMain()
      ? tr("Project default · Coordinator stays read-only. ")
      : selectedPermission() === ""
        ? tr("Use project default · ")
        : "") +
    permissionModeLabels[effectivePermission()] +
    " — " +
    permissionModeDescriptions[effectivePermission()];
  const PermissionIcon = () => (
    <Show keyed when={effectivePermission()}>
      {(mode) => (
        <span class="ap-permission-icon" data-mode={mode}>
          <Icon name={permissionIcons[mode]} size={17} />
        </span>
      )}
    </Show>
  );
  const modeDisabled = () =>
    !props.isConnected ||
    !!props.newChat ||
    !!props.thread?.readOnly ||
    (isMain()
      ? !(props.canUpdateProjectSettings && props.onUpdateProjectSettings)
      : !(props.canUpdateThreadPermissionMode && props.onUpdateThreadPermissionMode));
  const currentThreadPrivileged = createMemo(() =>
    props.activity.privilegedCommands.find(
      (command) => command.threadId === props.thread?.id && !isPrivilegedTerminal(command),
    ),
  );
  const next = createMemo(() =>
    !props.newChat && props.showApprovalNotice !== false && props.thread
      ? nextProjectAction(props.activity, props.thread.id)
      : null,
  );
  const welcome = () =>
    props.newChat ||
    (isMain() &&
      !props.historyLoading &&
      !props.hasMoreHistory &&
      !props.itemIds.length &&
      !props.activity.tasks.length &&
      !props.activity.independent.length &&
      !props.activity.comparing.length &&
      !props.activity.ready.length &&
      !isTurnActive());

  const [localDraft, setLocalDraft] = createSignal("");
  const draft = () => props.draft ?? localDraft();
  const setDraft = (value: string) => {
    if (props.onDraftChange) {
      props.onDraftChange(value);
    } else {
      setLocalDraft(value);
    }
  };
  const [target, setTarget] = createSignal<string | null>();
  const hasDraftText = createMemo(() => draft().trim().length > 0);
  const slashDraft = createMemo(() => {
    if (isChat()) return "";
    const text = draft();
    return text.trimStart().startsWith("/") ? text : "";
  });
  const draftRepository = createMemo(() =>
    resolveDraftRepository(props.thread, props.repositories, target(), slashDraft()),
  );
  const [slashError, setSlashError] = createSignal<string | null>(null);
  const [commandCatalogByKey, setCommandCatalogByKey] = createSignal<
    Record<string, readonly EngineCommandOption[]>
  >({});
  const [loadedTurnEpochByKey, setLoadedTurnEpochByKey] = createSignal<Record<string, number>>({});
  const commandCatalogKeyOrder = new Set<string>();
  const [commandsLoading, setCommandsLoading] = createSignal(false);
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [commandSheet, setCommandSheet] = createSignal(false);
  const [category, setCategory] = createSignal<ComposerCommandOption["category"] | "all">("all");
  const closeCommands = () => {
    setShowCommands(false);
    setManualFilter("");
  };
  createEffect(() => {
    if (!showCommandPopover()) {
      setCommandSheet(false);
      setFullDescriptions(false);
      setCategory("all");
    }
  });
  const [fullDescriptions, setFullDescriptions] = createSignal(false);
  const [recentCommands, setRecentCommands] = createSignal<readonly string[]>([]);
  const [manualFilter, setManualFilter] = createSignal("");
  const [activeCommandIndex, setActiveCommandIndex] = createSignal(0);
  const [turnCompletionTick, setTurnCompletionTick] = createSignal(0);
  const [localAppliedConfigByKey, setLocalAppliedConfigByKey] = createSignal<
    Record<string, AppliedEngineConfig>
  >({});

  const appliedConfigByKey = () => props.appliedConfigByKey ?? localAppliedConfigByKey();

  let scrollContainer: HTMLDivElement | undefined;
  let historyContent: HTMLDivElement | undefined;
  let composerTextarea: HTMLTextAreaElement | undefined;
  let commandListbox: HTMLDivElement | undefined;
  let stickToBottom = true;
  let expectedAutoScrollTop: number | null = null;
  const snapToBottom = () => {
    if (!scrollContainer) return;
    const maxTop = Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight);
    expectedAutoScrollTop = maxTop;
    scrollContainer.scrollTop = maxTop;
  };

  const currentEngine = () => props.thread?.preferredEngine;
  const commandThreadId = () => (props.newChat ? undefined : props.thread?.id);
  const catalogScopeKey = createMemo(
    () => `${props.thread?.projectId ?? ""}:${commandThreadId() ?? "new"}:${currentEngine() ?? ""}`,
  );
  const triggerQuery = createMemo(() =>
    extractLeadingTriggerQuery(draft(), currentEngine() === "codex"),
  );
  const canControlThread = () => props.canControlThread !== false;
  const showCommandPopover = createMemo(
    () =>
      canControlThread() &&
      (commandMenu() === true || (commandMenu() !== false && triggerQuery() !== null)),
  );
  const showCommands = () => showCommandPopover() || showInlineSlashBar();

  const dismissComposerOptions = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape" || ev.isComposing || ev.defaultPrevented || !showCommands()) return;
    if (ev.target instanceof Element && ev.target.closest("dialog[open]")) return;
    ev.preventDefault();
    setShowCommands(false);
    setManualFilter("");
    composerTextarea?.focus();
  };

  // Remember server-confirmed model/effort per (threadId, engine) so switching back restores it
  createEffect(() => {
    const t = props.thread;
    if (!t) {
      return;
    }
    const key = buildEngineModelDraftKey(t.id, t.preferredEngine);
    const model = t.preferredModel ?? null;
    const effort = t.preferredEffort ?? null;
    const existing = appliedConfigByKey()[key];
    if (existing && existing.model === model && existing.effort === effort) {
      return;
    }
    if (props.onAppliedConfigChange) {
      props.onAppliedConfigChange(key, { model, effort });
    } else {
      setLocalAppliedConfigByKey((prev) => ({
        ...prev,
        [key]: { model, effort },
      }));
    }
  });

  // A project or worker can be acknowledged before its timeline is mounted.
  createEffect(() => {
    if (!props.focusComposer || !props.thread || !props.isConnected) return;
    composerTextarea?.focus();
    props.onComposerFocused();
  });

  onCleanup(() => props.onLeave?.());
  const activeThreadId = createMemo(() => props.thread?.id);
  createEffect(() => {
    const id = activeThreadId();
    if (id && !props.historyLoading && !props.newChat) props.onView?.(id, awayFromBottom());
    else props.onLeave?.();
  });
  const newBelow = () =>
    props.unread ||
    props.itemIds.some((id) => {
      const m = props.items[id];
      return m?.kind === "message" && m.role === "assistant" && m.status === "streaming";
    });
  createEffect(
    on(
      activeThreadId,
      () => {
        setTarget(undefined);
        setReplyId(undefined);
        setSettingsOpen(false);
        setShowCommands(undefined);
        setManualFilter("");
        setActiveCommandIndex(0);
        resetTimelineWindow();
        stickToBottom = true;
        setAwayFromBottom(false);
        snapToBottom();
        setSlashError(null);
        const cancel = animateNavigation(scrollContainer);
        if (cancel) onCleanup(cancel);
      },
      { defer: true },
    ),
  );

  // Re-anchor to the latest message once on-demand archived thread history finishes loading,
  // unless the user has already scrolled away.
  createEffect(
    on(
      () => [props.thread?.id, Boolean(props.historyLoading)] as const,
      ([threadId, loading], prev) => {
        if (prev && prev[0] === threadId && prev[1] && !loading && stickToBottom) {
          snapToBottom();
        }
      },
      { defer: true },
    ),
  );

  const currentEngineCircuitState = createMemo(() => {
    const eng = props.thread?.preferredEngine;
    return resolveEffectiveCircuitState(
      eng ? props.engineCircuits[eng] : undefined,
      props.circuitNowMs,
    );
  });

  const leadingSlashMatch = createMemo(() => {
    const text = slashDraft();
    return text ? matchLeadingSlashCommand(text) : null;
  });
  const exactSlashHint = createMemo(() =>
    leadingSlashMatch()?.isExact ? (leadingSlashMatch()?.hint ?? null) : null,
  );
  const showInlineSlashBar = createMemo(
    () =>
      !isChat() &&
      canControlThread() &&
      commandMenu() !== false &&
      !showCommandPopover() &&
      !!exactSlashHint(),
  );
  const partialSlashHint = createMemo(() => {
    const m = leadingSlashMatch();
    return m && !m.isExact ? m.hint : null;
  });
  const liveSlashValidationError = createMemo(() => {
    const text = slashDraft();
    return text ? getLiveSlashValidationError(text) : null;
  });
  const displayedSlashError = createMemo(() => slashError() ?? liveSlashValidationError());

  const isTurnActive = () => isLiveTurn(props.activeTurn);
  const runningTool = createMemo(() => {
    if (!isTurnActive() || props.thread?.status !== "running") return;
    const ids = props.itemIds;
    const turnId = props.activeTurn?.id;
    const findRunning = (itemsMap: Readonly<Record<string, TimelineItem>>) => {
      for (let i = ids.length - 1; i >= 0; i--) {
        const item = itemsMap[ids[i] ?? ""];
        if (item?.kind === "toolCall" && item.turnId === turnId && item.status === "running") {
          return item.toolName;
        }
      }
      return undefined;
    };
    if (props.timelineVersion !== undefined) {
      void props.timelineVersion;
      return untrack(() => findRunning(unwrap(props.items)));
    }
    return findRunning(props.items);
  });

  let wasTurnActive = false;
  createEffect(() => {
    const active = isTurnActive();
    if (wasTurnActive && !active) {
      setTurnCompletionTick((n) => n + 1);
    }
    wasTurnActive = active;
  });

  createEffect(() => {
    const open = showCommandPopover();
    const source = props.commandCatalog;
    const engine = currentEngine();
    const connected = source?.connected ?? false;
    const key = catalogScopeKey();
    const threadId = commandThreadId();
    const turnEpoch = turnCompletionTick();
    if (!open || !source || !connected || !engine) {
      setCommandsLoading(false);
      return;
    }
    if (loadedTurnEpochByKey()[key] === turnEpoch && Object.hasOwn(commandCatalogByKey(), key)) {
      commandCatalogKeyOrder.delete(key);
      commandCatalogKeyOrder.add(key);
      setCommandsLoading(false);
      return;
    }
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    setCommandsLoading(true);
    void source
      .load(engine, threadId)
      .then((result) => {
        if (cancelled) return;
        const group = result[engine];
        if (!group) return;
        const evictedKeys = touchLruKeyOrder(
          commandCatalogKeyOrder,
          key,
          MAX_CACHED_COMMAND_CATALOG_KEYS,
        );
        batch(() => {
          setCommandCatalogByKey((prev) =>
            applyBoundedRecordUpdate(prev, key, group.commands, evictedKeys),
          );
          setLoadedTurnEpochByKey((prev) =>
            applyBoundedRecordUpdate(prev, key, turnEpoch, evictedKeys),
          );
        });
      })
      .finally(() => {
        if (!cancelled) {
          setCommandsLoading(false);
        }
      });
  });

  const allCommandOptions = createMemo(() =>
    buildComposerCommandOptions({
      includeWorkspaceCommands: !isChat(),
      engineCommands: commandCatalogByKey()[catalogScopeKey()] ?? [],
    }),
  );

  props.registerAction?.((action) => {
    if (!canControlThread() || isComposerBlocked() || !props.isConnected) return;
    if (action === "compare") {
      if (!isChat() && !props.startingComparison) {
        closeCommands();
        setComparing(true);
      }
      return;
    }
    const mobile = window.matchMedia?.("(width < 640px)")?.matches;
    setCommandSheet(!!mobile);
    setShowCommands(true);
    if (!mobile) composerTextarea?.focus();
  });
  onCleanup(() => props.registerAction?.(undefined));
  const filteredCommandOptions = createMemo(() => {
    const tq = triggerQuery();
    const query = tq ? tq.query : manualFilter();
    const prefix = tq ? tq.prefix : null;
    const compare: ComposerCommandOption = {
      id: "builtin-compare",
      name: "Compare",
      trigger: "/compare",
      template: "/compare",
      source: "workspace",
      category: "workspace",
      description: `${tr("Compare approaches…")} · /arena`,
    };
    const catalog = isChat()
      ? allCommandOptions()
      : allCommandOptions().filter((opt) => opt.trigger.toLowerCase() !== compare.trigger);
    const alias = query.toLowerCase().replace(/^\//, "") === "arena";
    const available =
      isChat() || props.startingComparison
        ? catalog
        : alias
          ? catalog.map((opt) =>
              opt.trigger === "/arena" ? { ...compare, trigger: "/arena" } : opt,
            )
          : [...catalog, compare];
    const options = filterComposerCommandOptions(available, query, prefix);
    const filtered =
      category() === "all" ? options : options.filter((option) => option.category === category());
    const ordered =
      commandSheet() && !query.trim()
        ? prioritizeRecentCommands(filtered, recentCommands())
        : filtered;
    return ordered;
  });

  createEffect(() => {
    filteredCommandOptions();
    setActiveCommandIndex(0);
    if (commandListbox) commandListbox.scrollTop = 0;
  });

  const scrollActiveCommandIntoView = (index: number) => {
    const row = commandListbox?.querySelectorAll<HTMLButtonElement>('[role="option"]')[index];
    row?.scrollIntoView({ block: "nearest" });
  };

  const comparePrefix = /^\s*\/compare(?:\s+|$)/i;
  const confirmCompare = () => {
    if (props.startingComparison) return;
    if (attachments.items().length) {
      setSlashError(tr("Send attachments in a regular message"));
      return;
    }
    const trigger = triggerQuery();
    if (!commandSheet() && trigger) setDraft(draft().slice(trigger.end).trimStart());
    else setDraft(draft().replace(comparePrefix, ""));
    closeCommands();
    setComparing(true);
  };
  const selectCommandOption = (option: ComposerCommandOption) => {
    if (option.id === "builtin-compare") return confirmCompare();
    const nextDraft = applyComposerCommandToDraft(draft(), option);
    setRecentCommands((ids) => [option.id, ...ids.filter((id) => id !== option.id)].slice(0, 4));
    setDraft(nextDraft);
    setShowCommands(undefined);
    setManualFilter("");
    setSlashError(null);
    composerTextarea?.focus();
    const endPos = nextDraft.length;
    composerTextarea?.setSelectionRange(endPos, endPos);
  };

  const isComposerBlocked = () => props.composerBlockedReason != null;
  const submissionBlockedReason = () =>
    props.composerBlockedReason ??
    (hasPendingSyncElicitation()
      ? tr("Answer or skip the pending question above before sending a new message.")
      : draftRepository().needsReconnect
        ? tr(
            "Reconnect this repository in Settings to continue this worker, or use /btw or /ask to start a new task.",
          )
        : null);

  const isPendingMessage = createSelector<ReadonlySet<string>, string>(
    () => props.pendingMessageIds,
    (id, pending) => pending.has(id),
  );

  createEffect(() => {
    const target = props.surfaceTarget;
    if (!target || target.threadId !== props.thread?.id || props.historyLoading) return;
    if (!visibleIds().includes(target.id)) {
      if (props.loadingOlderHistory) return;
      if (!props.hasMoreHistory || props.olderHistoryError || !props.onLoadOlderHistory?.())
        props.onSurfaceLocationEnd?.();
      return;
    }
    stickToBottom = false;
    setPinnedStartId(target.id);
    queueMicrotask(() => {
      if (props.surfaceTarget !== target) return;
      const card = Array.from(
        scrollContainer?.querySelectorAll<HTMLElement>(
          "[data-html-artifact-id], [data-message-id]",
        ) ?? [],
      ).find((el) => el.dataset.htmlArtifactId === target.id || el.dataset.messageId === target.id);
      if (card) {
        card.focus({ preventScroll: true });
        card.scrollIntoView({ block: "center" });
      }
      props.onSurfaceLocationEnd?.();
    });
  });
  const toggleProgress = (details: HTMLDetailsElement) => {
    const viewport = scrollContainer;
    if (!viewport) return;
    // Pause before the native disclosure resizes the history. Otherwise the bottom
    // observer scrolls the summary off screen on short viewports.
    stickToBottom = false;
    if (pinnedStartId() === null) {
      setPinnedStartId(untrack(windowedIds)[0] ?? null);
    }
    expectedAutoScrollTop = null;
    // Chrome can also anchor the history to the previous bottom on re-open.
    // Limit the opt-out to this layout change so streamed messages stay anchored.
    viewport.style.overflowAnchor = "none";
    details.addEventListener(
      "toggle",
      () => {
        const bounds = viewport.getBoundingClientRect();
        viewport.style.removeProperty("overflow-anchor");
        if (!viewport.contains(details)) return;
        if (!details.open) {
          handleScroll();
          return;
        }
        // Only shift a low summary enough to expose the first row. Inserting the
        // Latest button here would resize the composer under the user's finger.
        const first = details.querySelector(".ap-work-row");
        if (!first) return;
        const room = details.getBoundingClientRect().top - bounds.top;
        const hidden = first.getBoundingClientRect().bottom - bounds.bottom;
        if (room > 0 && hidden > 0) {
          viewport.scrollTop += Math.min(room, hidden);
          expectedAutoScrollTop = viewport.scrollTop;
        }
        stickToBottom = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 1;
        if (stickToBottom && pinnedStartId() !== null) {
          const currentRenderedCount = untrack(windowedIds).length;
          batch(() => {
            setPinnedStartId(null);
            setVisibleLimit((prev) => Math.max(prev, currentRenderedCount));
          });
        }
      },
      { once: true },
    );
  };
  let loadingOlderInProgress = false;
  let autoLoadPageRafId: number | null = null;
  let lastAutoLoadPageAt = 0;
  let prevTrackedThreadId: string | undefined;
  let prevVisibleIds: readonly string[] = [];
  let pendingPrependAnchor: {
    readonly generation: number;
    readonly threadId: string | undefined;
    readonly prevScrollHeight: number;
    readonly prevScrollTop: number;
    readonly leadingItemShifted: boolean;
    readonly primaryAnchor: { readonly id: string; readonly beforeTop: number } | null;
    readonly fallbackAnchor: { readonly id: string; readonly beforeTop: number } | null;
    readonly mergedLeaderId: string | null;
  } | null = null;
  let prependAnchorGeneration = 0;

  const clearPendingPrependAnchor = () => {
    prependAnchorGeneration += 1;
    if (pendingPrependAnchor !== null) {
      pendingPrependAnchor = null;
      scrollContainer?.style.removeProperty("overflow-anchor");
    }
  };

  const cancelScheduledOlderHistoryPage = () => {
    if (autoLoadPageRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(autoLoadPageRafId);
      autoLoadPageRafId = null;
    }
  };
  onCleanup(() => {
    cancelScheduledOlderHistoryPage();
    clearPendingPrependAnchor();
  });

  const requestOlderHistoryPage = () => {
    cancelScheduledOlderHistoryPage();
    if (
      !props.hasMoreHistory ||
      props.loadingOlderHistory ||
      !props.isConnected ||
      !props.onLoadOlderHistory
    ) {
      return;
    }
    stickToBottom = false;
    setAwayFromBottom(true);
    // Anchor the current top rendered item and exact rendered count so when the older page
    // arrives asynchronously, windowedIds holds steady until Phase 1 captures scrollHeight
    // and Phase 2 adjusts scrollTop after <For> commits the newly prepended DOM nodes.
    const rendered = untrack(windowedIds);
    batch(() => {
      setVisibleLimit(rendered.length);
      setPinnedStartId(rendered[0] ?? null);
    });
    props.onLoadOlderHistory();
  };

  const scheduleAutoOlderHistoryPage = () => {
    if (
      autoLoadPageRafId !== null ||
      !props.hasMoreHistory ||
      props.loadingOlderHistory ||
      props.olderHistoryError ||
      !props.isConnected ||
      !props.onLoadOlderHistory
    ) {
      return;
    }
    const nowMs = Date.now();
    if (nowMs - lastAutoLoadPageAt < 250) {
      return;
    }
    if (typeof requestAnimationFrame !== "function") {
      lastAutoLoadPageAt = nowMs;
      requestOlderHistoryPage();
      return;
    }
    autoLoadPageRafId = requestAnimationFrame(() => {
      autoLoadPageRafId = null;
      if (
        !scrollContainer ||
        stickToBottom ||
        scrollContainer.scrollTop >= 240 ||
        hiddenOlderCount() > 0 ||
        props.loadingOlderHistory ||
        props.olderHistoryError ||
        !props.hasMoreHistory ||
        !props.isConnected
      ) {
        return;
      }
      lastAutoLoadPageAt = Date.now();
      requestOlderHistoryPage();
    });
  };

  // Phase 1 (createRenderEffect declared BEFORE <For> in JSX): runs strictly BEFORE <For>
  // mutates any DOM nodes, detecting prepends even when groupCompletedSteps absorbs the prior
  // leading tool call or when a pinned inflight item remains at index 0.
  createRenderEffect(() => {
    const tid = props.thread?.id;
    const ids = visibleIds();
    if (tid !== prevTrackedThreadId) {
      cancelScheduledOlderHistoryPage();
      clearPendingPrependAnchor();
      prevTrackedThreadId = tid;
      prevVisibleIds = ids;
      return;
    }
    const prevIds = prevVisibleIds;
    prevVisibleIds = ids;
    if (prevIds.length === 0 || ids.length === 0) {
      return;
    }

    // Find the earliest surviving item from prevIds that shifted forward in ids
    // (handles normal prepends, tool-group boundary merges where prevIds[0] is absorbed,
    // and pinned inflight items remaining at index 0 while older items insert after them).
    const nextIndexById = new Map<string, number>();
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i];
      if (id !== undefined) {
        nextIndexById.set(id, i);
      }
    }
    let addedCount = 0;
    let shiftedBackward = false;
    for (let i = 0; i < prevIds.length; i += 1) {
      const prevId = prevIds[i];
      if (prevId === undefined) continue;
      const nextIdx = nextIndexById.get(prevId);
      if (nextIdx !== undefined) {
        if (nextIdx > i) {
          addedCount = nextIdx - i;
          break;
        }
        if (nextIdx < i) {
          shiftedBackward = true;
        }
      }
    }
    const prevFirst = prevIds[0];
    const nextFirst = ids[0];
    const topLeaderMerged =
      addedCount === 0 &&
      !shiftedBackward &&
      ids.length >= prevIds.length &&
      prevFirst !== undefined &&
      nextFirst !== undefined &&
      prevFirst !== nextFirst &&
      !nextIndexById.has(prevFirst);
    if (addedCount <= 0 && !topLeaderMerged) {
      return;
    }

    const viewport = scrollContainer;
    if (viewport && !stickToBottom) {
      prependAnchorGeneration += 1;
      viewport.style.overflowAnchor = "none";

      // Capture the first visible timeline item's viewport-relative position BEFORE <For>
      // mutates DOM so insertions below the currently read item (e.g. a pinned streaming
      // item at index 0) produce delta === 0 and never jump the reader out of view.
      let primaryAnchor: { readonly id: string; readonly beforeTop: number } | null = null;
      let fallbackAnchor: { readonly id: string; readonly beforeTop: number } | null = null;
      let mergedLeaderId: string | null = null;
      if (
        typeof viewport.querySelectorAll === "function" &&
        typeof viewport.getBoundingClientRect === "function"
      ) {
        const viewportTop = viewport.getBoundingClientRect().top;
        const itemEls = viewport.querySelectorAll<HTMLElement>("[data-timeline-item-id]");
        let lastMeasured: { readonly id: string; readonly beforeTop: number } | null = null;
        for (const el of itemEls) {
          if (typeof el.getBoundingClientRect !== "function") continue;
          const itemId = el.getAttribute("data-timeline-item-id");
          if (!itemId) continue;
          const rect = el.getBoundingClientRect();
          const relTop = rect.top - viewportTop;
          const relBottom = rect.bottom - viewportTop;
          lastMeasured = { id: itemId, beforeTop: relTop };
          if (!primaryAnchor) {
            if (relBottom > 0) {
              primaryAnchor = lastMeasured;
            }
          } else if (!fallbackAnchor && nextIndexById.has(itemId)) {
            fallbackAnchor = lastMeasured;
            break;
          }
        }
        if (!primaryAnchor && lastMeasured) {
          primaryAnchor = lastMeasured;
        }
        if (primaryAnchor && !nextIndexById.has(primaryAnchor.id)) {
          const groups = untrack(() => timeline().groups);
          for (const [leaderId, group] of groups.entries()) {
            if (group.some((entry) => entry.id === primaryAnchor?.id)) {
              mergedLeaderId = leaderId;
              break;
            }
          }
        }
      }
      const prevFirstNextIdx = prevFirst !== undefined ? nextIndexById.get(prevFirst) : undefined;
      const leadingItemShifted =
        topLeaderMerged || (prevFirstNextIdx !== undefined && prevFirstNextIdx > 0);

      const anchor = {
        generation: prependAnchorGeneration,
        threadId: tid,
        prevScrollHeight: viewport.scrollHeight,
        prevScrollTop: viewport.scrollTop,
        leadingItemShifted,
        primaryAnchor,
        fallbackAnchor,
        mergedLeaderId,
      };
      pendingPrependAnchor = anchor;
      // Phase 2: microtask runs strictly AFTER Solid finishes all nested <For>/<Show>
      // createRenderEffect DOM updates and BEFORE browser paint (works at scrollTop === 0 & > 0).
      queueMicrotask(() => {
        if (pendingPrependAnchor !== anchor || anchor.generation !== prependAnchorGeneration) {
          return;
        }
        pendingPrependAnchor = null;
        const el = scrollContainer;
        if (!el) {
          return;
        }
        try {
          if (anchor.threadId === untrack(() => props.thread?.id) && !stickToBottom) {
            let appliedDomAnchor = false;
            if (
              anchor.primaryAnchor &&
              typeof el.querySelectorAll === "function" &&
              typeof el.getBoundingClientRect === "function"
            ) {
              const targetPrimaryId = anchor.primaryAnchor.id;
              const targetFallbackId = anchor.fallbackAnchor?.id ?? null;
              const targetMergedId = anchor.mergedLeaderId;
              let primaryEl: HTMLElement | null = null;
              let fallbackEl: HTMLElement | null = null;
              let mergedEl: HTMLElement | null = null;
              for (const node of el.querySelectorAll<HTMLElement>("[data-timeline-item-id]")) {
                const nodeId = node.getAttribute("data-timeline-item-id");
                if (nodeId === targetPrimaryId) {
                  primaryEl = node;
                  break;
                }
                if (targetFallbackId && nodeId === targetFallbackId) {
                  fallbackEl = node;
                }
                if (targetMergedId && nodeId === targetMergedId) {
                  mergedEl = node;
                }
              }
              const viewportTop = el.getBoundingClientRect().top;
              let delta: number | null = null;
              if (primaryEl && typeof primaryEl.getBoundingClientRect === "function") {
                delta =
                  primaryEl.getBoundingClientRect().top -
                  viewportTop -
                  anchor.primaryAnchor.beforeTop;
              } else if (
                fallbackEl &&
                anchor.fallbackAnchor &&
                typeof fallbackEl.getBoundingClientRect === "function"
              ) {
                delta =
                  fallbackEl.getBoundingClientRect().top -
                  viewportTop -
                  anchor.fallbackAnchor.beforeTop;
              } else if (mergedEl && typeof mergedEl.getBoundingClientRect === "function") {
                delta =
                  mergedEl.getBoundingClientRect().top -
                  viewportTop -
                  anchor.primaryAnchor.beforeTop;
              }
              if (delta !== null) {
                appliedDomAnchor = true;
                if (Math.abs(delta) >= 0.5) {
                  const nextTop = Math.max(0, el.scrollTop + delta);
                  expectedAutoScrollTop = nextTop;
                  el.scrollTop = nextTop;
                }
              }
            }
            if (!appliedDomAnchor && anchor.leadingItemShifted) {
              const delta = el.scrollHeight - anchor.prevScrollHeight;
              if (delta > 0) {
                const nextTop = anchor.prevScrollTop + delta;
                expectedAutoScrollTop = nextTop;
                el.scrollTop = nextTop;
              }
            }
          }
        } finally {
          el.style.removeProperty("overflow-anchor");
        }
      });
    }

    const currentRenderedCount = untrack(windowedIds).length;
    batch(() => {
      setPinnedStartId(null);
      if (addedCount > 0) {
        setVisibleLimit((prev) => Math.max(prev, currentRenderedCount) + addedCount);
      }
    });
    if (!stickToBottom) {
      setPinnedStartId(untrack(windowedIds)[0] ?? null);
    }
  });

  const loadOlderMessages = () => {
    if (loadingOlderInProgress || hiddenOlderCount() <= 0) {
      return;
    }
    const viewport = scrollContainer;
    const prevScrollHeight = viewport ? viewport.scrollHeight : 0;
    const prevScrollTop = viewport ? viewport.scrollTop : 0;
    loadingOlderInProgress = true;
    stickToBottom = false;
    if (viewport) {
      viewport.style.overflowAnchor = "none";
    }
    try {
      const currentRenderedCount = untrack(windowedIds).length;
      batch(() => {
        setPinnedStartId(null);
        setVisibleLimit(currentRenderedCount + LOAD_OLDER_TIMELINE_STEP);
      });
      setPinnedStartId(untrack(windowedIds)[0] ?? null);
      if (viewport) {
        const delta = viewport.scrollHeight - prevScrollHeight;
        if (delta > 0) {
          const nextTop = prevScrollTop + delta;
          expectedAutoScrollTop = nextTop;
          viewport.scrollTop = nextTop;
        }
        viewport.style.removeProperty("overflow-anchor");
      }
    } finally {
      loadingOlderInProgress = false;
    }
  };
  const handleScroll = () => {
    if (!scrollContainer || props.historyLoading) {
      return;
    }
    if (
      expectedAutoScrollTop !== null &&
      Math.abs(scrollContainer.scrollTop - expectedAutoScrollTop) <= 2
    ) {
      expectedAutoScrollTop = null;
      return;
    }
    expectedAutoScrollTop = null;
    const distanceFromBottom =
      scrollContainer.scrollHeight - scrollContainer.scrollTop - scrollContainer.clientHeight;
    stickToBottom = distanceFromBottom < 80;
    if (!stickToBottom) {
      if (pinnedStartId() === null) {
        setPinnedStartId(untrack(windowedIds)[0] ?? null);
      }
    } else if (pinnedStartId() !== null) {
      cancelScheduledOlderHistoryPage();
      const currentRenderedCount = untrack(windowedIds).length;
      batch(() => {
        setPinnedStartId(null);
        setVisibleLimit((prev) => Math.max(prev, currentRenderedCount));
      });
    }
    setAwayFromBottom(!stickToBottom);
    if (!stickToBottom && scrollContainer.scrollTop < 240) {
      if (hiddenOlderCount() > 0) {
        loadOlderMessages();
      } else if (
        props.hasMoreHistory &&
        !props.loadingOlderHistory &&
        !props.olderHistoryError &&
        props.isConnected &&
        props.onLoadOlderHistory
      ) {
        scheduleAutoOlderHistoryPage();
      }
    }
  };

  // Observe both content and viewport. Deltas, progress updates, a growing draft
  // and opening a panel all change the bottom without necessarily adding a message.
  createEffect(() => {
    if (!scrollContainer || !historyContent) return;
    const viewport = scrollContainer;
    const observer = new ResizeObserver(() => {
      if (!stickToBottom) {
        return;
      }
      const maxTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
      if (Math.abs(viewport.scrollTop - maxTop) > 1) {
        expectedAutoScrollTop = maxTop;
        viewport.scrollTop = maxTop;
      }
    });
    observer.observe(viewport);
    observer.observe(historyContent);
    onCleanup(() => observer.disconnect());
  });

  const attachmentTarget = () =>
    props.thread
      ? { projectId: props.thread.projectId, threadId: props.uploadThreadId ?? props.thread.id }
      : undefined;
  const canAttach = () =>
    !!props.thread &&
    !!props.transfer &&
    canControlThread() &&
    !submissionBlockedReason() &&
    !props.startingChat;
  const attachments = props.attachmentState
    ? createAttachmentView(props.attachmentState, canAttach)
    : createAttachments(
        attachmentTarget,
        () => props.transfer,
        canAttach,
        () => props.isConnected,
      );
  const hasPendingAttachments = createMemo(() => attachments.hasEntries());
  createEffect(() => {
    props.onPendingAttachmentsChange?.(hasPendingAttachments());
  });
  onCleanup(() => {
    props.onPendingAttachmentsChange?.(false);
  });
  createEffect(
    on(
      () => props.newChat,
      (current, previous) => {
        if (previous && !current) attachments.clear();
      },
    ),
  );
  const sendWithAttachments = (text: string) => {
    const items = attachments.items();
    const target = replyTarget();
    const sent = target
      ? props.onSendPrompt(text, items.length ? items : undefined, target.id)
      : items.length
        ? props.onSendPrompt(text, items)
        : props.onSendPrompt(text);
    if (!sent) return false;
    setReplyId(undefined);
    if (items.length && !props.newChat) attachments.clear();
    return true;
  };
  // Coordinator は実行中も割り込み可能。Chat では応答待ちの間も下書きは編集できる。
  const chatBusy = () =>
    isChat() && (props.newChat ? props.startingChat : props.turnPending || isTurnActive());

  const submitPrompt = () => {
    const text = draft().trim();
    if (
      (!text && !attachments.items().length) ||
      attachments.busy() ||
      !canControlThread() ||
      !props.thread ||
      !props.isConnected ||
      submissionBlockedReason()
    ) {
      return;
    }
    if (isChat()) {
      if (chatBusy()) return;
      if (!sendWithAttachments(text)) return;
      // 初回送信時は作成の応答を受け取るまで下書きを残す。
      if (!props.newChat) setDraft("");
      setShowCommands(undefined);
      setManualFilter("");
      resetTimelineWindow();
      stickToBottom = true;
      setAwayFromBottom(false);
      return;
    }
    if (comparePrefix.test(text)) return confirmCompare();
    const { parsed, repoId } = draftRepository();
    if (attachments.items().length && parsed.kind !== "prompt") {
      setSlashError(tr("Send attachments in a regular message"));
      return;
    }
    if (parsed.kind === "error") {
      setSlashError(parsed.message);
      return;
    }
    setSlashError(null);

    switch (parsed.kind) {
      case "btw":
        if (!parsed.fromThreadId && repoId && !props.repositories.some((r) => r.id === repoId)) {
          setSlashError(tr("Choose a connected repository or Workspace."));
          return;
        }
        props.onBtwRequested({
          ...(!parsed.fromThreadId ? { repoId: repoId ?? null } : {}),
          prompt: parsed.prompt,
          readOnly: parsed.readOnly,
          ...(parsed.engine !== undefined ? { engine: parsed.engine } : {}),
          ...(parsed.fromThreadId !== undefined ? { fromThreadId: parsed.fromThreadId } : {}),
        });
        break;
      case "fork":
        props.onForkThread({
          ...(parsed.engine !== undefined ? { engine: parsed.engine } : {}),
          ...(parsed.title !== undefined ? { title: parsed.title } : {}),
        });
        break;
      case "arena": {
        if (props.startingComparison) return;
        const repoId = draftRepository().arenaRepoId;
        if (repoId && !props.repositories.some((r) => r.kind !== "folder" && r.id === repoId)) {
          setSlashError(tr("Connect a repository in Settings to compare changes."));
          return;
        }
        props.onStartArena({
          repoId: repoId ?? null,
          engines: parsed.engines,
          prompt: parsed.prompt,
        });
        setShowCommands(false);
        return;
      }
      case "prompt":
        if (!sendWithAttachments(text)) return;
        break;
    }

    setDraft("");
    setTarget(undefined);
    setShowCommands(undefined);
    setManualFilter("");
    resetTimelineWindow();
    stickToBottom = true;
    setAwayFromBottom(false);
  };

  const handleCommandPopoverKeyDown = (ev: KeyboardEvent): boolean => {
    if (!showCommandPopover() || ev.isComposing) {
      return false;
    }
    const options = filteredCommandOptions();
    if (options.length === 0) {
      return false;
    }
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      const next = (activeCommandIndex() + 1) % options.length;
      setActiveCommandIndex(next);
      scrollActiveCommandIntoView(next);
      return true;
    }
    if (ev.key === "ArrowUp") {
      ev.preventDefault();
      const next = (activeCommandIndex() - 1 + options.length) % options.length;
      setActiveCommandIndex(next);
      scrollActiveCommandIntoView(next);
      return true;
    }
    if (ev.key === "Tab" && !ev.shiftKey) {
      const chosen = options[activeCommandIndex()];
      if (chosen) {
        ev.preventDefault();
        selectCommandOption(chosen);
        return true;
      }
    }
    if (ev.key === "Enter" && !ev.shiftKey) {
      const chosen = options[activeCommandIndex()];
      const tq = triggerQuery();
      if (chosen) {
        const exactTyped = tq !== null && tq.token.toLowerCase() === chosen.trigger.toLowerCase();
        if (chosen.id === "builtin-compare" || !exactTyped) {
          ev.preventDefault();
          selectCommandOption(chosen);
          return true;
        }
      }
    }
    return false;
  };

  const handleKeyDown = (ev: KeyboardEvent) => {
    if (handleCommandPopoverKeyDown(ev)) {
      return;
    }
    if (ev.key === "Tab" && !ev.shiftKey && !ev.isComposing && showCommands()) {
      const partial = partialSlashHint();
      if (partial) {
        ev.preventDefault();
        setDraft(applySlashCommandToDraft(draft(), partial));
        setSlashError(null);
        return;
      }
    }
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      submitPrompt();
    }
  };

  return (
    <div class="ap-chat relative" data-welcome={welcome()} {...attachments.drag}>
      <Show when={attachments.over()}>
        <div
          class="pointer-events-none absolute inset-2 z-50 grid place-items-center rounded-xl border-2 border-dashed ap-line-accent ap-ink-accent"
          style={{ background: "color-mix(in srgb, var(--bg-well) 82%, transparent)" }}
        >
          {tr("Drop here to attach")}
        </div>
      </Show>
      <Show when={props.mobileSyncNotice}>
        {(notice) => <MobileSyncNotice state={notice()} onReconnect={props.onReconnect} />}
      </Show>
      <Show when={!props.isConnected && !props.mobileSyncNotice}>
        <div
          role="status"
          class="flex items-center justify-center gap-4 ap-fill-privileged-surface p-2 text-sm ap-ink-privileged"
        >
          {tr("Waiting for connection…")}
          <button type="button" class="ap-link" onClick={props.onReconnect}>
            {tr("Reconnect Now")}
          </button>
        </div>
      </Show>
      {/* Safe Mode Alert Banner */}
      <Show when={props.safeMode.active}>
        <div class="flex items-center justify-between border-b ap-line-privileged ap-fill-privileged-surface px-4 py-2 text-xs ap-ink-privileged">
          <div class="flex items-center gap-2">
            <Badge tone="privileged" class="shrink-0 font-mono font-bold uppercase">
              {tr("Safe Mode")}
            </Badge>
            <span>
              {props.safeMode.reason ??
                tr("Crash-loop detected; autonomous outbox workers and subscriptions are paused.")}
            </span>
          </div>
        </div>
      </Show>

      {/* Autonomous Loop Paused Guard Banner */}
      <Show when={!isChat() && props.autonomousPaused}>
        <Notice
          tone="caution"
          role="status"
          aria-label={tr("Autonomous Loop Paused")}
          class="flex items-center justify-between gap-3 border-b px-4 py-2 text-xs"
        >
          <div class="flex min-w-0 items-center gap-2">
            <Badge tone="privileged" class="font-mono uppercase">
              {tr("Autonomous Loop Paused")}
            </Badge>
            <span class="truncate ap-ink-privileged">
              {props.autonomousPauseReason ??
                tr(
                  "Consecutive autonomous turns reached limit ({p0}). Review progress before resuming.",
                  { p0: props.autonomousTurnsSinceUser },
                )}
            </span>
          </div>
          <Button
            size="sm"
            type="button"
            disabled={!props.isConnected}
            onClick={props.onResumeAutonomousLoop}
            class="h-auto max-w-full py-1.5 whitespace-normal text-left"
          >
            {tr("Resume Autonomous Loop")}
          </Button>
        </Notice>
      </Show>

      {/* Command Error Banner */}
      <Show when={props.lastError}>
        {(err) => (
          <Notice
            tone="danger"
            role="alert"
            data-command-error="true"
            class="flex items-center justify-between border-b px-4 py-2 text-xs"
          >
            <div class="flex items-center gap-2 min-w-0">
              <Badge tone="danger" class="font-mono uppercase">
                {err().code}
              </Badge>
              <div class="min-w-0 wrap-anywhere">{err().message}</div>
            </div>
            <Button
              size="sm"
              type="button"
              onClick={props.onDismissError}
              variant="ghost"
              class="ml-3 shrink-0"
            >
              {tr("Dismiss")}
            </Button>
          </Notice>
        )}
      </Show>

      <Show
        when={
          props.thread &&
          ((!isChat() && (!isMain() || props.repositories.length !== 1 || props.thread.readOnly)) ||
            currentEngineCircuitState() !== "closed") &&
          props.thread
        }
      >
        {(t) => (
          <div class="ap-thread-meta">
            <button
              type="button"
              class="min-w-0 truncate ap-hover-ink-accent"
              onClick={() => props.onOpenPanel("settings")}
              hidden={isChat()}
              title={tr("Manage repositories")}
            >
              {isMain()
                ? props.repositories.length
                  ? tr("{count} repositories · {name} primary", {
                      count: props.repositories.length,
                      name: threadTarget(t(), props.repositories),
                    })
                  : tr("Workspace · Connect repository")
                : threadTarget(t(), props.repositories)}
            </button>
            <Show when={props.worktreeBranch}>
              {(branch) => (
                <span class="flex min-w-0 items-center gap-1" title={branch()}>
                  <Icon name={GitBranch} size={14} />
                  {formatMiddleTruncate(branch(), 35)}
                </span>
              )}
            </Show>
            <Show when={t().readOnly}>
              <span class="ap-ink-accent">{tr("Read only")}</span>
            </Show>
            <Show when={currentEngineCircuitState() !== "closed"}>
              <button
                type="button"
                onClick={(ev) =>
                  props.onOpenUsage
                    ? props.onOpenUsage(ev.currentTarget)
                    : props.onOpenPanel("settings")
                }
                class="ap-ink-privileged"
              >
                {currentEngineCircuitState() === "open"
                  ? props.engineCircuits[t().preferredEngine]?.limitKind === "overloaded"
                    ? tr("Engine overloaded")
                    : tr("Usage limit reached")
                  : tr("Ready to retry")}
              </button>
            </Show>
            <Show
              when={
                t().arenaGroupId &&
                props.activity.arenaIds.has(t().arenaGroupId ?? "") &&
                t().arenaGroupId
              }
            >
              {(id) => (
                <button type="button" class="ap-link" onClick={() => props.onSelectArena(id())}>
                  <Icon name={GitCompare} size={14} /> {tr("Back to comparison")}
                </button>
              )}
            </Show>
            <Show when={t().role === "worker"}>
              <button type="button" class="ap-link" onClick={() => props.onOpenDiff(t().id)}>
                {tr("View changes")}
              </button>
            </Show>
            <Show when={t().routing}>
              {(routing) => {
                const rationale = () => {
                  const parts = [
                    `slot=${routing().slot}`,
                    routing().slotReason,
                    routing().skipped.length > 0
                      ? `skipped: ${routing()
                          .skipped.map((s) => `${s.engine} (${s.reason})`)
                          .join(", ")}`
                      : null,
                    routing().independence !== null
                      ? `independence: ${routing().independence}`
                      : null,
                  ].filter(Boolean);
                  return parts.join(" · ");
                };
                return (
                  <>
                    <Badge
                      data-routing-rationale="true"
                      title={rationale()}
                      class="max-w-full shrink whitespace-normal wrap-anywhere font-mono"
                    >
                      {routing().slot}
                    </Badge>
                    <Show when={routing().skipped.length > 0}>
                      <Badge
                        data-routing-fallback="true"
                        title={rationale()}
                        tone="accent"
                        class="max-w-full shrink whitespace-normal wrap-anywhere font-mono"
                      >
                        ↪ {routing().engine} ({routing().skipped[0]?.engine}:{" "}
                        {routing().skipped[0]?.reason})
                      </Badge>
                    </Show>
                    <Show when={routing().slot === "review" && routing().independence !== null}>
                      <Badge
                        data-review-independence={routing().independence ?? "independent"}
                        title={rationale()}
                        tone={routing().independence === "independent" ? "success" : "privileged"}
                        class="max-w-full shrink whitespace-normal break-words font-mono font-semibold"
                      >
                        {routing().independence === "independent"
                          ? tr("Independent ✓")
                          : tr("⚠ Not independent")}
                      </Badge>
                    </Show>
                  </>
                );
              }}
            </Show>
          </div>
        )}
      </Show>

      <div ref={scrollContainer} onScroll={handleScroll} class="ap-history ap-scroll">
        <div ref={historyContent} class="ap-history-content">
          <Show
            when={props.thread}
            fallback={
              <div class="ap-welcome">
                <Show
                  when={!props.loadingProject}
                  fallback={<span role="status">{tr("Opening project…")}</span>}
                >
                  <Icon name={FolderGit2} size={34} class="ap-ink-accent" />
                  <h2>
                    {(props.projectCount ?? 0) > 0 ? tr("Open a project") : tr("Start a project")}
                  </h2>
                  <p>
                    {tr(
                      "Start with a goal or open a local Git repository. You can connect more repositories as you go.",
                    )}
                  </p>
                  <Show when={props.onRequestCreateProject && canControlThread()}>
                    <div class="flex flex-wrap items-center justify-center gap-3">
                      <button
                        type="button"
                        disabled={!props.isConnected}
                        class="ap-primary"
                        onClick={() => props.onRequestCreateProject?.(false)}
                      >
                        {tr("New project")}
                      </button>
                      <button
                        type="button"
                        disabled={!props.isConnected}
                        class="ap-small"
                        onClick={() => props.onRequestCreateProject?.(true)}
                      >
                        {tr("Open local repository")}
                      </button>
                    </div>
                  </Show>
                  <TourButton onOpen={props.onOpenTour} />
                </Show>
              </div>
            }
          >
            <Show when={props.itemIds.length > 0}>
              <div class="ap-messages">
                <Show when={hiddenOlderCount() > 0}>
                  <div class="flex justify-center pb-1">
                    <Button
                      size="sm"
                      type="button"
                      data-load-older-messages="true"
                      onClick={loadOlderMessages}
                      class="h-auto max-w-full py-1.5 whitespace-normal text-left"
                    >
                      {tr("Show older messages ({count} hidden)", { count: hiddenOlderCount() })}
                    </Button>
                  </div>
                </Show>
                <Show when={hiddenOlderCount() === 0 && props.hasMoreHistory}>
                  <div class="flex flex-col items-center gap-1.5 pb-2">
                    <Show when={props.olderHistoryError}>
                      {(errorMessage) => (
                        <Notice
                          tone="danger"
                          role="alert"
                          data-older-history-error="true"
                          class="flex items-center gap-2 px-3 py-1.5 text-xs"
                        >
                          <span>{errorMessage()}</span>
                          <Button
                            size="sm"
                            type="button"
                            data-retry-older-history="true"
                            disabled={!props.isConnected || Boolean(props.loadingOlderHistory)}
                            onClick={requestOlderHistoryPage}
                            variant="danger"
                            class="shrink-0"
                          >
                            {tr("Retry")}
                          </Button>
                        </Notice>
                      )}
                    </Show>
                    <Button
                      size="sm"
                      type="button"
                      data-load-older-history="true"
                      aria-busy={Boolean(props.loadingOlderHistory)}
                      disabled={Boolean(props.loadingOlderHistory) || !props.isConnected}
                      onClick={requestOlderHistoryPage}
                      class="h-auto max-w-full py-1.5 whitespace-normal text-left"
                    >
                      {props.loadingOlderHistory
                        ? tr("Loading earlier history…")
                        : tr("Load earlier history")}
                    </Button>
                  </div>
                </Show>
                <For each={timelineGroups().keys}>
                  {(key) => {
                    const group = () => timelineGroups().groups.get(key);
                    return (
                      <Show when={group()} fallback={group() ? null : renderTimelineItem(key)}>
                        {(g) => (
                          <SilentTurnGroup
                            group={g()}
                            canFlag={props.canFlagSilentTurn}
                            turns={props.turns}
                            thread={props.thread}
                            onFlagSilentTurn={props.onFlagSilentTurn}
                            renderItem={renderTimelineItem}
                          />
                        )}
                      </Show>
                    );
                  }}
                </For>
              </div>
            </Show>
            <Show when={orphanTurnMediaEntries().length > 0}>
              <div class="ap-messages mt-3">
                <For each={orphanTurnMediaEntries()}>
                  {([turnId, artifacts]) => (
                    <section aria-label={tr("Turn Media Strip")} data-turn-media-strip={turnId}>
                      <MediaGallery
                        artifacts={artifacts}
                        mediaSession={effectiveMediaSession()}
                        mediaDeliveryMode={effectiveDeliveryMode()}
                        label={tr("Turn media attachments")}
                      />
                    </section>
                  )}
                </For>
              </div>
            </Show>
            <Show when={partitionedSettledElicitations().orphan.length > 0}>
              <div class="ap-messages mt-2">
                <For each={partitionedSettledElicitations().orphan}>
                  {(elicit) => <SettledElicitationCard elicitation={elicit} />}
                </For>
              </div>
            </Show>
            <Show when={threadViolations().orphan.length > 0}>
              <div class="ap-messages mt-2">
                <For each={threadViolations().orphan}>
                  {(violation) => (
                    <CoordinatorViolationCard
                      violation={violation}
                      threadRole={props.thread?.role}
                      onDismiss={props.onDismissCoordinatorViolation}
                    />
                  )}
                </For>
              </div>
            </Show>
            <Show when={props.historyLoading && !props.itemIds.length}>
              <div class="ap-welcome" data-history-loading="true">
                <span role="status">{tr("Loading history…")}</span>
              </div>
            </Show>
            <Show
              when={
                !props.historyLoading && !props.itemIds.length && props.thread?.role === "worker"
              }
            >
              <div class="ap-welcome">
                <h2>{props.thread?.title}</h2>
                <p>
                  {props.thread?.finishSummary ||
                    props.thread?.latestCheckpointSummary ||
                    tr("Send an instruction to this worker to get started.")}
                </p>
                <Show when={props.thread?.finishNextSteps}>{(steps) => <p>{steps()}</p>}</Show>
              </div>
            </Show>
            <Show
              when={
                !props.mobileSyncNotice &&
                shouldShowTurnFailureAlert(props.thread, props.activeTurn, props.newChat)
              }
            >
              <Notice
                tone="danger"
                role="alert"
                data-turn-failure-alert="true"
                class="mx-auto my-4 ap-chat-measure px-4 py-3 text-sm"
              >
                <div class="flex flex-wrap items-start justify-between gap-3">
                  <div class="min-w-0">
                    <p class="font-medium">
                      {props.activeTurn?.errorKind === "LocalFolderUnavailableError"
                        ? tr("Check access to the local folder.")
                        : props.activeTurn?.errorKind === "TimeoutError"
                          ? tr("Timed out waiting for response.")
                          : tr("Couldn’t get a response. Try again or switch engines.")}
                    </p>
                    <Show when={props.activeTurn?.errorDetail}>
                      {(detail) => (
                        <p class="mt-1 max-h-32 overflow-auto break-words text-xs">{detail()}</p>
                      )}
                    </Show>
                  </div>
                  <Show
                    when={findLastUserPromptForTurn(
                      props.activeTurn?.id,
                      props.itemIds,
                      props.items,
                    )}
                  >
                    {(retryPrompt) => (
                      <Button
                        size="sm"
                        type="button"
                        data-turn-retry-button="true"
                        disabled={
                          !props.isConnected ||
                          props.canControlThread === false ||
                          Boolean(props.composerBlockedReason) ||
                          !!props.turnPending
                        }
                        onClick={() => props.onSendPrompt(retryPrompt())}
                        variant="danger"
                        class="shrink-0"
                      >
                        {tr("Retry")}
                      </Button>
                    )}
                  </Show>
                </div>
              </Notice>
            </Show>
            <Show
              when={
                !props.mobileSyncNotice &&
                shouldShowTurnInterruptedAlert(props.thread, props.activeTurn, props.newChat)
              }
            >
              <Notice
                tone="caution"
                role="status"
                data-turn-interrupted-alert="true"
                class="mx-auto my-4 ap-chat-measure px-4 py-3 text-sm"
              >
                <div class="flex flex-wrap items-center justify-between gap-3">
                  <div class="min-w-0">
                    <p class="font-medium">
                      {isRestartInterruptReason(props.activeTurn?.errorDetail)
                        ? tr("Turn was interrupted by server restart.")
                        : tr("Turn was interrupted.")}
                    </p>
                    <p class="mt-0.5 text-xs ap-ink-privileged">
                      {tr("Resume from the saved worktree and latest progress.")}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    type="button"
                    data-turn-resume-button="true"
                    disabled={
                      !props.isConnected ||
                      props.canControlThread === false ||
                      Boolean(props.composerBlockedReason) ||
                      !!props.turnPending
                    }
                    onClick={() => props.onSendPrompt(RESUME_INTERRUPTED_TURN_PROMPT)}
                    class="shrink-0"
                  >
                    {tr("Resume")}
                  </Button>
                </div>
              </Notice>
            </Show>
            <Show
              when={
                !props.mobileSyncNotice &&
                !props.newChat &&
                props.thread &&
                props.activeTurn &&
                props.activeTurn.threadId === props.thread.id &&
                isEmptyCompletedTurn(
                  props.activeTurn,
                  props.itemIds,
                  props.items,
                  (turnMediaByTurnId().get(props.activeTurn.id)?.length ?? 0) > 0,
                )
              }
            >
              <Card
                padding="sm"
                role="status"
                data-empty-turn-alert="true"
                class="mx-auto my-4 ap-chat-measure ap-fill-panel text-sm"
              >
                <div class="flex flex-wrap items-center justify-between gap-3">
                  <p class="font-medium">{tr("Turn completed with no assistant response.")}</p>
                  <Show
                    when={findLastUserPromptForTurn(
                      props.activeTurn?.id,
                      props.itemIds,
                      props.items,
                    )}
                  >
                    {(retryPrompt) => (
                      <Button
                        size="sm"
                        type="button"
                        data-turn-retry-button="true"
                        disabled={
                          !props.isConnected ||
                          props.canControlThread === false ||
                          Boolean(props.composerBlockedReason) ||
                          !!props.turnPending
                        }
                        onClick={() => props.onSendPrompt(retryPrompt())}
                        class="shrink-0"
                      >
                        {tr("Retry")}
                      </Button>
                    )}
                  </Show>
                </div>
              </Card>
            </Show>
            <Show when={pendingThreadPermissions().length > 0}>
              <div class="ap-messages mt-3">
                <For each={pendingThreadPermissions()}>
                  {(perm) => (
                    <PermissionCard
                      repositories={props.repositories}
                      onGrantFolder={props.onGrantFolder}
                      permission={perm}
                      thread={props.thread}
                      project={props.project}
                      authContext={props.authContext}
                      nowMs={props.circuitNowMs}
                      worktreePath={props.worktreePath}
                      subscriptionName={
                        perm.subscriptionId
                          ? props.subscriptionsById?.[perm.subscriptionId]?.name
                          : undefined
                      }
                      canResolvePermissions={props.isConnected && props.canResolvePermissions}
                      canUpdateThreadPermissionMode={props.canUpdateThreadPermissionMode}
                      onResolvePermission={props.onResolvePermission}
                      onApproveAndEnableAutoTrusted={props.onApproveAndEnableAutoTrusted}
                      onApproveAndEnableAutoWorktree={props.onApproveAndEnableAutoWorktree}
                    />
                  )}
                </For>
              </div>
            </Show>
            <Show when={isTurnActive() && !props.mobileSyncNotice}>
              <div class="ap-working" role="status">
                <span class="animate-pulse" />
                <div class="truncate" aria-live="off">
                  {props.thread?.status === "running"
                    ? runningLabel(props.activeTurn, props.circuitNowMs, runningTool())
                    : tr("Working…")}
                </div>
              </div>
            </Show>
            <Show when={isMain()}>
              <WorkSummary
                next={next()}
                onToggleProgress={toggleProgress}
                activity={props.activity}
                onOpenDiff={props.onOpenDiff}
                onOpenPanel={props.onOpenPanel}
                onSelectThread={props.onSelectThread}
                onSelectArena={props.onSelectArena}
              />
            </Show>
          </Show>
        </div>
      </div>

      <Show when={props.thread}>
        <Show
          when={
            next()?.kind !== "privileged" || next()?.id !== currentThreadPrivileged()?.operationId
              ? currentThreadPrivileged()
              : undefined
          }
        >
          {(command) => (
            <div class="ap-privileged-notice-wrap">
              <Button
                size="sm"
                type="button"
                data-privileged-notice={command().operationId}
                class="w-full min-w-0 justify-between gap-2 ap-line-privileged ap-fill-privileged-surface ap-ink-privileged"
                onClick={() => props.onOpenPanel("inspector")}
              >
                <span class="truncate">
                  {tr("Privileged command")} · {command().argv[0]}
                </span>
                <span class="shrink-0 font-semibold">{tr("Open inbox")}</span>
              </Button>
            </div>
          )}
        </Show>
        <fieldset
          class="ap-composer-wrap ap-scroll min-w-0"
          data-reading={awayFromBottom()}
          data-command-entry={showCommands() && !commandSheet()}
          aria-label={tr("Message composer")}
          disabled={props.newChat && props.startingChat}
          onKeyDown={dismissComposerOptions}
        >
          <Show when={awayFromBottom()}>
            <button
              type="button"
              class="ap-jump"
              data-unread-jump={newBelow() ? "true" : undefined}
              onClick={() => {
                resetTimelineWindow();
                stickToBottom = true;
                setAwayFromBottom(false);
                snapToBottom();
              }}
            >
              <Show
                when={newBelow()}
                fallback={
                  <>
                    {tr("Latest")}
                    <Icon name={ChevronDown} size={15} />
                  </>
                }
              >
                <Badge tone="accent" class="items-center gap-1.5">
                  <span class="h-2 w-2 rounded-full bg-(--accent-fg)" />
                  {tr("New reply")}
                  <Icon name={ChevronDown} size={15} />
                </Badge>
              </Show>
            </button>
          </Show>
          <Show when={welcome()}>
            <div class="ap-greeting">
              <Icon name={Blocks} size={32} class="ap-ink-accent" />
              <Show when={canControlThread()} fallback={<h2>{tr("No messages yet")}</h2>}>
                <Show
                  when={props.newChat}
                  fallback={
                    <>
                      <h2>{tr("What would you like to work on?")}</h2>
                      <p>
                        {tr(
                          "Describe a goal. Your coordinator can split it into tasks and bring the results back here.",
                        )}
                      </p>
                    </>
                  }
                >
                  <h2>{tr("What’s on your mind?")}</h2>
                  <p>
                    {props.projectName
                      ? tr("This chat can use the shared context of {p0}.", {
                          p0: props.projectName,
                        })
                      : tr("You can add this chat to a project anytime.")}
                  </p>
                  <TourButton onOpen={props.onOpenTour} />
                </Show>
              </Show>
            </div>
          </Show>
          <Show when={pendingThreadElicitations().length > 0 && props.onResolveElicitation}>
            {(onResolve) => (
              <details class="ap-batch mb-2" open={hasPendingSyncElicitation()}>
                <summary>
                  {tr("Questions")} · {pendingThreadElicitations().length}
                </summary>
                <ElicitationPromptDock
                  elicitations={pendingThreadElicitations()}
                  draftManager={elicitationDraftManager}
                  authContext={props.authContext}
                  isConnected={props.isConnected}
                  isSubmitting={props.isSubmittingElicitation}
                  nowMs={props.circuitNowMs}
                  onResolve={(input) => onResolve()(input)}
                />
              </details>
            )}
          </Show>
          <Show when={canControlThread() && showCommands()}>
            {/* Quick Slash Command & Skill Popover / Syntax Bar */}
            <section aria-label={tr("Slash Command Hints")} class="mx-auto mb-2 max-w-3xl">
              <Show
                when={showCommandPopover()}
                fallback={
                  <Show when={exactSlashHint()}>
                    {(hint) => (
                      <div class="ap-slash-meta flex flex-wrap items-center justify-between gap-2 rounded-lg border ap-line-subtle ap-fill-panel px-3 py-1.5">
                        <div class="flex items-center gap-2">
                          <details class="ap-slash-help">
                            <summary aria-label={tr("Help for {p0}", { p0: hint().command })}>
                              {hint().command} ⓘ
                            </summary>
                            <p>
                              {hint().description} · {hint().syntax}
                            </p>
                          </details>
                          <span class="font-mono text-xs ap-ink-accent">{hint().command}</span>
                          <span class="text-xs ap-ink-muted">
                            {hint().description} · {hint().syntax}
                          </span>
                        </div>
                        <Button
                          size="sm"
                          type="button"
                          aria-label={tr("Clear slash command")}
                          onClick={() => {
                            setDraft(stripLeadingSlashCommand(draft()));
                            setShowCommands(undefined);
                            setManualFilter("");
                            setSlashError(null);
                            composerTextarea?.focus();
                          }}
                          class="shrink-0"
                        >
                          {tr("Clear")}
                        </Button>
                      </div>
                    )}
                  </Show>
                }
              >
                <CommandSurface sheet={commandSheet()} close={closeCommands}>
                  <div class="ap-command-popover" data-expanded={fullDescriptions()}>
                    <div class="ap-command-popover-header">
                      <span class="ap-command-popover-title">{tr("Commands & Skills")}</span>
                      <Show when={commandSheet()}>
                        <button
                          type="button"
                          class="ap-description-toggle"
                          aria-pressed={fullDescriptions()}
                          onClick={() => setFullDescriptions(!fullDescriptions())}
                        >
                          {fullDescriptions() ? tr("Compact") : tr("Full text")}
                        </button>
                      </Show>
                      <Show when={triggerQuery() === null}>
                        <input
                          type="search"
                          class="ap-command-search"
                          aria-label={tr("Filter commands and skills")}
                          placeholder={tr("Filter commands or skills…")}
                          value={manualFilter()}
                          onInput={(ev) => setManualFilter(ev.currentTarget.value)}
                          onKeyDown={(ev) => {
                            handleCommandPopoverKeyDown(ev);
                          }}
                        />
                      </Show>
                      <Show when={commandsLoading()}>
                        <span class="ap-command-loading">{tr("Loading…")}</span>
                      </Show>
                      <span class="ap-command-keys">{tr("↑↓ · Tab/Enter · Esc")}</span>
                    </div>
                    <Show when={commandSheet()}>
                      <div class="ap-command-tabs">
                        <For each={["all", "workspace", "skill", "command"] as const}>
                          {(kind) => (
                            <button
                              type="button"
                              aria-pressed={category() === kind}
                              onClick={() => setCategory(kind)}
                            >
                              {kind === "all" ? tr("All") : commandCategoryLabels[kind]}
                            </button>
                          )}
                        </For>
                      </div>
                    </Show>
                    <div
                      ref={commandListbox}
                      role="listbox"
                      aria-label={tr("Commands and skills")}
                      class="ap-command-list ap-scroll"
                    >
                      <Show
                        when={filteredCommandOptions().length > 0}
                        fallback={
                          <div class="ap-command-empty">
                            {commandsLoading()
                              ? tr("Loading commands and skills…")
                              : tr("No matching commands or skills")}
                          </div>
                        }
                      >
                        <For each={filteredCommandOptions()}>
                          {(opt, idx) => {
                            const isActive = () => activeCommandIndex() === idx();
                            return (
                              <button
                                type="button"
                                role="option"
                                aria-selected={isActive()}
                                data-active={isActive() ? "true" : undefined}
                                data-command-trigger={opt.trigger}
                                data-command-category={opt.category}
                                disabled={
                                  !props.thread || !props.isConnected || isComposerBlocked()
                                }
                                class="ap-command-row"
                                onPointerMove={() => setActiveCommandIndex(idx())}
                                onClick={() => selectCommandOption(opt)}
                              >
                                <div class="ap-command-row-top">
                                  <span class="ap-command-trigger">{opt.trigger}</span>
                                  <Show when={opt.argumentHint}>
                                    {(argHint) => <span class="ap-command-hint">{argHint()}</span>}
                                  </Show>
                                  <span class="ap-command-badges">
                                    <Show when={opt.source === "project"}>
                                      <span class="ap-command-badge" data-kind="project">
                                        {commandSourceLabels.project}
                                      </span>
                                    </Show>
                                    <Show
                                      when={
                                        commandSheet() &&
                                        !manualFilter().trim() &&
                                        recentCommands().includes(opt.id)
                                      }
                                    >
                                      <span class="ap-command-badge">{tr("Recent")}</span>
                                    </Show>
                                    <Show when={category() === "all"}>
                                      <span class="ap-command-badge" data-kind={opt.category}>
                                        {commandCategoryLabels[opt.category]}
                                      </span>
                                    </Show>
                                  </span>
                                </div>
                                <Show when={opt.description}>
                                  <div class="ap-command-desc">{opt.description}</div>
                                </Show>
                              </button>
                            );
                          }}
                        </For>
                      </Show>
                    </div>
                  </div>
                </CommandSurface>
              </Show>
            </section>
          </Show>

          <div
            aria-live="polite"
            aria-atomic="true"
            class="mx-auto max-w-3xl"
            hidden={!canControlThread()}
          >
            <Show when={submissionBlockedReason()}>
              {(reason) => (
                <Notice
                  tone="caution"
                  role="note"
                  data-composer-blocked="true"
                  class="mb-2 px-3 py-1.5 text-xs"
                >
                  {reason()}
                </Notice>
              )}
            </Show>
            <Show when={displayedSlashError()}>
              {(err) => (
                <Notice
                  tone="caution"
                  data-slash-error="true"
                  class="mb-2 px-3 py-1.5 font-mono text-xs"
                >
                  {err()}
                </Notice>
              )}
            </Show>
          </div>

          <Show when={canControlThread() && draftRepository().showTarget}>
            <div class="ap-command-target mb-2">
              <RepositorySelect
                label={tr("Task target")}
                repositories={props.repositories}
                value={
                  draftRepository().isArena
                    ? draftRepository().arenaRepoId
                    : draftRepository().repoId
                }
                gitOnly={draftRepository().isArena}
                onChange={(repoId) => {
                  setTarget(repoId);
                  setSlashError(null);
                }}
              />
            </div>
          </Show>
          <Show
            when={
              props.mcpReadiness &&
              props.mcpReadiness.threadId === props.thread?.id &&
              props.mcpReadiness.turnId === props.activeTurn?.id &&
              props.mcpReadiness
            }
          >
            {(frame) => (
              <McpReadinessBanner
                auth={props.authContext}
                frame={frame()}
                resolve={(attempt, action) =>
                  props.onResolveMcpReadiness?.(frame().threadId, frame().turnId, attempt, action)
                }
                cancel={() => props.onCancelTurn(frame().turnId)}
              />
            )}
          </Show>
          <NextAction
            requestTitle={
              props.activity.requests && actionRequest(props.activity.requests, next())?.title
            }
            next={next()}
            onOpenPanel={props.onOpenPanel}
            onSelectArena={props.onSelectArena}
            onSelectThread={props.onSelectThread}
            onOpenDiff={props.onOpenDiff}
          />
          <Show when={isMain() && !!props.activity.requests?.all.length && props.requestActions}>
            {(actions) => (
              <WorkRequestStrip
                requests={props.activity.requests.all}
                actions={actions()}
                target={replyTarget()}
                onReply={(id) => {
                  setReplyId(id);
                  queueMicrotask(() => composerTextarea?.focus());
                }}
                onSelectThread={props.onSelectThread}
                onSelectArena={props.onSelectArena}
              />
            )}
          </Show>
          <div class="ap-composer" hidden={!canControlThread()}>
            <Show when={hostLabel()}>
              {(host) => (
                <div
                  id="ap-send-host"
                  data-host-id={host().id}
                  class="truncate px-2 pt-1 text-xs ap-ink-accent"
                >
                  {tr("Send to {p0}", { p0: host().name })}
                </div>
              )}
            </Show>
            <attachments.Tray />
            <textarea
              onPaste={attachments.paste}
              ref={composerTextarea}
              rows={1}
              aria-label={tr("Message")}
              aria-describedby={hostLabel() ? "ap-send-host" : undefined}
              disabled={!props.thread || !props.isConnected || isComposerBlocked()}
              value={draft()}
              onInput={(ev) => {
                const prevTrigger = triggerQuery()?.token ?? null;
                const nextValue = ev.currentTarget.value;
                setDraft(nextValue);
                const nextTrigger =
                  extractLeadingTriggerQuery(nextValue, currentEngine() === "codex")?.token ?? null;
                if (nextTrigger !== prevTrigger) {
                  setShowCommands(undefined);
                  setManualFilter("");
                } else if (!nextTrigger && !leadingSlashMatch()) {
                  setShowCommands(undefined);
                }
                if (slashError() !== null) {
                  setSlashError(null);
                }
              }}
              onKeyDown={handleKeyDown}
              placeholder={
                !props.isConnected
                  ? tr("Waiting for daemon connection…")
                  : isComposerBlocked()
                    ? tr("Messages unavailable")
                    : isChat()
                      ? tr("Ask anything…")
                      : isMain()
                        ? tr("Ask a question or describe a task…")
                        : tr("Message this worker…")
              }
            />
            <div class="ap-controls" data-settings={settingsOpen()}>
              <Show when={props.transfer}>
                <attachments.Picker />
              </Show>
              <div class="flex min-w-0 items-center gap-1">
                {" "}
                <Show when={props.thread}>
                  {(t) => (
                    <ModelPicker
                      scope={t().id}
                      threadId={props.newChat ? undefined : t().id}
                      value={{
                        engine: t().preferredEngine,
                        model: t().preferredModel ?? null,
                        effort: t().preferredEffort ?? null,
                      }}
                      history={props.modelHistory}
                      engineUsage={props.engineUsage}
                      engineCircuits={props.engineCircuits}
                      usageNowMs={props.circuitNowMs}
                      disabled={
                        !props.isConnected ||
                        !canControlThread() ||
                        props.switchingModel ||
                        !!props.startingChat
                      }
                      remembered={(engine) =>
                        appliedConfigByKey()[buildEngineModelDraftKey(t().id, engine)]
                      }
                      draft={(engine) =>
                        props.modelDraftsByKey?.[buildEngineModelDraftKey(t().id, engine)]?.model
                      }
                      onDraft={(engine, model) => {
                        const key = buildEngineModelDraftKey(t().id, engine);
                        props.onModelDraftChange?.(
                          key,
                          model === null
                            ? null
                            : { model, effort: appliedConfigByKey()[key]?.effort ?? "" },
                        );
                      }}
                      onChoose={(next) => {
                        props.onSwitchEngine(next);
                        composerTextarea?.focus();
                      }}
                    />
                  )}
                </Show>
                <Show when={props.thread && !props.thread.readOnly}>
                  <Button
                    size="sm"
                    variant="ghost"
                    class="min-w-0"
                    aria-haspopup="dialog"
                    data-permission-trigger="true"
                    aria-expanded={settingsOpen()}
                    title={permissionTitle()}
                    onClick={() => setSettingsOpen(true)}
                  >
                    <Badge
                      tone={effectivePermission() === "auto_trusted" ? "privileged" : "neutral"}
                      class="min-w-0 max-w-full shrink"
                    >
                      <span class="min-w-0 truncate">
                        {effectivePermission() === "auto_trusted"
                          ? tr("Full Auto")
                          : effectivePermission() === "auto_worktree"
                            ? tr("Auto (Worktree)")
                            : tr("Standard")}{" "}
                        · {isMain() || selectedPermission() === "" ? tr("Project") : tr("Thread")}
                      </span>
                    </Badge>
                  </Button>
                  <Dialog
                    open={settingsOpen()}
                    title={tr("Permissions")}
                    onClose={() => setSettingsOpen(false)}
                  >
                    <div class="p-3">
                      <label class="ap-permission-label" for={permissionFieldId}>
                        {isMain() ? tr("Project permissions") : tr("Permissions")}
                      </label>
                      <div class="ap-permission-select">
                        <PermissionIcon />
                        <select
                          class="ap-permission-mode"
                          id={permissionFieldId}
                          aria-label={tr("Tool execution permissions")}
                          aria-describedby={permissionHelpId}
                          data-permission-mode-select={isMain() ? "project" : "thread"}
                          title={permissionTitle()}
                          disabled={modeDisabled()}
                          value={selectedPermission()}
                          onChange={(ev) => {
                            const next = ev.currentTarget.value;
                            ev.currentTarget.value = selectedPermission();
                            if (modeDisabled() || !props.thread || next === selectedPermission())
                              return;
                            if (isPermissionMode(next)) {
                              if (isMain())
                                props.onUpdateProjectSettings?.({ permissionMode: next });
                              else props.onUpdateThreadPermissionMode?.(props.thread.id, next);
                            } else if (next === "" && inherits())
                              props.onUpdateThreadPermissionMode?.(props.thread.id, null);
                          }}
                        >
                          <Show when={inherits()}>
                            <option value="">{tr("Use project default")}</option>
                          </Show>
                          <For each={ALL_PERMISSION_MODES}>
                            {(mode) => <option value={mode}>{permissionModeLabels[mode]}</option>}
                          </For>
                        </select>
                        <Icon name={ChevronDown} size={14} class="ap-permission-chevron" />
                      </div>
                      <p id={permissionHelpId} class="ap-permission-hint">
                        <Show when={selectedPermission() === ""}>
                          {permissionModeLabels[projectMode()]}.{" "}
                        </Show>
                        <Show when={isMain()}>
                          {tr("For workers and chats. The Coordinator stays read-only.")}{" "}
                        </Show>
                        {permissionModeDescriptions[effectivePermission()]}
                      </p>
                      <Button onClick={() => setSettingsOpen(false)}>{tr("Close")}</Button>
                    </div>
                  </Dialog>
                </Show>
                <Show when={props.thread?.readOnly}>
                  <Badge>{tr("Read-only")}</Badge>
                </Show>
              </div>
              <div class="ap-actions ml-auto flex shrink-0 items-center gap-2">
                <Show when={isTurnActive() && canControlThread() && props.activeTurn}>
                  {(turn) => (
                    <button
                      type="button"
                      class="ap-stop"
                      aria-label={tr("Stop Turn")}
                      title={tr("Stop turn")}
                      disabled={!props.isConnected}
                      onClick={() => props.onCancelTurn(turn().id)}
                    >
                      <Icon name={Square} size={13} fill="currentColor" />
                      <span class="sr-only">{tr("Stop Turn")}</span>
                    </button>
                  )}
                </Show>
                <button
                  type="button"
                  class="ap-send"
                  aria-label={tr("Send")}
                  title={tr("Send (Enter) · New line (Shift + Enter)")}
                  disabled={
                    !props.thread ||
                    !props.isConnected ||
                    !!submissionBlockedReason() ||
                    !!props.startingChat ||
                    !!chatBusy() ||
                    attachments.busy() ||
                    (!hasDraftText() && !attachments.items().length)
                  }
                  onClick={submitPrompt}
                >
                  <Icon name={ArrowUp} size={19} />
                  <span class="sr-only">{tr("Send")}</span>
                </button>
              </div>
            </div>
          </div>
          <Show when={comparing()}>
            <LazyPanelBoundary
              modal
              title={tr("Couldn't load Compare dialog.")}
              onDismiss={() => setComparing(false)}
            >
              <CompareDialog
                draft={draft()}
                repositories={props.repositories.filter((r) => r.kind !== "folder")}
                initialRepoId={draftRepository().arenaRepoId}
                onClose={() => setComparing(false)}
                circuits={props.engineCircuits}
                now={props.circuitNowMs}
                blocked={
                  !props.isConnected ||
                  isComposerBlocked() ||
                  !canControlThread() ||
                  props.startingComparison
                }
                pending={props.startingComparison}
                error={props.lastError?.message}
                onStart={props.onStartArena}
              />
            </LazyPanelBoundary>
          </Show>
          <Show when={canControlThread() && welcome() && !isComposerBlocked()}>
            <div class="ap-starters" classList={{ invisible: hasDraftText() }}>
              <For each={suggestions()}>
                {(starter) => (
                  <button
                    type="button"
                    disabled={!props.isConnected}
                    title={starter.draft}
                    onClick={() => {
                      setDraft(starter.draft);
                      composerTextarea?.focus();
                    }}
                  >
                    <Icon name={starter.icon} size={15} />
                    {starter.title}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </fieldset>
      </Show>
    </div>
  );
}
