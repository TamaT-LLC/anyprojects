import type { EngineCaps, EngineId, ThreadOrigin, ThreadRole } from "@anyprojects/contracts";

export const DEFAULT_CONTRACT_REINJECT_INTERVAL = 8;
export const DEFAULT_VERBATIM_ASSISTANT_TURNS = 3;
export const DEFAULT_MAX_DIGEST_CHARS = 24_000;

export const INTERRUPTED_TURN_PREAMBLE =
  "Previous turn was interrupted; verify git status before continuing.";

const ROLE_CONTRACT_COORDINATOR_BODY =
  "You are the Project Coordinator. Never edit repository files directly; delegate implementation via spawn_worker / fork_arena and coordinate via Shared Context. Role discipline is enforced primarily via MCP tool descriptions and reinforced via preamble.";

const ROLE_CONTRACT_WORKER_BODY =
  "You are an isolated Worker running in a dedicated Git worktree. Always call finish({ status, summary, nextSteps }) before ending your final turn when the MCP tool is available, and call checkpoint({ summary, nextSteps }) at major milestones.";

/**
 * Builds the concise (<400 tokens) Role Contract text injected across all 4 engines.
 */
export function buildRoleContract(role: ThreadRole, contractVersion: number): string {
  const body = role === "coordinator" ? ROLE_CONTRACT_COORDINATOR_BODY : ROLE_CONTRACT_WORKER_BODY;
  return `[Role Contract v${contractVersion}] ${body}`;
}

export interface PromptComposeInput {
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

  const roleContractText = buildRoleContract(input.role, input.contractVersion);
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
    preambleSections.push(`[Interruption Notice] ${INTERRUPTED_TURN_PREAMBLE}${reasonSuffix}`);
  }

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
  const roleContract = buildRoleContract(input.role, input.contractVersion);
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
  const section4 = fsLines.join("\n");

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
    resumeLines.push(`- IMPORTANT: ${INTERRUPTED_TURN_PREAMBLE}${reasonSuffix}`);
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
