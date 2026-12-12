import type { EngineCaps, ThreadRole } from "@anyprojects/contracts";

export * from "./db/index.js";
export * from "./orchestrator/index.js";
export * from "./git/index.js";
export * from "./runtime/command-queue.js";
export * from "./runtime/session-manager.js";
export * from "./ws/gateway.js";
export * from "./server.js";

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
}

export interface ComposedTurnPrompt {
  readonly preamble: string | null;
  readonly body: string;
}

const ROLE_REINJECT_INTERVAL_Note =
  "Role discipline is enforced primarily via MCP tool descriptions and reinforced via preamble.";

export function composeTurnPrompt(input: PromptComposeInput): ComposedTurnPrompt {
  const preambleSections: string[] = [];

  const needsContract =
    input.injected === null || input.injected.contract < input.contractVersion;
  if (needsContract) {
    preambleSections.push(
      input.role === "coordinator"
        ? `[Role Contract v${input.contractVersion}] You are the Project Coordinator. Never edit repository files directly; delegate implementation via spawn_worker / fork_arena. (${ROLE_REINJECT_INTERVAL_Note})`
        : `[Role Contract v${input.contractVersion}] You are an isolated Worker running in a dedicated Git worktree. Always call finish({ status, summary, nextSteps }) before ending your final turn.`,
    );
  }

  const needsContext =
    input.contextSnapshotText !== null &&
    (input.injected === null || input.injected.context < input.contextVersion);
  if (needsContext && input.contextSnapshotText) {
    preambleSections.push(
      `[Shared Context v${input.contextVersion}]\n${input.contextSnapshotText}`,
    );
  }

  if (input.inboxSummaryLines.length > 0) {
    preambleSections.push(
      `[Pending Inbox Notifications]\n${input.inboxSummaryLines.join("\n")}`,
    );
  }

  const preamble = preambleSections.length > 0 ? preambleSections.join("\n\n") : null;
  const userPart = input.userText ?? "Process the pending inbox notifications above.";
  const body = preamble ? `${preamble}\n\n---\n\n${userPart}` : userPart;

  return { preamble, body };
}
