import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHAT_SCOPE,
  DEFAULT_DECISION_ON_IDLE,
  type Decision,
  type Elicitation,
  LOCAL_AUTH_CONTEXT,
  normalizeElicitationFormSchema,
  type Project,
  REDACTED_SECRET_PLACEHOLDER,
  type RemoteAuthContext,
  type ServerFrame,
  type Thread,
} from "@anyprojects/contracts";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { describe, expect, it, vi } from "vitest";
import { computePendingPermissionCountsForLoadedProject } from "../src/components/LeftSidebar.js";
import {
  buildElicitationAcceptPayload,
  buildElicitationSteps,
  createElicitationDraftManager,
  createInitialElicitationDraft,
  formatSettledElicitationSummary,
} from "../src/elicitation-form.js";
import { authorizeDecisionForClient } from "../src/evidence.js";
import { nextProjectAction, projectActivity } from "../src/project-activity.js";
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
    name: "Elicitation UI Project",
    defaultCoordinatorEngine: "claude",
    defaultWorkerEngine: "codex",
    autoFailoverEnabled: true,
    maxConcurrentWorkers: 4,
    maxAutonomousTurns: 6,
    worktreeSetupScript: null,
    routingPreset: "balanced",
    requireIndependentReview: true,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeThread(id: string, overrides: Partial<Thread> = {}): Thread {
  return {
    id,
    projectId: "proj-1",
    repoId: null,
    role: "coordinator",
    origin: "primary",
    arenaGroupId: null,
    parentThreadId: null,
    forkFromSeq: null,
    title: "Coordinator",
    preferredEngine: "claude",
    preferredModel: null,
    preferredEffort: null,
    status: "running",
    remindAt: null,
    finishSummary: null,
    finishNextSteps: null,
    latestCheckpointSummary: null,
    latestCheckpointRef: null,
    conflictThreadIds: [],
    revision: 1,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeElicitation(id: string, overrides: Partial<Elicitation> = {}): Elicitation {
  const normalized = normalizeElicitationFormSchema({
    type: "object",
    properties: {
      question_0: {
        type: "string",
        title: "Deployment Target",
        oneOf: [
          {
            const: "staging",
            title: "Staging",
            description: "Deploy to staging cluster",
            _meta: { "_claude/askUserQuestionOption": { preview: "target: staging.us-east" } },
          },
          { const: "prod", title: "Production" },
        ],
      },
      question_0_custom: {
        type: "string",
        title: "Other",
        description: "Custom cluster",
      },
    },
  });
  if (!normalized.ok) {
    throw new Error(normalized.reason);
  }
  return {
    id,
    threadId: "coord-1",
    turnId: "turn-1",
    engineGeneration: 1,
    acpRequestId: "elicit:1",
    toolCallId: "tc-1",
    sourceKind: "ask_user_question",
    delivery: "sync",
    trustLevel: "trusted",
    message: "Which cluster should we target?",
    requestedSchema: normalized.schema,
    hasSecretField: normalized.hasSecretField,
    hasFreeformField: normalized.hasFreeformField,
    autoResolutionAt: null,
    status: "pending",
    deliveryStatus: "pending",
    responseAction: null,
    responseContent: null,
    createdAt: 2000,
    resolvedAt: null,
    ...overrides,
  };
}

let harnessSeq = 0;

async function buildElicitationUiHarness() {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const webRoot = resolve(testDir, "..");
  const dockPath = resolve(webRoot, "src/components/ElicitationPromptDock.tsx");
  const inboxPanelPath = resolve(webRoot, "src/components/InspectorInboxPanel.tsx");
  const universalModuleId = "virtual:test-elicit-universal";
  const resolvedUniversalId = "\0test-elicit-universal";
  const entryModuleId = "virtual:test-elicit-entry";
  const resolvedEntryId = "\0test-elicit-entry";
  const iconStubId = "\0test-elicit-icon-stub";
  const engineBadgeStubId = "\0test-elicit-engine-badge-stub";
  const leftSidebarStubId = "\0test-elicit-left-sidebar-stub";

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
    import { createSignal } from "solid-js";
    import { createComponent, createElement, render as renderProxy } from ${JSON.stringify(universalModuleId)};
    import { ElicitationPromptDock } from ${JSON.stringify(dockPath)};
    import { InspectorInboxPanel } from ${JSON.stringify(inboxPanelPath)};

    function reactiveProps(signal) {
      return new Proxy(
        {},
        {
          get(_target, key) {
            return signal()[key];
          },
          has(_target, key) {
            return key in signal();
          },
        },
      );
    }

    export function mountElicitationDock(props) {
      const root = createElement("div");
      const [state, setState] = createSignal(props);
      const dispose = renderProxy(() => createComponent(ElicitationPromptDock, reactiveProps(state)), root);
      return { root, setState, dispose };
    }

    export function mountInboxPanel(props) {
      const root = createElement("div");
      const [state, setState] = createSignal(props);
      const dispose = renderProxy(() => createComponent(InspectorInboxPanel, reactiveProps(state)), root);
      return { root, setState, dispose };
    }
  `;

  harnessSeq += 1;
  const built = await build({
    root: webRoot,
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser"] },
    plugins: [
      {
        name: `elicit-ui-harness-${harnessSeq}`,
        enforce: "pre",
        resolveId(id) {
          if (id === universalModuleId || id.endsWith(universalModuleId))
            return resolvedUniversalId;
          if (id === entryModuleId || id.endsWith(entryModuleId)) return resolvedEntryId;
          if (id.endsWith("/Icon.js") || id === "./Icon.js") return iconStubId;
          if (id.endsWith("/EngineBadge.js") || id === "./EngineBadge.js") return engineBadgeStubId;
          if (id.endsWith("/LeftSidebar.js") || id === "./LeftSidebar.js") return leftSidebarStubId;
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
              export function ConflictBadge() { return createElement("span"); }
              export function PermissionStatusBadge() { return createElement("span"); }
            `;
          }
          if (id === leftSidebarStubId) {
            return `export function formatReminderTime() { return "soon"; }`;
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
    throw new Error("Expected bundled elicitation UI chunk");
  }
  return (await import(
    `data:text/javascript;base64,${Buffer.from(chunk.code, "utf8").toString("base64")}`
  )) as {
    mountElicitationDock: (props: Record<string, unknown>) => {
      root: TestNode;
      setState: (next: Record<string, unknown>) => void;
      dispose: () => void;
    };
    mountInboxPanel: (props: Record<string, unknown>) => {
      root: TestNode;
      setState: (next: Record<string, unknown>) => void;
      dispose: () => void;
    };
  };
}

describe("Phase 3 Elicitation Form Model, Store, Activity & SolidJS Dock UI", () => {
  it("groups Claude AskUserQuestion custom_answer and Codex user_note companions, validates payloads, and formats settled summaries", () => {
    const normalized = normalizeElicitationFormSchema(
      {
        type: "object",
        properties: {
          question_0: {
            type: "string",
            title: "Auth mode",
            oneOf: [
              { const: "oauth", title: "OAuth 2.0" },
              { const: "apikey", title: "API Key" },
            ],
          },
          question_0_custom: {
            type: "string",
            title: "Other",
          },
          scopes: {
            type: "array",
            title: "Scopes",
            minItems: 1,
            maxItems: 2,
            items: {
              anyOf: [
                { const: "read", title: "Read" },
                { const: "write", title: "Write" },
                { const: "admin", title: "Admin" },
              ],
            },
          },
          scopes_note: {
            type: "string",
            title: "Add a note",
            _meta: { codex: { role: "user_note", questionId: "scopes" } },
          },
          scopes_secret_note: {
            type: "string",
            title: "Secret note",
            _meta: { codex: { role: "user_note", questionId: "scopes", isSecret: true } },
          },
          api_secret: {
            type: "string",
            title: "Client Secret",
            minLength: 6,
          },
          retries: {
            type: "integer",
            title: "Max retries",
            minimum: 1,
            maximum: 5,
            default: 3,
          },
          dry_run: {
            type: "boolean",
            title: "Dry run",
            default: true,
          },
          optional_tags: {
            type: "array",
            title: "Optional tags",
            minItems: 2,
            items: { type: "string", enum: ["alpha", "beta", "gamma"] },
          },
        },
        required: ["scopes", "api_secret"],
      },
      { codex: { fields: { api_secret: { isSecret: true } } } },
    );
    expect(normalized.ok).toBe(true);
    if (!normalized.ok) return;

    const steps = buildElicitationSteps(normalized.schema);
    // 9 raw properties -> 7 steps: question_0_custom and scopes_note are paired as companions,
    // while scopes_secret_note (isSecret: true) stays a standalone masked text step!
    expect(steps.map((s) => s.key)).toEqual([
      "question_0",
      "scopes",
      "scopes_secret_note",
      "api_secret",
      "retries",
      "dry_run",
      "optional_tags",
    ]);
    const secretNoteStep = steps.find((s) => s.key === "scopes_secret_note");
    expect(secretNoteStep?.kind).toBe("text");
    if (secretNoteStep?.kind === "text") {
      expect(secretNoteStep.isSecret).toBe(true);
    }
    // optional_tags has minItems: 2, but is NOT in schema.required -> must remain optional when left empty!
    expect(steps.find((s) => s.key === "optional_tags")?.required).toBe(false);

    const initialDraft = createInitialElicitationDraft(steps);
    expect(initialDraft.numberByKey["retries"]).toBe("3");
    expect(initialDraft.booleanByKey["dry_run"]).toBe(true);

    // Unanswered required steps fail validation
    const invalidRes = buildElicitationAcceptPayload(normalized.schema, steps, initialDraft);
    expect(invalidRes.valid).toBe(false);
    expect(invalidRes.errorsByStepKey["question_0"]).toBeDefined();
    expect(invalidRes.errorsByStepKey["scopes"]).toBeDefined();
    expect(invalidRes.errorsByStepKey["api_secret"]).toBeDefined();

    // Answer with Claude custom "Other" + Codex user_note + secret
    const answeredDraft = {
      ...initialDraft,
      useCustomByKey: { question_0: true },
      companionTextByKey: {
        question_0: "  Passkey WebAuthn  ",
        scopes: "Read + Write only for CI",
      },
      multiByKey: { scopes: ["read", "write"] },
      textByKey: { api_secret: "super-secret-value" },
    };
    const validRes = buildElicitationAcceptPayload(normalized.schema, steps, answeredDraft);
    expect(validRes.valid).toBe(true);
    expect(validRes.containsFreeform).toBe(true);
    expect(validRes.content).toEqual({
      question_0_custom: "Passkey WebAuthn",
      scopes: ["read", "write"],
      scopes_note: "Read + Write only for CI",
      api_secret: "super-secret-value",
      retries: 3,
      dry_run: true,
    });

    // Settled summary masks secret values and shows unconfirmed delivery notice
    const settled = makeElicitation("el-settled", {
      requestedSchema: normalized.schema,
      hasSecretField: true,
      status: "accepted",
      deliveryStatus: "unconfirmed",
      responseAction: "accept",
      responseContent: {
        question_0_custom: "Passkey WebAuthn",
        scopes: ["read", "write"],
        api_secret: REDACTED_SECRET_PLACEHOLDER,
      },
    });
    const summary = formatSettledElicitationSummary(settled);
    expect(summary.statusLabel).toBe("Answered");
    expect(summary.statusTone).toBe("amber");
    expect(summary.deliveryNotice).toContain("Daemon restarted");
    expect(summary.rows).toEqual([
      {
        key: "question_0_custom",
        label: "Other",
        valueText: "Passkey WebAuthn",
        isRedacted: false,
      },
      {
        key: "scopes",
        label: "Scopes",
        valueText: "Read, Write",
        isRedacted: false,
      },
      {
        key: "api_secret",
        label: "Client Secret",
        valueText: REDACTED_SECRET_PLACEHOLDER,
        isRedacted: true,
      },
    ]);
  });

  it("updates SolidJS store via snapshot/delta without touching message streaming text, deduplicates projectActivity attention, and sends ResolveElicitation over WS", () => {
    const sockets: MockWebSocket[] = [];
    const store = createWorkspaceStore({
      resubscribe: () => undefined,
      requestBody: () => undefined,
    });
    const client = createWorkspaceWsClient({
      store,
      url: "ws://127.0.0.1:43120/ws",
      initialProjectId: "proj-1",
      batchStreams: false,
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    const activeSocket = sockets[0];
    if (!activeSocket) throw new Error("Expected MockWebSocket");

    activeSocket.simulateOpen();
    const project = makeProject();
    const coord = makeThread("coord-1");
    const worker = makeThread("worker-btw", {
      role: "worker",
      origin: "btw",
      title: "Side Question Worker",
    });
    const pendingElicit = makeElicitation("el-1", { threadId: "worker-btw" });
    const decision: Decision = {
      id: "decision:elicit:el-1",
      projectId: "proj-1",
      threadId: "worker-btw",
      kind: "question",
      reason: "elicitation",
      status: "pending",
      trustLevel: "trusted",
      sourceRefId: "el-1",
      riskLevel: "low",
      question: pendingElicit.message,
      options: [{ id: "decline", label: "Skip question", riskLevel: "low" }],
      recommendedOptionId: null,
      evidence: null,
      blockingScope: {
        blockedThreadIds: [],
        blockedNodeIds: [],
        continuingCount: 0,
        impactSummary: "Waiting for answer",
      },
      defaultOnIdle: DEFAULT_DECISION_ON_IDLE,
      chosenOptionId: null,
      responseNote: null,
      createdAt: 2000,
      resolvedAt: null,
    };

    activeSocket?.simulateMessage({
      t: "snapshot",
      epoch: "ep-1",
      seq: 1,
      state: {
        projectId: "proj-1",
        projects: { "proj-1": project },
        repositories: {},
        threads: { "coord-1": coord, "worker-btw": worker },
        turns: {},
        permissions: {},
        elicitations: { "el-1": pendingElicit },
        decisions: { [decision.id]: decision },
        timeline: { "coord-1": ["msg-stream"] },
        items: {
          "msg-stream": {
            kind: "message",
            id: "msg-stream",
            threadId: "coord-1",
            turnId: "turn-1",
            role: "assistant",
            status: "streaming",
            text: "Hello ",
          },
        },
        arenas: {},
        sharedContext: { docs: {}, entries: [], proposals: [], overallVersion: 0 },
      },
    });

    expect(store.state.elicitations["el-1"]?.status).toBe("pending");
    expect(store.state.threadSummaries["worker-btw"]?.pendingElicitationCount).toBe(1);

    // Zero-flicker check: stream append + elicitation.upserted delta never disturb items["msg-stream"].text
    activeSocket?.simulateMessage({ t: "stream", mid: "msg-stream", off: 6, text: "world" });
    expect((store.state.items["msg-stream"] as { text: string }).text).toBe("Hello world");

    // Activity deduplicates elicitation + its companion Decision so attention === 1 (not 2)
    const work = projectActivity({
      projectId: "proj-1",
      threads: [coord, worker],
      tasks: [],
      arenas: [],
      proposals: [],
      permissions: [],
      elicitations: Object.values(store.state.elicitations),
      failovers: [],
      decisions: Object.values(store.state.decisions),
    });
    expect(work.attention).toBe(1);
    // Viewing coord-1 surfaces cross-thread NextAction for worker-btw; viewing worker-btw suppresses duplicate NextAction
    expect(nextProjectAction(work, "coord-1")).toMatchObject({
      kind: "question",
      id: "el-1",
      threadId: "worker-btw",
      action: "Answer",
    });
    expect(nextProjectAction(work, "worker-btw")).toBeNull();

    // Sidebar attention counts combine permissions + elicitations
    const sidebarCounts = computePendingPermissionCountsForLoadedProject(
      store.state.permissions,
      store.state.threads,
      "proj-1",
      store.state.elicitations,
    );
    expect(sidebarCounts["worker-btw"]).toBe(1);

    // Send ResolveElicitation via WS client
    const sendRes = client.resolveElicitation({
      projectId: "proj-1",
      elicitationId: "el-1",
      action: "accept",
      content: { question_0: "staging" },
    });
    expect(sendRes.sent).toBe(true);
    expect(store.state.pendingCommands[sendRes.commandId]?.type).toBe("ResolveElicitation");

    const sentFrame = activeSocket?.sent.at(-1) as {
      t: string;
      commandId: string;
      payload: Record<string, unknown>;
    };
    expect(sentFrame).toMatchObject({
      t: "command",
      commandId: sendRes.commandId,
      payload: {
        type: "ResolveElicitation",
        projectId: "proj-1",
        elicitationId: "el-1",
        action: "accept",
        content: { question_0: "staging" },
      },
    });

    // Delta settling elicitation updates summary count to 0 while keeping streamed message text intact
    activeSocket?.simulateMessage({
      t: "delta",
      seq: 2,
      prevSeq: 1,
      ops: [
        {
          op: "elicitation.upserted",
          elicitation: {
            ...pendingElicit,
            status: "accepted",
            deliveryStatus: "delivered",
            responseAction: "accept",
            responseContent: { question_0: "staging" },
            resolvedAt: 2500,
          },
        },
      ],
    });
    expect(store.state.elicitations["el-1"]?.status).toBe("accepted");
    expect(store.state.threadSummaries["worker-btw"]?.pendingElicitationCount).toBeUndefined();
    expect((store.state.items["msg-stream"] as { text: string }).text).toBe("Hello world");

    client.dispose();
  });

  it("mounts ElicitationPromptDock and InspectorInboxPanel in SolidJS: multi-step navigation, custom Other, secret RAM purge on unmount, supervisor lock, and Decision thread jump", async () => {
    const harness = await buildElicitationUiHarness();
    const draftManager = createElicitationDraftManager();
    const resolvedCalls: unknown[] = [];

    const multiSchemaRes = normalizeElicitationFormSchema(
      {
        type: "object",
        properties: {
          question_0: {
            type: "string",
            title: "Environment",
            oneOf: [
              {
                const: "staging",
                title: "Staging",
                _meta: { "_claude/askUserQuestionOption": { preview: "cluster: staging" } },
              },
              { const: "prod", title: "Production" },
            ],
          },
          question_0_custom: {
            type: "string",
            title: "Other",
          },
          deploy_token: {
            type: "string",
            title: "Deploy Token",
          },
        },
        required: ["deploy_token"],
      },
      { codex: { fields: { deploy_token: { isSecret: true } } } },
    );
    if (!multiSchemaRes.ok) throw new Error(multiSchemaRes.reason);

    const secretElicit = makeElicitation("el-multi", {
      requestedSchema: multiSchemaRes.schema,
      hasSecretField: true,
      hasFreeformField: true,
      autoResolutionAt: 15_000,
      trustLevel: "untrusted",
    });

    const supervisorCtx: RemoteAuthContext = {
      mode: "remote",
      deviceId: "dev-sup",
      deviceName: "Phone",
      scope: "supervisor",
    };

    // 1. Mount under remote supervisor -> Submit & Skip are blocked because elicitation has secret & untrusted
    const mounted = harness.mountElicitationDock({
      elicitations: [secretElicit],
      draftManager,
      authContext: supervisorCtx,
      isConnected: true,
      nowMs: 10_000,
      onResolve: (input: unknown) => resolvedCalls.push(input),
    });

    expect(getText(mounted.root)).toContain("Auto-resolves in 5s");
    expect(getText(mounted.root)).toContain("External untrusted turn");
    expect(getText(mounted.root)).toContain("cluster: staging");
    const supAcceptBtn = findOne(mounted.root, (n) =>
      hasProp(n, "data-elicitation-action", "accept"),
    );
    expect(supAcceptBtn.props["disabled"]).toBe(true);
    expect(
      collectNodes(mounted.root, (n) => hasProp(n, "data-elicitation-supervisor-blocked", "true")),
    ).toHaveLength(1);

    // 2. Switch to LOCAL_AUTH_CONTEXT, select custom "Other", switch to Step 2, enter secret, toggle show/hide, and submit
    mounted.setState({
      elicitations: [secretElicit],
      draftManager,
      authContext: LOCAL_AUTH_CONTEXT,
      isConnected: true,
      nowMs: 10_000,
      onResolve: (input: unknown) => resolvedCalls.push(input),
    });

    const customToggle = findOne(mounted.root, (n) =>
      hasProp(n, "data-elicitation-custom-toggle", "question_0"),
    );
    (customToggle.props["onClick"] as () => void)();

    const customInput = findOne(mounted.root, (n) =>
      hasProp(n, "data-elicitation-custom-input", "question_0"),
    );
    (customInput.props["onInput"] as (ev: { currentTarget: { value: string } }) => void)({
      currentTarget: { value: "eu-central-1" },
    });

    const step2Tab = findOne(mounted.root, (n) =>
      hasProp(n, "data-elicitation-step-tab", "deploy_token"),
    );
    (step2Tab.props["onClick"] as () => void)();

    const secretInput = findOne(mounted.root, (n) =>
      hasProp(n, "data-elicitation-input", "deploy_token"),
    );
    expect(secretInput.props["type"]).toBe("password");

    const showSecretBtn = findOne(mounted.root, (n) =>
      hasProp(n, "aria-label", "Show secret value"),
    );
    (showSecretBtn.props["onClick"] as () => void)();
    expect(secretInput.props["type"]).toBe("text");

    (secretInput.props["onInput"] as (ev: { currentTarget: { value: string } }) => void)({
      currentTarget: { value: "sk-live-999" },
    });
    expect(draftManager.size()).toBe(1);

    const acceptBtn = findOne(mounted.root, (n) => hasProp(n, "data-elicitation-action", "accept"));
    (acceptBtn.props["onClick"] as () => void)();

    expect(resolvedCalls).toEqual([
      {
        elicitationId: "el-multi",
        action: "accept",
        content: {
          question_0_custom: "eu-central-1",
          deploy_token: "sk-live-999",
        },
      },
    ]);
    // Secret draft immediately purged from RAM upon submit and unmount
    expect(draftManager.size()).toBe(0);
    mounted.dispose();

    // 3. Verify InspectorInboxPanel elicitation Decision card: "Answer in thread" + supervisor fail-closed authorization
    const elicitDecision: Decision = {
      id: "decision:elicit:el-multi",
      projectId: CHAT_SCOPE,
      threadId: "chat-1",
      kind: "question",
      reason: "elicitation",
      status: "pending",
      trustLevel: "trusted",
      sourceRefId: "el-multi",
      riskLevel: "low",
      question: "Which cluster should we target?",
      options: [{ id: "decline", label: "Skip question", riskLevel: "low" }],
      recommendedOptionId: null,
      evidence: null,
      blockingScope: {
        blockedThreadIds: [],
        blockedNodeIds: [],
        continuingCount: 0,
        impactSummary: "Waiting for answer",
      },
      defaultOnIdle: DEFAULT_DECISION_ON_IDLE,
      chosenOptionId: null,
      responseNote: null,
      createdAt: 2000,
      resolvedAt: null,
    };

    expect(
      authorizeDecisionForClient({
        authContext: supervisorCtx,
        decision: elicitDecision,
        verificationRuns: {},
        elicitations: { "el-multi": secretElicit },
      }).allowed,
    ).toBe(false);

    const chatThread = makeThread("chat-1", { projectId: CHAT_SCOPE, role: "chat" });
    const selectedThreads: string[] = [];
    const onResolveDecision = vi.fn();
    const inbox = harness.mountInboxPanel({
      activity: projectActivity({
        projectId: CHAT_SCOPE,
        threads: [chatThread],
        tasks: [],
        arenas: [],
        proposals: [],
        permissions: [],
        elicitations: [secretElicit],
        failovers: [],
        decisions: [elicitDecision],
      }),
      selectedThread: chatThread,
      threads: { "chat-1": chatThread },
      permissions: [],
      conflicts: [],
      engineCircuits: {},
      localChatsPath: null,
      authContext: LOCAL_AUTH_CONTEXT,
      decisions: [elicitDecision],
      elicitations: { "el-multi": secretElicit },
      isConnected: true,
      isDaemonDraining: false,
      canResolvePermissions: true,
      canAcceptFailover: true,
      canDismissFailover: true,
      canScheduleReminder: true,
      onSelectThread: (tid: string) => selectedThreads.push(tid),
      onSelectArena: () => undefined,
      onOpenThreadDiff: () => undefined,
      onOpenTasksTab: () => undefined,
      onToggleProposals: () => undefined,
      onResolvePermission: () => undefined,
      onBatchResolve: () => undefined,
      onResolveDecision,
      onAcceptFailover: () => undefined,
      onDismissFailover: () => undefined,
      onScheduleReminder: () => undefined,
      onCancelReminder: () => undefined,
    });

    const jumpBtn = findOne(inbox.root, (n) => hasProp(n, "data-elicitation-jump", "el-multi"));
    (jumpBtn.props["onClick"] as () => void)();
    expect(selectedThreads).toEqual(["chat-1"]);

    const skipBtn = findOne(inbox.root, (n) => hasProp(n, "data-decision-option", "decline"));
    (skipBtn.props["onClick"] as () => void)();
    expect(onResolveDecision).toHaveBeenCalledWith({
      decisionId: "decision:elicit:el-multi",
      optionId: "decline",
    });
    inbox.dispose();
  });

  it("re-renders consecutive same-kind steps via keyed Show/Match without stale DOM reuse", async () => {
    const harness = await buildElicitationUiHarness();
    const draftManager = createElicitationDraftManager();
    const resolvedCalls: unknown[] = [];

    const twoSingleSelectRes = normalizeElicitationFormSchema({
      type: "object",
      properties: {
        question_0: {
          type: "string",
          title: "First choice",
          oneOf: [
            { const: "a", title: "Option A" },
            { const: "b", title: "Option B" },
          ],
        },
        question_1: {
          type: "string",
          title: "Second choice",
          oneOf: [
            { const: "x", title: "Option X" },
            { const: "y", title: "Option Y" },
          ],
        },
        pin: {
          type: "integer",
          title: "PIN",
          isSecret: true,
        },
      },
      required: ["question_0", "question_1", "pin"],
    });
    if (!twoSingleSelectRes.ok) throw new Error(twoSingleSelectRes.reason);

    const elicit = makeElicitation("el-two-single", {
      requestedSchema: twoSingleSelectRes.schema,
      hasSecretField: false,
      hasFreeformField: false,
    });

    const mounted = harness.mountElicitationDock({
      elicitations: [elicit],
      draftManager,
      authContext: LOCAL_AUTH_CONTEXT,
      isConnected: true,
      nowMs: 10_000,
      onResolve: (input: unknown) => resolvedCalls.push(input),
    });

    // Step 0 renders ["a", "b"]
    const step0Options = collectNodes(mounted.root, (n) =>
      hasProp(n, "data-elicitation-option"),
    ).map((n) => n.props["data-elicitation-option"]);
    expect(step0Options).toEqual(["a", "b"]);

    const optA = findOne(mounted.root, (n) => hasProp(n, "data-elicitation-option", "a"));
    (optA.props["onClick"] as () => void)();

    // Switch to Step 1 (also single_select!) -> must replace DOM options with ["x", "y"]
    const step1Tab = findOne(mounted.root, (n) =>
      hasProp(n, "data-elicitation-step-tab", "question_1"),
    );
    (step1Tab.props["onClick"] as () => void)();

    const step1Options = collectNodes(mounted.root, (n) =>
      hasProp(n, "data-elicitation-option"),
    ).map((n) => n.props["data-elicitation-option"]);
    expect(step1Options).toEqual(["x", "y"]);

    const optY = findOne(mounted.root, (n) => hasProp(n, "data-elicitation-option", "y"));
    (optY.props["onClick"] as () => void)();

    // Switch to Step 2 (secret integer PIN) -> must mask with type="password" and submit numeric integer
    const pinTab = findOne(mounted.root, (n) => hasProp(n, "data-elicitation-step-tab", "pin"));
    (pinTab.props["onClick"] as () => void)();

    const pinInput = findOne(mounted.root, (n) => hasProp(n, "data-elicitation-input", "pin"));
    expect(pinInput.props["type"]).toBe("password");
    expect(pinInput.props["data-secret-field"]).toBe("true");
    (pinInput.props["onInput"] as (ev: { currentTarget: { value: string } }) => void)({
      currentTarget: { value: "4321" },
    });

    const acceptBtn = findOne(mounted.root, (n) => hasProp(n, "data-elicitation-action", "accept"));
    (acceptBtn.props["onClick"] as () => void)();

    expect(resolvedCalls).toEqual([
      {
        elicitationId: "el-two-single",
        action: "accept",
        content: {
          question_0: "a",
          question_1: "y",
          pin: 4321,
        },
      },
    ]);
    mounted.dispose();
  });
});
