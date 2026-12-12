import { describe, expect, it } from "vitest";
import {
  canTransitionTurn,
  createEmptyOrchestratorState,
  decide,
  OrchestratorError,
} from "../src/orchestrator/index.js";

function makeCtx(commandId: string, now: number) {
  let n = 0;
  return {
    now,
    commandId,
    nextId: () => `${commandId}-id-${++n}`,
  };
}

describe("Pure Orchestrator & Turn State Machine", () => {
  it("enforces the exact Turn state machine transitions", () => {
    expect(canTransitionTurn("requested", "dispatched")).toBe(true);
    expect(canTransitionTurn("requested", "streaming")).toBe(false);
    expect(canTransitionTurn("requested", "completed")).toBe(false);
    expect(canTransitionTurn("dispatched", "streaming")).toBe(true);
    expect(canTransitionTurn("streaming", "completed")).toBe(true);
    expect(canTransitionTurn("streaming", "failed")).toBe(true);
    expect(canTransitionTurn("streaming", "interrupted")).toBe(true);

    // Terminal states cannot transition
    for (const terminal of ["completed", "failed", "interrupted"] as const) {
      for (const target of [
        "requested",
        "dispatched",
        "streaming",
        "completed",
        "failed",
        "interrupted",
      ] as const) {
        expect(canTransitionTurn(terminal, target)).toBe(false);
      }
    }
  });

  it("is strictly pure, emits at-most-once START_TURN, and tracks UTF-16 message lengths", () => {
    const empty = createEmptyOrchestratorState();
    const projRes = decide(
      empty,
      {
        type: "CreateProject",
        projectId: "p1",
        repoId: "r1",
        primaryThreadId: "th1",
        name: "Demo",
        rootPath: "/repo",
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      },
      makeCtx("c1", 100),
    );
    // Input state untouched
    expect(Object.keys(empty.projects)).toHaveLength(0);

    // Deterministic replay produces identical output
    const projResReplay = decide(
      empty,
      {
        type: "CreateProject",
        projectId: "p1",
        repoId: "r1",
        primaryThreadId: "th1",
        name: "Demo",
        rootPath: "/repo",
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      },
      makeCtx("c1", 100),
    );
    expect(projResReplay).toEqual(projRes);

    // SendPrompt -> TurnRequested (requested) + START_TURN (at-most-once)
    const promptRes = decide(
      projRes.nextState,
      {
        type: "SendPrompt",
        projectId: "p1",
        threadId: "th1",
        turnId: "turn1",
        userMessageId: "u1",
        text: "Hello Claude",
      },
      makeCtx("c2", 200),
    );
    expect(promptRes.nextState.turns["turn1"]?.status).toBe("requested");
    expect(promptRes.nextState.threads["th1"]?.status).toBe("running");
    expect(promptRes.outboxEffects).toHaveLength(1);
    expect(promptRes.outboxEffects[0]?.effectType).toBe("START_TURN");
    expect(promptRes.outboxEffects[0]?.idempotencyClass).toBe("at-most-once");

    // Cannot skip dispatched -> streaming directly from requested
    expect(() =>
      decide(
        promptRes.nextState,
        {
          type: "StartTurnStreaming",
          projectId: "p1",
          threadId: "th1",
          turnId: "turn1",
        },
        makeCtx("c-bad", 210),
      ),
    ).toThrow(OrchestratorError);

    // Cannot start a second prompt while turn1 is active
    expect(() =>
      decide(
        promptRes.nextState,
        {
          type: "SendPrompt",
          projectId: "p1",
          threadId: "th1",
          turnId: "turn2",
          userMessageId: "u2",
          text: "Concurrent",
        },
        makeCtx("c-busy", 220),
      ),
    ).toThrow(/already has active turn/i);

    // Dispatch -> StartMessage (auto-transitions dispatched -> streaming) -> CompleteMessage -> CompleteTurn
    const dispatchRes = decide(
      promptRes.nextState,
      {
        type: "DispatchTurn",
        projectId: "p1",
        threadId: "th1",
        turnId: "turn1",
        engineSessionId: null,
        startCheckpointRef: "refs/anyprojects/checkpoints/th1/turn1",
      },
      makeCtx("c3", 300),
    );
    expect(dispatchRes.nextState.turns["turn1"]?.status).toBe("dispatched");

    const startMsgRes = decide(
      dispatchRes.nextState,
      {
        type: "StartMessage",
        projectId: "p1",
        threadId: "th1",
        turnId: "turn1",
        messageId: "a1",
        role: "assistant",
      },
      makeCtx("c4", 400),
    );
    expect(startMsgRes.nextState.turns["turn1"]?.status).toBe("streaming");
    expect(startMsgRes.nextState.messages["a1"]?.status).toBe("streaming");

    const emojiText = "Done 🚀!"; // UTF-16 length = 8 (rocket is 2 code units)
    const completeMsgRes = decide(
      startMsgRes.nextState,
      {
        type: "CompleteMessage",
        projectId: "p1",
        threadId: "th1",
        turnId: "turn1",
        messageId: "a1",
        text: emojiText,
      },
      makeCtx("c5", 500),
    );
    const msgDoneEvent = completeMsgRes.events[0];
    expect(msgDoneEvent?.eventType).toBe("MessageCompleted");
    if (msgDoneEvent?.eventType === "MessageCompleted") {
      expect(msgDoneEvent.payload.length).toBe(8);
    }

    const completeTurnRes = decide(
      completeMsgRes.nextState,
      {
        type: "CompleteTurn",
        projectId: "p1",
        threadId: "th1",
        turnId: "turn1",
        endCheckpointRef: "refs/anyprojects/checkpoints/th1/turn1",
      },
      makeCtx("c6", 600),
    );
    expect(completeTurnRes.nextState.turns["turn1"]?.status).toBe("completed");
    expect(completeTurnRes.nextState.threads["th1"]?.status).toBe("idle");

    // Terminal turn rejects further transitions
    expect(() =>
      decide(
        completeTurnRes.nextState,
        {
          type: "InterruptTurn",
          projectId: "p1",
          threadId: "th1",
          turnId: "turn1",
          reason: "too_late",
        },
        makeCtx("c7", 700),
      ),
    ).toThrow(OrchestratorError);
  });

  it("handles permission request/resolve and cancels pending permissions + interrupts messages on CancelTurn", () => {
    let state = createEmptyOrchestratorState();
    state = decide(
      state,
      {
        type: "CreateProject",
        projectId: "p1",
        repoId: "r1",
        primaryThreadId: "th1",
        name: "PermTest",
        rootPath: "/repo",
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      },
      makeCtx("c1", 100),
    ).nextState;

    state = decide(
      state,
      {
        type: "SendPrompt",
        projectId: "p1",
        threadId: "th1",
        turnId: "turn1",
        userMessageId: "u1",
        text: "Run command",
      },
      makeCtx("c2", 200),
    ).nextState;

    state = decide(
      state,
      {
        type: "DispatchTurn",
        projectId: "p1",
        threadId: "th1",
        turnId: "turn1",
        engineSessionId: null,
      },
      makeCtx("c3", 300),
    ).nextState;

    state = decide(
      state,
      {
        type: "StartMessage",
        projectId: "p1",
        threadId: "th1",
        turnId: "turn1",
        messageId: "a1",
        role: "assistant",
      },
      makeCtx("c4", 350),
    ).nextState;

    state = decide(
      state,
      {
        type: "RequestPermission",
        projectId: "p1",
        threadId: "th1",
        turnId: "turn1",
        permissionId: "perm-1",
        engineGeneration: 1,
        acpRequestId: "rpc-1",
        toolName: "bash",
        toolKind: "exec",
        inputSummary: "rm -rf build",
      },
      makeCtx("c5", 400),
    ).nextState;
    expect(state.threads["th1"]?.status).toBe("awaiting_permission");
    expect(state.permissions["perm-1"]?.status).toBe("pending");

    // CancelTurn interrupts streaming message with partial text & cancels pending permission
    const cancelled = decide(
      state,
      {
        type: "CancelTurn",
        projectId: "p1",
        threadId: "th1",
        turnId: "turn1",
        reason: "user_cancelled",
        inflightMessages: [{ messageId: "a1", text: "Partial before cancel" }],
      },
      makeCtx("c6", 500),
    );
    expect(cancelled.nextState.turns["turn1"]?.status).toBe("interrupted");
    expect(cancelled.nextState.messages["a1"]?.status).toBe("interrupted");
    expect(cancelled.nextState.messages["a1"]?.text).toBe("Partial before cancel");
    expect(cancelled.nextState.permissions["perm-1"]?.status).toBe("cancelled");
    expect(cancelled.nextState.threads["th1"]?.status).toBe("idle");
  });
});
