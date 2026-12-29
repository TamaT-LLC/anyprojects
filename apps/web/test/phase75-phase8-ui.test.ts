import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALL_ROUTING_SLOTS,
  DEFAULT_DECISION_ON_IDLE,
  DEFAULT_TEST_FILE_GLOBS,
  DEFAULT_VERIFICATION_SURFACE_GLOBS,
  type Decision,
  EMPTY_TEST_DELTA_SUMMARY,
  type ExecutionPlan,
  type ExecutionPlanNode,
  type IntegrationTrain,
  LOCAL_AUTH_CONTEXT,
  type MessageItem,
  type ModelCatalog,
  type Permission,
  type Project,
  type ProjectRepository,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
  type RecentRoutingOutcomesSummary,
  type RepositoryVerificationSpec,
  type ServerFrame,
  type SlotRouteOverride,
  type Thread,
  type VerificationRun,
  type WorkspaceProjectionSnapshot,
  type WorkspaceVerificationRun,
} from "@anyprojects/contracts";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { permissionWait } from "../src/components/inspector-helpers.js";
import {
  authorizeDecisionForClient,
  deriveThreadEvidenceState,
  EVIDENCE_STATUS_LABELS,
  isAdoptionAllowedForThread,
  shortEvidenceHash,
} from "../src/evidence.js";
import { projectActivity } from "../src/project-activity.js";
import { createWorkspaceStore } from "../src/store.js";
import { createWorkspaceWsClient, type WebSocketLike } from "../src/ws-client.js";

interface TestNode {
  readonly kind: "element" | "text";
  readonly tag?: string;
  readonly props: Record<string, unknown>;
  text: string;
  readonly children: TestNode[];
  parent: TestNode | null;
}

function collectNodes(
  node: TestNode,
  predicate: (candidate: TestNode) => boolean,
  out: TestNode[] = [],
): TestNode[] {
  if (predicate(node)) out.push(node);
  for (const child of node.children) {
    collectNodes(child, predicate, out);
  }
  return out;
}

function findOne(node: TestNode, predicate: (candidate: TestNode) => boolean): TestNode {
  const matches = collectNodes(node, predicate);
  if (matches.length === 0) {
    throw new Error(`Expected matching node inside tree:\n${getText(node)}`);
  }
  return matches[0] as TestNode;
}

function getText(node: TestNode): string {
  if (node.kind === "text") return node.text;
  return node.children.map(getText).join("");
}

function hasProp(node: TestNode, propName: string, expected?: unknown): boolean {
  if (node.kind !== "element") return false;
  if (!(propName in node.props)) return false;
  return expected === undefined ? true : node.props[propName] === expected;
}

class MockWebSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  readonly sent: unknown[] = [];

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data));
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

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "proj-1",
    name: "Phase 8 Project",
    defaultCoordinatorEngine: "claude",
    defaultWorkerEngine: "codex",
    autoFailoverEnabled: false,
    maxConcurrentWorkers: 4,
    maxAutonomousTurns: 0,
    worktreeSetupScript: null,
    routingPreset: "balanced",
    requireIndependentReview: true,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

const opusPin: SlotRouteOverride = {
  engine: "claude",
  model: "claude-opus-5-6",
  effort: "high",
  source: "user",
  onUnavailable: "fallback",
  updatedAt: 1000,
};

function makeRepo(id = "repo-1", overrides: Partial<ProjectRepository> = {}): ProjectRepository {
  return {
    id,
    projectId: "proj-1",
    rootPath: `/repos/${id}`,
    defaultBaseBranch: "main",
    isPrimary: id === "repo-1",
    ...overrides,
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

function makeSpec(repoId = "repo-1"): RepositoryVerificationSpec {
  return {
    repoId,
    projectId: "proj-1",
    commands: [
      {
        id: "test",
        label: "pnpm test",
        executable: "pnpm",
        args: ["test"],
        stages: ["contract", "implement"],
        networkMode: "loopback",
        timeoutMs: 120_000,
      },
    ],
    surfaceGlobs: [...DEFAULT_VERIFICATION_SURFACE_GLOBS],
    testGlobs: [...DEFAULT_TEST_FILE_GLOBS],
    specHash: "spec-hash-1",
    updatedAt: 1000,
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
    baseSha: "1111aaaa2222bbbb",
    headTreeHash: "3333cccc4444dddd",
    mergedTreeHash: "5555eeee6666ffff",
    verifiedCommitSha: "7777aaaa8888bbbb",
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
    logDigest: "log-1",
    testDelta: EMPTY_TEST_DELTA_SUMMARY,
    conflictingFiles: [],
    sandboxMode: "os_sandbox",
    envFingerprint: "darwin-arm64",
    startedAt: 2000,
    endedAt: 2500,
    ...overrides,
  };
}

function makeWorkspaceRun(
  id = "ws-run-1",
  overrides: Partial<WorkspaceVerificationRun> = {},
): WorkspaceVerificationRun {
  return {
    id,
    projectId: "proj-1",
    threadId: "t-nongit-1",
    turnId: "turn-1",
    manifestSha256: "abcdef0123456789".repeat(4),
    fileCount: 4,
    totalBytes: 2048,
    commands: [
      {
        id: "pytest",
        label: "pytest",
        executable: "pytest",
        args: [],
        stages: ["implement"],
        networkMode: "none",
        timeoutMs: 60_000,
      },
    ],
    executedCommandIds: ["pytest"],
    status: "passed",
    exitCode: 0,
    failedCommandId: null,
    logBlobSha256: null,
    logDigest: "ws-log-1",
    sandboxMode: "os_sandbox",
    startedAt: 3000,
    endedAt: 3500,
    ...overrides,
  };
}

function makeIntegrationTrain(
  id = "train-1",
  overrides: Partial<IntegrationTrain> = {},
): IntegrationTrain {
  return {
    id,
    projectId: "proj-1",
    repoId: "repo-1",
    planId: "plan-1",
    targetNodeId: "audit-1",
    members: [
      {
        threadId: "t-worker-1",
        checkpointRef: "refs/anyprojects/checkpoints/t-worker-1/end-1",
        nodeId: "impl-1",
      },
      {
        threadId: "t-worker-2",
        checkpointRef: "refs/anyprojects/checkpoints/t-worker-2/end-1",
        nodeId: "impl-2",
      },
    ],
    baseRef: "refs/heads/main",
    baseSha: "1111aaaa",
    combinedTreeHash: "9999ffff",
    verifiedCommitSha: "8888eeee",
    verificationRunId: "run-train-1",
    specHash: "spec-hash-1",
    adoptable: true,
    conflictingThreadId: null,
    conflictingFiles: [],
    prUrl: null,
    adoptedCommit: null,
    status: "passed",
    createdAt: 4000,
    updatedAt: 4500,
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
    sourceRefId: "plan-1",
    riskLevel: "low",
    reason: null,
    question: "Approve next step?",
    options: [
      { id: "yes", label: "Yes", riskLevel: "low" },
      { id: "no", label: "No", riskLevel: "medium" },
    ],
    recommendedOptionId: "yes",
    evidence: null,
    blockingScope: {
      blockedThreadIds: ["t-worker-1"],
      blockedNodeIds: ["impl-1"],
      continuingCount: 1,
      impactSummary: "Blocks impl-1; 1 continuing.",
    },
    defaultOnIdle: DEFAULT_DECISION_ON_IDLE,
    chosenOptionId: null,
    responseNote: null,
    createdAt: 3000,
    resolvedAt: null,
    ...overrides,
  };
}

let componentHarnessCounter = 0;

async function buildUiHarness() {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const webRoot = resolve(testDir, "..");
  const taskBoardPath = resolve(webRoot, "src/components/TaskBoard.tsx");
  const inboxPanelPath = resolve(webRoot, "src/components/InspectorInboxPanel.tsx");
  const evidenceCardPath = resolve(webRoot, "src/components/EvidenceCard.tsx");
  const settingsPanelsPath = resolve(webRoot, "src/components/SettingsPanels.tsx");
  const universalModuleId = "virtual:test-p8-universal";
  const resolvedUniversalId = "\0test-p8-universal";
  const entryModuleId = "virtual:test-p8-entry";
  const resolvedEntryId = "\0test-p8-entry";
  const iconStubId = "\0test-p8-icon-stub";
  const engineBadgeStubId = "\0test-p8-engine-badge-stub";
  const repoControlsStubId = "\0test-p8-repo-controls-stub";
  const repoSettingsStubId = "\0test-p8-repo-settings-stub";
  const leftSidebarStubId = "\0test-p8-left-sidebar-stub";

  const universalRendererSource = `
    import { createRenderer } from "solid-js/universal";
    const renderer = createRenderer({
      createElement(tag) {
        return { kind: "element", tag, props: {}, text: "", children: [], parent: null };
      },
      createTextNode(value) {
        return { kind: "text", props: {}, text: String(value), children: [], parent: null };
      },
      replaceText(node, value) {
        node.text = String(value);
      },
      setProperty(node, name, value) {
        node.props[name] = value;
      },
      insertNode(parent, node, anchor) {
        if (node.parent) {
          const prevIdx = node.parent.children.indexOf(node);
          if (prevIdx !== -1) node.parent.children.splice(prevIdx, 1);
        }
        node.parent = parent;
        if (anchor) {
          const idx = parent.children.indexOf(anchor);
          if (idx !== -1) {
            parent.children.splice(idx, 0, node);
            return;
          }
        }
        parent.children.push(node);
      },
      isTextNode(node) {
        return node.kind === "text";
      },
      removeNode(parent, node) {
        const idx = parent.children.indexOf(node);
        if (idx !== -1) parent.children.splice(idx, 1);
        node.parent = null;
      },
      getParentNode(node) {
        return node.parent ?? undefined;
      },
      getFirstChild(node) {
        return node.children[0];
      },
      getNextSibling(node) {
        const parent = node.parent;
        if (!parent) return undefined;
        const idx = parent.children.indexOf(node);
        return idx >= 0 ? parent.children[idx + 1] : undefined;
      },
    });
    export const {
      render,
      effect,
      memo,
      createComponent,
      createElement,
      createTextNode,
      insertNode,
      insert,
      spread,
      setProp,
      mergeProps,
      use,
    } = renderer;
  `;

  const entrySource = `
    import { createSignal, mergeProps } from "solid-js";
    import { createComponent, createElement } from ${JSON.stringify(universalModuleId)};
    import { TaskBoard } from ${JSON.stringify(taskBoardPath)};
    import { InspectorInboxPanel } from ${JSON.stringify(inboxPanelPath)};
    import { EvidenceCard } from ${JSON.stringify(evidenceCardPath)};
    import { ProjectSettingsExtraFields } from ${JSON.stringify(settingsPanelsPath)};

    export function mountTaskBoard(props) {
      const root = createElement("div");
      const dispose = renderProxy(() => createComponent(TaskBoard, props), root);
      return { root, dispose };
    }

    export function mountInboxPanel(props) {
      const root = createElement("div");
      const [state, setState] = createSignal(props);
      const dispose = renderProxy(() => createComponent(InspectorInboxPanel, state()), root);
      return { root, setState, dispose };
    }

    import { render as renderProxy } from ${JSON.stringify(universalModuleId)};

    export function mountEvidenceCard(props) {
      const root = createElement("div");
      const [state, setState] = createSignal(props);
      const dispose = renderProxy(() => createComponent(EvidenceCard, state()), root);
      return { root, setState, dispose };
    }

    export function mountSettingsFields(props) {
      const root = createElement("div");
      const [state, setState] = createSignal(props);
      const dispose = renderProxy(
        () => createComponent(ProjectSettingsExtraFields, mergeProps(state)),
        root,
      );
      return { root, setState, dispose };
    }
  `;

  componentHarnessCounter += 1;
  const instanceTag = String(componentHarnessCounter);
  const built = await build({
    root: webRoot,
    configFile: false,
    logLevel: "silent",
    resolve: {
      conditions: ["browser"],
    },
    plugins: [
      {
        name: `phase8-ui-test-harness-${instanceTag}`,
        enforce: "pre",
        resolveId(id) {
          if (id === universalModuleId || id.endsWith(universalModuleId)) {
            return resolvedUniversalId;
          }
          if (id === entryModuleId || id.endsWith(entryModuleId)) return resolvedEntryId;
          if (id.endsWith("/Icon.js") || id === "./Icon.js") return iconStubId;
          if (id.endsWith("/EngineBadge.js") || id === "./EngineBadge.js") {
            return engineBadgeStubId;
          }
          if (id.endsWith("/RepositoryControls.js") || id === "./RepositoryControls.js") {
            return repoControlsStubId;
          }
          if (id.endsWith("/RepositorySettings.js") || id === "./RepositorySettings.js") {
            return repoSettingsStubId;
          }
          if (id.endsWith("/LeftSidebar.js") || id === "./LeftSidebar.js") {
            return leftSidebarStubId;
          }
          return null;
        },
        load(id) {
          if (id === resolvedUniversalId) return universalRendererSource;
          if (id === resolvedEntryId) return entrySource;
          if (id === iconStubId) {
            return `
              import { createElement } from ${JSON.stringify(universalModuleId)};
              export function Icon() { return createElement("span"); }
            `;
          }
          if (id === engineBadgeStubId) {
            return `
              import { createElement } from ${JSON.stringify(universalModuleId)};
              export const ENGINE_META = {
                claude: { label: "Claude" },
                codex: { label: "Codex" },
                antigravity: { label: "Antigravity" },
                grok: { label: "Grok" },
              };
              export function collectConflictFiles() { return []; }
              export function ConflictBadge() { return createElement("span"); }
              export function PermissionStatusBadge() { return createElement("span"); }
              export function TurnStatusPill() { return createElement("span"); }
            `;
          }
          if (id === repoControlsStubId) {
            return `
              export function threadTarget(thread) { return thread.id; }
              export function repositoryName(repo) { return repo.id; }
            `;
          }
          if (id === repoSettingsStubId) {
            return `
              import { createElement } from ${JSON.stringify(universalModuleId)};
              export function RepositorySettings() { return createElement("div"); }
            `;
          }
          if (id === leftSidebarStubId) {
            return `
              export function formatReminderTime() { return "soon"; }
            `;
          }
          return null;
        },
      },
      solidPlugin({
        solid: {
          generate: "universal",
          moduleName: universalModuleId,
        },
      }),
    ],
    build: {
      write: false,
      minify: false,
      lib: {
        entry: entryModuleId,
        formats: ["es"],
        fileName: "entry",
      },
    },
  });

  const output = Array.isArray(built) ? built[0] : built;
  const chunk = output && "output" in output ? output.output.find((o) => o.type === "chunk") : null;
  if (chunk?.type !== "chunk") {
    throw new Error("Expected bundled UI harness chunk");
  }
  return (await import(
    `data:text/javascript;base64,${Buffer.from(chunk.code, "utf8").toString("base64")}`
  )) as {
    mountTaskBoard: (props: Record<string, unknown>) => { root: TestNode; dispose: () => void };
    mountInboxPanel: (props: Record<string, unknown>) => {
      root: TestNode;
      setState: (next: Record<string, unknown>) => void;
      dispose: () => void;
    };
    mountEvidenceCard: (props: Record<string, unknown>) => {
      root: TestNode;
      setState: (next: Record<string, unknown>) => void;
      dispose: () => void;
    };
    mountSettingsFields: (props: Record<string, unknown>) => {
      root: TestNode;
      setState: (next: Record<string, unknown>) => void;
      dispose: () => void;
    };
  };
}

describe("Phase 7.5 & Phase 8 Store Hydration, Delta & Snapshot Replacement", () => {
  it("hydrates integrationTrains and workspaceVerificationRuns, applies ProjectionOps, clears old keys on snapshot replacement, and preserves zero-flicker message text", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const train1 = makeIntegrationTrain("train-1", { status: "running", adoptable: false });
    const train2 = makeIntegrationTrain("train-2", {
      status: "unmergeable",
      adoptable: false,
      conflictingThreadId: "t-worker-2",
      conflictingFiles: ["src/auth.ts"],
    });
    const wsRun1 = makeWorkspaceRun("ws-run-1");
    const msg: MessageItem = {
      kind: "message",
      id: "m-1",
      threadId: "t-worker-1",
      turnId: "turn-1",
      role: "assistant",
      status: "streaming",
      text: "Zero flicker text",
    };

    const snap1: WorkspaceProjectionSnapshot = {
      projectId: "proj-1",
      projects: {
        "proj-1": makeProject({
          slotProfileOverrides: { implement: "impl-claude-max" },
          slotRouteOverrides: { visual: opusPin },
        }),
      },
      repositories: { "repo-1": makeRepo() },
      threads: { "t-worker-1": makeThread() },
      turns: {},
      permissions: {},
      timeline: { "t-worker-1": ["m-1"] },
      items: { "m-1": msg },
      integrationTrains: { [train1.id]: train1, [train2.id]: train2 },
      workspaceVerificationRuns: { [wsRun1.id]: wsRun1 },
    };

    store.onSnapshot({ t: "snapshot", epoch: "ep-1", seq: 1, state: snap1 });
    expect(store.state.integrationTrains["train-1"]?.status).toBe("running");
    expect(store.state.integrationTrains["train-2"]?.conflictingFiles).toEqual(["src/auth.ts"]);
    expect(store.state.workspaceVerificationRuns["ws-run-1"]?.manifestSha256).toBe(
      wsRun1.manifestSha256,
    );
    expect(store.state.projects["proj-1"]?.slotProfileOverrides).toEqual({
      implement: "impl-claude-max",
    });
    expect(store.state.projects["proj-1"]?.slotRouteOverrides).toEqual({ visual: opusPin });
    // 受信したオブジェクトを store と共有しない。
    expect(store.state.projects["proj-1"]?.slotRouteOverrides?.visual).not.toBe(opusPin);

    const train1Passed = makeIntegrationTrain("train-1", { status: "passed", adoptable: true });
    const wsRun2 = makeWorkspaceRun("ws-run-2", {
      status: "failed",
      exitCode: 1,
      failedCommandId: "pytest",
    });
    store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [
        { op: "integrationTrain.upserted", train: train1Passed },
        { op: "workspaceVerificationRun.upserted", run: wsRun2 },
        { op: "project.upserted", project: makeProject({ updatedAt: 5000 }) },
        { op: "message.completed", id: "m-1", len: msg.text.length },
      ],
    });

    expect(store.state.integrationTrains["train-1"]?.status).toBe("passed");
    expect(store.state.integrationTrains["train-1"]?.adoptable).toBe(true);
    expect(store.state.workspaceVerificationRuns["ws-run-2"]?.exitCode).toBe(1);
    expect(store.state.projects["proj-1"]?.slotProfileOverrides).toBeUndefined();
    expect(store.state.projects["proj-1"]?.slotRouteOverrides).toBeUndefined();
    expect((store.state.items["m-1"] as MessageItem).status).toBe("complete");
    expect((store.state.items["m-1"] as MessageItem).text).toBe("Zero flicker text");

    // Same-epoch snapshot replacement cleanly removes omitted keys
    store.onSnapshot({
      t: "snapshot",
      epoch: "ep-1",
      seq: 3,
      state: {
        ...snap1,
        integrationTrains: { "train-1": train1Passed },
        workspaceVerificationRuns: { "ws-run-2": wsRun2 },
      },
    });
    expect(Object.keys(store.state.integrationTrains)).toEqual(["train-1"]);
    expect(store.state.integrationTrains["train-2"]).toBeUndefined();
    expect(Object.keys(store.state.workspaceVerificationRuns)).toEqual(["ws-run-2"]);
    expect(store.state.workspaceVerificationRuns["ws-run-1"]).toBeUndefined();

    // New-epoch empty snapshot cleanly clears all remaining keys
    store.onSnapshot({
      t: "snapshot",
      epoch: "ep-2",
      seq: 1,
      state: {
        projectId: "proj-1",
        projects: { "proj-1": makeProject() },
        repositories: {},
        threads: {},
        turns: {},
        permissions: {},
        timeline: {},
        items: {},
      },
    });
    expect(store.state.integrationTrains).toEqual({});
    expect(store.state.workspaceVerificationRuns).toEqual({});
    store.dispose();
  });

  it("forwards slotProfileOverrides in wsClient.updateProjectSettings", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const sockets: MockWebSocket[] = [];
    const client = createWorkspaceWsClient({
      store,
      url: "ws://127.0.0.1:43120/ws",
      localToken: "apl_token123",
      pairingToken: null,
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    try {
      sockets[0]?.simulateOpen();
      client.updateProjectSettings({
        projectId: "proj-1",
        slotProfileOverrides: { implement: null },
        slotRouteOverrides: { visual: opusPin, review: null },
        permissionMode: "auto_trusted",
      });
      client.updateThreadPermissionMode({
        projectId: "proj-1",
        threadId: "worker",
        permissionMode: null,
      });
      const sentCommands = sockets[0]?.sent.filter(
        (frame): frame is { readonly t: "command"; readonly payload: Record<string, unknown> } =>
          typeof frame === "object" &&
          frame !== null &&
          "t" in frame &&
          (frame as { t: unknown }).t === "command",
      );
      expect(sentCommands?.[1]?.payload).toEqual({
        type: "UpdateThreadPermissionMode",
        projectId: "proj-1",
        threadId: "worker",
        permissionMode: null,
      });
      expect(sentCommands?.[0]?.payload).toMatchObject({
        type: "UpdateProjectSettings",
        permissionMode: "auto_trusted",
        projectId: "proj-1",
        slotProfileOverrides: { implement: null },
        slotRouteOverrides: { visual: opusPin, review: null },
      });
    } finally {
      client.dispose();
      store.dispose();
    }
  });
});

describe("Phase 8 Non-Git Manifest, Red→Green Proof & Routing Decision Auth", () => {
  it("derives Non-Git Workspace manifest verified, stale, and unverifiable while strictly keeping adoptAllowed=false", () => {
    const nonGitThread = makeThread("t-nongit-1", { repoId: null, role: "worker" });
    const wsRun = makeWorkspaceRun("ws-1");

    const unverifiable = deriveThreadEvidenceState({
      thread: nonGitThread,
      repository: undefined,
      verificationSpec: undefined,
      runs: [],
      verdicts: [],
      workspaceRuns: [],
    });
    expect(unverifiable.status).toBe("unverifiable");
    expect(unverifiable.badgeLabel).toBe("Unverifiable");
    expect(unverifiable.adoptAllowed).toBe(false);
    expect(isAdoptionAllowedForThread(unverifiable)).toBe(false);

    const verified = deriveThreadEvidenceState({
      thread: nonGitThread,
      repository: undefined,
      verificationSpec: undefined,
      runs: [],
      verdicts: [],
      workspaceRuns: [wsRun],
      liveManifestSha256: wsRun.manifestSha256,
    });
    expect(verified.status).toBe("workspace_manifest_verified");
    expect(verified.badgeLabel).toBe(EVIDENCE_STATUS_LABELS.workspace_manifest_verified);
    expect(verified.badgeLabel).toBe("Manifest Verified (Non-Git — No Git Adopt)");
    expect(verified.adoptAllowed).toBe(false);
    expect(isAdoptionAllowedForThread(verified)).toBe(false);

    const stale = deriveThreadEvidenceState({
      thread: nonGitThread,
      repository: undefined,
      verificationSpec: undefined,
      runs: [],
      verdicts: [],
      workspaceRuns: [wsRun],
      liveManifestSha256: "0".repeat(64),
    });
    expect(stale.status).toBe("workspace_manifest_stale");
    expect(stale.badgeLabel).toBe("Manifest Stale (Non-Git)");
    expect(stale.isStale).toBe(true);
    expect(stale.adoptAllowed).toBe(false);
    expect(isAdoptionAllowedForThread(stale)).toBe(false);

    const unconfirmedFreshness = deriveThreadEvidenceState({
      thread: nonGitThread,
      repository: undefined,
      verificationSpec: undefined,
      runs: [],
      verdicts: [],
      workspaceRuns: [wsRun],
    });
    expect(unconfirmedFreshness.status).toBe("workspace_manifest_stale");
    expect(unconfirmedFreshness.isStale).toBe(true);
    expect(unconfirmedFreshness.adoptAllowed).toBe(false);
  });

  it("derives Red→Green proof summary and blocks adoption when required && !satisfied", () => {
    const repo = makeRepo();
    const spec = makeSpec();
    const thread = makeThread();

    const verifiedRg = deriveThreadEvidenceState({
      thread,
      repository: repo,
      verificationSpec: spec,
      runs: [
        makeRun("run-rg-ok", {
          redGreenProof: {
            required: true,
            satisfied: true,
            reproCommandIds: ["test"],
            reproTestPaths: ["src/bug.test.ts"],
            baseSha: "1111aaaa",
            redTreeHash: "red12345",
            mergedTreeHash: "5555eeee6666ffff",
            redExitCode: 1,
            greenExitCode: 0,
            failureReason: null,
          },
        }),
      ],
      verdicts: [],
    });
    expect(verifiedRg.status).toBe("verified_full");
    expect(verifiedRg.adoptAllowed).toBe(true);
    expect(verifiedRg.redGreenProof?.label).toBe("Verified (Red → Green)");
    expect(verifiedRg.redGreenProof?.reproTestPaths).toEqual(["src/bug.test.ts"]);

    const failedRg = deriveThreadEvidenceState({
      thread,
      repository: repo,
      verificationSpec: spec,
      runs: [
        makeRun("run-rg-fail", {
          status: "failed",
          adoptable: false,
          redGreenProof: {
            required: true,
            satisfied: false,
            reproCommandIds: ["test"],
            reproTestPaths: ["src/bug.test.ts"],
            baseSha: "1111aaaa",
            redTreeHash: "red12345",
            mergedTreeHash: "5555eeee6666ffff",
            redExitCode: 0,
            greenExitCode: null,
            failureReason: "red_passed_on_base",
          },
        }),
      ],
      verdicts: [],
    });
    expect(failedRg.status).toBe("failed");
    expect(failedRg.adoptAllowed).toBe(false);
    expect(failedRg.redGreenProof?.label).toBe("Red Did Not Fail");
  });

  it("blocks supervisor from resolving routing_recommendation decisions while allowing full and local", () => {
    const routingDecision = makeDecision("dec-route", {
      kind: "question",
      reason: "routing_recommendation",
      question: "Switch implement slot to impl-claude-max?",
      options: [
        { id: "apply", label: "Apply slot recommendation", riskLevel: "low", action: "apply" },
        { id: "dismiss", label: "Keep current profile", riskLevel: "low", action: "dismiss" },
      ],
    });
    const supervisorAuth = {
      mode: "remote" as const,
      scope: "supervisor" as const,
      deviceId: "dev-1",
      deviceName: "Phone",
    };
    const fullAuth = {
      mode: "remote" as const,
      scope: "full" as const,
      deviceId: "dev-2",
      deviceName: "Tablet",
    };

    const supResult = authorizeDecisionForClient({
      authContext: supervisorAuth,
      decision: routingDecision,
      verificationRuns: {},
    });
    expect(supResult.allowed).toBe(false);
    if (!supResult.allowed) {
      expect(supResult.code).toBe(REMOTE_SCOPE_FORBIDDEN_ERROR_CODE);
    }
    expect(
      authorizeDecisionForClient({
        authContext: fullAuth,
        decision: routingDecision,
        verificationRuns: {},
      }).allowed,
    ).toBe(true);
    expect(
      authorizeDecisionForClient({
        authContext: LOCAL_AUTH_CONTEXT,
        decision: routingDecision,
        verificationRuns: {},
      }).allowed,
    ).toBe(true);
  });
});

describe("Phase 7.5 & Phase 8 Rendered SolidJS UI Hooks", () => {
  it("renders 4-point ExecutionPlan summary card collapsed by default, toggles Inspect plan, and surfaces IntegrationTrain + Linked PRs", async () => {
    const harness = await buildUiHarness();
    const repoApi = makeRepo("repo-api");
    const repoWeb = makeRepo("repo-web");
    const plan: ExecutionPlan = {
      id: "plan-1",
      projectId: "proj-1",
      coordinatorThreadId: "t-coord",
      title: "Cross-repo Auth",
      goal: "Ship token auth across API and Web",
      template: "contract_separated",
      status: "running",
      planVersion: 2,
      linkedPrUrlsByRepoId: {
        "repo-api": "https://github.com/org/api/pull/42",
        "repo-web": "https://github.com/org/web/pull/99",
      },
      permissionEnvelope: {
        allowedRepoIds: ["repo-api", "repo-web"],
        allowWorktreeMutations: true,
        allowedVerificationSpecHashes: { "repo-api": "spec-1", "repo-web": "spec-2" },
        extraAllowedCommands: [],
      },
      revision: 1,
      createdAt: 1000,
      updatedAt: 2000,
    };
    const nodes: ExecutionPlanNode[] = [
      {
        planId: "plan-1",
        nodeId: "contract-api",
        stage: "contract",
        title: "API Contract",
        prompt: "Define token schema",
        repoId: "repo-api",
        dependsOn: [],
        scopeHints: ["src/schema.ts"],
        lockUpstreamTests: false,
        lockedTestPaths: ["src/schema.test.ts"],
        requestedSlot: "implement",
        assignedThreadId: "t-worker-1",
        status: "verified",
        verifiedRunId: "run-1",
      },
      {
        planId: "plan-1",
        nodeId: "impl-web",
        stage: "implement",
        title: "Web Auth Client",
        prompt: "Implement client",
        repoId: "repo-web",
        dependsOn: ["contract-api"],
        scopeHints: ["src/auth.ts"],
        lockUpstreamTests: true,
        lockedTestPaths: [],
        requestedSlot: "implement",
        assignedThreadId: "t-worker-2",
        status: "running",
        verifiedRunId: null,
        proofMode: "red_green",
      },
    ];
    const train = makeIntegrationTrain("train-plan-1", {
      planId: "plan-1",
      status: "unmergeable",
      adoptable: false,
      conflictingThreadId: "t-worker-2",
      conflictingFiles: ["src/auth.ts", "src/routes.ts"],
    });
    const decision = makeDecision("dec-plan-next", {
      kind: "question",
      sourceRefId: "plan-1",
      question: "Use short-lived refresh tokens?",
      blockingScope: {
        blockedThreadIds: ["t-worker-2"],
        blockedNodeIds: ["impl-web"],
        continuingCount: 1,
        impactSummary: "Blocks impl-web; 1 continuing.",
      },
    });
    const threads = {
      "t-worker-1": makeThread("t-worker-1", { repoId: "repo-api" }),
      "t-worker-2": makeThread("t-worker-2", { repoId: "repo-web" }),
    };
    const activity = projectActivity({
      projectId: "proj-1",
      threads: Object.values(threads),
      tasks: [],
      arenas: [],
      proposals: [],
      permissions: [],
      failovers: [],
      decisions: [decision],
    });

    const mounted = harness.mountInboxPanel({
      activity,
      selectedThread: threads["t-worker-1"],
      threads,
      permissions: [],
      conflicts: [],
      engineCircuits: {},
      localChatsPath: null,
      authContext: LOCAL_AUTH_CONTEXT,
      decisions: [decision],
      repositories: [repoApi, repoWeb],
      executionPlans: { [plan.id]: plan },
      executionPlanNodes: { [plan.id]: nodes },
      integrationTrains: { [train.id]: train },
      isConnected: true,
      isDaemonDraining: false,
      canResolvePermissions: true,
      canAcceptFailover: true,
      canDismissFailover: true,
      canScheduleReminder: true,
      onSelectThread: vi.fn(),
      onSelectArena: vi.fn(),
      onOpenThreadDiff: vi.fn(),
      onOpenTasksTab: vi.fn(),
      onToggleProposals: vi.fn(),
      onResolvePermission: vi.fn(),
      onBatchResolve: vi.fn(),
      onResolveDecision: vi.fn(),
      onAcceptFailover: vi.fn(),
      onDismissFailover: vi.fn(),
      onScheduleReminder: vi.fn(),
      onCancelReminder: vi.fn(),
    });

    try {
      const card = findOne(mounted.root, (n) => hasProp(n, "data-execution-plan-card", "plan-1"));
      expect(getText(findOne(card, (n) => hasProp(n, "data-plan-goal", "plan-1")))).toContain(
        "Ship token auth across API and Web",
      );
      const progressText = getText(
        findOne(card, (n) => hasProp(n, "data-plan-progress", "plan-1")),
      );
      expect(progressText).toContain("implement");
      expect(progressText).toContain("Verified 1 / 2");
      expect(getText(findOne(card, (n) => hasProp(n, "data-plan-blockers", "plan-1")))).toContain(
        "Use short-lived refresh tokens?",
      );
      expect(
        getText(findOne(card, (n) => hasProp(n, "data-plan-next-decision", "dec-plan-next"))),
      ).toContain("Use short-lived refresh tokens?");

      // Train badge & conflict files visible
      expect(
        getText(findOne(card, (n) => hasProp(n, "data-integration-train-badge", "train-plan-1"))),
      ).toContain("Train unmergeable");
      expect(getText(findOne(card, (n) => hasProp(n, "data-train-conflicts", "plan-1")))).toContain(
        "src/auth.ts",
      );

      // Collapsed by default: aria-expanded === false and no [data-plan-details]
      const inspectBtn = findOne(card, (n) => hasProp(n, "data-inspect-plan", "plan-1"));
      expect(inspectBtn.props["aria-expanded"]).toBe(false);
      expect(collectNodes(card, (n) => hasProp(n, "data-plan-details", "plan-1"))).toHaveLength(0);

      // Click Inspect plan -> expands per-node details, linked PRs, and integration train details
      (inspectBtn.props["onClick"] as () => void)();
      expect(inspectBtn.props["aria-expanded"]).toBe(true);
      const details = findOne(card, (n) => hasProp(n, "data-plan-details", "plan-1"));
      const detailsText = getText(details);
      expect(detailsText).toContain("API Contract");
      expect(detailsText).toContain("Web Auth Client");
      expect(detailsText).toContain("deps: contract-api");
      expect(detailsText).toContain("red→green");
      const linkedPrLinks = collectNodes(
        details,
        (n) => n.kind === "element" && n.tag === "a" && typeof n.props["href"] === "string",
      );
      expect(linkedPrLinks.map((a) => a.props["href"])).toEqual([
        "https://github.com/org/api/pull/42",
        "https://github.com/org/web/pull/99",
      ]);
      expect(
        getText(findOne(details, (n) => hasProp(n, "data-plan-integration-trains", "plan-1"))),
      ).toContain("conflicts: src/auth.ts, src/routes.ts");

      // Click again -> collapses back
      (inspectBtn.props["onClick"] as () => void)();
      expect(inspectBtn.props["aria-expanded"]).toBe(false);
      expect(collectNodes(card, (n) => hasProp(n, "data-plan-details", "plan-1"))).toHaveLength(0);
    } finally {
      mounted.dispose();
    }
  });

  it("renders EvidenceCard Red→Green Proof & Non-Git Manifest SHA-256 distinctly and clears slotProfileOverrides in SettingsPanels", async () => {
    const harness = await buildUiHarness();

    // 1. Non-Git Manifest EvidenceCard
    const wsRun = makeWorkspaceRun("ws-card-1");
    const nonGitState = deriveThreadEvidenceState({
      thread: makeThread("t-nongit-1", { repoId: null }),
      repository: undefined,
      verificationSpec: undefined,
      runs: [],
      verdicts: [],
      workspaceRuns: [wsRun],
      liveManifestSha256: wsRun.manifestSha256,
    });
    const evNonGit = harness.mountEvidenceCard({
      threadId: "t-nongit-1",
      evidence: nonGitState,
      isConnected: true,
    });
    try {
      const badge = findOne(evNonGit.root, (n) => hasProp(n, "data-evidence-badge", "true"));
      expect(getText(badge)).toBe("Manifest Verified (Non-Git — No Git Adopt)");
      const card = findOne(evNonGit.root, (n) => hasProp(n, "data-evidence-card", "t-nongit-1"));
      expect(card.props["data-evidence-adoptable"]).toBe("false");
      const hashEl = findOne(evNonGit.root, (n) =>
        hasProp(n, "data-workspace-manifest-hash", "true"),
      );
      expect(getText(hashEl)).toBe(shortEvidenceHash(wsRun.manifestSha256));
    } finally {
      evNonGit.dispose();
    }

    // 2. Red→Green Failed Warning EvidenceCard
    const rgFailState = deriveThreadEvidenceState({
      thread: makeThread(),
      repository: makeRepo(),
      verificationSpec: makeSpec(),
      runs: [
        makeRun("run-rg-fail", {
          status: "failed",
          adoptable: false,
          redGreenProof: {
            required: true,
            satisfied: false,
            reproCommandIds: ["test"],
            reproTestPaths: ["src/repro.test.ts"],
            baseSha: "1111aaaa",
            redTreeHash: "deadbeef0000",
            mergedTreeHash: "5555eeee6666ffff",
            redExitCode: 0,
            greenExitCode: null,
            failureReason: "red_passed_on_base",
          },
        }),
      ],
      verdicts: [],
    });
    const evRg = harness.mountEvidenceCard({
      threadId: "t-worker-1",
      evidence: rgFailState,
      isConnected: true,
    });
    try {
      const pill = findOne(evRg.root, (n) => hasProp(n, "data-red-green-pill", "true"));
      expect(getText(pill)).toBe("Red Did Not Fail");
      const pathChip = findOne(evRg.root, (n) =>
        hasProp(n, "data-red-green-repro-path", "src/repro.test.ts"),
      );
      expect(getText(pathChip)).toBe("src/repro.test.ts");
    } finally {
      evRg.dispose();
    }

    // 3. SettingsPanels slotProfileOverrides + Clear button
    const onUpdateProjectSettings = vi.fn();
    const settingsProps = {
      project: makeProject({
        slotProfileOverrides: {
          implement: "impl-claude-max",
          review: "review-gemini-high",
        },
      }),
      repositories: [makeRepo()],
      verificationSpecs: {},
      onOpenFormalVerification: vi.fn(),
      onUpdateVerificationSpec: vi.fn(),
      engineCircuits: {},
      canEditProjectSettings: true,
      effectiveSetupScriptDraft: "",
      serverSetupScript: "",
      hasUnsavedSetupScript: false,
      onUpdateProjectSettings,
      onSetupScriptInput: vi.fn(),
      onSaveProjectSettings: vi.fn(),
    };
    const locked = harness.mountSettingsFields({ ...settingsProps, canEditProjectSettings: false });
    try {
      expect(
        findOne(locked.root, (n) => hasProp(n, "id", "project-turn-limit")).props["disabled"],
      ).toBe(true);
      const mode = findOne(locked.root, (n) =>
        hasProp(n, "aria-label", "Default tool execution permissions"),
      );
      expect(mode.props["disabled"]).toBe(true);
      (mode.props["onChange"] as (e: unknown) => void)({
        currentTarget: { value: "auto_trusted" },
      });
      expect(onUpdateProjectSettings).not.toHaveBeenCalled();
    } finally {
      locked.dispose();
    }
    const settingsMount = harness.mountSettingsFields(settingsProps);
    try {
      const control = (id: string) =>
        findOne(settingsMount.root, (n) => hasProp(n, "id", id)).props;
      const select = control("project-turn-limit");
      expect(select["value"]).toBe("0");
      (select["onChange"] as (e: unknown) => void)({ currentTarget: { value: "custom" } });
      const count = control("project-turn-count");
      expect(count["value"]).toBe("20");
      const input = count["onInput"] as (e: unknown) => void;
      input({ currentTarget: { value: "101" } });
      expect(control("save-turn-limit")["disabled"]).toBe(true);
      input({ currentTarget: { value: "2" } });
      (control("save-turn-limit")["onClick"] as () => void)();
      expect(onUpdateProjectSettings).toHaveBeenCalledWith({
        targetProjectId: settingsProps.project.id,
        maxAutonomousTurns: 2,
      });
      onUpdateProjectSettings.mockClear();
      const guide = findOne(settingsMount.root, (n) => hasProp(n, "data-settings-open-verify", ""));
      (guide.props["onClick"] as () => void)();
      expect(settingsProps.onOpenFormalVerification).toHaveBeenCalledOnce();
      const mode = findOne(settingsMount.root, (n) =>
        hasProp(n, "aria-label", "Default tool execution permissions"),
      );
      expect(getText(mode)).toContain("Auto: local commands");
      expect(getText(mode)).toContain("Auto: all permitted tools");
      expect(mode.props["aria-describedby"]).toBe("project-permission-mode-help");
      expect(getText(settingsMount.root)).toContain("Coordinator stays read-only");
      (mode.props["onChange"] as (e: unknown) => void)({
        currentTarget: { value: "auto_worktree" },
      });
      expect(onUpdateProjectSettings).toHaveBeenCalledWith({ permissionMode: "auto_worktree" });
      const section = findOne(settingsMount.root, (n) =>
        hasProp(n, "data-slot-profile-overrides", "true"),
      );
      expect(getText(section)).toContain("impl-claude-max");
      expect(getText(section)).toContain("review-gemini-high");
      const clearImplBtn = findOne(section, (n) =>
        hasProp(n, "data-clear-slot-override", "implement"),
      );
      (clearImplBtn.props["onClick"] as () => void)();
      expect(onUpdateProjectSettings).toHaveBeenCalledWith({
        slotProfileOverrides: { implement: null },
      });
    } finally {
      settingsMount.dispose();
    }
  });

  describe("スロット別のエンジンとモデルの設定", () => {
    let harness: Awaited<ReturnType<typeof buildUiHarness>>;
    beforeAll(async () => {
      harness = await buildUiHarness();
    });
    const catalogs: Record<string, ModelCatalog> = {
      claude: { claude: { models: [] } },
      codex: {
        codex: { models: [{ id: "gpt-5", label: "GPT-5" }], routingAuthoritative: true },
      },
      antigravity: {
        antigravity: { models: [{ id: "gemini-3-pro-high", label: "Gemini 3 Pro" }] },
      },
    };
    function mount(
      overrides: Partial<Project> = {},
      canEdit = true,
      responses: Record<string, ModelCatalog> = catalogs,
    ) {
      const onUpdate = vi.fn();
      const load = vi.fn(async (engine: string) => responses[engine] ?? {});
      const mounted = harness.mountSettingsFields({
        project: makeProject(overrides),
        engineCircuits: {},
        canEditProjectSettings: canEdit,
        modelHistory: { connected: true, recent: [], load },
        effectiveSetupScriptDraft: "",
        serverSetupScript: "",
        hasUnsavedSetupScript: false,
        onUpdateProjectSettings: onUpdate,
        onSetupScriptInput: vi.fn(),
        onSaveProjectSettings: vi.fn(),
      });
      const find = (attribute: string, value: string) =>
        findOne(mounted.root, (n) => hasProp(n, attribute, value));
      const click = (attribute: string, slot: string) =>
        (find(attribute, slot).props["onClick"] as () => void)();
      const choose = (field: string, slot: string, value: string) =>
        (find(`data-slot-route-${field}`, slot).props["onChange"] as (e: unknown) => void)({
          currentTarget: { value },
        });
      return { ...mounted, onUpdate, load, find, click, choose };
    }

    it("実績を世代ごとに表示し、空、失敗、再接続、プロジェクトの切り替えを区別する", async () => {
      const metrics = {
        sampleSize: 4,
        verdictCount: 4,
        verifiedCount: 3,
        passRate: 0.75,
        firstPassVerifiedCount: 2,
        firstPassRate: 0.5,
        adoptedCount: 1,
        cleanReviewCount: 3,
        cleanReviewRate: 0.75,
        avgRepairAttempts: 0.33,
        adoptRate: 0.25,
        avgRepairs: 1 / 3,
        avgReviewRejects: 0.25,
      };
      const generation = {
        ...metrics,
        profileId: "impl-claude-high",
        engine: "claude",
        actualModel: "claude-opus-5-6",
        actualEffort: "high",
        isCurrentGeneration: true,
      } as const;
      const undecided = {
        ...generation,
        actualModel: null,
        actualEffort: null,
        isCurrentGeneration: false,
        sampleSize: 1,
        verdictCount: 0,
        passRate: null,
        firstPassRate: null,
        cleanReviewRate: null,
      };
      const empty = {
        ...metrics,
        sampleSize: 0,
        slot: "visual",
        generations: [],
        omittedGenerations: 0,
      } as const;
      const recorded: RecentRoutingOutcomesSummary = {
        maxSamplesPerSlot: 50,
        slots: [
          {
            ...metrics,
            slot: "implement",
            sampleSize: 5,
            generations: [generation, undecided],
            omittedGenerations: 2,
          },
          empty,
        ],
      };
      const replies: ((value: RecentRoutingOutcomesSummary | null) => void)[] = [];
      const request = vi.fn(
        (_projectId: string) =>
          new Promise<RecentRoutingOutcomesSummary | null>((done) => replies.push(done)),
      );
      const base = {
        project: makeProject(),
        engineCircuits: {},
        canEditProjectSettings: false,
        effectiveSetupScriptDraft: "",
        serverSetupScript: "",
        hasUnsavedSetupScript: false,
        onUpdateProjectSettings: vi.fn(),
        onSetupScriptInput: vi.fn(),
        onSaveProjectSettings: vi.fn(),
        requestRoutingOutcomes: request,
        connected: false,
        visible: true,
      };
      const ui = harness.mountSettingsFields(base);
      const all = (attribute: string) =>
        collectNodes(ui.root, (n) => n.kind === "element" && attribute in n.props);
      const board = () => getText(findOne(ui.root, (n) => hasProp(n, "data-routing-scoreboard")));
      const refresh = () =>
        (
          findOne(ui.root, (n) => hasProp(n, "data-refresh-routing-outcomes")).props[
            "onClick"
          ] as () => void
        )();
      const settle = async (value: RecentRoutingOutcomesSummary | null) => {
        replies.shift()?.(value);
        await Promise.resolve();
        await Promise.resolve();
      };
      try {
        expect(request).not.toHaveBeenCalled();
        expect(board()).toContain("Reconnect to load Worker outcomes.");
        ui.setState({ ...base, connected: true });
        expect(request).toHaveBeenCalledExactlyOnceWith("proj-1");
        expect(board()).toContain("Loading Worker outcomes…");
        await settle(recorded);

        expect(all("data-routing-slot").map((n) => n.props["data-routing-slot"])).toEqual([
          "implement",
        ]);
        expect(board()).toContain("Latest 50 per slot");
        expect(board()).toContain("2 older groups not shown");
        const [first, second] = all("data-routing-generation");
        expect(first?.props["data-routing-generation"]).toBe("current");
        expect(getText(first as TestNode)).toContain("claude · claude-opus-5-6 · high");
        const values = (node: TestNode | undefined) =>
          collectNodes(node as TestNode, (n) => hasProp(n, "data-routing-metric")).map(getText);
        expect(values(first)).toEqual([
          "1st-pass verify50%2/4",
          "Final verify75%3/4",
          "No review rejections75%3/4",
          "Avg repairs0.33",
          "Adopted1",
        ]);
        expect(second?.props["data-routing-generation"]).toBe("previous");
        expect(getText(second as TestNode)).toContain("Model not recorded");
        expect(values(second).slice(0, 3)).toEqual([
          "1st-pass verify—",
          "Final verify—",
          "No review rejections—",
        ]);

        // 閉じている間は取得せず、同じプロジェクトで開き直すと新しい実績に置き換える。
        ui.setState({ ...base, connected: true, visible: false });
        ui.setState({ ...base, connected: false, visible: false });
        ui.setState({ ...base, connected: true, visible: false });
        expect(request).toHaveBeenCalledOnce();
        ui.setState({ ...base, connected: true });
        expect(request).toHaveBeenCalledTimes(2);
        expect(request).toHaveBeenLastCalledWith("proj-1");
        expect(all("data-routing-generation")).toHaveLength(2);
        await settle({
          maxSamplesPerSlot: 50,
          slots: [{ ...metrics, slot: "chore", generations: [generation], omittedGenerations: 0 }],
        });
        expect(all("data-routing-slot").map((n) => n.props["data-routing-slot"])).toEqual([
          "chore",
        ]);

        // 応答を待つ間に閉じたら、遅れて届いた応答は使わず、開き直して取得する。
        refresh();
        ui.setState({ ...base, connected: true, visible: false });
        await settle({ maxSamplesPerSlot: 50, slots: [empty] });
        expect(all("data-routing-generation")).toHaveLength(1);
        ui.setState({ ...base, connected: true });
        await settle(recorded);
        expect(all("data-routing-generation")).toHaveLength(2);

        // 更新に失敗しても、取得済みの実績は残す。
        refresh();
        await settle(null);
        expect(board()).toContain("Could not load Worker outcomes.");
        expect(all("data-routing-generation")).toHaveLength(2);

        // 切り替え前のプロジェクトへの応答は使わない。
        refresh();
        ui.setState({ ...base, connected: true, project: makeProject({ id: "proj-2" }) });
        expect(request).toHaveBeenLastCalledWith("proj-2");
        await settle(recorded);
        expect(all("data-routing-generation")).toHaveLength(0);
        await settle({ maxSamplesPerSlot: 50, slots: [empty] });
        expect(board()).toContain("No Worker outcomes recorded in this project yet");
      } finally {
        ui.dispose();
      }
    });

    it("visual を Claude Opus 5.6 / high に固定して保存する", async () => {
      const ui = mount();
      try {
        const row = ui.find("data-slot-route-row", "visual");
        expect(getText(row)).toContain("Preset · codex · high");
        expect(collectNodes(row, (n) => hasProp(n, "data-reset-slot-route"))).toHaveLength(0);
        ui.click("data-edit-slot-route", "visual");
        await vi.waitFor(() => expect(ui.load).toHaveBeenCalledWith("codex", undefined, false));
        ui.choose("engine", "visual", "claude");
        expect(ui.load).toHaveBeenCalledWith("claude", undefined, false);
        ui.choose("model", "visual", "claude-opus-5-6");
        ui.choose("effort", "visual", "high");
        ui.choose("unavailable", "visual", "strict");
        ui.click("data-save-slot-route", "visual");
        expect(ui.onUpdate).toHaveBeenCalledExactlyOnceWith({
          targetProjectId: "proj-1",
          slotRouteOverrides: {
            visual: {
              engine: "claude",
              model: "claude-opus-5-6",
              effort: "high",
              source: "user",
              onUnavailable: "strict",
            },
          },
        });
        expect(collectNodes(ui.root, (n) => hasProp(n, "data-slot-route-form"))).toHaveLength(0);
      } finally {
        ui.dispose();
      }
    });

    it("固定した内容を表示し、既定に戻せる", () => {
      const ui = mount({
        slotRouteOverrides: { visual: { ...opusPin, onUnavailable: "strict" } },
      });
      try {
        const row = ui.find("data-slot-route-row", "visual");
        expect(getText(row)).toContain("claude · claude-opus-5-6 · high");
        expect(getText(row)).toContain("Stops if unavailable");
        const approved = ui.find("data-slot-override-row", "visual");
        expect(getText(approved)).toContain("claude · claude-opus-5-6 · high");
        ui.click("data-reset-slot-route", "visual");
        expect(ui.onUpdate).toHaveBeenLastCalledWith({
          targetProjectId: "proj-1",
          slotRouteOverrides: { visual: null },
        });
        ui.click("data-clear-slot-override", "visual");
        expect(ui.onUpdate).toHaveBeenLastCalledWith({ slotRouteOverrides: { visual: null } });
      } finally {
        ui.dispose();
      }
    });

    it("chore スロットも表示・編集し、既定に戻せる", async () => {
      const ui = mount();
      try {
        expect(
          collectNodes(ui.root, (n) => hasProp(n, "data-slot-route-row")).map(
            (n) => n.props["data-slot-route-row"],
          ),
        ).toEqual([...ALL_ROUTING_SLOTS]);
        expect(getText(ui.find("data-slot-route-row", "chore"))).toContain("Preset · grok · low");
        ui.click("data-edit-slot-route", "chore");
        ui.choose("engine", "chore", "claude");
        await vi.waitFor(() => expect(ui.load).toHaveBeenCalledWith("claude", undefined, false));
        ui.choose("model", "chore", "claude-opus-5-6");
        ui.choose("effort", "chore", "low");
        ui.click("data-save-slot-route", "chore");
        expect(ui.onUpdate).toHaveBeenCalledExactlyOnceWith({
          targetProjectId: "proj-1",
          slotRouteOverrides: {
            chore: {
              engine: "claude",
              model: "claude-opus-5-6",
              effort: "low",
              source: "user",
              onUnavailable: "fallback",
            },
          },
        });
      } finally {
        ui.dispose();
      }
      const pinned = mount({ slotRouteOverrides: { chore: opusPin } });
      try {
        expect(getText(pinned.find("data-slot-route-row", "chore"))).toContain(
          "claude · claude-opus-5-6 · high",
        );
        pinned.click("data-reset-slot-route", "chore");
        expect(pinned.onUpdate).toHaveBeenLastCalledWith({
          targetProjectId: "proj-1",
          slotRouteOverrides: { chore: null },
        });
      } finally {
        pinned.dispose();
      }
    });

    it("一覧にない保存済みモデルを選択肢に残し、変更がなければ保存できない", async () => {
      const ui = mount({
        slotRouteOverrides: { implement: { ...opusPin, engine: "codex", model: "gpt-old" } },
      });
      try {
        ui.click("data-edit-slot-route", "implement");
        const model = ui.find("data-slot-route-model", "implement");
        await vi.waitFor(() => expect(getText(model)).toContain("GPT-5"));
        expect(getText(model)).toContain("gpt-old (not in the current list)");
        expect(ui.find("data-save-slot-route", "implement").props["disabled"]).toBe(true);
        ui.choose("model", "implement", "gpt-5");
        expect(ui.find("data-save-slot-route", "implement").props["disabled"]).toBe(false);
        expect(getText(model)).toContain("gpt-old");
        ui.choose("model", "implement", "-custom");
        const custom = ui.find("data-slot-route-custom-model", "implement");
        expect(ui.find("data-save-slot-route", "implement").props["disabled"]).toBe(true);
        (custom.props["onInput"] as (e: unknown) => void)({ currentTarget: { value: " gpt-6 " } });
        ui.click("data-save-slot-route", "implement");
        expect(ui.onUpdate).toHaveBeenLastCalledWith(
          expect.objectContaining({
            slotRouteOverrides: {
              implement: expect.objectContaining({ engine: "codex", model: "gpt-6" }),
            },
          }),
        );
      } finally {
        ui.dispose();
      }
    });

    it("モデル ID に強度が含まれるときは effort を送らない", async () => {
      const ui = mount();
      try {
        const row = getText(ui.find("data-slot-route-row", "perf"));
        expect(row).toContain("Performance");
        expect(row).toContain("Preset · antigravity · gemini-4-neon-high · high");
        ui.click("data-edit-slot-route", "perf");
        await vi.waitFor(() =>
          expect(getText(ui.find("data-slot-route-model", "perf"))).toContain("Gemini 3 Pro"),
        );
        ui.choose("model", "perf", "gemini-3-pro-high");
        expect(ui.find("data-slot-route-effort", "perf").props["disabled"]).toBe(true);
        ui.click("data-save-slot-route", "perf");
        expect(ui.onUpdate.mock.lastCall?.[0]).toMatchObject({
          slotRouteOverrides: { perf: { model: "gemini-3-pro-high", effort: null } },
        });
      } finally {
        ui.dispose();
      }
    });

    it("プリセットの内容をそのまま固定すると組み込みの profileId を保つ", () => {
      const ui = mount();
      try {
        ui.click("data-edit-slot-route", "implement");
        ui.click("data-save-slot-route", "implement");
        expect(ui.onUpdate.mock.lastCall?.[0]).toMatchObject({
          slotRouteOverrides: { implement: { profileId: "impl-codex-high", model: null } },
        });
      } finally {
        ui.dispose();
      }
    });

    it("編集権限がなければ、編集・既定への復帰・解除を無効にする", () => {
      const ui = mount({ slotRouteOverrides: { visual: opusPin } }, false);
      try {
        for (const attribute of [
          "data-edit-slot-route",
          "data-reset-slot-route",
          "data-clear-slot-override",
        ])
          expect(ui.find(attribute, "visual").props["disabled"]).toBe(true);
        ui.click("data-reset-slot-route", "visual");
        expect(ui.onUpdate).not.toHaveBeenCalled();
      } finally {
        ui.dispose();
      }
    });

    it("未固定の perf は編集せずプレビューを開くだけで Neon の代替候補を表示する", async () => {
      const ui = mount({}, true, {
        antigravity: {
          antigravity: {
            routingAuthoritative: true,
            models: [{ id: "gemini-3-pro-high", label: "Gemini 3 Pro" }],
          },
        },
      });
      try {
        const preview = ui.find("data-routing-preview", "true");
        expect(ui.load).not.toHaveBeenCalled();
        (preview.props["onToggle"] as (e: unknown) => void)({ currentTarget: { open: true } });
        const perf = () => getText(ui.find("data-routing-preview-slot", "perf"));
        await vi.waitFor(() =>
          expect(perf()).toContain("Fallback (antigravity: model_not_advertised)"),
        );
        expect(ui.load).toHaveBeenCalledExactlyOnceWith("antigravity", undefined, false);
        expect(perf()).toContain("antigravity · gemini-4-neon-high (model_not_advertised)");
        expect(perf()).toContain("antigravity · high");
      } finally {
        ui.dispose();
      }
    });

    it.each(["strict", "fallback"] as const)(
      "perf を固定した場合は %s の候補に必要な一覧だけを取得する",
      async (onUnavailable) => {
        const ui = mount({ slotRouteOverrides: { perf: { ...opusPin, onUnavailable } } });
        try {
          const preview = ui.find("data-routing-preview", "true");
          (preview.props["onToggle"] as (e: unknown) => void)({ currentTarget: { open: true } });
          await vi.waitFor(() => expect(ui.load).toHaveBeenCalledWith("claude", undefined, false));
          expect(ui.load.mock.calls.map(([engine]) => engine)).toEqual(
            onUnavailable === "strict" ? ["claude"] : ["claude", "antigravity"],
          );
        } finally {
          ui.dispose();
        }
      },
    );

    it("経路のプレビューに、一覧にないモデルのスキップ理由を表示する", async () => {
      const ui = mount({
        slotRouteOverrides: { implement: { ...opusPin, engine: "codex", model: "gpt-old" } },
      });
      try {
        const preview = ui.find("data-routing-preview", "true");
        (preview.props["onToggle"] as (e: unknown) => void)({ currentTarget: { open: true } });
        expect(getText(preview)).toContain("codex · gpt-old · high");
        expect(getText(preview)).toContain("Pinned slot route");
        await vi.waitFor(() =>
          expect(getText(preview)).toContain("codex · gpt-old (model_not_advertised)"),
        );
        expect(getText(preview)).toContain("Fallback (codex: model_not_advertised)");
      } finally {
        ui.dispose();
      }
    });

    it.each([
      [
        "上限で切れた一覧",
        Array.from({ length: 128 }, (_, i) => ({ id: `m${i}`, label: `M${i}` })),
      ],
      ["会話から補った一覧や旧サーバーの一覧", [{ id: "gpt-live", label: "GPT Live" }]],
    ])("経路判定に使われない%sでは固定を除外せず、選択肢には出す", async (_label, models) => {
      const ui = mount(
        {
          slotRouteOverrides: {
            implement: { ...opusPin, engine: "codex", model: "gpt-old", onUnavailable: "strict" },
          },
        },
        true,
        { codex: { codex: { models } } },
      );
      try {
        const preview = ui.find("data-routing-preview", "true");
        (preview.props["onToggle"] as (e: unknown) => void)({ currentTarget: { open: true } });
        ui.click("data-edit-slot-route", "implement");
        const last = models.at(-1)?.label ?? "";
        await vi.waitFor(() =>
          expect(getText(ui.find("data-slot-route-model", "implement"))).toContain(last),
        );
        expect(getText(preview)).toContain("codex · gpt-old · high");
        expect(getText(preview)).toContain("Pinned slot route");
        expect(getText(preview)).not.toContain("model_not_advertised");
      } finally {
        ui.dispose();
      }
    });

    it("保存できない長さのモデルや強度を一覧から選ぶと、理由を示して保存を止める", async () => {
      const longModel = "m".repeat(129);
      const longEffort = "e".repeat(33);
      const okModel = "m".repeat(128);
      const okEffort = "e".repeat(32);
      const efforts = [longEffort, okEffort];
      const ui = mount({}, true, {
        codex: {
          codex: {
            models: [
              { id: longModel, label: "Too long" },
              { id: okModel, label: "Longest", efforts },
            ],
          },
        },
      });
      const errors = () =>
        collectNodes(ui.root, (n) => hasProp(n, "data-slot-route-error")).map((n) => [
          n.props["data-slot-route-error"],
          n.props["role"],
          getText(n),
        ]);
      const disabled = () => ui.find("data-save-slot-route", "implement").props["disabled"];
      try {
        ui.click("data-edit-slot-route", "implement");
        await vi.waitFor(() =>
          expect(getText(ui.find("data-slot-route-model", "implement"))).toContain("Too long"),
        );
        expect(errors()).toEqual([]);
        ui.choose("model", "implement", longModel);
        expect(errors()).toEqual([["model", "alert", expect.stringContaining("128 characters")]]);
        expect(ui.find("data-slot-route-model", "implement").props["aria-invalid"]).toBe(true);
        expect(disabled()).toBe(true);
        ui.click("data-save-slot-route", "implement");
        expect(ui.onUpdate).not.toHaveBeenCalled();

        ui.choose("model", "implement", okModel);
        expect(errors()).toEqual([]);
        ui.choose("effort", "implement", longEffort);
        expect(errors()).toEqual([["effort", "alert", expect.stringContaining("32 characters")]]);
        expect(disabled()).toBe(true);
        ui.click("data-save-slot-route", "implement");
        expect(ui.onUpdate).not.toHaveBeenCalled();

        ui.choose("effort", "implement", okEffort);
        expect(errors()).toEqual([]);
        ui.click("data-save-slot-route", "implement");
        expect(ui.onUpdate.mock.lastCall?.[0]).toMatchObject({
          slotRouteOverrides: { implement: { model: okModel, effort: okEffort } },
        });
      } finally {
        ui.dispose();
      }
    });

    it.each(["-flag", "bad\u0007id", "m".repeat(129)])(
      "手入力したモデル ID %j は保存できず、空欄ではエラーを出さない",
      (value) => {
        const ui = mount();
        const errors = () => collectNodes(ui.root, (n) => hasProp(n, "data-slot-route-error"));
        try {
          ui.click("data-edit-slot-route", "implement");
          ui.choose("model", "implement", "-custom");
          expect(errors()).toHaveLength(0);
          const custom = ui.find("data-slot-route-custom-model", "implement");
          (custom.props["onInput"] as (e: unknown) => void)({ currentTarget: { value } });
          expect(errors()).toHaveLength(1);
          expect(custom.props["aria-invalid"]).toBe(true);
          expect(ui.find("data-save-slot-route", "implement").props["disabled"]).toBe(true);
          ui.click("data-save-slot-route", "implement");
          expect(ui.onUpdate).not.toHaveBeenCalled();
        } finally {
          ui.dispose();
        }
      },
    );
  });

  it("threads liveManifestSha256ByThread from snapshots and LiveWorkspaceManifestUpdated system events into RightInspector", () => {
    const store = createWorkspaceStore({
      resubscribe: () => {},
      requestBody: () => {},
    });
    const wsRun = makeWorkspaceRun("ws-live-store-1", { threadId: "th-ws-1" });
    const snap: WorkspaceProjectionSnapshot = {
      projectId: "proj-1",
      projects: { "proj-1": makeProject() },
      repositories: {},
      threads: {
        "th-ws-1": makeThread("th-ws-1", { repoId: null }),
      },
      turns: {},
      permissions: {},
      timeline: {},
      items: {},
      workspaceVerificationRuns: { [wsRun.id]: wsRun },
      liveManifestSha256ByThread: { "th-ws-1": wsRun.manifestSha256 },
    };
    store.applyFrame({ t: "snapshot", epoch: "ep-1", seq: 1, state: snap });
    expect(store.state.liveManifestSha256ByThread["th-ws-1"]).toBe(wsRun.manifestSha256);

    const thWs1 = store.state.threads["th-ws-1"];
    const wsRunEntry = store.state.workspaceVerificationRuns[wsRun.id];
    if (!thWs1 || !wsRunEntry) {
      throw new Error("Expected thread and workspaceVerificationRun in store");
    }
    const verified = deriveThreadEvidenceState({
      thread: thWs1,
      repository: undefined,
      verificationSpec: undefined,
      runs: [],
      verdicts: [],
      workspaceRuns: [wsRunEntry],
      liveManifestSha256: store.state.liveManifestSha256ByThread["th-ws-1"],
    });
    expect(verified.status).toBe("workspace_manifest_verified");

    const updatedHash = "f".repeat(64);
    store.applyFrame({
      t: "system",
      event: {
        type: "LiveWorkspaceManifestUpdated",
        threadId: "th-ws-1",
        manifestSha256: updatedHash,
        at: 2_000,
      },
    });
    expect(store.state.liveManifestSha256ByThread["th-ws-1"]).toBe(updatedHash);

    const stale = deriveThreadEvidenceState({
      thread: thWs1,
      repository: undefined,
      verificationSpec: undefined,
      runs: [],
      verdicts: [],
      workspaceRuns: [wsRunEntry],
      liveManifestSha256: store.state.liveManifestSha256ByThread["th-ws-1"],
    });
    expect(stale.status).toBe("workspace_manifest_stale");
  });
});

describe("承認待ちと再起動中断", () => {
  let harness: Awaited<ReturnType<typeof buildUiHarness>>;
  beforeAll(async () => {
    harness = await buildUiHarness();
  });
  it("待ち時間を分単位で表示し、10 分から強調する", () => {
    expect(permissionWait(1, 0)).toEqual({ label: "Waiting <1m", overdue: false });
    expect(permissionWait(100, 180100).label).toBe("Waiting 3m");
    expect(permissionWait(0, 599999)).toEqual({ label: "Waiting 9m", overdue: false });
    expect(permissionWait(0, 600000)).toEqual({ label: "Waiting 10m", overdue: true });
    expect(permissionWait(0, 72 * 60000).label).toBe("Waiting 1h 12m");
  });

  it("Inbox の切替は明示的に信頼された標準モードの実行要求に限定する", async () => {
    const permission: Permission = {
      id: "p1",
      threadId: "t-worker-1",
      turnId: "turn1",
      engineGeneration: 1,
      acpRequestId: "req1",
      toolName: "Bash",
      toolKind: "execute",
      inputSummary: "pnpm test",
      status: "pending",
      trustLevel: "trusted",
      createdAt: 1000,
      resolvedAt: null,
    };
    for (const [expected, thread, request, authContext, project] of [
      [true, makeThread(), permission, LOCAL_AUTH_CONTEXT, makeProject()],
      [false, makeThread(), { ...permission, privileged: true }, LOCAL_AUTH_CONTEXT, makeProject()],
      [
        true,
        makeThread(undefined, { role: "chat", permissionMode: "standard" }),
        permission,
        { mode: "remote", scope: "full" },
        makeProject({ permissionMode: "auto_worktree" }),
      ],
      [false, makeThread(), permission, { mode: "remote", scope: "supervisor" }, makeProject()],
      [
        false,
        makeThread(),
        { ...permission, trustLevel: "untrusted" },
        LOCAL_AUTH_CONTEXT,
        makeProject(),
      ],
      [
        false,
        makeThread(),
        { ...permission, trustLevel: undefined },
        LOCAL_AUTH_CONTEXT,
        makeProject(),
      ],
      [false, makeThread(), { ...permission, toolKind: "edit" }, LOCAL_AUTH_CONTEXT, makeProject()],
      [
        false,
        makeThread(undefined, { role: "coordinator" }),
        permission,
        LOCAL_AUTH_CONTEXT,
        makeProject(),
      ],
      [
        false,
        makeThread(undefined, { readOnly: true }),
        permission,
        LOCAL_AUTH_CONTEXT,
        makeProject(),
      ],
      [
        false,
        makeThread(undefined, { permissionMode: "auto_worktree" }),
        permission,
        LOCAL_AUTH_CONTEXT,
        makeProject(),
      ],
      [
        false,
        makeThread(),
        permission,
        LOCAL_AUTH_CONTEXT,
        makeProject({ permissionMode: "auto_trusted" }),
      ],
    ] as const) {
      const onApproveAndEnableAutoWorktree = vi.fn();
      const mounted = harness.mountInboxPanel({
        activity: {
          ...projectActivity({
            projectId: project.id,
            threads: [thread],
            tasks: [],
            arenas: [],
            proposals: [],
            permissions: [],
            failovers: [],
          }),
          permissions: [request],
        },
        project,
        threads: { [thread.id]: thread },
        permissions: [request],
        conflicts: [],
        engineCircuits: {},
        authContext,
        isConnected: true,
        canResolvePermissions: true,
        canUpdateThreadPermissionMode: true,
        circuitNowMs: 601000,
        onApproveAndEnableAutoWorktree,
      });
      try {
        const card = findOne(mounted.root, (n) =>
          hasProp(n, "data-permission-card", permission.id),
        );
        expect(getText(card)).toContain("Waiting 10m");
        const buttons = collectNodes(card, (n) =>
          hasProp(n, "data-approve-auto-worktree", permission.id),
        );
        expect(buttons).toHaveLength(expected ? 1 : 0);
        if (expected) {
          const button = buttons[0];
          if (!button) throw new Error("Auto (Worktree) の切替がありません");
          const click = button.props["onClick"] as (event: Pick<MouseEvent, "detail">) => void;
          click({ detail: 1 });
          click({ detail: 2 });
          expect(onApproveAndEnableAutoWorktree).toHaveBeenCalledTimes(1);
          expect(onApproveAndEnableAutoWorktree).toHaveBeenCalledWith(permission.id, thread.id);
        }
      } finally {
        mounted.dispose();
      }
    }
  });

  it("未割当フォルダの Decision では supervisor は拒否のみ選べる", () => {
    const project = makeProject();
    const decision = makeDecision("folder", {
      kind: "permission",
      options: [
        { id: "approve", label: "Approve", riskLevel: "medium" },
        { id: "deny", label: "Deny", riskLevel: "low" },
      ],
      evidence: { summary: "folder", escalationReason: { code: "unassigned_local_folder" } },
    });
    for (const scope of ["local", "full", "supervisor"] as const) {
      const onResolveDecision = vi.fn();
      const mounted = harness.mountInboxPanel({
        activity: projectActivity({
          projectId: project.id,
          threads: [],
          tasks: [],
          arenas: [],
          proposals: [],
          permissions: [],
          failovers: [],
          decisions: [decision],
        }),
        project,
        threads: {},
        permissions: [],
        conflicts: [],
        engineCircuits: {},
        authContext:
          scope === "local"
            ? LOCAL_AUTH_CONTEXT
            : { mode: "remote", scope, deviceId: "device", deviceName: "Phone" },
        decisions: [decision],
        isConnected: true,
        canResolvePermissions: true,
        onResolveDecision,
      });
      try {
        const card = findOne(mounted.root, (n) => hasProp(n, "data-decision-card", decision.id));
        for (const id of ["approve", "deny"]) {
          const button = findOne(card, (n) => hasProp(n, "data-decision-option", id));
          expect(button.props["disabled"]).toBe(scope === "supervisor" && id === "approve");
        }
      } finally {
        mounted.dispose();
      }
    }
  });
  it("Routing 提案の差分をスロットごとに示し、1 クリックで適用・却下する", () => {
    const decision = makeDecision("dec-routing", {
      threadId: null,
      reason: "routing_update_proposal",
      riskLevel: "medium",
      question: "server text",
      options: [
        { id: "apply", label: "server apply", riskLevel: "medium", action: "apply" },
        { id: "dismiss", label: "server dismiss", riskLevel: "low", action: "dismiss" },
      ],
      recommendedOptionId: "apply",
      evidence: {
        summary: "Opus handles UI better",
        routingPatch: {
          source: "research",
          summary: "Opus handles UI better",
          updates: [
            {
              slot: "visual",
              target: {
                engine: "claude",
                model: "claude-opus-5-6",
                effort: "high",
                onUnavailable: "strict",
                note: "UI only",
              },
            },
            { slot: "implement", target: null },
            { slot: "chore", target: { engine: "grok", model: null, effort: "low" } },
          ],
        },
      },
    });
    const project = makeProject({
      slotRouteOverrides: {
        implement: {
          engine: "codex",
          model: "gpt-5",
          effort: "low",
          source: "user",
          updatedAt: 1,
        },
      },
    });
    for (const scope of ["local", "full", "supervisor"] as const) {
      const onResolveDecision = vi.fn();
      const mounted = harness.mountInboxPanel({
        activity: projectActivity({
          projectId: project.id,
          threads: [],
          tasks: [],
          arenas: [],
          proposals: [],
          permissions: [],
          failovers: [],
          decisions: [decision],
        }),
        project,
        threads: {},
        permissions: [],
        conflicts: [],
        engineCircuits: {},
        authContext:
          scope === "local"
            ? LOCAL_AUTH_CONTEXT
            : { mode: "remote", scope, deviceId: "device", deviceName: "Phone" },
        decisions: [decision],
        isConnected: true,
        canResolvePermissions: true,
        onResolveDecision,
      });
      try {
        const card = findOne(mounted.root, (n) => hasProp(n, "data-decision-card", decision.id));
        const cell = (side: "before" | "after", slot: string) =>
          findOne(card, (n) => hasProp(n, `data-routing-patch-${side}`, slot));
        expect(collectNodes(card, (n) => hasProp(n, "data-routing-patch-slot"))).toHaveLength(3);
        expect(getText(cell("before", "visual"))).toBe("Preset");
        const after = getText(cell("after", "visual"));
        for (const text of [
          "claude · claude-opus-5-6 · high",
          "Stops if unavailable",
          "From research",
          "UI only",
        ])
          expect(after).toContain(text);
        expect(getText(cell("before", "implement"))).toContain("codex · gpt-5 · low");
        expect(getText(cell("before", "implement"))).toContain("Set by user");
        expect(getText(cell("after", "implement"))).toBe("Preset");
        expect(getText(cell("before", "chore"))).toBe("Preset");
        expect(getText(cell("after", "chore"))).toContain("grok · low");
        expect(collectNodes(card, (n) => hasProp(n, "data-routing-patch-strict"))).toHaveLength(1);
        expect(getText(card)).toContain("Opus handles UI better");
        expect(getText(card)).toContain("Change Worker routing for 3 slots?");
        expect(collectNodes(card, (n) => n.tag === "input")).toHaveLength(0);
        for (const optionId of ["apply", "dismiss"]) {
          const button = findOne(card, (n) => hasProp(n, "data-decision-option", optionId));
          expect(button.props["disabled"]).toBe(scope === "supervisor");
          (button.props["onClick"] as () => void)();
          expect(onResolveDecision).toHaveBeenLastCalledWith({ decisionId: decision.id, optionId });
        }
        expect(collectNodes(card, (n) => hasProp(n, "role", "note"))).toHaveLength(
          scope === "supervisor" ? 1 : 0,
        );
      } finally {
        mounted.dispose();
      }
    }
  });

  it("アーカイブ済み Worker は中断フラグが残っていても再開・会話・差分へのリンクを表示しない", () => {
    const thread = makeThread(undefined, { status: "archived" });
    const mounted = harness.mountTaskBoard({
      tasks: [
        {
          id: "task",
          title: "Test",
          assignedThreadId: thread.id,
          status: "in_progress",
          arenaGroupId: null,
        },
      ],
      repositories: [makeRepo()],
      comparisons: [],
      threads: { [thread.id]: thread },
      threadSummaries: { [thread.id]: { interruptedByRestart: true } },
      prsByThread: {},
      conflictsByThread: {},
      onSelectThread: vi.fn(),
      onOpenThreadDiff: vi.fn(),
    });
    try {
      const card = findOne(mounted.root, (n) => hasProp(n, "data-task-id", "task"));
      expect(getText(card)).toContain(thread.title);
      expect(getText(card)).not.toMatch(/Interrupted|Waiting for approval|Conversation|Changes/);
    } finally {
      mounted.dispose();
    }
  });

  it("進行中の担当 Worker のみ中断と承認待ちを表示し、クリックで移動する", async () => {
    for (const [status, thread, interruptedByRestart, label] of [
      ["in_progress", makeThread(), true, "Interrupted — resume"],
      [
        "in_progress",
        makeThread(undefined, { status: "awaiting_permission" }),
        false,
        "Waiting for approval",
      ],
      ["in_progress", makeThread(), false, null],
      ["in_progress", makeThread(undefined, { status: "running" }), true, null],
      ["in_progress", makeThread(undefined, { role: "coordinator" }), true, null],
      ["review", makeThread(), true, null],
    ] as const) {
      const onSelectThread = vi.fn();
      const mounted = harness.mountTaskBoard({
        tasks: [
          { id: "task", title: "Test", assignedThreadId: thread.id, status, arenaGroupId: null },
        ],
        repositories: [],
        comparisons: [],
        threads: { [thread.id]: thread },
        threadSummaries: { [thread.id]: { interruptedByRestart } },
        prsByThread: {},
        conflictsByThread: {},
        onSelectThread,
      });
      try {
        const badges = collectNodes(
          mounted.root,
          (n) => n.tag === "button" && /Waiting for approval|Interrupted — resume/.test(getText(n)),
        );
        expect(badges).toHaveLength(label ? 1 : 0);
        if (label) {
          const button = findOne(mounted.root, (n) => n.tag === "button" && getText(n) === label);
          (button.props["onClick"] as () => void)();
          expect(onSelectThread).toHaveBeenCalledWith(thread.id);
        }
      } finally {
        mounted.dispose();
      }
    }
  });
});
