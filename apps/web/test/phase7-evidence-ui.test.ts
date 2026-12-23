import {
  CHAT_SCOPE,
  type ClientFrame,
  DEFAULT_TEST_FILE_GLOBS,
  DEFAULT_VERIFICATION_SURFACE_GLOBS,
  type Decision,
  EMPTY_TEST_DELTA_SUMMARY,
  type ExecutionPlan,
  type ExecutionPlanNode,
  LOCAL_AUTH_CONTEXT,
  type MessageItem,
  type Project,
  type ProjectRepository,
  type RepositoryVerificationSpec,
  type ReviewVerdict,
  type ServerFrame,
  type Thread,
  type Turn,
  type VerificationRun,
  type WorkspaceProjectionSnapshot,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isArenaAdoptionDisabled } from "../src/arena-review.js";
import {
  nextVerificationCommandId,
  toEditableCommand,
  toVerificationCommandSpec,
} from "../src/components/SettingsPanels.js";
import {
  authorizeDecisionForClient,
  deriveThreadEvidenceState,
  EVIDENCE_STATUS_LABELS,
  isAdoptionAllowedForThread,
} from "../src/evidence.js";
import { projectActivity } from "../src/project-activity.js";
import {
  appendLocalWsTokenToWsUrl,
  consumeLocalWsTokenFromLocation,
  consumeLocalWsTokenFromWindow,
  DEV_LOCAL_TOKEN_GLOBAL_KEY,
} from "../src/remote-auth.js";
import { createWorkspaceStore } from "../src/store.js";
import { createWorkspaceWsClient, type WebSocketLike } from "../src/ws-client.js";

class MockWebSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  readonly sent: ClientFrame[] = [];

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as ClientFrame);
  }

  close(): void {
    this.readyState = 3;
  }

  simulateOpen(): void {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }

  simulateMessage(frame: ServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
}

function makeProject(id = "proj-1"): Project {
  return {
    id,
    name: "Phase 7 Project",
    defaultCoordinatorEngine: "claude",
    defaultWorkerEngine: "codex",
    autoFailoverEnabled: false,
    maxConcurrentWorkers: 4,
    maxAutonomousTurns: 6,
    worktreeSetupScript: null,
    autoRepairEnabled: false,
    maxRepairAttempts: 2,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeRepo(id = "repo-1", projectId = "proj-1"): ProjectRepository {
  return {
    id,
    projectId,
    rootPath: "/repos/app",
    defaultBaseBranch: "main",
    isPrimary: true,
  };
}

function makeThread(id = "t-worker-1", overrides: Partial<Thread> = {}): Thread {
  return {
    id,
    projectId: "proj-1",
    role: "worker",
    repoId: "repo-1",
    origin: "spawned",
    arenaGroupId: null,
    parentThreadId: "t-coord",
    forkFromSeq: null,
    title: "Worker 1",
    preferredEngine: "codex",
    preferredModel: null,
    preferredEffort: null,
    status: "idle",
    remindAt: null,
    finishSummary: null,
    finishNextSteps: null,
    latestCheckpointSummary: null,
    latestCheckpointRef: "refs/anyprojects/checkpoints/t-worker-1/end-1",
    conflictThreadIds: [],
    revision: 1,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeSpec(overrides: Partial<RepositoryVerificationSpec> = {}): RepositoryVerificationSpec {
  return {
    repoId: "repo-1",
    projectId: "proj-1",
    commands: [
      {
        id: "test",
        label: "pnpm test",
        executable: "pnpm",
        args: ["test"],
        stages: ["implement"],
        networkMode: "loopback",
        timeoutMs: 120_000,
      },
    ],
    surfaceGlobs: [...DEFAULT_VERIFICATION_SURFACE_GLOBS],
    testGlobs: [...DEFAULT_TEST_FILE_GLOBS],
    specHash: "spec-hash-1",
    updatedAt: 1000,
    ...overrides,
  };
}

function makeRun(id = "run-1", overrides: Partial<VerificationRun> = {}): VerificationRun {
  return {
    id,
    projectId: "proj-1",
    repoId: "repo-1",
    threadId: "t-worker-1",
    turnId: "turn-1",
    checkpointRef: "refs/anyprojects/checkpoints/t-worker-1/end-1",
    baseRef: "refs/heads/main",
    baseTarget: "local",
    baseSha: "base-sha-1111",
    headTreeHash: "head-tree-2222",
    mergedTreeHash: "merged-tree-3333",
    verifiedCommitSha: "verified-commit-4444",
    specHash: "spec-hash-1",
    requestedScope: "full_adoptable",
    adoptable: true,
    executedCommandIds: ["test"],
    status: "passed",
    failureKind: null,
    exitCode: 0,
    failedCommandId: null,
    errorKind: null,
    logBlobSha256: null,
    logDigest: "log-digest-1",
    testDelta: EMPTY_TEST_DELTA_SUMMARY,
    conflictingFiles: [],
    sandboxMode: "os_sandbox",
    envFingerprint: "darwin-arm64",
    startedAt: 2000,
    endedAt: 2500,
    ...overrides,
  };
}

function makeVerdict(id = "verdict-1", overrides: Partial<ReviewVerdict> = {}): ReviewVerdict {
  return {
    id,
    projectId: "proj-1",
    repoId: "repo-1",
    reviewerThreadId: "t-review-1",
    targetThreadId: "t-worker-1",
    targetTreeHash: "merged-tree-3333",
    verdict: "approve",
    independence: "independent",
    reviewerFamily: "anthropic",
    summary: "Verified cleanly.",
    findings: [],
    createdAt: 2600,
    ...overrides,
  };
}

function makeDecision(id = "dec-1", overrides: Partial<Decision> = {}): Decision {
  return {
    id,
    projectId: "proj-1",
    threadId: "t-worker-1",
    kind: "question",
    status: "pending",
    trustLevel: "trusted",
    sourceRefId: "t-worker-1",
    riskLevel: "low",
    question: "Should we enable strict checks?",
    options: [
      { id: "yes", label: "Yes", riskLevel: "low" },
      { id: "no", label: "No", riskLevel: "medium" },
    ],
    recommendedOptionId: "yes",
    evidence: null,
    blockingScope: {
      blockedThreadIds: ["t-worker-1"],
      blockedNodeIds: [],
      continuingCount: 1,
      impactSummary: "Blocks 1 worker; 1 continues.",
    },
    defaultOnIdle: "hold_blocked_continue_others",
    chosenOptionId: null,
    responseNote: null,
    createdAt: 3000,
    resolvedAt: null,
    ...overrides,
  };
}

describe("Phase 7 Local WS Token & Client Commands", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("consumes ?localToken=apl_... once and scrubs it via history.replaceState while keeping other params", () => {
    const replaceState = vi.fn();
    const token = consumeLocalWsTokenFromLocation(
      { href: "http://127.0.0.1:5173/?ws=ws://127.0.0.1:43120/ws&localToken=apl_secret123#inbox" },
      { state: { page: 1 }, replaceState },
    );
    expect(token).toBe("apl_secret123");
    expect(replaceState).toHaveBeenCalledTimes(1);
    expect(replaceState).toHaveBeenCalledWith(
      { page: 1 },
      "",
      "/?ws=ws%3A%2F%2F127.0.0.1%3A43120%2Fws#inbox",
    );
  });

  it("reads optional dev global window.__ANYPROJECTS_DEV_LOCAL_TOKEN__ when URL has no localToken", () => {
    vi.stubGlobal("window", {
      location: { href: "http://127.0.0.1:5173/" },
      history: { state: null, replaceState: vi.fn() },
      [DEV_LOCAL_TOKEN_GLOBAL_KEY]: "apl_devToken999",
    });
    expect(consumeLocalWsTokenFromWindow()).toBe("apl_devToken999");
  });

  it("appends ?localToken= ONLY to direct loopback WS URLs when no apd_ pairing token is active", () => {
    expect(appendLocalWsTokenToWsUrl("ws://127.0.0.1:43120/ws", "apl_abc")).toBe(
      "ws://127.0.0.1:43120/ws?localToken=apl_abc",
    );
    expect(appendLocalWsTokenToWsUrl("ws://localhost:43120/ws", "apl_abc")).toBe(
      "ws://localhost:43120/ws?localToken=apl_abc",
    );
    expect(appendLocalWsTokenToWsUrl("ws://[::1]:43120/ws", "apl_abc")).toBe(
      "ws://[::1]:43120/ws?localToken=apl_abc",
    );

    // Never leak localToken to non-direct-loopback or remote URLs or when pairing token is active
    expect(appendLocalWsTokenToWsUrl("wss://myhost.ts.net/ws", "apl_abc")).toBe(
      "wss://myhost.ts.net/ws",
    );
    expect(appendLocalWsTokenToWsUrl("ws://sub.localhost:43120/ws", "apl_abc")).toBe(
      "ws://sub.localhost:43120/ws",
    );
    expect(appendLocalWsTokenToWsUrl("ws://192.168.1.5:43120/ws", "apl_abc")).toBe(
      "ws://192.168.1.5:43120/ws",
    );
    expect(
      appendLocalWsTokenToWsUrl("ws://127.0.0.1:43120/ws", "apl_abc", { hasPairingToken: true }),
    ).toBe("ws://127.0.0.1:43120/ws");
  });

  it("sends localToken on direct loopback sockets, suppresses it when pairingToken is active, and dispatches Phase 7 commands", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const createdUrls: string[] = [];
    const sockets: MockWebSocket[] = [];
    const client = createWorkspaceWsClient({
      store,
      url: "ws://127.0.0.1:43120/ws",
      localToken: "apl_localWsToken1",
      pairingToken: null,
      createSocket: (url) => {
        createdUrls.push(url);
        const socket = new MockWebSocket(url);
        sockets.push(socket);
        return socket;
      },
    });
    try {
      expect(createdUrls[0]).toBe("ws://127.0.0.1:43120/ws?localToken=apl_localWsToken1");
      const firstSocket = sockets[0];
      if (!firstSocket) {
        throw new Error("expected socket");
      }
      firstSocket.simulateOpen();

      client.updateRepositoryVerificationSpec({
        projectId: "proj-1",
        repoId: "repo-1",
        commands: [
          {
            id: "typecheck",
            label: "Typecheck",
            executable: "pnpm",
            args: ["typecheck"],
            networkMode: "loopback",
            stages: ["contract", "implement"],
            timeoutMs: 60_000,
          },
        ],
      });
      client.runVerification({
        projectId: "proj-1",
        repoId: "repo-1",
        threadId: "t-worker-1",
        baseTarget: "remote",
      });
      client.resolveDecision({
        projectId: "proj-1",
        decisionId: "dec-1",
        optionId: "yes",
        responseNote: "Proceed",
        recordToDecisionsDoc: true,
      });
      client.updateProjectSettings({
        projectId: "proj-1",
        autoRepairEnabled: true,
        maxRepairAttempts: 3,
      });

      const sentCommands = firstSocket.sent.filter(
        (frame): frame is Extract<ClientFrame, { t: "command" }> => frame.t === "command",
      );
      expect(sentCommands.map((c) => c.payload.type)).toEqual([
        "UpdateRepositoryVerificationSpec",
        "RunVerification",
        "ResolveDecision",
        "UpdateProjectSettings",
      ]);
      expect(sentCommands[1]?.payload).toMatchObject({
        type: "RunVerification",
        threadId: "t-worker-1",
        baseTarget: "remote",
      });
      expect(sentCommands[2]?.payload).toMatchObject({
        type: "ResolveDecision",
        decisionId: "dec-1",
        optionId: "yes",
        responseNote: "Proceed",
        recordToDecisionsDoc: true,
      });
      expect(sentCommands[3]?.payload).toMatchObject({
        type: "UpdateProjectSettings",
        autoRepairEnabled: true,
        maxRepairAttempts: 3,
      });

      // Activating apd_ pairing token suppresses localToken on subsequent socket connections
      client.authenticateWithPairingToken("apd_deviceToken123");
      expect(createdUrls[1]).toBe("ws://127.0.0.1:43120/ws?token=apd_deviceToken123");
    } finally {
      client.dispose();
      vi.unstubAllGlobals();
    }
  });
});

describe("Phase 7 SolidJS Store & Evidence/Decision Helpers", () => {
  it("hydrates Phase 7 snapshot state and applies incremental ProjectionOps without touching message text", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const spec = makeSpec();
    const run = makeRun("run-1");
    const verdict = makeVerdict("verdict-1");
    const decision = makeDecision("dec-1");
    const plan: ExecutionPlan = {
      id: "plan-1",
      projectId: "proj-1",
      coordinatorThreadId: "t-coord",
      title: "Contract-Separated Plan",
      goal: "Implement auth safely",
      template: "contract_separated",
      status: "running",
      permissionEnvelope: {
        allowedRepoIds: ["repo-1"],
        allowWorktreeMutations: true,
        allowedVerificationSpecHashes: { "repo-1": "spec-hash-1" },
        extraAllowedCommands: [],
      },
      revision: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };
    const node: ExecutionPlanNode = {
      planId: "plan-1",
      nodeId: "node-1",
      stage: "implement",
      title: "Implement auth",
      prompt: "Build auth",
      repoId: "repo-1",
      dependsOn: [],
      scopeHints: ["src/auth.ts"],
      lockUpstreamTests: false,
      lockedTestPaths: [],
      requestedSlot: "implement",
      assignedThreadId: "t-worker-1",
      status: "running",
      verifiedRunId: null,
    };
    const msg: MessageItem = {
      kind: "message",
      id: "m-1",
      threadId: "t-worker-1",
      turnId: "turn-1",
      role: "assistant",
      status: "streaming",
      text: "Streaming output",
    };

    const snap: WorkspaceProjectionSnapshot = {
      projectId: "proj-1",
      projects: { "proj-1": makeProject() },
      repositories: { "repo-1": makeRepo() },
      threads: { "t-worker-1": makeThread() },
      turns: {},
      permissions: {},
      timeline: { "t-worker-1": ["m-1"] },
      items: { "m-1": msg },
      verificationSpecs: { [spec.repoId]: spec },
      verificationRuns: { [run.id]: run },
      reviewVerdicts: { [verdict.id]: verdict },
      decisions: { [decision.id]: decision },
      executionPlans: { [plan.id]: plan },
      executionPlanNodes: { [plan.id]: [node] },
    };

    store.onSnapshot({ t: "snapshot", epoch: "ep-1", seq: 1, state: snap });
    expect(store.state.verificationSpecs["repo-1"]?.specHash).toBe("spec-hash-1");
    expect(store.state.verificationRuns["run-1"]?.adoptable).toBe(true);
    expect(store.state.reviewVerdicts["verdict-1"]?.independence).toBe("independent");
    expect(store.state.decisions["dec-1"]?.status).toBe("pending");
    expect(store.state.executionPlans["plan-1"]?.goal).toBe("Implement auth safely");
    expect(store.state.executionPlanNodes["plan-1"]?.[0]?.status).toBe("running");

    const updatedSpec = makeSpec({ specHash: "spec-hash-2", updatedAt: 4000 });
    const updatedRun = makeRun("run-2", { specHash: "spec-hash-2", startedAt: 4100 });
    const updatedVerdict = makeVerdict("verdict-2", { verdict: "request_changes" });
    const resolvedDecision = makeDecision("dec-1", {
      status: "resolved",
      chosenOptionId: "yes",
      resolvedAt: 4200,
    });
    const updatedNode: ExecutionPlanNode = { ...node, status: "verified", verifiedRunId: "run-2" };

    store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [
        { op: "verificationSpec.upserted", spec: updatedSpec },
        { op: "verificationRun.upserted", run: updatedRun },
        { op: "reviewVerdict.recorded", verdict: updatedVerdict },
        { op: "decision.upserted", decision: resolvedDecision },
        { op: "plan.upserted", plan: { ...plan, status: "completed" }, nodes: [updatedNode] },
        { op: "message.completed", id: "m-1", len: msg.text.length },
      ],
    });

    expect(store.state.verificationSpecs["repo-1"]?.specHash).toBe("spec-hash-2");
    expect(store.state.verificationRuns["run-2"]?.id).toBe("run-2");
    expect(store.state.reviewVerdicts["verdict-2"]?.verdict).toBe("request_changes");
    expect(store.state.decisions["dec-1"]?.status).toBe("resolved");
    expect(store.state.executionPlans["plan-1"]?.status).toBe("completed");
    expect(store.state.executionPlanNodes["plan-1"]?.[0]?.status).toBe("verified");
    expect((store.state.items["m-1"] as MessageItem).status).toBe("complete");
    expect((store.state.items["m-1"] as MessageItem).text).toBe("Streaming output");
    store.dispose();
  });

  it("derives all Evidence statuses, flaky ratio, and strict Adopt/PR gate", () => {
    const repo = makeRepo();
    const spec = makeSpec();
    const thread = makeThread();

    // 1. verified_full
    const fullState = deriveThreadEvidenceState({
      thread,
      repository: repo,
      verificationSpec: spec,
      runs: [makeRun("r1")],
      verdicts: [makeVerdict("v1")],
    });
    expect(fullState.status).toBe("verified_full");
    expect(fullState.badgeLabel).toBe(EVIDENCE_STATUS_LABELS.verified_full);
    expect(isAdoptionAllowedForThread(fullState)).toBe(true);

    // 2. contract_partial -> NOT adoptable
    const partialState = deriveThreadEvidenceState({
      thread,
      repository: repo,
      verificationSpec: spec,
      runs: [makeRun("r-partial", { requestedScope: "contract_partial", adoptable: false })],
      verdicts: [],
    });
    expect(partialState.status).toBe("contract_partial");
    expect(isAdoptionAllowedForThread(partialState)).toBe(false);

    // 3. stale (specHash / checkpoint / active turn / baseSha) -> NOT adoptable
    const staleSpecState = deriveThreadEvidenceState({
      thread,
      repository: repo,
      verificationSpec: makeSpec({ specHash: "spec-hash-new" }),
      runs: [makeRun("r1")],
      verdicts: [],
    });
    expect(staleSpecState.status).toBe("stale");
    expect(isAdoptionAllowedForThread(staleSpecState)).toBe(false);

    const staleCheckpointState = deriveThreadEvidenceState({
      thread: makeThread("t-worker-1", {
        latestCheckpointRef: "refs/anyprojects/checkpoints/t-worker-1/end-2",
      }),
      repository: repo,
      verificationSpec: spec,
      runs: [makeRun("r1")],
      verdicts: [],
    });
    expect(staleCheckpointState.status).toBe("stale");
    expect(isAdoptionAllowedForThread(staleCheckpointState)).toBe(false);

    const activeTurn: Turn = {
      id: "turn-active",
      threadId: "t-worker-1",
      engineSessionId: null,
      triggerKind: "user",
      trustLevel: "trusted",
      status: "streaming",
      preambleBlobSha256: null,
      startCheckpointRef: null,
      endCheckpointRef: null,
      errorKind: null,
      errorDetail: null,
      startedAt: 5000,
      endedAt: null,
    };
    const staleTurnState = deriveThreadEvidenceState({
      thread,
      repository: repo,
      verificationSpec: spec,
      runs: [makeRun("r1")],
      verdicts: [],
      latestTurn: activeTurn,
    });
    expect(staleTurnState.status).toBe("stale");
    expect(isAdoptionAllowedForThread(staleTurnState)).toBe(false);

    // 4. failed / unmergeable / awaiting_approval / running / upstreamLockedTestsTouched -> NOT adoptable
    for (const status of ["failed", "unmergeable", "awaiting_approval", "running"] as const) {
      const state = deriveThreadEvidenceState({
        thread,
        repository: repo,
        verificationSpec: spec,
        runs: [makeRun("r-status", { status, adoptable: false })],
        verdicts: [],
      });
      expect(state.status).toBe(status);
      expect(isAdoptionAllowedForThread(state)).toBe(false);
    }

    const lockedTouched = deriveThreadEvidenceState({
      thread,
      repository: repo,
      verificationSpec: spec,
      runs: [
        makeRun("r-locked", {
          status: "passed",
          adoptable: false,
          testDelta: { ...EMPTY_TEST_DELTA_SUMMARY, upstreamLockedTestsTouched: true },
        }),
      ],
      verdicts: [],
    });
    expect(isAdoptionAllowedForThread(lockedTouched)).toBe(false);

    // 5. Non-Git workspace -> unverifiable and NEVER adoptable
    const nonGit = deriveThreadEvidenceState({
      thread: makeThread("t-chat", { role: "chat", repoId: null }),
      repository: undefined,
      verificationSpec: undefined,
      runs: [],
      verdicts: [],
    });
    expect(nonGit.status).toBe("unverifiable");
    expect(isAdoptionAllowedForThread(nonGit)).toBe(false);

    // 6. Unconfigured Git repo -> unconfigured (legacy adoption allowed)
    const unconfigured = deriveThreadEvidenceState({
      thread,
      repository: repo,
      verificationSpec: makeSpec({ commands: [] }),
      runs: [],
      verdicts: [],
    });
    expect(unconfigured.status).toBe("unconfigured");
    expect(isAdoptionAllowedForThread(unconfigured)).toBe(true);

    // 7. Flaky run count ratio
    const flakyState = deriveThreadEvidenceState({
      thread,
      repository: repo,
      verificationSpec: spec,
      runs: [
        makeRun("r-fail", { status: "failed", adoptable: false, startedAt: 1000, endedAt: 1200 }),
        makeRun("r-pass", { status: "passed", adoptable: true, startedAt: 2000, endedAt: 2200 }),
      ],
      verdicts: [],
    });
    expect(flakyState.flakySummary).toEqual({
      passedCount: 1,
      totalCount: 2,
      isFlaky: true,
      label: "Pass (1/2 runs — flaky warning)",
    });

    // 8. Arena adoption helper respects adoptAllowedByEvidence
    expect(
      isArenaAdoptionDisabled({
        isConnected: true,
        isFinalized: false,
        isDiffStale: false,
        adoptAllowedByEvidence: false,
        entry: {
          hasActiveTurn: false,
          hasAdoptableWorktree: true,
          diff: {
            threadId: "t-worker-1",
            baseCommit: "abc",
            headRef: "HEAD",
            truncated: false,
            files: [],
          },
          latestTurn: { ...activeTurn, status: "completed" },
          thread,
        },
      }),
    ).toBe(true);
  });

  it("enforces supervisor decision authorization boundaries and @chats activity counting", () => {
    const supervisorAuth = {
      mode: "remote" as const,
      scope: "supervisor" as const,
      deviceId: "dev-1",
      deviceName: "Phone",
    };

    const unsandboxedRun = makeRun("run-unsandboxed", {
      status: "awaiting_approval",
      adoptable: false,
      sandboxMode: "human_approved_unsandboxed",
    });
    const unsandboxedDecision = makeDecision("dec-unsandboxed", {
      kind: "permission",
      sourceRefId: unsandboxedRun.id,
      riskLevel: "critical",
    });

    expect(
      authorizeDecisionForClient({
        authContext: supervisorAuth,
        decision: unsandboxedDecision,
        verificationRuns: { [unsandboxedRun.id]: unsandboxedRun },
      }).allowed,
    ).toBe(false);

    expect(
      authorizeDecisionForClient({
        authContext: LOCAL_AUTH_CONTEXT,
        decision: unsandboxedDecision,
        verificationRuns: { [unsandboxedRun.id]: unsandboxedRun },
      }).allowed,
    ).toBe(true);

    const questionDecision = makeDecision("dec-q", { kind: "question" });
    expect(
      authorizeDecisionForClient({
        authContext: supervisorAuth,
        decision: questionDecision,
        verificationRuns: {},
        hasCustomNote: false,
      }).allowed,
    ).toBe(true);
    expect(
      authorizeDecisionForClient({
        authContext: supervisorAuth,
        decision: questionDecision,
        verificationRuns: {},
        hasCustomNote: true,
      }).allowed,
    ).toBe(false);

    // @chats decision with projectId: null is included in CHAT_SCOPE projectActivity
    const chatThread = makeThread("chat-1", {
      projectId: CHAT_SCOPE,
      role: "chat",
      repoId: null,
    });
    const chatDecision = makeDecision("dec-chat", {
      projectId: null,
      threadId: "chat-1",
      kind: "permission",
      sourceRefId: "perm-chat-1",
    });
    const activity = projectActivity({
      projectId: CHAT_SCOPE,
      threads: [chatThread],
      tasks: [],
      arenas: [],
      proposals: [],
      permissions: [],
      failovers: [],
      decisions: [chatDecision],
    });
    expect(activity.decisions).toHaveLength(1);
    expect(activity.attention).toBe(1);
  });

  it("cross-review regressions: manual checkpoint freshness, Arena badge dedup, SettingsPanels round-trip, and desktop IPC localToken recovery", async () => {
    const repo = makeRepo();
    const spec = makeSpec();
    const manualRef = "refs/anyprojects/checkpoints/t-worker-1/manual-run-9";
    const completedTurn: Turn = {
      id: "turn-1",
      threadId: "t-worker-1",
      engineSessionId: null,
      triggerKind: "user",
      trustLevel: "trusted",
      status: "completed",
      preambleBlobSha256: null,
      startCheckpointRef: null,
      endCheckpointRef: "refs/anyprojects/checkpoints/t-worker-1/end-1",
      errorKind: null,
      errorDetail: null,
      startedAt: 1000,
      endedAt: 1500,
    };
    const manualState = deriveThreadEvidenceState({
      thread: makeThread("t-worker-1", { latestCheckpointRef: manualRef }),
      repository: repo,
      verificationSpec: spec,
      runs: [makeRun("run-manual-9", { checkpointRef: manualRef })],
      verdicts: [],
      latestTurn: completedTurn,
    });
    expect(manualState.status).toBe("verified_full");
    expect(manualState.isStale).toBe(false);

    // Ready Arena + pending adopt Decision for that Arena counts once in attention badge
    const arenaActivity = projectActivity({
      projectId: "proj-1",
      threads: [makeThread("t-worker-1", { arenaGroupId: "arena-1", origin: "arena" })],
      tasks: [],
      arenas: [
        {
          id: "arena-1",
          projectId: "proj-1",
          repoId: "repo-1",
          title: "Compare implementations",
          prompt: "Compare",
          baseCommit: "base-sha-1111",
          contextVersion: 1,
          sourceThreadId: "t-coord",
          sourceSeq: 1,
          engines: ["codex"],
          workerThreadIds: ["t-worker-1"],
          status: "ready",
          winnerThreadId: null,
          createdAt: 1000,
          updatedAt: 2000,
        },
      ],
      proposals: [],
      permissions: [],
      failovers: [],
      decisions: [
        makeDecision("dec-arena-adopt", {
          kind: "adopt",
          sourceRefId: "arena-1",
          threadId: null,
        }),
      ],
    });
    expect(arenaActivity.ready).toHaveLength(1);
    expect(arenaActivity.decisions).toHaveLength(1);
    expect(arenaActivity.attention).toBe(1);

    // SettingsPanels editable command helpers preserve spaces in args, envAllowlist, and unique IDs
    const editable = toEditableCommand({
      id: "grep-test",
      label: "Grep Test",
      executable: "node",
      args: ["-e", "const x = 1;\nconsole.log('handles spaces properly');", ""],
      networkMode: "loopback",
      stages: ["implement"],
      timeoutMs: 30_000,
      envAllowlist: ["NODE_OPTIONS", "TZ"],
    });
    expect(editable.args).toEqual([
      "-e",
      "const x = 1;\nconsole.log('handles spaces properly');",
      "",
    ]);
    const usedIds = new Set<string>();
    const saved = toVerificationCommandSpec(editable, 0, usedIds);
    expect(saved?.args).toEqual([
      "-e",
      "const x = 1;\nconsole.log('handles spaces properly');",
      "",
    ]);
    expect(saved?.envAllowlist).toEqual(["NODE_OPTIONS", "TZ"]);
    const emptyArgSaved = toVerificationCommandSpec(
      toEditableCommand({ id: "empty", label: "Empty", executable: "echo", args: [""] }),
      0,
    );
    expect(emptyArgSaved?.args).toEqual([""]);
    const dupSaved = toVerificationCommandSpec(editable, 1, usedIds);
    expect(dupSaved?.id).toBe("grep-test-2");
    expect(nextVerificationCommandId([{ id: "cmd-2" }])).toBe("cmd-3");

    // Electron preload getLocalWsToken bootstraps localToken and recovers once on 4401 rotation
    let currentDesktopToken = "apl_bootToken111";
    const getLocalWsToken = vi.fn(async () => currentDesktopToken);
    vi.stubGlobal("window", {
      location: { href: "http://127.0.0.1:5173/" },
      history: { state: null, replaceState: vi.fn() },
      anyprojectsDesktop: { getLocalWsToken },
    });
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const sockets: MockWebSocket[] = [];
    const unscoped = createWorkspaceWsClient({
      store,
      url: "ws://127.0.0.1:55001/ws",
      pairingToken: null,
      createSocket: (url) => new MockWebSocket(url),
    });
    await new Promise((r) => setTimeout(r, 0));
    unscoped.dispose();
    expect(getLocalWsToken).not.toHaveBeenCalled();
    const client = createWorkspaceWsClient({
      store,
      desktopTokenHostId: "local",
      url: "ws://127.0.0.1:43120/ws",
      pairingToken: null,
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    try {
      await new Promise((r) => setTimeout(r, 0));
      expect(sockets).toHaveLength(1);
      expect(sockets[0]?.url).toBe("ws://127.0.0.1:43120/ws?localToken=apl_bootToken111");
      sockets[0]?.simulateOpen();

      // Rotate token and simulate 4401 close -> client refreshes once and reconnects
      currentDesktopToken = "apl_rotatedToken222";
      sockets[0]?.onclose?.({ code: 4401 } as CloseEvent);
      await new Promise((r) => setTimeout(r, 0));
      expect(getLocalWsToken.mock.calls).toEqual([["local"], ["local"]]);
      expect(sockets).toHaveLength(2);
      expect(sockets[1]?.url).toBe("ws://127.0.0.1:43120/ws?localToken=apl_rotatedToken222");

      // Another 4401 with unchanged token stops in remoteAuthRequired without looping
      sockets[1]?.onclose?.({ code: 4401 } as CloseEvent);
      await new Promise((r) => setTimeout(r, 0));
      expect(sockets).toHaveLength(2);
      expect(client.authState()).toBe("remoteAuthRequired");
    } finally {
      client.dispose();
      vi.unstubAllGlobals();
    }
  });
});
