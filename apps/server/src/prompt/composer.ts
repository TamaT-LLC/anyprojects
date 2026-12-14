import type { EngineCaps, EngineId, ThreadOrigin, ThreadRole } from "@anyprojects/contracts";

export const DEFAULT_CONTRACT_REINJECT_INTERVAL = 8;
export const DEFAULT_VERBATIM_ASSISTANT_TURNS = 3;
export const DEFAULT_MAX_DIGEST_CHARS = 24_000;
export const DEFAULT_BTW_COORDINATOR_TURNS = 6;
export const DEFAULT_BTW_MAX_CONTEXT_CHARS = 24_000;

export const INTERRUPTED_TURN_PREAMBLE =
  "Previous turn was interrupted; verify git status before continuing.";

const ROLE_CONTRACT_COORDINATOR_BODY =
  "You are the Project Coordinator. Never edit repository files directly; delegate implementation via spawn_worker / fork_arena and coordinate via Shared Context. Role discipline is enforced primarily via MCP tool descriptions and reinforced via preamble.";

function workerContract(workspace: boolean) {
  const location = workspace ? "private non-Git workspace" : "dedicated Git worktree";
  return `You are an isolated Worker running in a ${location}. Always call finish({ status, summary, nextSteps }) before ending your final turn when the MCP tool is available, and call checkpoint({ summary, nextSteps }) at major milestones.`;
}

const ROLE_CONTRACT_READ_ONLY_BTW_BODY =
  "You are a Read-Only Quick-Answer Worker spawned via /btw --read-only (or /ask). NEVER modify, create, or delete repository files or run mutating shell/git commands. Inspect code read-only and answer the user's question concisely and directly.";

/**
 * Builds the concise (<400 tokens) Role Contract text injected across all 4 engines.
 */
export function buildRoleContract(
  role: ThreadRole,
  contractVersion: number,
  workspace = false,
): string {
  const body =
    role === "chat"
      ? "You are the user's chat assistant. Answer directly. Create and edit files only in this chat's private workspace. Use project tools only when available, for read-only context. Project coordination belongs to the Coordinator. Do not call finish or checkpoint."
      : role === "coordinator"
        ? ROLE_CONTRACT_COORDINATOR_BODY
        : workerContract(workspace);
  return `[Role Contract v${contractVersion}] ${body}`;
}

export function buildReadOnlyBtwRoleContract(contractVersion: number): string {
  return `[Role Contract v${contractVersion} — Read-Only] ${ROLE_CONTRACT_READ_ONLY_BTW_BODY}`;
}

export interface PromptComposeInput {
  readonly repositoryContext?: string;
  readonly role: ThreadRole;
  readonly caps: EngineCaps;
  readonly contractVersion: number;
  readonly contextVersion: number;
  readonly injected: {
    readonly contract: number;
    readonly context: number;
  } | null;
  readonly contextSnapshotText: string | null;
  readonly inboxSummaryLines: readonly string[];
  readonly userText: string | null;
  /** Number of turns executed since the last Role Contract injection (triggers periodic reinjection at N=8). */
  readonly turnsSinceContractInjection?: number;
  /** Override periodic Role Contract reinjection interval (defaults to 8). */
  readonly contractReinjectInterval?: number;
  /** Delta text for Shared Context when injected.context < contextVersion. */
  readonly contextDeltaText?: string | null;
  /** True when the immediately preceding turn ended in TurnInterrupted. */
  readonly previousTurnInterrupted?: boolean;
  /** Optional reason recorded on the interrupted turn. */
  readonly previousInterruptReason?: string | null;
  /** Optional deterministic Rehydration Handoff Packet for the first turn of a new session generation. */
  readonly rehydrationPacket?: string | null;
  /** True for read-only `/btw --read-only` or `/ask` workers so role contract forbids file edits. */
  readonly workspace?: boolean;
  readonly readOnly?: boolean;
}

export interface ComposedTurnPrompt {
  readonly preamble: string | null;
  readonly body: string;
  readonly roleContractInjected: boolean;
  readonly contextInjectedMode: "none" | "full" | "delta";
  readonly injectedContractVersion: number | null;
  readonly injectedContextVersion: number | null;
  /** Populated only for engines with `caps.systemPrompt === "append"` (Antigravity `agy`). Never used for `override`. */
  readonly systemPromptAppend: string | null;
}

/**
 * Pure turn prompt composer implementing docs/03-acp-mcp-protocol-spec.md §4.1:
 * - Role Contract on first turn, contract version bump, and every N=8 turns.
 * - Shared Context full snapshot on first turn, delta when `context_version_injected < currentVersion`.
 * - Pending inbox pointer lines.
 * - Mandatory post-`TurnInterrupted` verification preamble.
 * - Optional Rehydration Handoff Packet on new engine session generation.
 */
export function composeTurnPrompt(input: PromptComposeInput): ComposedTurnPrompt {
  const preambleSections: string[] = [];
  const interval = input.contractReinjectInterval ?? DEFAULT_CONTRACT_REINJECT_INTERVAL;
  const turnsSince = input.turnsSinceContractInjection ?? 0;

  const roleContractText = input.readOnly
    ? buildReadOnlyBtwRoleContract(input.contractVersion)
    : buildRoleContract(input.role, input.contractVersion, input.workspace);
  const systemPromptAppend = input.caps.systemPrompt === "append" ? roleContractText : null;

  let roleContractInjected = false;
  let contextInjectedMode: "none" | "full" | "delta" = "none";
  let injectedContractVersion: number | null = input.injected?.contract ?? null;
  let injectedContextVersion: number | null = input.injected?.context ?? null;

  const trimmedRehydrationPacket = input.rehydrationPacket?.trim() ?? "";
  const hasRehydrationPacket = trimmedRehydrationPacket.length > 0;

  if (hasRehydrationPacket) {
    preambleSections.push(trimmedRehydrationPacket);
    roleContractInjected = true;
    injectedContractVersion = input.contractVersion;
    if (input.contextVersion > 0) {
      contextInjectedMode = "full";
      injectedContextVersion = input.contextVersion;
    }
  } else {
    const needsContract =
      input.injected === null ||
      input.injected.contract < input.contractVersion ||
      (interval > 0 && turnsSince >= interval);

    if (needsContract) {
      preambleSections.push(roleContractText);
      roleContractInjected = true;
      injectedContractVersion = input.contractVersion;
    }

    const isFirstContext = input.injected === null;
    const contextAdvanced =
      input.injected !== null && input.injected.context < input.contextVersion;

    if (
      isFirstContext &&
      input.contextSnapshotText &&
      input.contextSnapshotText.trim().length > 0
    ) {
      preambleSections.push(
        `[Shared Context v${input.contextVersion}]\n${input.contextSnapshotText}`,
      );
      contextInjectedMode = "full";
      injectedContextVersion = input.contextVersion;
    } else if (contextAdvanced) {
      if (input.contextDeltaText && input.contextDeltaText.trim().length > 0) {
        preambleSections.push(
          `[Shared Context Delta v${input.injected.context} -> v${input.contextVersion}]\n${input.contextDeltaText}`,
        );
        contextInjectedMode = "delta";
        injectedContextVersion = input.contextVersion;
      } else if (input.contextSnapshotText && input.contextSnapshotText.trim().length > 0) {
        preambleSections.push(
          `[Shared Context v${input.contextVersion}]\n${input.contextSnapshotText}`,
        );
        contextInjectedMode = "full";
        injectedContextVersion = input.contextVersion;
      }
    }
  }

  if (input.previousTurnInterrupted && !hasRehydrationPacket) {
    const reasonSuffix =
      input.previousInterruptReason && input.previousInterruptReason.trim().length > 0
        ? ` (reason: ${input.previousInterruptReason.trim()})`
        : "";
    preambleSections.push(
      `[Interruption Notice] ${input.workspace ? "Previous turn was interrupted; check workspace files before continuing." : INTERRUPTED_TURN_PREAMBLE}${reasonSuffix}`,
    );
  }

  if (input.repositoryContext) preambleSections.push(input.repositoryContext);

  if (input.inboxSummaryLines.length > 0) {
    preambleSections.push(`[Pending Inbox Notifications]\n${input.inboxSummaryLines.join("\n")}`);
  }

  const preamble = preambleSections.length > 0 ? preambleSections.join("\n\n") : null;
  const userPart = input.userText ?? "Process the pending inbox notifications above.";
  const body = preamble ? `${preamble}\n\n---\n\n${userPart}` : userPart;

  return {
    preamble,
    body,
    roleContractInjected,
    contextInjectedMode,
    injectedContractVersion,
    injectedContextVersion,
    systemPromptAppend,
  };
}

export interface RehydrationMessageEntry {
  readonly id: string;
  readonly turnId: string;
  readonly role: "user" | "assistant" | "thought";
  readonly status: "streaming" | "complete" | "interrupted";
  readonly text: string;
  readonly ordinal: number;
}

export interface RehydrationCheckpointEntry {
  readonly turnId?: string;
  readonly summary: string;
  readonly nextSteps?: string | null;
}

export interface RehydrationToolCallEntry {
  readonly turnId: string;
  readonly toolName: string;
  readonly toolKind: string;
  readonly status: "running" | "completed" | "failed" | "cancelled";
  readonly inputSummary: string;
  readonly ordinal: number;
}

export type RehydrationReason =
  | "engine_switch"
  | "model_respawn"
  | "session_expired"
  | "session_load_failed"
  | "crash_recovery"
  | "fork";

export interface RehydrationPacketInput {
  readonly threadId: string;
  readonly threadTitle: string;
  readonly role: ThreadRole;
  readonly origin?: ThreadOrigin;
  readonly generation: number;
  readonly targetEngine: EngineId;
  readonly previousEngine?: EngineId | null;
  readonly reason: RehydrationReason;
  readonly contractVersion: number;
  readonly contextVersion: number;
  readonly contextSnapshotText: string | null;
  /** Original task prompt / specification and optional acceptance criteria. */
  readonly taskDefinition: string | null;
  readonly acceptanceCriteria?: readonly string[];
  /** Chronologically ordered messages from main.db. */
  readonly messages: readonly RehydrationMessageEntry[];
  /** Historical checkpoint summaries for turns older than the verbatim assistant window. */
  readonly checkpointSummaries?: readonly RehydrationCheckpointEntry[];
  /** Chronologically ordered tool call records. */
  readonly toolCalls?: readonly RehydrationToolCallEntry[];
  /** Filesystem state captured via git diff --stat and git status --short. */
  readonly baseBranch?: string | null;
  readonly baseCommit?: string | null;
  readonly latestCheckpointRef?: string | null;
  readonly gitDiffStat?: string | null;
  readonly gitStatusShort?: string | null;
  /** Resume metadata. */
  readonly lastCheckpointSummary?: string | null;
  readonly lastCheckpointNextSteps?: string | null;
  readonly previousTurnInterrupted?: boolean;
  readonly previousInterruptReason?: string | null;
  /** Number of recent assistant turns to preserve verbatim (default 3 per docs/03 §4.2). */
  readonly recentAssistantTurns?: number;
  /** Character budget for Section 3 (Conversation Digest) before spilling full transcript to file. */
  readonly maxDigestChars?: number;
  /** Pre-allocated path where the caller will write `spillContent` if `spilled` is true. */
  readonly spillFilePath?: string | null;
  /** True for read-only `/btw --read-only` / `/ask` workers so rehydration preserves no-edit rules. */
  readonly workspace?: boolean;
  readonly readOnly?: boolean;
}

export interface ComposedRehydrationPacket {
  readonly packet: string;
  readonly spilled: boolean;
  readonly spillContent: string | null;
  readonly spillFilePath: string | null;
  readonly verbatimUserCount: number;
  readonly verbatimAssistantCount: number;
  readonly summarizedOlderAssistantCount: number;
  readonly toolCallCount: number;
}

function summarizeToolLine(tc: RehydrationToolCallEntry): string {
  const compactInput = tc.inputSummary.replace(/\s+/g, " ").trim();
  const clipped = compactInput.length > 160 ? `${compactInput.slice(0, 160)}…` : compactInput;
  return `- [${tc.status}] ${tc.toolName} (${tc.toolKind}): ${clipped}`;
}

function formatFullTranscript(
  messages: readonly RehydrationMessageEntry[],
  toolCalls: readonly RehydrationToolCallEntry[],
): string {
  const lines: string[] = ["# Full Conversation Transcript (Spilled)", ""];
  for (const msg of messages) {
    if (msg.role === "thought") {
      continue;
    }
    const statusTag = msg.status === "interrupted" ? " [interrupted]" : "";
    lines.push(
      `### ${msg.role.toUpperCase()} (turn=${msg.turnId}, ord=${msg.ordinal})${statusTag}`,
    );
    lines.push(msg.text);
    lines.push("");
  }
  if (toolCalls.length > 0) {
    lines.push("## Tool Calls");
    for (const tc of toolCalls) {
      lines.push(summarizeToolLine(tc));
    }
    lines.push("");
  }
  return lines.join("\n");
}

function buildConversationDigest(input: RehydrationPacketInput): {
  readonly sectionBody: string;
  readonly spilled: boolean;
  readonly spillContent: string | null;
  readonly spillFilePath: string | null;
  readonly verbatimUserCount: number;
  readonly verbatimAssistantCount: number;
  readonly summarizedOlderAssistantCount: number;
  readonly toolCallCount: number;
} {
  const sortedMessages = [...input.messages]
    .filter((m) => m.role !== "thought")
    .sort((a, b) => a.ordinal - b.ordinal);
  const sortedTools = [...(input.toolCalls ?? [])].sort((a, b) => a.ordinal - b.ordinal);

  const userMessages = sortedMessages.filter((m) => m.role === "user");
  const assistantMessages = sortedMessages.filter((m) => m.role === "assistant");

  const verbatimLimit = Math.max(0, input.recentAssistantTurns ?? DEFAULT_VERBATIM_ASSISTANT_TURNS);
  const distinctAssistantTurnIds: string[] = [];
  for (const msg of assistantMessages) {
    if (!distinctAssistantTurnIds.includes(msg.turnId)) {
      distinctAssistantTurnIds.push(msg.turnId);
    }
  }
  const verbatimTurnSet = new Set(
    verbatimLimit === 0 ? [] : distinctAssistantTurnIds.slice(-verbatimLimit),
  );
  const olderAssistantTurns = distinctAssistantTurnIds.filter((tid) => !verbatimTurnSet.has(tid));

  const verbatimAssistantMessages = assistantMessages.filter((m) => verbatimTurnSet.has(m.turnId));
  const olderAssistantMessages = assistantMessages.filter((m) => !verbatimTurnSet.has(m.turnId));

  const buildDigestText = (
    maxCharsPerMessage: number | null,
    spillNotice: string | null,
  ): string => {
    const parts: string[] = [];
    if (spillNotice) {
      parts.push(spillNotice);
    }

    // User messages: all verbatim (only trimmed if spill compaction is active)
    parts.push("### User Messages (Verbatim)");
    if (userMessages.length === 0) {
      parts.push("(No prior user messages.)");
    } else {
      for (const msg of userMessages) {
        const content =
          maxCharsPerMessage !== null && msg.text.length > maxCharsPerMessage
            ? `${msg.text.slice(0, maxCharsPerMessage)}… [truncated; see spilled transcript]`
            : msg.text;
        parts.push(`- [turn=${msg.turnId}] ${content}`);
      }
    }

    // Older assistant turns -> checkpoint summaries
    if (olderAssistantTurns.length > 0 || (input.checkpointSummaries?.length ?? 0) > 0) {
      parts.push("");
      parts.push("### Older Assistant Turns (Checkpoint Summaries)");
      const checkpoints = input.checkpointSummaries ?? [];
      if (checkpoints.length > 0) {
        for (const cp of checkpoints) {
          const turnTag = cp.turnId ? `[turn=${cp.turnId}] ` : "";
          const nextTag = cp.nextSteps ? ` | Next: ${cp.nextSteps}` : "";
          parts.push(`- ${turnTag}${cp.summary}${nextTag}`);
        }
      } else {
        for (const turnId of olderAssistantTurns) {
          const turnMsgs = olderAssistantMessages.filter((m) => m.turnId === turnId);
          const combined = turnMsgs
            .map((m) => m.text)
            .join(" ")
            .replace(/\s+/g, " ")
            .trim();
          const excerpt = combined.length > 200 ? `${combined.slice(0, 200)}…` : combined;
          parts.push(`- [turn=${turnId}] (no explicit checkpoint) ${excerpt || "(empty)"}`);
        }
      }
    }

    // Last N assistant turns verbatim
    parts.push("");
    parts.push(`### Recent Assistant Turns (Last ${verbatimLimit} Verbatim)`);
    if (verbatimAssistantMessages.length === 0) {
      parts.push("(No prior assistant responses.)");
    } else {
      for (const msg of verbatimAssistantMessages) {
        const statusTag = msg.status === "interrupted" ? " [interrupted]" : "";
        const content =
          maxCharsPerMessage !== null && msg.text.length > maxCharsPerMessage
            ? `${msg.text.slice(0, maxCharsPerMessage)}… [truncated; see spilled transcript]`
            : msg.text;
        parts.push(`- [turn=${msg.turnId}${statusTag}] ${content}`);
      }
    }

    // Tool call history summary
    parts.push("");
    parts.push("### Tool Call History");
    if (sortedTools.length === 0) {
      parts.push("(No tool calls recorded.)");
    } else {
      const toolsToShow = maxCharsPerMessage !== null ? sortedTools.slice(-25) : sortedTools;
      if (toolsToShow.length < sortedTools.length) {
        parts.push(
          `(${sortedTools.length - toolsToShow.length} earlier tool calls omitted; see spilled transcript)`,
        );
      }
      for (const tc of toolsToShow) {
        parts.push(summarizeToolLine(tc));
      }
    }

    return parts.join("\n");
  };

  const maxDigestChars = input.maxDigestChars ?? DEFAULT_MAX_DIGEST_CHARS;
  const fullDigest = buildDigestText(null, null);

  if (fullDigest.length <= maxDigestChars) {
    return {
      sectionBody: fullDigest,
      spilled: false,
      spillContent: null,
      spillFilePath: null,
      verbatimUserCount: userMessages.length,
      verbatimAssistantCount: verbatimAssistantMessages.length,
      summarizedOlderAssistantCount: olderAssistantTurns.length,
      toolCallCount: sortedTools.length,
    };
  }

  const spillContent = formatFullTranscript(sortedMessages, sortedTools);
  const spillPath = input.spillFilePath ?? null;
  const spillNotice = spillPath
    ? `> Transcript exceeded inline budget (${fullDigest.length} > ${maxDigestChars} chars). Full transcript spilled to: ${spillPath}`
    : `> Transcript exceeded inline budget (${fullDigest.length} > ${maxDigestChars} chars) and was compacted.`;

  // Compute deterministic per-message clip budget so the compacted digest fits cleanly inside maxDigestChars
  const totalDisplayedMsgs = Math.max(1, userMessages.length + verbatimAssistantMessages.length);
  const overheadAllowance = 1_200;
  const perMsgBudget = Math.max(
    120,
    Math.floor(Math.max(400, maxDigestChars - overheadAllowance) / totalDisplayedMsgs),
  );
  let compacted = buildDigestText(perMsgBudget, spillNotice);
  if (compacted.length > maxDigestChars) {
    const hardSlice = Math.max(0, maxDigestChars - 64);
    compacted = `${compacted.slice(0, hardSlice)}\n... [compacted; see spilled transcript]`;
  }

  return {
    sectionBody: compacted,
    spilled: true,
    spillContent,
    spillFilePath: spillPath,
    verbatimUserCount: userMessages.length,
    verbatimAssistantCount: verbatimAssistantMessages.length,
    summarizedOlderAssistantCount: olderAssistantTurns.length,
    toolCallCount: sortedTools.length,
  };
}

/**
 * Deterministic, strictly LLM-free 5-section Handoff Packet builder
 * implementing docs/03-acp-mcp-protocol-spec.md §4.2.
 *
 * Sections:
 * 1. Role Contract & Shared Context (fixed version)
 * 2. Task Definition
 * 3. Conversation Digest (all user messages verbatim, last 3 assistant turns verbatim + older checkpoint summaries, tool call summary, file-spill path when oversized)
 * 4. Filesystem State (`git diff --stat` + `git status --short`)
 * 5. Resume Instructions (last checkpoint `nextSteps` + post-interruption verification)
 */
export function composeRehydrationPacket(input: RehydrationPacketInput): ComposedRehydrationPacket {
  const roleContract = input.readOnly
    ? buildReadOnlyBtwRoleContract(input.contractVersion)
    : buildRoleContract(input.role, input.contractVersion, input.workspace);
  const contextText =
    input.contextSnapshotText && input.contextSnapshotText.trim().length > 0
      ? input.contextSnapshotText.trim()
      : "(No shared context recorded yet.)";

  const section1 = [
    "## 1. Role Contract & Shared Context",
    roleContract,
    "",
    `[Shared Context v${input.contextVersion}]`,
    contextText,
  ].join("\n");

  const taskLines: string[] = [
    "## 2. Task Definition",
    `- Thread: ${input.threadTitle} (${input.threadId})`,
    `- Role: ${input.role}${input.origin ? ` (${input.origin})` : ""}`,
  ];
  if (input.baseBranch) {
    taskLines.push(
      `- Base: ${input.baseBranch}${input.baseCommit ? ` @ ${input.baseCommit.slice(0, 12)}` : ""}`,
    );
  }
  taskLines.push("");
  taskLines.push(
    input.taskDefinition && input.taskDefinition.trim().length > 0
      ? input.taskDefinition.trim()
      : "(No explicit task definition recorded; follow the user messages below.)",
  );
  if (input.acceptanceCriteria && input.acceptanceCriteria.length > 0) {
    taskLines.push("");
    taskLines.push("Acceptance Criteria:");
    for (const criterion of input.acceptanceCriteria) {
      taskLines.push(`- ${criterion}`);
    }
  }
  const section2 = taskLines.join("\n");

  const digest = buildConversationDigest(input);
  const section3 = ["## 3. Conversation Digest", digest.sectionBody].join("\n");

  const fsLines: string[] = ["## 4. Filesystem State"];
  if (input.baseCommit || input.latestCheckpointRef) {
    fsLines.push(
      `- Checkpoint range: ${input.baseCommit ?? "(unknown base)"} ... ${input.latestCheckpointRef ?? "(working tree)"}`,
    );
  }
  fsLines.push("");
  fsLines.push("### git diff --stat");
  fsLines.push(
    input.gitDiffStat && input.gitDiffStat.trim().length > 0
      ? input.gitDiffStat.trim()
      : "(no diff from base)",
  );
  fsLines.push("");
  fsLines.push("### git status --short");
  fsLines.push(
    input.gitStatusShort && input.gitStatusShort.trim().length > 0
      ? input.gitStatusShort.trim()
      : "(working tree clean)",
  );
  const section4 = input.workspace
    ? "## 4. Filesystem State\nPrivate workspace. No Git history or checkpoints."
    : fsLines.join("\n");

  const transitionDesc = input.previousEngine
    ? `${input.previousEngine} -> ${input.targetEngine}`
    : input.targetEngine;
  const resumeLines: string[] = [
    "## 5. Resume Instructions",
    `- Session Generation: ${input.generation} (${transitionDesc}, reason=${input.reason})`,
  ];
  if (input.lastCheckpointSummary && input.lastCheckpointSummary.trim().length > 0) {
    resumeLines.push(`- Last Checkpoint Summary: ${input.lastCheckpointSummary.trim()}`);
  }
  if (input.lastCheckpointNextSteps && input.lastCheckpointNextSteps.trim().length > 0) {
    resumeLines.push(`- Next Steps: ${input.lastCheckpointNextSteps.trim()}`);
  }
  if (input.previousTurnInterrupted) {
    const reasonSuffix =
      input.previousInterruptReason && input.previousInterruptReason.trim().length > 0
        ? ` (reason: ${input.previousInterruptReason.trim()})`
        : "";
    resumeLines.push(
      `- IMPORTANT: ${input.workspace ? "Previous turn was interrupted; check workspace files before continuing." : INTERRUPTED_TURN_PREAMBLE}${reasonSuffix}`,
    );
  }
  if (input.readOnly) {
    resumeLines.push(
      "- Read-Only No-Edit Rule: Do NOT edit, create, or delete any files, and do NOT run mutating commands. Respond directly from read-only inspection.",
    );
  }
  resumeLines.push(
    "- Continue seamlessly from the state above without repeating already-completed work.",
  );
  const section5 = resumeLines.join("\n");

  const packet = [
    `[Rehydration Handoff Packet — Generation ${input.generation}]`,
    "",
    section1,
    "",
    section2,
    "",
    section3,
    "",
    section4,
    "",
    section5,
  ].join("\n");

  return {
    packet,
    spilled: digest.spilled,
    spillContent: digest.spillContent,
    spillFilePath: digest.spillFilePath,
    verbatimUserCount: digest.verbatimUserCount,
    verbatimAssistantCount: digest.verbatimAssistantCount,
    summarizedOlderAssistantCount: digest.summarizedOlderAssistantCount,
    toolCallCount: digest.toolCallCount,
  };
}

export interface BriefCoordinatorMessageEntry {
  readonly id: string;
  readonly turnId: string;
  readonly role: "user" | "assistant" | "thought";
  readonly status?: "streaming" | "complete" | "interrupted";
  readonly text: string;
  readonly ordinal: number;
  readonly seq?: number;
}

export interface BriefMentionedFile {
  readonly mention: string;
  readonly resolvedPath: string;
}

export interface BriefSelectedWorkerSummary {
  readonly threadId: string;
  readonly title: string;
  readonly engine?: EngineId;
  readonly status?: string;
  readonly latestCheckpointSummary: string | null;
  readonly latestCheckpointNextSteps?: string | null;
  readonly latestCheckpointRef?: string | null;
}

export interface BriefActiveWorkerEntry {
  readonly threadId: string;
  readonly title: string;
  readonly engine: EngineId;
  readonly status: string;
  readonly branchName?: string | null;
  readonly modifiedFiles: readonly string[];
}

export interface BriefPacketInput {
  readonly workerThreadId: string;
  readonly workerTitle: string;
  readonly contractVersion: number;
  readonly contextVersion: number;
  readonly contextSnapshotText: string | null;
  /** Verbatim `/btw` user prompt. */
  readonly btwPrompt: string;
  /** Resolved `@file` mentions from the `/btw` prompt. */
  readonly resolvedMentions?: readonly BriefMentionedFile[];
  /** Chronologically ordered Coordinator messages for recent-K-turn excerpt. */
  readonly coordinatorMessages: readonly BriefCoordinatorMessageEntry[];
  /** Number of recent Coordinator turns to include verbatim (default 6). */
  readonly recentCoordinatorTurns?: number;
  /** Character cap for Section 4 Coordinator excerpt (~6,000 tokens / 24,000 chars default). */
  readonly maxCoordinatorContextChars?: number;
  /** Currently selected Worker in the UI, if any. */
  readonly selectedWorker?: BriefSelectedWorkerSummary | null;
  /** Currently active sibling Workers and their modified file sets for conflict awareness. */
  readonly activeWorkers?: readonly BriefActiveWorkerEntry[];
  /** Base branch / commit SHA (or stacked checkpoint ref when `--from <workerId>` was used). */
  readonly baseBranch?: string | null;
  readonly baseCommit: string | null;
  readonly fromWorkerId?: string | null;
  readonly fromCheckpointRef?: string | null;
  /** True for `/ask` or `/btw --read-only` detached quick-answer mode (no worktree / no file edits). */
  readonly workspace?: boolean;
  readonly readOnly?: boolean;
  /** Whether the built-in `"anyprojects"` MCP server is available (`enableControlSocket !== false`). Defaults to `true`. */
  readonly mcpAvailable?: boolean;
}

export interface ComposedBriefPacket {
  readonly packet: string;
  readonly readOnly: boolean;
  readonly contextVersion: number;
  readonly includedCoordinatorTurns: number;
  readonly includedCoordinatorMessages: number;
  readonly contextFromSeq: number | null;
  readonly contextToSeq: number | null;
  readonly truncatedCoordinatorContext: boolean;
}

function buildCoordinatorExcerpt(input: BriefPacketInput): {
  readonly lines: readonly string[];
  readonly includedTurns: number;
  readonly includedMessages: number;
  readonly contextFromSeq: number | null;
  readonly contextToSeq: number | null;
  readonly truncated: boolean;
} {
  const maxTurns = Math.max(0, input.recentCoordinatorTurns ?? DEFAULT_BTW_COORDINATOR_TURNS);
  const maxChars = Math.max(256, input.maxCoordinatorContextChars ?? DEFAULT_BTW_MAX_CONTEXT_CHARS);

  const visibleMessages = [...input.coordinatorMessages]
    .filter((m) => m.role !== "thought")
    .sort((a, b) => a.ordinal - b.ordinal);

  if (visibleMessages.length === 0 || maxTurns === 0) {
    return {
      lines: ["(No prior Coordinator conversation messages.)"],
      includedTurns: 0,
      includedMessages: 0,
      contextFromSeq: null,
      contextToSeq: null,
      truncated: false,
    };
  }

  const distinctTurnIds: string[] = [];
  for (const msg of visibleMessages) {
    if (!distinctTurnIds.includes(msg.turnId)) {
      distinctTurnIds.push(msg.turnId);
    }
  }
  const selectedTurnIds = new Set(distinctTurnIds.slice(-maxTurns));
  const candidateMessages = visibleMessages.filter((m) => selectedTurnIds.has(m.turnId));

  const formatEntry = (msg: BriefCoordinatorMessageEntry): string => {
    const seqVal = msg.seq ?? msg.ordinal;
    const statusTag = msg.status === "interrupted" ? " [interrupted]" : "";
    return `- [${msg.role.toUpperCase()} turn=${msg.turnId} seq=${seqVal}${statusTag}] ${msg.text}`;
  };

  // Walk backwards from the most recent message so the freshest Coordinator context is always preserved
  const selectedEntries: Array<{
    readonly msg: BriefCoordinatorMessageEntry;
    readonly line: string;
  }> = [];
  let usedChars = 0;
  let truncated = false;

  for (let i = candidateMessages.length - 1; i >= 0; i -= 1) {
    const msg = candidateMessages[i];
    if (!msg) {
      continue;
    }
    const line = formatEntry(msg);
    const addition = selectedEntries.length > 0 ? line.length + 1 : line.length;
    if (usedChars + addition <= maxChars) {
      selectedEntries.unshift({ msg, line });
      usedChars += addition;
      continue;
    }

    truncated = true;
    // If nothing has been included yet, include a clipped tail of the latest message so budget is respected
    if (selectedEntries.length === 0) {
      const seqVal = msg.seq ?? msg.ordinal;
      const fullPrefix = `- [${msg.role.toUpperCase()} turn=${msg.turnId} seq=${seqVal}] `;
      const fullMarker = "… [truncated to 6,000-token cap] ";
      let chosenPrefix = fullPrefix;
      let chosenMarker = fullMarker;
      if (chosenPrefix.length + chosenMarker.length >= maxChars) {
        chosenPrefix = `- [${msg.role.toUpperCase()}] `;
        chosenMarker = "… ";
      }
      let clippedLine: string;
      if (chosenPrefix.length + chosenMarker.length >= maxChars) {
        const tailBudget = Math.max(0, maxChars - chosenMarker.length);
        clippedLine =
          tailBudget > 0
            ? `${chosenMarker}${msg.text.slice(Math.max(0, msg.text.length - tailBudget))}`
            : msg.text.slice(Math.max(0, msg.text.length - maxChars));
      } else {
        const available = maxChars - chosenPrefix.length - chosenMarker.length;
        clippedLine = `${chosenPrefix}${chosenMarker}${msg.text.slice(Math.max(0, msg.text.length - available))}`;
      }
      selectedEntries.unshift({ msg, line: clippedLine });
      usedChars += clippedLine.length;
    }
    break;
  }

  const includedTurnSet = new Set(selectedEntries.map((e) => e.msg.turnId));
  let contextFromSeq: number | null = null;
  let contextToSeq: number | null = null;
  for (const entry of selectedEntries) {
    const seqVal = entry.msg.seq ?? entry.msg.ordinal;
    if (contextFromSeq === null || seqVal < contextFromSeq) {
      contextFromSeq = seqVal;
    }
    if (contextToSeq === null || seqVal > contextToSeq) {
      contextToSeq = seqVal;
    }
  }

  const lines: string[] = [];
  if (truncated) {
    lines.push(
      `> Coordinator excerpt capped at ${maxChars} chars (~6,000 tokens); older turns omitted.`,
    );
  }
  for (const entry of selectedEntries) {
    lines.push(entry.line);
  }

  return {
    lines,
    includedTurns: includedTurnSet.size,
    includedMessages: selectedEntries.length,
    contextFromSeq,
    contextToSeq,
    truncated,
  };
}

/**
 * Deterministic, strictly pure 7-section Brief Packet builder for `/btw` direct launch
 * implementing docs/03-acp-mcp-protocol-spec.md §4.3:
 * 1. Worker Role Contract (or read-only quick-answer contract when `readOnly: true`)
 * 2. Shared Context Snapshot (fixed version)
 * 3. Verbatim `/btw` prompt + resolved `@file` mentions
 * 4. Last K turns of Coordinator conversation verbatim (capped at ~6,000 tokens / 24,000 chars) with `contextFromSeq..contextToSeq`
 * 5. Selected Worker's latest `checkpoint` summary (if any)
 * 6. Active Workers list with each worker's currently modified file set (conflict awareness)
 * 7. `baseCommit` SHA + mandatory `finish(...)` rule (or read-only no-edit rule)
 */
export function composeBriefPacket(input: BriefPacketInput): ComposedBriefPacket {
  const readOnly = input.readOnly === true;

  // Section 1: Worker Role Contract (or read-only quick-answer contract)
  const section1 = [
    readOnly ? "## 1. Worker Role Contract (Read-Only Quick Answer)" : "## 1. Worker Role Contract",
    readOnly
      ? buildReadOnlyBtwRoleContract(input.contractVersion)
      : buildRoleContract("worker", input.contractVersion, input.workspace),
  ].join("\n");

  // Section 2: Shared Context Snapshot (fixed version)
  const contextText =
    input.contextSnapshotText && input.contextSnapshotText.trim().length > 0
      ? input.contextSnapshotText.trim()
      : "(No shared context recorded yet.)";
  const section2 = [
    "## 2. Shared Context Snapshot",
    `[Shared Context v${input.contextVersion}]`,
    contextText,
  ].join("\n");

  // Section 3: Verbatim `/btw` prompt + resolved `@file` mentions
  const section3Lines: string[] = [
    "## 3. /btw Instruction & Resolved @file Mentions",
    `- Worker: ${input.workerTitle} (${input.workerThreadId})`,
    `- Mode: ${readOnly ? "read-only (detached, no file modifications)" : input.workspace ? "private non-Git workspace" : "isolated worktree"}`,
    "",
    "### Verbatim User Prompt",
    input.btwPrompt,
  ];
  const mentions = input.resolvedMentions ?? [];
  if (mentions.length > 0) {
    section3Lines.push("", "### Resolved @file Mentions");
    for (const m of mentions) {
      section3Lines.push(`- ${m.mention} -> ${m.resolvedPath}`);
    }
  } else {
    section3Lines.push("", "### Resolved @file Mentions", "(No @file mentions.)");
  }
  const section3 = section3Lines.join("\n");

  // Section 4: Last K turns of Coordinator conversation verbatim (capped at ~6,000 tokens / 24,000 chars)
  const excerpt = buildCoordinatorExcerpt(input);
  const seqRangeLabel =
    excerpt.contextFromSeq !== null && excerpt.contextToSeq !== null
      ? `${excerpt.contextFromSeq}..${excerpt.contextToSeq}`
      : "none";
  const mcpAvailable = input.mcpAvailable !== false;
  const ambiguityRule =
    readOnly || !mcpAvailable
      ? "If any implicit reference from the Coordinator conversation cannot be resolved unambiguously, explicitly ask for clarification in your answer rather than guessing."
      : 'If any implicit reference from the Coordinator conversation cannot be resolved unambiguously, call finish({ status: "needs_input", summary, nextSteps }) to ask the user rather than guessing.';
  const section4 = [
    "## 4. Recent Coordinator Conversation Excerpt",
    `- Included Turns: ${excerpt.includedTurns} (messages: ${excerpt.includedMessages}, contextSeq: ${seqRangeLabel})`,
    `- Disambiguation Rule: ${ambiguityRule}`,
    "",
    ...excerpt.lines,
  ].join("\n");

  // Section 5: Selected Worker's latest checkpoint summary (if any)
  const section5Lines: string[] = ["## 5. Selected Worker Checkpoint Summary"];
  if (input.selectedWorker) {
    const sw = input.selectedWorker;
    const engineTag = sw.engine ? ` [${sw.engine}]` : "";
    const statusTag = sw.status ? ` (${sw.status})` : "";
    section5Lines.push(`- Selected Worker: ${sw.title} (${sw.threadId})${engineTag}${statusTag}`);
    if (sw.latestCheckpointRef) {
      section5Lines.push(`- Checkpoint Ref: ${sw.latestCheckpointRef}`);
    }
    section5Lines.push(
      `- Latest Checkpoint Summary: ${sw.latestCheckpointSummary && sw.latestCheckpointSummary.trim().length > 0 ? sw.latestCheckpointSummary.trim() : "(No checkpoint summary recorded yet.)"}`,
    );
    if (sw.latestCheckpointNextSteps && sw.latestCheckpointNextSteps.trim().length > 0) {
      section5Lines.push(`- Next Steps: ${sw.latestCheckpointNextSteps.trim()}`);
    }
  } else {
    section5Lines.push("(No worker was selected when /btw was invoked.)");
  }
  const section5 = section5Lines.join("\n");

  // Section 6: Active Workers list with each worker's currently modified file set (conflict awareness)
  const section6Lines: string[] = ["## 6. Active Workers & Modified Files (Conflict Awareness)"];
  const activeWorkers = input.activeWorkers ?? [];
  if (activeWorkers.length === 0) {
    section6Lines.push("(No other active workers running.)");
  } else {
    for (const w of activeWorkers) {
      const branchTag = w.branchName ? ` branch=${w.branchName}` : "";
      const filesLabel =
        w.modifiedFiles.length > 0 ? w.modifiedFiles.join(", ") : "(no modified files yet)";
      section6Lines.push(
        `- ${w.title} (${w.threadId}, engine=${w.engine}, status=${w.status}${branchTag}): ${filesLabel}`,
      );
    }
  }
  const section6 = section6Lines.join("\n");

  // Section 7: baseCommit SHA + mandatory finish(...) rule (or read-only no-edit rule)
  const section7Lines: string[] = ["## 7. Base Commit & Completion Contract"];
  section7Lines.push(
    `- Base Commit SHA: ${input.baseCommit ?? "(uncommitted / non-git workspace)"}`,
  );
  if (input.baseBranch) {
    section7Lines.push(`- Base Branch: ${input.baseBranch}`);
  }
  if (input.fromWorkerId) {
    section7Lines.push(
      `- Stacked From Worker: ${input.fromWorkerId}${input.fromCheckpointRef ? ` (${input.fromCheckpointRef})` : ""}`,
    );
  }
  if (readOnly) {
    section7Lines.push(
      "- Read-Only No-Edit Rule: Do NOT edit, create, or delete any files, and do NOT run mutating commands. Provide a direct, self-contained answer based solely on read-only inspection.",
    );
  } else if (mcpAvailable) {
    section7Lines.push(
      '- Mandatory Completion Rule: You MUST call the built-in MCP tool `finish({ status: "done" | "blocked" | "needs_input", summary, nextSteps? })` before ending your final turn. Call `checkpoint({ summary, nextSteps })` at major milestones.',
    );
  } else {
    section7Lines.push(
      "- Completion Rule (MCP unavailable): Built-in MCP tools are not enabled in this server configuration; provide a concise summary of changes and next steps directly in your final response.",
    );
  }
  const section7 = section7Lines.join("\n");

  const header = readOnly
    ? `[Brief Packet — /btw Read-Only Quick Answer (Context v${input.contextVersion})]`
    : `[Brief Packet — /btw Direct Worker Launch (Context v${input.contextVersion})]`;

  const packet = [
    header,
    "",
    section1,
    "",
    section2,
    "",
    section3,
    "",
    section4,
    "",
    section5,
    "",
    section6,
    "",
    section7,
  ].join("\n");

  return {
    packet,
    readOnly,
    contextVersion: input.contextVersion,
    includedCoordinatorTurns: excerpt.includedTurns,
    includedCoordinatorMessages: excerpt.includedMessages,
    contextFromSeq: excerpt.contextFromSeq,
    contextToSeq: excerpt.contextToSeq,
    truncatedCoordinatorContext: excerpt.truncated,
  };
}
