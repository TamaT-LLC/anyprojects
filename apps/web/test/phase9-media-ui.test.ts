import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHAT_SCOPE,
  type ClientFrame,
  DEFAULT_PUSH_SUBSCRIPTION_FILTER,
  EMPTY_TEST_DELTA_SUMMARY,
  LOCAL_AUTH_CONTEXT,
  MAX_E2EE_MEDIA_CHUNK_BYTES,
  MAX_MOBILE_VIDEO_BYTES,
  MEDIA_TICKET_TTL_MS,
  type MediaArtifact,
  type MediaDeliveryMode,
  type MediaTicketTarget,
  type ServerFrame,
  type Thread,
  type ThreadDiffPayload,
  type VerificationRun,
  type WorkspaceProjectionSnapshot,
} from "@anyprojects/contracts";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deriveThreadEvidenceState, type ThreadEvidenceState } from "../src/evidence.js";
import type { createHostRuntime } from "../src/host-runtime.js";
import { parseInlineMarkdown, resolveTurnMediaArtifact } from "../src/markdown.js";
import {
  clearMediaElementSrc,
  createMediaSessionManager,
  type VideoElementLike,
} from "../src/media-session.js";
import type { MobilePushSettings } from "../src/mobile-bridge.js";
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

  simulateClose(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "closed" } as CloseEvent);
  }
}

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function toBase64Url(data: Uint8Array): string {
  return Buffer.from(data).toString("base64url");
}

function ticketTargetId(target: MediaTicketTarget) {
  if (target.kind === "project_file") return target.path;
  return target.kind === "artifact" ? target.artifactId : target.blobOid;
}
function makeArtifact(overrides: Partial<MediaArtifact> = {}): MediaArtifact {
  return {
    id: "art-1",
    projectId: "proj-1",
    repoId: "repo-1",
    threadId: "th-1",
    source: { kind: "turn", turnId: "turn-1" },
    kind: "image",
    relativePath: "artifacts/shot.png",
    label: "Screenshot",
    mimeType: "image/png",
    byteLength: 1024,
    sha256: "a".repeat(64),
    width: 1280,
    height: 720,
    trustLevel: "trusted",
    availability: "available",
    createdAt: 1_000,
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<WorkspaceProjectionSnapshot> = {},
): WorkspaceProjectionSnapshot {
  return {
    projectId: "proj-1",
    projects: {
      "proj-1": {
        id: "proj-1",
        name: "Media Project",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
        autoFailoverEnabled: false,
        maxConcurrentWorkers: 4,
        maxAutonomousTurns: 6,
        worktreeSetupScript: null,
        createdAt: 1000,
        updatedAt: 1000,
      },
    },
    repositories: {},
    threads: {
      "th-1": {
        id: "th-1",
        projectId: "proj-1",
        role: "worker",
        repoId: "repo-1",
        origin: "spawned",
        arenaGroupId: null,
        parentThreadId: null,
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
        latestCheckpointRef: null,
        conflictThreadIds: [],
        revision: 1,
        createdAt: 1000,
        updatedAt: 1000,
      },
    },
    turns: {},
    permissions: {},
    timeline: { "th-1": ["msg-1"] },
    items: {
      "msg-1": {
        kind: "message",
        id: "msg-1",
        threadId: "th-1",
        turnId: "turn-1",
        role: "assistant",
        status: "streaming",
        text: "Streaming response",
      },
    },
    ...overrides,
  };
}

interface TestNode {
  readonly kind: "element" | "text";
  readonly tag?: string;
  readonly props: Record<string, unknown>;
  readonly listeners: Record<string, Array<(ev?: unknown) => void>>;
  text: string;
  src: string;
  open: boolean;
  readonly children: TestNode[];
  parent: TestNode | null;
  setAttribute?: (k: string, v: string) => void;
  removeAttribute?: (k: string) => void;
  hasAttribute?: (k: string) => boolean;
}

function collectNodes(
  node: TestNode,
  predicate: (n: TestNode) => boolean,
  out: TestNode[] = [],
): TestNode[] {
  if (predicate(node)) {
    out.push(node);
  }
  for (const child of node.children) {
    collectNodes(child, predicate, out);
  }
  return out;
}

function collectText(node: TestNode): string {
  if (node.kind === "text") {
    return node.text;
  }
  return node.children.map(collectText).join("");
}

function invokePropOrEvent(node: TestNode, propName: string, ev: unknown = {}): void {
  const fn = node.props[propName] ?? node.props[propName.toLowerCase()];
  if (typeof fn === "function") {
    (fn as (e: unknown) => void)(ev);
  }
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

let uiHarnessCounter = 0;

async function buildPhase9UiHarness() {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const webRoot = resolve(testDir, "..");
  const mediaGalleryPath = resolve(webRoot, "src/components/MediaGallery.tsx");
  const markdownRendererPath = resolve(webRoot, "src/components/MarkdownRenderer.tsx");
  const chatTimelinePath = resolve(webRoot, "src/components/ChatTimeline.tsx");
  const evidenceCardPath = resolve(webRoot, "src/components/EvidenceCard.tsx");
  const diffViewerPath = resolve(webRoot, "src/components/DiffViewer.tsx");
  const universalModuleId = "virtual:test-p9-universal";
  const resolvedUniversalId = "\0test-p9-universal";
  const entryModuleId = "virtual:test-p9-entry";
  const resolvedEntryId = "\0test-p9-entry";
  const iconStubId = "\0test-p9-icon-stub";
  const modelPickerStubId = "\0test-p9-model-picker-stub";
  const compareDialogStubId = "\0test-p9-compare-dialog-stub";
  const shikiClientStubId = "\0test-p9-shiki-stub";

  const universalRendererSource = `
    import { createRenderer } from "solid-js/universal";
    const renderer = createRenderer({
      createElement(tag) {
        const node = {
          kind: "element",
          tag,
          props: {},
          listeners: {},
          text: "",
          open: false,
          children: [],
          parent: null,
          get src() {
            return node.props.src ?? "";
          },
          set src(val) {
            node.props.src = val;
          },
          setAttribute(k, v) {
            node.props[k] = v;
            if (k === "open") node.open = true;
          },
          removeAttribute(k) {
            delete node.props[k];
            if (k === "open") node.open = false;
          },
          hasAttribute(k) {
            return k in node.props;
          },
          addEventListener(type, fn) {
            if (!node.listeners[type]) node.listeners[type] = [];
            node.listeners[type].push(fn);
          },
          removeEventListener(type, fn) {
            if (!node.listeners[type]) return;
            node.listeners[type] = node.listeners[type].filter((x) => x !== fn);
          },
          showModal() {
            node.open = true;
            node.props.open = "";
          },
          close() {
            node.open = false;
            delete node.props.open;
          },
          play() {
            return Promise.resolve();
          },
        };
        return node;
      },
      createTextNode(value) {
        return { kind: "text", props: {}, listeners: {}, text: String(value), src: "", open: false, children: [], parent: null };
      },
      replaceText(node, value) {
        node.text = String(value);
      },
      setProperty(node, name, value) {
        if (value === undefined) {
          delete node.props[name];
        } else {
          node.props[name] = value;
        }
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
    import { createComponent, createElement, render } from ${JSON.stringify(universalModuleId)};
    import { MediaGallery } from ${JSON.stringify(mediaGalleryPath)};
    import { MarkdownRenderer } from ${JSON.stringify(markdownRendererPath)};
    export {setLocalePreference} from ${JSON.stringify(resolve(webRoot, "src/i18n/index.ts"))};
    export { createHostRuntime } from ${JSON.stringify(resolve(webRoot, "src/host-runtime.ts"))};
    import { MobileHostsSheet } from ${JSON.stringify(resolve(webRoot, "src/components/MobileHostsSheet.tsx"))};
    export function mountMobileHostsSheet(props) {
      const root = createElement("div");
      const dispose = render(() => createComponent(MobileHostsSheet, props), root);
      return { root, dispose };
    }

    import { ChatTimeline } from ${JSON.stringify(chatTimelinePath)};
    import { PlanControlContext } from ${JSON.stringify(resolve(webRoot, "src/work-requests.ts"))};
    import { WorkRequestStrip } from ${JSON.stringify(resolve(webRoot, "src/components/WorkRequestStrip.tsx"))};
    export function mountStrip(request, setHold) {
      const root = createElement("div");
      const [dialog, setDialog] = createSignal();
      const dispose = render(() => createComponent(PlanControlContext.Provider, {
        value: { canManage: true, setHold },
        get children() {
          return createComponent(WorkRequestStrip, {
            requests: [request],
            actions: { canManage: true, prs: {}, get dialog() { return dialog() }, setDialog }
          });
        }
      }), root);
      return {root,dispose};
    }
    import { EvidenceCard } from ${JSON.stringify(evidenceCardPath)};
    import { DiffViewer } from ${JSON.stringify(diffViewerPath)};

    import { ArenaPreview } from ${JSON.stringify(resolve(webRoot, "src/components/ArenaPreview.tsx"))};
    export function mountArenaPreview(props) {
      const root = createElement("div");
      const dispose = render(() => createComponent(ArenaPreview, props), root);
      return { root, dispose };
    }

    export function mountMediaGallery(props) {
      const root = createElement("div");
      const [state, setState] = createSignal(props);
      const dispose = render(() => createComponent(MediaGallery, state()), root);
      return { root, setState, dispose };
    }

    export function mountMarkdown(props) {
      const root = createElement("div");
      const [state, setState] = createSignal(props);
      const dispose = render(() => createComponent(MarkdownRenderer, state()), root);
      return { root, setState, dispose };
    }

    export function mountChatTimeline(props) {
      const root = createElement("div");
      const [state, setState] = createSignal(props);
      const dispose = render(() => createComponent(ChatTimeline, state()), root);
      return { root, setState, dispose };
    }

    export function mountEvidenceCard(props) {
      const root = createElement("div");
      const [state, setState] = createSignal(props);
      const dispose = render(() => createComponent(EvidenceCard, state()), root);
      return { root, setState, dispose };
    }

    export function mountDiffViewer(props) {
      const root = createElement("div");
      const [state, setState] = createSignal(props);
      const reactiveProps = new Proxy({}, {
        get(_target, key) {
          return state()[key];
        },
        has(_target, key) {
          return key in state();
        },
        ownKeys() {
          return Reflect.ownKeys(state());
        },
        getOwnPropertyDescriptor(_target, key) {
          return { enumerable: true, configurable: true, value: state()[key] };
        },
      });
      const dispose = render(() => createComponent(DiffViewer, reactiveProps), root);
      return { root, setState, dispose };
    }
  `;

  uiHarnessCounter += 1;
  const tag = String(uiHarnessCounter);

  const built = await build({
    root: webRoot,
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser"] },
    plugins: [
      {
        name: `phase9-ui-harness-${tag}`,
        enforce: "pre",
        resolveId(id) {
          if (id === universalModuleId || id.endsWith(universalModuleId))
            return resolvedUniversalId;
          if (id === entryModuleId || id.endsWith(entryModuleId)) return resolvedEntryId;
          if (id.endsWith("/Icon.js") || id === "./Icon.js") return iconStubId;
          if (id.endsWith("/ModelPicker.js") || id === "./ModelPicker.js") return modelPickerStubId;
          if (id.endsWith("/CompareDialog.js") || id === "./CompareDialog.js") {
            return compareDialogStubId;
          }
          if (id.endsWith("/shiki-client.js") || id === "../shiki-client.js") {
            return shikiClientStubId;
          }
          return null;
        },
        load(id) {
          if (id === resolvedUniversalId) return universalRendererSource;
          if (id === resolvedEntryId) return entrySource;
          if (id === iconStubId) return "export function Icon() { return []; }";
          if (id === modelPickerStubId) return "export function ModelPicker() { return []; }";
          if (id === compareDialogStubId) return "export function CompareDialog() { return []; }";
          if (id === shikiClientStubId) {
            return `
              export function releaseSharedShikiResources() {}
              export function createPlainTokens(lines) { return lines.map((l) => [{ content: l }]); }
              export function getSharedShikiHighlightClient() {
                return {
                  getCachedHighlight: () => null,
                  highlightLines: async (_lang, lines) => lines.map((l) => [{ content: l }]),
                };
              }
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
      sourcemap: false,
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
      lib: {
        entry: entryModuleId,
        formats: ["es"],
      },
    },
  });

  const outputs = Array.isArray(built) ? built : [built];
  const firstOutput = outputs[0];
  if (!firstOutput || !("output" in firstOutput)) {
    throw new Error("Expected Vite RollupOutput");
  }
  const chunk = firstOutput.output.find((item) => item.type === "chunk");
  if (chunk?.type !== "chunk") {
    throw new Error("Expected JS chunk");
  }
  const modUrl = `data:text/javascript;base64,${Buffer.from(chunk.code, "utf8").toString("base64")}`;
  return (await import(modUrl)) as {
    readonly setLocalePreference: (value: "ja" | "en") => void;
    readonly mountArenaPreview: (props: Record<string, unknown>) => {
      root: TestNode;
      dispose: () => void;
    };
    readonly mountMediaGallery: (props: Record<string, unknown>) => {
      root: TestNode;
      setState: (p: Record<string, unknown>) => void;
      dispose: () => void;
    };
    readonly mountMarkdown: (props: Record<string, unknown>) => {
      root: TestNode;
      setState: (p: Record<string, unknown>) => void;
      dispose: () => void;
    };
    readonly createHostRuntime: typeof createHostRuntime;
    readonly mountMobileHostsSheet: (props: Record<string, unknown>) => {
      root: TestNode;
      dispose: () => void;
    };
    readonly mountChatTimeline: (props: Record<string, unknown>) => {
      root: TestNode;
      setState: (p: Record<string, unknown>) => void;
      dispose: () => void;
    };
    readonly mountStrip: (
      request: object,
      setHold: (projectId: string, planId: string, hold: boolean) => void,
    ) => { root: TestNode; dispose: () => void };
    readonly mountEvidenceCard: (props: Record<string, unknown>) => {
      root: TestNode;
      setState: (p: Record<string, unknown>) => void;
      dispose: () => void;
    };
    readonly mountDiffViewer: (props: Record<string, unknown>) => {
      root: TestNode;
      setState: (p: Record<string, unknown>) => void;
      dispose: () => void;
    };
  };
}

const OriginalResizeObserver = globalThis.ResizeObserver;

describe("Phase 9 Web Store, WS Client, MediaSessionManager, and UI", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    if (OriginalResizeObserver === undefined) {
      delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    } else {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  it("依頼行から保留と再開を送り、対象 Worker の判定を日時・ID 順に表示する", async () => {
    const harness = await buildPhase9UiHarness();
    vi.stubGlobal("window", { matchMedia: () => new EventTarget() });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    try {
      const setHold = vi.fn();
      for (const [status, hold] of [
        ["running", false],
        ["running", true],
        ["blocked", true],
      ] as const) {
        const strip = harness.mountStrip(
          {
            id: "request",
            projectId: "p",
            title: "Work",
            threadIds: [],
            arenaIds: [],
            waits: [],
            closeBlockers: ["plan:plan:running"],
            derivedStatus: "running",
            subStatus: "worker",
            planSummary: {
              planId: "plan",
              status,
              hold,
              draining: hold && status === "running",
              approvedShards: 3,
              totalShards: 6,
              usedReviewRounds: 1,
              maxReviewRounds: 2,
            },
          },
          setHold,
        );
        expect(collectText(strip.root)).toContain("Approved 3/6 · Rounds 1/2");
        const button = collectNodes(
          strip.root,
          (n) => n.props["data-request-plan-hold"] === "plan",
        )[0];
        if (!button) throw new Error("保留ボタンがありません");
        invokePropOrEvent(button, "onClick");
        expect(setHold).toHaveBeenLastCalledWith("p", "plan", !hold);
        strip.dispose();
      }
      const approved = {
        id: "b",
        projectId: "proj-1",
        repoId: "repo-1",
        reviewerThreadId: "review",
        targetThreadId: "th-1",
        targetTreeHash: "abcd123456",
        verdict: "approve",
        independence: "independent",
        reviewerFamily: "anthropic",
        summary: "OK",
        findings: [],
        createdAt: 2,
      } as const;
      const evidence = deriveThreadEvidenceState({
        thread: makeSnapshot().threads["th-1"],
        repository: undefined,
        verificationSpec: undefined,
        runs: [],
        verdicts: [
          approved,
          { ...approved, id: "a", verdict: "request_changes", summary: "Fix" },
          { ...approved, id: "other", targetThreadId: "th-2" },
          { ...approved, id: "z", createdAt: 1, verdict: "comment" },
        ],
      });
      expect(evidence.verdictHistory.map((v) => v.id)).toEqual(["a", "b"]);
      const card = harness.mountEvidenceCard({ evidence, isConnected: true });
      const history = collectNodes(
        card.root,
        (n) => n.props["data-evidence-review-rounds"] !== undefined,
      )[0];
      if (!history) throw new Error("レビュー履歴がありません");
      expect(collectText(history)).toMatch(
        /Round 1.*Request Changes.*anthropic.*abcd1234.*Fix.*Round 2.*Approve/s,
      );
      card.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("hydrates mediaArtifacts & mediaDeliveryMode from snapshot and applies recorded/evicted ops without mutating items[mid].text", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const art1 = makeArtifact({ id: "art-1" });
    store.onSnapshot({
      t: "snapshot",
      epoch: "ep-1",
      seq: 1,
      state: makeSnapshot({
        mediaArtifacts: { "art-1": art1 },
        mediaDeliveryMode: "e2ee_chunk",
      }),
    });

    expect(store.state.mediaDeliveryMode).toBe("e2ee_chunk");
    expect(store.state.mediaArtifacts["art-1"]).toEqual(art1);

    const msgBefore = store.state.items["msg-1"];
    expect(msgBefore?.kind === "message" ? msgBefore.text : "").toBe("Streaming response");

    const art2 = makeArtifact({
      id: "art-2",
      kind: "video",
      mimeType: "video/mp4",
      relativePath: "artifacts/demo.mp4",
    });
    const delta1 = store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [
        {
          op: "mediaArtifact.recorded",
          projectId: "proj-1",
          threadId: "th-1",
          artifacts: [art2],
        },
      ],
    });
    expect(delta1).toEqual({ action: "applied", seq: 2 });
    expect(store.state.mediaArtifacts["art-2"]).toEqual(art2);
    expect(store.state.items["msg-1"]).toBe(msgBefore);

    const delta2 = store.onDelta({
      t: "delta",
      prevSeq: 2,
      seq: 3,
      ops: [
        {
          op: "mediaArtifact.evicted",
          projectId: "proj-1",
          artifactIds: ["art-2"],
          evictedAt: 2_000,
          reason: "quota",
        },
      ],
    });
    expect(delta2).toEqual({ action: "applied", seq: 3 });
    expect(store.state.mediaArtifacts["art-2"]?.availability).toBe("evicted");
    expect(store.state.items["msg-1"]).toBe(msgBefore);
  });

  it("handles media WS RPC methods and rejects pending media requests cleanly on close and switchEndpoint", async () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const socket1 = new MockWebSocket("ws://127.0.0.1:43120/ws");
    const socket2 = new MockWebSocket("ws://127.0.0.1:43121/ws");
    let useSecond = false;
    const client = createWorkspaceWsClient({
      store,
      createSocket: () => (useSecond ? socket2 : socket1),
    });

    try {
      socket1.simulateOpen();

      // 1. Ticket RPC
      const ticketPromise = client.requestMediaTicket({ kind: "artifact", artifactId: "art-1" });
      const ticketReq = socket1.sent.at(-1);
      expect(ticketReq?.t).toBe("media.issueTicket");
      if (ticketReq?.t !== "media.issueTicket") throw new Error("Expected media.issueTicket");
      socket1.simulateMessage({
        t: "mediaTicket",
        requestId: ticketReq.requestId,
        url: "http://127.0.0.1:43120/media/art-1?ticket=abc",
        expiresAt: 10_000,
      });
      await expect(ticketPromise).resolves.toMatchObject({
        t: "mediaTicket",
        url: "http://127.0.0.1:43120/media/art-1?ticket=abc",
      });

      // 2. Open / ReadChunk / Close / History RPC
      const openPromise = client.openMediaTransfer("art-2", { preferMp4: true });
      const openReq = socket1.sent.at(-1);
      if (openReq?.t !== "media.open") throw new Error("Expected media.open");
      expect(openReq.preferMp4).toBe(true);
      socket1.simulateMessage({
        t: "mediaOpened",
        requestId: openReq.requestId,
        transferId: "tr-1",
        mimeType: "video/mp4",
        totalBytes: 4,
        sha256: "b".repeat(64),
      });
      await expect(openPromise).resolves.toMatchObject({ transferId: "tr-1" });

      const chunkPromise = client.readMediaChunk("tr-1", 0, 1024);
      const chunkReq = socket1.sent.at(-1);
      if (chunkReq?.t !== "media.readChunk") throw new Error("Expected media.readChunk");
      socket1.simulateMessage({
        t: "mediaChunk",
        requestId: chunkReq.requestId,
        transferId: "tr-1",
        offset: 0,
        dataBase64Url: "AQIDBA",
        eof: true,
      });
      await expect(chunkPromise).resolves.toMatchObject({ eof: true, dataBase64Url: "AQIDBA" });

      expect(client.closeMediaTransfer("tr-1")).toBe(true);
      expect(socket1.sent.at(-1)).toMatchObject({ t: "media.close", transferId: "tr-1" });

      const histArt = makeArtifact({ id: "art-old", createdAt: 500 });
      const histPromise = client.requestMediaHistory("th-1", { beforeCreatedAt: 1_000, limit: 10 });
      const histReq = socket1.sent.at(-1);
      if (histReq?.t !== "media.listHistory") throw new Error("Expected media.listHistory");
      socket1.simulateMessage({
        t: "mediaHistory",
        requestId: histReq.requestId,
        threadId: "th-1",
        artifacts: [histArt],
        hasMore: false,
      });
      await expect(histPromise).resolves.toMatchObject({ hasMore: false, artifacts: [histArt] });
      expect(store.state.mediaArtifacts["art-old"]).toEqual(histArt);

      // 3. Reject pending requests cleanly on socket close
      const pendingOnClose = client.requestMediaTicket({ kind: "artifact", artifactId: "art-x" });
      socket1.simulateClose();
      await expect(pendingOnClose).rejects.toMatchObject({ code: "CONNECTION_CLOSED" });

      // 4. Reject pending requests cleanly on switchEndpoint
      useSecond = true;
      client.switchEndpoint({ url: "ws://127.0.0.1:43121/ws" });
      socket2.simulateOpen();
      const pendingOnSwitch = client.openMediaTransfer("art-y");
      client.switchEndpoint({ url: "ws://127.0.0.1:43122/ws" });
      await expect(pendingOnSwitch).rejects.toMatchObject({ code: "CONNECTION_CLOSED" });
    } finally {
      client.dispose();
    }
  });

  it("enforces INV-MED-003 untrusted gate and direct_http video ticket refresh on expiry", async () => {
    const requestMediaTicket = vi.fn(async () => ({
      url: "http://127.0.0.1:43120/media/art-v?ticket=fresh",
      expiresAt: 60_000,
    }));
    const openMediaTransfer = vi.fn();
    const readMediaChunk = vi.fn();

    const session = createMediaSessionManager({
      getDeliveryMode: () => "direct_http",
      requestMediaTicket,
      openMediaTransfer,
      readMediaChunk,
      closeMediaTransfer: vi.fn(),
    });

    const untrusted = makeArtifact({ id: "art-untrusted", trustLevel: "untrusted" });
    expect(session.hasRevealedArtifacts()).toBe(false);
    expect(session.canAutoLoad(untrusted)).toBe(false);
    const gatedOutcome = await session.loadArtifact(untrusted);
    expect(gatedOutcome).toEqual({ status: "gated" });
    expect(session.hasRevealedArtifacts()).toBe(false);
    expect(requestMediaTicket).not.toHaveBeenCalled();
    expect(openMediaTransfer).not.toHaveBeenCalled();

    // User click reveals untrusted artifact
    const revealedOutcome = await session.loadArtifact(untrusted, { userInitiated: true });
    expect(revealedOutcome).toMatchObject({
      status: "ready",
      url: "http://127.0.0.1:43120/media/art-v?ticket=fresh",
    });
    expect(session.hasRevealedArtifacts()).toBe(true);
    expect(requestMediaTicket).toHaveBeenCalledTimes(1);

    // Direct HTTP video ticket expiry refresh preserves currentTime & !paused
    const listeners = new Map<string, Set<(ev: Event) => void>>();
    const playSpy = vi.fn();
    const videoEl: VideoElementLike = {
      src: "http://127.0.0.1:43120/media/art-v?ticket=expired",
      currentTime: 42.5,
      paused: false,
      play: playSpy,
      addEventListener(type, fn) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
    };

    const refreshed = await session.refreshVideoTicketOnExpiry(videoEl, {
      kind: "artifact",
      artifactId: "art-v",
    });
    expect(refreshed?.url).toBe("http://127.0.0.1:43120/media/art-v?ticket=fresh");
    expect(videoEl.src).toBe("http://127.0.0.1:43120/media/art-v?ticket=fresh");

    // Simulate browser resetting currentTime during src swap before loadedmetadata fires
    videoEl.currentTime = 0;
    for (const fn of Array.from(listeners.get("loadedmetadata") ?? [])) {
      fn({} as Event);
    }
    expect(videoEl.currentTime).toBe(42.5);
    expect(playSpy).toHaveBeenCalledTimes(1);
  });

  it("handles e2ee_chunk rules: <=5MiB image auto-load, >48MiB upfront reject, resumable switchEndpoint, SHA-256, LRU eviction, and disposeAll", async () => {
    const smallImgBytes = new Uint8Array(64).fill(7);
    const smallImgSha = sha256Hex(smallImgBytes);
    const bigVideoBytes = new Uint8Array(MAX_E2EE_MEDIA_CHUNK_BYTES * 2 + 100).fill(9);
    const bigVideoSha = sha256Hex(bigVideoBytes);

    let revokedUrls: string[] = [];
    let blobSeq = 0;
    const currentHost = "host-1";
    const restoreListeners = new Set<() => void>();
    let interruptAtSecondChunk = true;
    const readOffsets: number[] = [];
    const closedTransfers: string[] = [];
    const openedTargets: MediaTicketTarget[] = [];

    const session = createMediaSessionManager({
      getDeliveryMode: () => "e2ee_chunk",
      getHostId: () => currentHost,
      maxImageCacheBytes: 100, // Small LRU ceiling for deterministic image LRU test
      requestMediaTicket: vi.fn(),
      openMediaTransfer: async (artifactId, opts) => {
        if (opts?.target) openedTargets.push(opts.target);
        if (artifactId === "art-img-a") {
          return {
            transferId: "tr-a",
            mimeType: "image/png",
            totalBytes: smallImgBytes.byteLength,
            sha256: smallImgSha,
          };
        }
        if (artifactId === "art-img-b") {
          return {
            transferId: "tr-b",
            mimeType: "image/png",
            totalBytes: smallImgBytes.byteLength,
            sha256: smallImgSha,
          };
        }
        return {
          transferId: `tr-vid-${readOffsets.length}`,
          mimeType: "video/mp4",
          totalBytes: bigVideoBytes.byteLength,
          sha256: bigVideoSha,
        };
      },
      readMediaChunk: async (transferId, offset, length = MAX_E2EE_MEDIA_CHUNK_BYTES) => {
        readOffsets.push(offset);
        if (transferId.startsWith("tr-vid-") && offset > 0 && interruptAtSecondChunk) {
          interruptAtSecondChunk = false;
          const err = new Error("endpoint switched") as Error & { code: string };
          err.code = "CONNECTION_CLOSED";
          throw err;
        }
        const source = transferId.startsWith("tr-vid-") ? bigVideoBytes : smallImgBytes;
        const slice = source.subarray(offset, offset + length);
        return {
          transferId,
          offset,
          dataBase64Url: toBase64Url(slice),
          eof: offset + slice.byteLength >= source.byteLength,
        };
      },
      closeMediaTransfer: (id) => {
        closedTransfers.push(id);
      },
      onConnectionRestored: (cb) => {
        restoreListeners.add(cb);
        return () => {
          restoreListeners.delete(cb);
        };
      },
      createObjectUrl: () => `blob:test-${++blobSeq}`,
      revokeObjectUrl: (url) => {
        revokedUrls.push(url);
      },
    });

    // 1. >48 MiB rejected upfront with zero WS calls
    const oversized = makeArtifact({
      id: "art-huge",
      kind: "video",
      mimeType: "video/mp4",
      byteLength: MAX_MOBILE_VIDEO_BYTES + 1,
    });
    expect(await session.loadArtifact(oversized, { userInitiated: true })).toMatchObject({
      status: "too_large",
    });

    // 2. Trusted image <= 5 MiB auto-loads; LRU evicts oldest when exceeding ceiling
    const imgA = makeArtifact({
      id: "art-img-a",
      byteLength: smallImgBytes.byteLength,
      sha256: smallImgSha,
    });
    const imgB = makeArtifact({
      id: "art-img-b",
      byteLength: smallImgBytes.byteLength,
      sha256: smallImgSha,
    });
    expect(session.canAutoLoad(imgA)).toBe(true);
    const resA = await session.loadArtifact(imgA);
    expect(resA).toEqual({
      status: "ready",
      url: "blob:test-1",
      mimeType: "image/png",
      transcoded: false,
    });
    const resB = await session.loadArtifact(imgB);
    expect(resB).toEqual({
      status: "ready",
      url: "blob:test-2",
      mimeType: "image/png",
      transcoded: false,
    });
    // imgA (64B) + imgB (64B) > 100B -> imgA's blob:test-1 must be revoked via LRU
    expect(revokedUrls).toEqual(["blob:test-1"]);

    // 3. Video requires tap (not auto-loaded), reports progress, and resumes from receivedOffset on switchEndpoint
    const vid = makeArtifact({
      id: "art-vid",
      kind: "video",
      mimeType: "video/mp4",
      byteLength: bigVideoBytes.byteLength,
      sha256: bigVideoSha,
    });
    expect(session.canAutoLoad(vid)).toBe(false);
    expect(await session.loadArtifact(vid)).toEqual({ status: "tap_to_load" });

    const progressUpdates: number[] = [];
    const vidPromise = session.loadArtifact(vid, {
      userInitiated: true,
      onProgress: (p) => progressUpdates.push(p.loadedBytes),
    });
    await flushMicrotasks(10);
    // Transfer paused at offset 32768 after interruption; simulate endpoint reconnect
    expect(session.getActiveTransferOffset("art-vid", bigVideoSha, currentHost)).toBe(
      MAX_E2EE_MEDIA_CHUNK_BYTES,
    );
    for (const cb of restoreListeners) {
      cb();
    }
    const vidResult = await vidPromise;
    expect(vidResult).toMatchObject({ status: "ready", url: "blob:test-3" });
    expect(readOffsets).toContain(MAX_E2EE_MEDIA_CHUNK_BYTES);
    expect(progressUpdates.at(-1)).toBe(bigVideoBytes.byteLength);

    const preview = new AbortController();
    const target = { kind: "project_file", projectId: "p", path: "/repo/clip.mp4" } as const;
    const loaded = await session.loadArtifact(vid, {
      userInitiated: true,
      openTarget: target,
      previewSignal: preview.signal,
    });
    expect(openedTargets).toEqual([target]);
    expect(loaded).toMatchObject({ status: "ready", url: "blob:test-4" });
    preview.abort();
    expect(revokedUrls).toContain("blob:test-4");
    expect(revokedUrls).not.toContain("blob:test-3");
    // 4. disposeAll() clears mounted views and revokes all active Blob URLs
    const clearedViews: string[] = [];
    session.registerMountedView(() => clearedViews.push("cleared"));
    revokedUrls = [];
    session.disposeAll();
    expect(clearedViews).toEqual(["cleared"]);
    expect(revokedUrls).toContain("blob:test-2");
    expect(revokedUrls).toContain("blob:test-3");
    expect(session.getCachedImageCount()).toBe(0);
    expect(session.hasCachedVideo()).toBe(false);
  });

  it("parses ![alt](path) before [label](href) and restricts resolution to matching turn relative paths", () => {
    const tokens = parseInlineMarkdown(
      "Look ![preview](artifacts/shot.png) and ![](empty-alt.webp) and [docs](https://example.com) and ![ext](https://evil.com/x.png)",
    );
    expect(tokens).toEqual([
      { type: "text", value: "Look " },
      { type: "image", alt: "preview", src: "artifacts/shot.png" },
      { type: "text", value: " and " },
      { type: "image", alt: "", src: "empty-alt.webp" },
      { type: "text", value: " and " },
      { type: "link", label: "docs", href: "https://example.com" },
      { type: "text", value: " and " },
      { type: "image", alt: "ext", src: "https://evil.com/x.png" },
    ]);

    const turnArt = makeArtifact({
      id: "art-turn-1",
      source: { kind: "turn", turnId: "turn-1" },
      relativePath: "artifacts/shot.png",
    });
    const otherTurnArt = makeArtifact({
      id: "art-turn-2",
      source: { kind: "turn", turnId: "turn-2" },
      relativePath: "artifacts/other.png",
    });
    expect(
      resolveTurnMediaArtifact([turnArt, otherTurnArt], "turn-1", "./artifacts/shot.png"),
    ).toBe(turnArt);
    expect(
      resolveTurnMediaArtifact([turnArt, otherTurnArt], "turn-1", "artifacts/other.png"),
    ).toBeUndefined();
    expect(
      resolveTurnMediaArtifact([turnArt], "turn-1", "https://evil.com/artifacts/shot.png"),
    ).toBeUndefined();
    expect(resolveTurnMediaArtifact([turnArt], "turn-1", "../artifacts/shot.png")).toBeUndefined();
  });

  it("MobileHostsSheet は両スイッチを縮めず、通知の更新中も OS の警告を保持する", async () => {
    const harness = await buildPhase9UiHarness();
    const settings: MobilePushSettings = {
      enabled: true,
      permissions: false,
      taskCompleted: true,
      errors: false,
      quietHoursEnabled: true,
      quietHoursStart: "21:00",
      quietHoursEnd: "06:00",
      privacyMode: "summary",
      filter: { ...DEFAULT_PUSH_SUBSCRIPTION_FILTER, workerFinished: false },
      osPermission: "denied",
    };
    const host = { hostId: "mobile", hostName: "Mac", hostKeyFingerprint: "test", connected: true };
    let resolveUpdate!: (value: MobilePushSettings) => void;
    const updatePushSettings = vi.fn(
      () =>
        new Promise<MobilePushSettings>((resolve) => {
          resolveUpdate = resolve;
        }),
    );
    const bridge = {
      platform: "ios",
      getHosts: () => [host],
      getActiveHostId: () => host.hostId,
      getActiveRouteLabel: () => null,
      getActiveWsUrl: () => null,
      selectHost: vi.fn(),
      scanPairingQr: vi.fn(),
      removeHost: vi.fn(),
      updateHostSettings: vi.fn(),
      haptic: vi.fn(),
      onDeepLink: vi.fn(),
      onHostStateChanged: () => vi.fn(),
      getPushSettings: () => settings,
      updatePushSettings,
    };
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), {
        crypto: globalThis.crypto,
        __ANYPROJECTS_MOBILE__: bridge,
      }),
    );
    vi.stubGlobal("document", new EventTarget());
    try {
      const runtime = harness.createHostRuntime();
      const { mobile } = runtime;
      const onUpdatePushSettings = vi.fn(mobile.handleMobileUpdatePushSettings);
      const sheet = harness.mountMobileHostsSheet({
        open: true,
        hosts: [host],
        activeHostId: host.hostId,
        get pushSettings() {
          return mobile.mobilePushSettings();
        },
        onUpdatePushSettings,
      });
      try {
        await flushMicrotasks();
        const switches = collectNodes(sheet.root, (n) => n.props["role"] === "switch");
        expect(switches).toHaveLength(2);
        for (const button of switches) {
          expect(button.props["class"]).toContain("shrink-0");
          expect(button.props["class"]).toContain("whitespace-nowrap");
          expect(button.props["class"]).toContain("min-w-13");
          expect(button.parent?.children[0]?.props["class"]).toContain("min-w-0");
        }
        const banner = () =>
          collectNodes(sheet.root, (n) => n.props["data-push-os-permission"] === "denied")[0];
        const original = banner();
        expect(original).toBeDefined();
        const click = (selected: boolean) => {
          const button = collectNodes(sheet.root, (n) => n.props["aria-pressed"] === selected)[0];
          if (!button) throw new Error("通知のプライバシーボタンがありません");
          invokePropOrEvent(button, "onClick");
        };
        for (const privacyMode of ["redacted", "summary"] as const) {
          onUpdatePushSettings.mockClear();
          click(true);
          expect(onUpdatePushSettings).not.toHaveBeenCalled();
          click(false);
          expect(onUpdatePushSettings).toHaveBeenCalledWith(host.hostId, { privacyMode });
          const updated = { ...settings, privacyMode };
          expect(mobile.mobilePushSettings()).toEqual(updated);
          expect(banner()).toBe(original);
          await flushMicrotasks();
          expect(banner()).toBe(original);
          resolveUpdate(updated);
          await flushMicrotasks();
          expect(banner()).toBe(original);
        }
        expect(updatePushSettings).toHaveBeenCalledTimes(2);
      } finally {
        sheet.dispose();
        runtime.dispose();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders MediaGallery, MarkdownRenderer, ChatTimeline, EvidenceCard, and DiffViewer with INV-MED-003 and binary diff panes", async () => {
    globalThis.ResizeObserver = class MockResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;
    const harness = await buildPhase9UiHarness();

    const ticketCalls: unknown[] = [];
    const session = createMediaSessionManager({
      getDeliveryMode: (): MediaDeliveryMode => "direct_http",
      requestMediaTicket: async (target) => {
        ticketCalls.push(target);
        if (target.kind === "artifact" && target.artifactId === "art-transcode") {
          return {
            url: "http://127.0.0.1/media/art-transcode",
            expiresAt: 99_999,
            transcodeStatus: "transcode_unavailable",
          };
        }
        if (target.kind === "diff_blob" && target.blobOid === "oid-lfs") {
          throw new Error("Git LFS pointer cannot be previewed directly");
        }
        const id = ticketTargetId(target);
        return {
          url: `http://127.0.0.1/media/${id}`,
          expiresAt: 99_999,
        };
      },
      openMediaTransfer: vi.fn(),
      readMediaChunk: vi.fn(),
      closeMediaTransfer: vi.fn(),
    });

    // 1. MediaGallery: untrusted gate, evicted, transcode_unavailable, video/audio attrs, Lightbox keyboard nav
    const img1 = makeArtifact({
      id: "art-img-1",
      width: 800,
      height: 600,
      relativePath: "a.png",
      label: "First",
    });
    const img2 = makeArtifact({
      id: "art-img-2",
      width: 640,
      height: 480,
      relativePath: "b.png",
      label: "Second",
    });
    const untrustedImg = makeArtifact({
      id: "art-untrusted",
      trustLevel: "untrusted",
      relativePath: "u.png",
    });
    const evictedVid = makeArtifact({
      id: "art-evicted",
      kind: "video",
      mimeType: "video/mp4",
      availability: "evicted",
    });
    const transcodeVid = makeArtifact({
      id: "art-transcode",
      kind: "video",
      mimeType: "video/webm",
    });
    const okVid = makeArtifact({ id: "art-vid-ok", kind: "video", mimeType: "video/mp4" });
    const okAudio = makeArtifact({ id: "art-aud-ok", kind: "audio", mimeType: "audio/mpeg" });

    vi.stubGlobal("window", { anyprojectsDesktop: { rendererSandboxed: false } });
    const blocked = harness.mountMediaGallery({
      artifacts: [img1, untrustedImg, okVid, okAudio],
      mediaSession: session,
      mediaDeliveryMode: "direct_http",
    });
    try {
      await flushMicrotasks(8);
      for (const result of [
        { kind: "site", entry: "preview.html", srcdoc: "<p>HTML</p>" },
        { kind: "image", entry: "preview.png", dataUrl: "data:image/png;base64,YQ==" },
        undefined,
      ]) {
        const preview = harness.mountArenaPreview({ result, label: "Worker A" });
        try {
          expect(
            collectNodes(preview.root, (n) => n.tag === "iframe" || n.tag === "img"),
          ).toHaveLength(0);
          if (result) expect(collectText(preview.root)).toContain(result.entry);
          else expect(collectNodes(preview.root, (n) => n.tag === "button")).toHaveLength(0);
        } finally {
          preview.dispose();
        }
      }
      expect(collectText(blocked.root)).toContain("a.png");
      expect(
        collectNodes(blocked.root, (n) => ["img", "video", "audio"].includes(n.tag ?? "")),
      ).toHaveLength(0);
      expect(ticketCalls).toHaveLength(0);
    } finally {
      blocked.dispose();
      vi.unstubAllGlobals();
    }
    const gallery = harness.mountMediaGallery({
      artifacts: [img1, img2, untrustedImg, evictedVid, transcodeVid, okVid, okAudio],
      mediaSession: session,
      mediaDeliveryMode: "direct_http",
    });
    await flushMicrotasks(8);

    // Untrusted image must have ZERO ticket requests and render gate button
    expect(ticketCalls).not.toContainEqual({ kind: "artifact", artifactId: "art-untrusted" });
    const gates = collectNodes(
      gallery.root,
      (n) => n.props["data-untrusted-media-gate"] === "true",
    );
    expect(gates).toHaveLength(1);

    // Evicted text & transcode unavailable notice & video/audio attributes
    expect(collectText(gallery.root)).toContain("Evicted (storage limit)");
    expect(collectText(gallery.root)).toContain("ffmpeg not found");

    const videos = collectNodes(gallery.root, (n) => n.tag === "video");
    expect(videos).toHaveLength(1);
    expect(videos[0]?.props["playsinline"]).toBe(true);
    expect(videos[0]?.props["preload"]).toBe("metadata");

    const audios = collectNodes(gallery.root, (n) => n.tag === "audio");
    expect(audios).toHaveLength(1);
    expect(audios[0]?.props["preload"]).toBe("metadata");

    // Click image tile -> opens Lightbox <dialog aria-label="Media preview"> with ArrowRight/ArrowLeft/Escape
    const previewBtn = collectNodes(
      gallery.root,
      (n) => n.props["data-media-preview-trigger"] === "art-img-1",
    )[0];
    if (!previewBtn) throw new Error("Expected previewBtn");
    invokePropOrEvent(previewBtn, "onClick");
    await flushMicrotasks(6);

    const dialog = collectNodes(
      gallery.root,
      (n) => n.tag === "dialog" && n.props["aria-label"] === "Media preview",
    )[0];
    if (!dialog) throw new Error("Expected dialog");
    expect(dialog.open).toBe(true);
    expect(collectText(dialog)).toContain("First");

    invokePropOrEvent(dialog, "onKeyDown", { key: "ArrowRight", preventDefault: vi.fn() });
    await flushMicrotasks(6);
    expect(collectText(dialog)).toContain("Second");

    invokePropOrEvent(dialog, "onKeyDown", { key: "ArrowLeft", preventDefault: vi.fn() });
    await flushMicrotasks(6);
    expect(collectText(dialog)).toContain("First");

    invokePropOrEvent(dialog, "onKeyDown", { key: "Escape", preventDefault: vi.fn() });
    expect(dialog.open).toBe(false);

    // Clicking untrusted gate triggers ticket request
    const gateBtn = gates[0];
    if (!gateBtn) throw new Error("Expected gate button");
    invokePropOrEvent(gateBtn, "onClick");
    await flushMicrotasks(6);
    expect(ticketCalls).toContainEqual({ kind: "artifact", artifactId: "art-untrusted" });
    gallery.dispose();

    // 2. MarkdownRenderer: matched relative image renders inline, external URL renders [Image: alt]
    const md = harness.mountMarkdown({
      text: "Here: ![Local Shot](./a.png) and ![External](https://example.com/x.png)",
      turnId: "turn-1",
      mediaArtifacts: [
        makeArtifact({
          id: "art-md-1",
          source: { kind: "turn", turnId: "turn-1" },
          relativePath: "a.png",
        }),
      ],
      mediaSession: session,
      mediaDeliveryMode: "direct_http",
    });
    await flushMicrotasks(6);
    const mdImgs = collectNodes(md.root, (n) => n.tag === "img");
    expect(mdImgs).toHaveLength(1);
    expect(mdImgs[0]?.props["src"]).toBe("http://127.0.0.1/media/art-md-1");
    expect(collectText(md.root)).toContain("[Image: External]");
    md.dispose();

    // 3. ChatTimeline: renders Turn Media Strip for source.kind === "turn"
    const thread: Thread = {
      id: "th-1",
      projectId: CHAT_SCOPE,
      role: "chat",
      repoId: null,
      origin: "primary",
      arenaGroupId: null,
      parentThreadId: null,
      forkFromSeq: null,
      title: "Chat",
      preferredEngine: "claude",
      preferredModel: null,
      preferredEffort: null,
      status: "idle",
      remindAt: null,
      finishSummary: null,
      finishNextSteps: null,
      latestCheckpointSummary: null,
      latestCheckpointRef: null,
      conflictThreadIds: [],
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const baseTimelineProps: Record<string, unknown> = {
      activity: {
        tasks: [],
        independent: [],
        comparing: [],
        ready: [],
        permissions: [],
        privilegedCommands: [],
        pendingPrivileged: [],
        attention: 0,
        byId: new Map(),
        arenaIds: new Set(),
        manualWorkerCount: 0,
      },
      onOpenPanel: vi.fn(),
      onSelectArena: vi.fn(),
      onOpenDiff: vi.fn(),
      onSelectThread: vi.fn(),
      showApprovalNotice: false,
      startingComparison: false,
      onReconnect: vi.fn(),
      thread,
      threads: { "th-1": thread },
      activeTurn: undefined,
      itemIds: ["m1"],
      items: {
        m1: {
          kind: "message",
          id: "m1",
          threadId: "th-1",
          turnId: "turn-9",
          role: "assistant",
          status: "complete",
          text: "See ![TurnImg](shot.png)",
        },
      },
      pendingMessageIds: new Set(),
      safeMode: { active: false },
      engineCircuits: {},
      autonomousPaused: false,
      autonomousTurnsSinceUser: 0,
      autonomousPauseReason: null,
      lastError: null,
      isConnected: true,
      focusComposer: false,
      onComposerFocused: vi.fn(),
      hasProjectGoal: false,
      loadingProject: false,
      repositories: [],
      onSendPrompt: vi.fn(),
      onBtwRequested: vi.fn(),
      onForkThread: vi.fn(),
      onStartArena: vi.fn(),
      onCancelTurn: vi.fn(),
      modelHistory: { connected: true, recent: [], load: async () => ({}) },
      switchingModel: false,
      onSwitchEngine: vi.fn(),
      onResumeAutonomousLoop: vi.fn(),
      onDismissError: vi.fn(),
      mediaArtifacts: {
        "art-t9": makeArtifact({
          id: "art-t9",
          threadId: "th-1",
          source: { kind: "turn", turnId: "turn-9" },
          relativePath: "shot.png",
        }),
      },
      mediaDeliveryMode: "direct_http",
      mediaSession: session,
    };
    const sent = vi.fn(() => true);
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const item = {
      name: "paste.png",
      mimeType: "image/png",
      id: "att",
      byteLength: 3,
      sha256: "a".repeat(64),
      kind: "image",
    };
    const transfer = vi.fn(async () => ({ item }));
    const attached = harness.mountChatTimeline({
      ...baseTimelineProps,
      thread: { ...thread, role: "chat" },
      onSendPrompt: sent,
      transfer,
      items: {
        m1: {
          kind: "message",
          id: "m1",
          threadId: "th-1",
          turnId: "turn-9",
          role: "user",
          text: "",
          status: "complete",
          attachments: [{ ...item, kind: "file", name: "safe.svg", mimeType: "image/svg+xml" }],
        },
      },
    });
    try {
      const find = (label: string) =>
        collectNodes(attached.root, (n) => n.props["aria-label"] === label)[0];
      const textarea = collectNodes(attached.root, (n) => n.tag === "textarea")[0];
      const root = collectNodes(attached.root, (n) =>
        String(n.props["class"]).includes("ap-chat"),
      )[0];
      if (!root || !textarea) throw new Error("入力欄なし");
      expect(collectText(attached.root)).toContain("safe.svg");
      expect(find("Download safe.svg")?.tag).toBe("button");
      harness.setLocalePreference("ja");
      expect(find("safe.svg をダウンロード")?.tag).toBe("button");
      expect(find("メッセージ")).toBe(textarea);
      expect(find("送信")?.tag).toBe("button");
      harness.setLocalePreference("en");
      expect(find("Message")).toBe(textarea);
      expect(find("Send")?.tag).toBe("button");
      const file = new File(["abc"], item.name, { type: item.mimeType });
      const preventDefault = vi.fn();
      invokePropOrEvent(textarea, "onPaste", {
        clipboardData: { files: [], items: [], getData: () => "" },
        preventDefault,
      });
      expect(preventDefault).not.toHaveBeenCalled();
      const paste = (text: string) => ({
        clipboardData: {
          files: [file],
          getData: (type: string) => (type === "text/plain" ? text : ""),
        },
        preventDefault,
      });
      invokePropOrEvent(textarea, "onPaste", paste("A1\tB1"));
      for (const blocked of [
        { startingChat: true },
        { canControlThread: false },
        { composerBlockedReason: "blocked" },
      ]) {
        const disabled = harness.mountChatTimeline({ ...baseTimelineProps, transfer, ...blocked });
        try {
          const input = collectNodes(disabled.root, (n) => n.tag === "textarea")[0];
          if (!input) throw new Error("入力欄なし");
          invokePropOrEvent(input, "onPaste", paste(""));
        } finally {
          disabled.dispose();
        }
      }
      await flushMicrotasks();
      expect(preventDefault).not.toHaveBeenCalled();
      expect(transfer).not.toHaveBeenCalled();
      const syncing = harness.mountChatTimeline({
        ...baseTimelineProps,
        transfer,
        isConnected: false,
      });
      try {
        const input = collectNodes(syncing.root, (n) => n.tag === "textarea")[0];
        if (!input) throw new Error("入力欄なし");
        invokePropOrEvent(input, "onPaste", paste(""));
        await flushMicrotasks();
        expect(preventDefault).toHaveBeenCalledTimes(1);
        expect(collectText(syncing.root)).toContain("Waiting for sync…");
        expect(
          collectNodes(syncing.root, (n) => n.props["aria-label"] === "Send")[0]?.props.disabled,
        ).toBe(true);
        expect(transfer).not.toHaveBeenCalled();
      } finally {
        syncing.dispose();
      }
      preventDefault.mockClear();
      invokePropOrEvent(textarea, "onPaste", paste(""));
      expect(preventDefault).toHaveBeenCalledTimes(1);
      await flushMicrotasks(30);
      const remove = find("Remove paste.png");
      if (!remove) throw new Error("削除ボタンなし");
      invokePropOrEvent(remove, "onClick");
      expect(revoke).toHaveBeenCalled();
      invokePropOrEvent(root, "onDrop", {
        dataTransfer: { types: ["Files"], files: Array(11).fill(file) },
        preventDefault,
      });
      expect(collectText(attached.root)).toContain("10件");
      invokePropOrEvent(root, "onDrop", {
        dataTransfer: { types: ["Files"], files: [file] },
        preventDefault,
      });
      await flushMicrotasks(30);
      transfer.mockRejectedValueOnce(new Error("送信失敗"));
      invokePropOrEvent(textarea, "onPaste", paste(""));
      await flushMicrotasks(30);
      expect(collectText(attached.root)).toContain("送信失敗");
      expect(
        collectNodes(attached.root, (n) => n.props["aria-label"] === "Remove paste.png"),
      ).toHaveLength(1);
      const submit = find("Send");
      if (!submit) throw new Error("送信ボタンなし");
      invokePropOrEvent(submit, "onClick");
      expect(sent).toHaveBeenCalledWith("", [item]);
      expect(find("Remove paste.png")).toBeUndefined();
    } finally {
      attached.dispose();
      revoke.mockRestore();
    }
    for (const [role, projectId, disabled] of [
      ["coordinator", "p", false],
      ["worker", "p", false],
      ["chat", "p", false],
      ["chat", CHAT_SCOPE, false],
      ["worker", "p", true],
      ["coordinator", "p", true],
    ] as const) {
      const onUpdateProjectSettings = vi.fn();
      const onUpdateThreadPermissionMode = vi.fn();
      const mounted = harness.mountChatTimeline({
        ...baseTimelineProps,
        thread: { ...thread, role, projectId },
        project: projectId === CHAT_SCOPE ? undefined : { permissionMode: "auto_worktree" },
        onUpdateProjectSettings,
        onUpdateThreadPermissionMode,
        canUpdateThreadPermissionMode: !disabled,
        canUpdateProjectSettings: !disabled,
      });
      try {
        const mode = collectNodes(
          mounted.root,
          (n) => n.props["aria-label"] === "Tool execution permissions",
        )[0];
        if (!mode) throw new Error("Permission mode missing");
        expect(!!mode.props["disabled"]).toBe(disabled);
        const inherits = role !== "coordinator" && projectId !== CHAT_SCOPE;
        expect(collectText(mode).includes("Use project default")).toBe(inherits);
        expect(collectText(mode)).toContain("Standard: ask as needed");
        expect(collectText(mode)).toContain("Auto: local commands");
        expect(collectText(mode)).toContain("Auto: all permitted tools");
        const hint = collectNodes(
          mounted.root,
          (n) => n.tag === "p" && n.props["id"] === mode.props["aria-describedby"],
        )[0];
        if (!hint) throw new Error("Permission description missing");
        expect(collectText(hint)).toContain(
          projectId === CHAT_SCOPE ? "usual approval rules" : "For trusted requests",
        );
        expect(collectText(hint).includes("Auto: local commands")).toBe(inherits);
        const change = mode.props["onChange"] as (e: unknown) => void;
        change({ currentTarget: { value: "auto_trusted" } });
        if (disabled) {
          expect(onUpdateProjectSettings).not.toHaveBeenCalled();
          expect(onUpdateThreadPermissionMode).not.toHaveBeenCalled();
        } else if (role === "coordinator")
          expect(onUpdateProjectSettings).toHaveBeenCalledWith({ permissionMode: "auto_trusted" });
        else expect(onUpdateThreadPermissionMode).toHaveBeenCalledWith(thread.id, "auto_trusted");
      } finally {
        mounted.dispose();
      }
    }
    for (const extra of [
      { newChat: true },
      { isConnected: false },
      { thread: { ...thread, readOnly: true } },
    ]) {
      const locked = harness.mountChatTimeline({
        ...baseTimelineProps,
        canUpdateThreadPermissionMode: true,
        onUpdateThreadPermissionMode: vi.fn(),
        ...extra,
      });
      try {
        const modes = collectNodes(
          locked.root,
          (n) => n.props["aria-label"] === "Tool execution permissions",
        );
        if (extra.thread) expect(modes).toHaveLength(0);
        else expect(modes[0]?.props["disabled"]).toBe(true);
      } finally {
        locked.dispose();
      }
    }
    const permission = {
      id: "active",
      threadId: thread.id,
      status: "pending",
      toolKind: "execute",
      toolName: "Bash",
      inputSummary: "pnpm test",
      createdAt: 1000,
      trustLevel: "trusted",
    };
    const onApproveAndEnableAutoWorktree = vi.fn();
    const approval = harness.mountChatTimeline({
      ...baseTimelineProps,
      activity: {
        ...(baseTimelineProps["activity"] as object),
        permissions: [permission, { ...permission, id: "other", threadId: "other" }],
      },
      authContext: LOCAL_AUTH_CONTEXT,
      canResolvePermissions: true,
      canUpdateThreadPermissionMode: true,
      circuitNowMs: 181000,
      onApproveAndEnableAutoWorktree,
    });
    try {
      expect(collectNodes(approval.root, (n) => !!n.props["data-permission-card"])).toHaveLength(1);
      expect(collectText(approval.root)).toContain("Waiting 3m");
      const button = collectNodes(
        approval.root,
        (n) => n.props["data-approve-auto-worktree"] === "active",
      )[0];
      if (!button) throw new Error("Auto (Worktree) の切替がありません");
      (button.props["onClick"] as (event: Pick<MouseEvent, "detail">) => void)({ detail: 0 });
      expect(onApproveAndEnableAutoWorktree).toHaveBeenCalledWith(permission.id, thread.id);
    } finally {
      approval.dispose();
    }

    const ownCommand = {
      threadId: thread.id,
      operationId: "privileged-1",
      status: "awaiting_approval",
      argv: ["/usr/bin/true"],
    };
    const workerCommand = { ...ownCommand, threadId: "other-worker", operationId: "privileged-2" };
    for (const commands of [
      [ownCommand],
      [workerCommand],
      [{ ...ownCommand, status: "started" }, workerCommand],
      [{ ...ownCommand, status: "approved" }, workerCommand],
      [ownCommand, workerCommand],
    ]) {
      const coordinator = harness.mountChatTimeline({
        ...baseTimelineProps,
        thread: { ...thread, role: "coordinator" },
        showApprovalNotice: true,
        activity: {
          ...(baseTimelineProps["activity"] as object),
          privilegedCommands: commands,
          pendingPrivileged: commands.filter((c) => c.status === "awaiting_approval"),
        },
      });
      try {
        const own =
          commands.some((c) => c.threadId === thread.id) &&
          (commands.includes(workerCommand) || ownCommand.status !== "awaiting_approval");
        const notices = collectNodes(coordinator.root, (n) => !!n.props["data-privileged-notice"]);
        expect(notices.map((n) => n.props["data-privileged-notice"])).toEqual(
          own ? [ownCommand.operationId] : [],
        );
        const actions = collectNodes(
          coordinator.root,
          (n) => n.props["data-priority"] === "privileged",
        );
        expect(actions).toHaveLength(
          commands.some((c) => c.status === "awaiting_approval") ? 1 : 0,
        );
        if (own) {
          expect(notices[0]?.parent?.props["class"]).toBe("ap-privileged-notice-wrap");
          expect(notices[0]?.props["class"]).toContain("w-full");
          expect(notices[0]?.props["class"]).not.toContain("mx-4");
        }
      } finally {
        coordinator.dispose();
      }
    }

    for (const busy of [
      { newChat: true, startingChat: true },
      { turnPending: true },
      { activeTurn: { id: "busy", threadId: thread.id, status: "streaming" } },
    ]) {
      const send = vi.fn();
      const onDraftChange = vi.fn();
      const chat = harness.mountChatTimeline({
        ...baseTimelineProps,
        ...busy,
        thread: { ...thread, role: "chat" },
        draft: "Draft a travel itinerary",
        onDraftChange,
        onSendPrompt: send,
      });
      try {
        const button = collectNodes(chat.root, (n) => n.props["aria-label"] === "Send")[0];
        if (!button) throw new Error("送信ボタンなし");
        const canQueue = "activeTurn" in busy;
        expect(button.props["disabled"]).toBe(!canQueue);
        if (canQueue) expect(button.props["data-send-mode"]).toBe("queue");
        invokePropOrEvent(button, "onClick", {});
        const textarea = collectNodes(chat.root, (n) => n.tag === "textarea")[0];
        if (!textarea) throw new Error("入力欄なし");
        expect(textarea.props["disabled"]).toBeFalsy();
        invokePropOrEvent(textarea, "onInput", {
          currentTarget: { value: "edited" },
          target: { value: "edited" },
        });
        expect(onDraftChange).toHaveBeenCalledWith("edited");
        const preventDefault = vi.fn();
        invokePropOrEvent(textarea, "onKeyDown", { key: "Enter", preventDefault });
        expect(preventDefault).toHaveBeenCalled();
        if (canQueue) expect(send).toHaveBeenCalledWith("Draft a travel itinerary");
        else expect(send).not.toHaveBeenCalled();
      } finally {
        chat.dispose();
      }
    }

    const interrupt = vi.fn(() => true);
    const runningCoordinator = harness.mountChatTimeline({
      ...baseTimelineProps,
      thread: { ...thread, role: "coordinator" },
      activeTurn: { id: "busy", threadId: thread.id, status: "streaming" },
      turnPending: false,
      draft: "Change the plan",
      onSendPrompt: interrupt,
    });
    try {
      const textarea = collectNodes(runningCoordinator.root, (n) => n.tag === "textarea")[0];
      if (!textarea) throw new Error("入力欄なし");
      invokePropOrEvent(textarea, "onKeyDown", { key: "Enter", preventDefault: vi.fn() });
      expect(interrupt).toHaveBeenCalledExactlyOnceWith("Change the plan");
    } finally {
      runningCoordinator.dispose();
    }

    for (const [status, errorKind, marker] of [
      ["failed", "UnknownEngineError", "data-turn-retry-button"],
      ["completed", null, "data-turn-retry-button"],
      ["interrupted", "daemon_restart", "data-turn-resume-button"],
    ] as const) {
      for (const turnPending of [false, true]) {
        const chat = harness.mountChatTimeline({
          ...baseTimelineProps,
          thread: { ...thread, role: "chat" },
          activeTurn: { id: "ended", threadId: thread.id, status, errorKind, startedAt: 1 },
          itemIds: ["u"],
          items: {
            u: {
              kind: "message",
              id: "u",
              threadId: thread.id,
              turnId: "ended",
              role: "user",
              status: "complete",
              text: "again",
            },
          },
          turnPending,
        });
        try {
          const button = collectNodes(chat.root, (n) => n.props[marker] === "true")[0];
          if (!button) throw new Error(`${status} の再試行ボタンなし`);
          expect(button.props["disabled"]).toBe(turnPending);
        } finally {
          chat.dispose();
        }
      }
    }

    const timeline = harness.mountChatTimeline(baseTimelineProps);
    await flushMicrotasks(6);
    const strips = collectNodes(
      timeline.root,
      (n) => n.tag === "section" && n.props["aria-label"] === "Turn Media Strip",
    );
    expect(strips).toHaveLength(1);
    expect(
      collectNodes(timeline.root, (n) => n.props["data-turn-failure-alert"] === "true"),
    ).toHaveLength(0);

    timeline.dispose();

    // Coordinator and worker threads also render the failed-turn alert with errorDetail.
    const failedTurn = {
      id: "turn-failed",
      threadId: "th-1",
      engineSessionId: null,
      triggerKind: "user",
      trustLevel: "trusted",
      status: "failed",
      ordinal: 2,
      startCheckpointRef: null,
      endCheckpointRef: null,
      errorKind: "UnknownEngineError",
      errorDetail: 'ACP request "session/prompt" timed out after 120000ms',
      startedAt: 2,
      endedAt: 3,
    } as const;
    const coordTimeline = harness.mountChatTimeline({
      ...baseTimelineProps,
      thread: { ...thread, role: "coordinator" },
      activeTurn: failedTurn,
      newChat: false,
    });
    await flushMicrotasks(4);
    const coordAlerts = collectNodes(
      coordTimeline.root,
      (n) => n.props["data-turn-failure-alert"] === "true",
    );
    expect(coordAlerts).toHaveLength(1);
    expect(coordAlerts[0]?.props["role"]).toBe("alert");
    expect(coordAlerts[0]?.props["class"]).toContain("ap-chat-measure");
    expect(collectText(coordAlerts[0] as TestNode)).toContain("timed out after 120000ms");
    expect(collectText(coordAlerts[0] as TestNode)).toContain("Couldn’t get a response.");
    coordTimeline.dispose();

    const onRetry = vi.fn();
    const userMessage = {
      kind: "message",
      id: "u1",
      threadId: thread.id,
      turnId: failedTurn.id,
      role: "user",
      status: "complete",
      text: "Check the build",
    };
    const timeoutTimeline = harness.mountChatTimeline({
      ...baseTimelineProps,
      thread: { ...thread, role: "coordinator" },
      activeTurn: {
        ...failedTurn,
        errorKind: "TimeoutError",
        errorDetail: "No response from claude for 180 seconds.",
      },
      itemIds: ["u1", "u2"],
      items: {
        u1: userMessage,
        u2: { ...userMessage, id: "u2", turnId: "other", text: "Unrelated" },
      },
      onSendPrompt: onRetry,
    });
    await flushMicrotasks(4);
    const alerts = collectNodes(timeoutTimeline.root, (n) =>
      Boolean(
        n.props["data-turn-failure-alert"] ||
          n.props["data-empty-turn-alert"] ||
          n.props["data-turn-interrupted-alert"],
      ),
    );
    expect(alerts).toHaveLength(1);
    const alertText = collectText(alerts[0] as TestNode);
    expect(alertText).toContain("Timed out waiting for response.");
    expect(alertText).toContain("No response from claude for 180 seconds.");
    expect(alertText).not.toContain("Couldn’t get a response.");
    const retries = collectNodes(
      timeoutTimeline.root,
      (n) => n.props["data-turn-retry-button"] === "true",
    );
    expect(retries).toHaveLength(1);
    const retry = retries[0];
    if (!retry) throw new Error("Expected Retry button");
    expect(retry.props["disabled"]).toBeFalsy();
    expect(onRetry).not.toHaveBeenCalled();
    invokePropOrEvent(retry, "onClick");
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledWith(userMessage.text);
    timeoutTimeline.dispose();

    const workerTimeline = harness.mountChatTimeline({
      ...baseTimelineProps,
      thread: { ...thread, role: "worker" },
      activeTurn: failedTurn,
      newChat: false,
    });
    await flushMicrotasks(4);
    expect(
      collectNodes(workerTimeline.root, (n) => n.props["data-turn-failure-alert"] === "true"),
    ).toHaveLength(1);
    workerTimeline.dispose();

    const newChatTimeline = harness.mountChatTimeline({
      ...baseTimelineProps,
      thread: { ...thread, role: "coordinator" },
      activeTurn: failedTurn,
      newChat: true,
    });
    await flushMicrotasks(4);
    expect(
      collectNodes(newChatTimeline.root, (n) => n.props["data-turn-failure-alert"] === "true"),
    ).toHaveLength(0);
    newChatTimeline.dispose();

    // 4. EvidenceCard: renders <section aria-label="Captured Media"> above log digest
    const failedRun: VerificationRun = {
      id: "run-media-1",
      projectId: "proj-1",
      repoId: "repo-1",
      threadId: "th-1",
      turnId: "turn-1",
      specHash: "a".repeat(64),
      baseRef: "main",
      baseSha: "1".repeat(40),
      mergedTreeHash: "2".repeat(40),
      headTreeHash: "3".repeat(40),
      verifiedCommitSha: null,
      checkpointRef: "refs/cp/1",
      requestedScope: "full_adoptable",
      status: "failed",
      failureKind: "command_exit",
      failedCommandId: "playwright",
      exitCode: 1,
      errorKind: null,
      executedCommandIds: ["playwright"],
      testDelta: EMPTY_TEST_DELTA_SUMMARY,
      conflictingFiles: [],
      adoptable: false,
      logBlobSha256: null,
      logDigest: "test failed",
      sandboxMode: "os_sandbox",
      envFingerprint: null,
      harvestWarnings: ["Skipped SVG screenshot"],
      startedAt: 100,
      endedAt: 200,
    };
    const evidenceState: ThreadEvidenceState = {
      status: "failed",
      badgeLabel: "Failed",
      isNonGit: false,
      hasConfiguredSpec: true,
      latestRun: failedRun,
      latestWorkspaceRun: null,
      verdictHistory: [],
      latestVerdict: null,
      verdictMatchesLatestTree: false,
      isStale: false,
      staleReasons: [],
      flakySummary: null,
      redGreenProof: null,
      adoptAllowed: false,
      adoptDisabledReason: "Failed",
    };
    const evCard = harness.mountEvidenceCard({
      threadId: "th-1",
      evidence: evidenceState,
      isConnected: true,
      mediaArtifacts: [
        makeArtifact({
          id: "art-ver-1",
          source: { kind: "repository_verification", runId: "run-media-1" },
          relativePath: "test-results/fail.png",
        }),
      ],
      mediaSession: session,
      mediaDeliveryMode: "direct_http",
    });
    await flushMicrotasks(6);
    const capturedSections = collectNodes(
      evCard.root,
      (n) => n.tag === "section" && n.props["aria-label"] === "Captured Media",
    );
    expect(capturedSections).toHaveLength(1);
    const capturedSection = capturedSections[0];
    if (!capturedSection) throw new Error("Expected Captured Media section");
    expect(collectText(capturedSection)).toContain("Skipped SVG screenshot");
    evCard.dispose();

    // 5. DiffViewer: Before/After comparison, renamed oldPath on Before, added single pane, SVG excluded, LFS notice
    const diffPayload: ThreadDiffPayload = {
      repoId: "repo-1",
      threadId: "th-1",
      baseCommit: "1".repeat(40),
      headRef: "HEAD",
      truncated: false,
      files: [
        {
          path: "assets/new-name.png",
          oldPath: "assets/old-name.png",
          status: "renamed",
          additions: 0,
          deletions: 0,
          binary: true,
          oldBlobOid: "oid-before",
          newBlobOid: "oid-after",
          patch: "",
        },
        {
          path: "assets/added.png",
          status: "added",
          additions: 0,
          deletions: 0,
          binary: true,
          oldBlobOid: null,
          newBlobOid: "oid-added",
          patch: "",
        },
        {
          path: "assets/vector.svg",
          status: "modified",
          additions: 0,
          deletions: 0,
          binary: true,
          oldBlobOid: "oid-svg-1",
          newBlobOid: "oid-svg-2",
          patch: "",
        },
        {
          path: "assets/lfs.png",
          status: "modified",
          additions: 0,
          deletions: 0,
          binary: true,
          oldBlobOid: "oid-lfs",
          newBlobOid: "oid-lfs",
          patch: "",
        },
        {
          path: "assets/lfs-patch.png",
          status: "modified",
          additions: 0,
          deletions: 0,
          binary: true,
          oldBlobOid: "oid-a",
          newBlobOid: "oid-b",
          patch: "version https://git-lfs.github.com/spec/v1\noid sha256:1234\nsize 100\n",
        },
      ],
    };
    const diffView = harness.mountDiffViewer({
      thread,
      worktree: undefined,
      diff: diffPayload,
      diffLoading: false,
      diffError: null,
      conflicts: [],
      threads: { "th-1": thread },
      prs: [],
      defaultBaseBranch: "main",
      isConnected: true,
      isCreatingPr: false,
      onRequestDiff: vi.fn(),
      onCreatePullRequest: vi.fn(),
      mediaSession: session,
    });

    // Open renamed PNG
    const renamedBtn = collectNodes(
      diffView.root,
      (n) => n.props["data-review-file"] === "assets/new-name.png",
    )[0];
    if (!renamedBtn) throw new Error("Expected renamedBtn");
    invokePropOrEvent(renamedBtn, "onClick");
    await flushMicrotasks(6);
    const beforePane = collectNodes(
      diffView.root,
      (n) => n.props["data-diff-media-pane"] === "before",
    )[0];
    const afterPane = collectNodes(
      diffView.root,
      (n) => n.props["data-diff-media-pane"] === "after",
    )[0];
    expect(beforePane?.props["data-diff-media-path"]).toBe("assets/old-name.png");
    expect(afterPane?.props["data-diff-media-path"]).toBe("assets/new-name.png");

    // Open added PNG -> single After pane only
    const addedBtn = collectNodes(
      diffView.root,
      (n) => n.props["data-review-file"] === "assets/added.png",
    )[0];
    if (!addedBtn) throw new Error("Expected addedBtn");
    invokePropOrEvent(addedBtn, "onClick");
    await flushMicrotasks(6);
    expect(
      collectNodes(diffView.root, (n) => n.props["data-diff-media-pane"] === "before"),
    ).toHaveLength(0);
    expect(
      collectNodes(diffView.root, (n) => n.props["data-diff-media-pane"] === "after"),
    ).toHaveLength(1);

    // Open SVG -> excluded from media preview
    const svgBtn = collectNodes(
      diffView.root,
      (n) => n.props["data-review-file"] === "assets/vector.svg",
    )[0];
    if (!svgBtn) throw new Error("Expected svgBtn");
    invokePropOrEvent(svgBtn, "onClick");
    await flushMicrotasks(4);
    expect(collectText(diffView.root)).toContain("Binary file changed — patch preview omitted.");

    // Open LFS pointer (per-pane error) -> LFS notice shown on Before and After
    const lfsBtn = collectNodes(
      diffView.root,
      (n) => n.props["data-review-file"] === "assets/lfs.png",
    )[0];
    if (!lfsBtn) throw new Error("Expected lfsBtn");
    invokePropOrEvent(lfsBtn, "onClick");
    await flushMicrotasks(6);
    expect(
      collectNodes(diffView.root, (n) => n.props["data-diff-lfs-notice"] === "true"),
    ).toHaveLength(2);

    // Open LFS pointer (patch spec) -> single LFS notice banner
    const lfsPatchBtn = collectNodes(
      diffView.root,
      (n) => n.props["data-review-file"] === "assets/lfs-patch.png",
    )[0];
    if (!lfsPatchBtn) throw new Error("Expected lfsPatchBtn");
    invokePropOrEvent(lfsPatchBtn, "onClick");
    await flushMicrotasks(4);
    expect(
      collectNodes(diffView.root, (n) => n.props["data-diff-lfs-notice"] === "true"),
    ).toHaveLength(1);
    diffView.dispose();
  });

  it("enforces DiffViewer INV-MED-003 untrusted gate, E2EE serialized transfers/cleanup, disposeAll reload UI, and multi-expiry video+audio ticket refresh", async () => {
    const harness = await buildPhase9UiHarness();

    // 1. DiffViewer untrusted trustLevel gates DiffBlobPane until user click (INV-MED-003)
    const untrustedSession = createMediaSessionManager({
      getDeliveryMode: () => "direct_http",
      requestMediaTicket: async () => ({
        url: "https://127.0.0.1:4321/blob",
        expiresAt: Date.now() + 60_000,
        mimeType: "image/png",
      }),
      openMediaTransfer: vi.fn(),
      readMediaChunk: vi.fn(),
      closeMediaTransfer: vi.fn(),
    });
    const loadDiffSpy = vi.spyOn(untrustedSession, "loadDiffBlob");

    const thread: Thread = {
      id: "th-u1",
      projectId: "proj-1",
      repoId: "repo-1",
      role: "worker",
      origin: "spawned",
      arenaGroupId: null,
      parentThreadId: null,
      forkFromSeq: null,
      title: "Untrusted worker",
      preferredEngine: "codex",
      preferredModel: null,
      preferredEffort: null,
      status: "completed",
      remindAt: null,
      finishSummary: null,
      finishNextSteps: null,
      latestCheckpointSummary: null,
      latestCheckpointRef: null,
      conflictThreadIds: [],
      revision: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };
    const untrustedDiff: ThreadDiffPayload = {
      repoId: "repo-1",
      threadId: "th-u1",
      baseCommit: "1".repeat(40),
      headRef: "HEAD",
      truncated: false,
      trustLevel: "untrusted",
      files: [
        {
          path: "assets/new.png",
          status: "added",
          additions: 0,
          deletions: 0,
          binary: true,
          oldBlobOid: null,
          newBlobOid: "oid-untrusted",
          patch: "",
        },
      ],
    };

    const untrustedViewProps = {
      thread,
      worktree: undefined,
      diff: untrustedDiff,
      diffLoading: false,
      diffError: null,
      conflicts: [],
      threads: { "th-u1": thread },
      prs: [],
      defaultBaseBranch: "main",
      isConnected: true,
      isCreatingPr: false,
      onRequestDiff: vi.fn(),
      onCreatePullRequest: vi.fn(),
      mediaSession: untrustedSession,
    };
    const untrustedView = harness.mountDiffViewer(untrustedViewProps);
    const fileBtn = collectNodes(
      untrustedView.root,
      (n) => n.props["data-review-file"] === "assets/new.png",
    )[0];
    if (!fileBtn) throw new Error("Expected diff file button");
    invokePropOrEvent(fileBtn, "onClick");
    await flushMicrotasks(6);

    // Must NOT load diff blob automatically when trustLevel === "untrusted"
    expect(loadDiffSpy).not.toHaveBeenCalled();
    expect(untrustedSession.hasRevealedArtifacts()).toBe(false);
    const diffGateBtn = collectNodes(
      untrustedView.root,
      (n) => n.props["data-untrusted-media-gate"] === "true",
    )[0];
    expect(diffGateBtn).toBeDefined();
    if (!diffGateBtn) throw new Error("Expected untrusted diff media gate");
    invokePropOrEvent(diffGateBtn, "onClick");
    await flushMicrotasks(6);
    expect(untrustedSession.hasRevealedArtifacts()).toBe(true);
    expect(loadDiffSpy).toHaveBeenCalledTimes(1);
    expect(loadDiffSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        blobOid: "oid-untrusted",
        trustLevel: "untrusted",
        userInitiated: true,
      }),
    );

    // Dispose mounted diff view -> clears revealed diff token & renders confirmation gate again
    untrustedSession.disposeAll();
    await flushMicrotasks(4);
    expect(untrustedSession.hasRevealedArtifacts()).toBe(false);
    const gateAfterDispose = collectNodes(
      untrustedView.root,
      (n) => n.props["data-untrusted-media-gate"] === "true",
    );
    expect(gateAfterDispose).toHaveLength(1);

    // Re-reveal untrusted diff media -> switching blobOid releases tracked token back to false
    invokePropOrEvent(gateAfterDispose[0] as TestNode, "onClick");
    await flushMicrotasks(6);
    expect(untrustedSession.hasRevealedArtifacts()).toBe(true);

    untrustedView.setState({
      ...untrustedViewProps,
      diff: {
        ...untrustedDiff,
        files: [
          {
            ...untrustedDiff.files[0],
            newBlobOid: "oid-untrusted-2",
          },
        ],
      },
    });
    await flushMicrotasks(6);
    expect(untrustedSession.hasRevealedArtifacts()).toBe(false);

    // Reveal second untrusted blob, then unmount DiffViewer -> releases tracked token back to false
    const secondGate = collectNodes(
      untrustedView.root,
      (n) => n.props["data-untrusted-media-gate"] === "true",
    )[0];
    if (!secondGate) throw new Error("Expected untrusted diff media gate for second blob");
    invokePropOrEvent(secondGate, "onClick");
    await flushMicrotasks(6);
    expect(untrustedSession.hasRevealedArtifacts()).toBe(true);

    untrustedView.dispose();
    expect(untrustedSession.hasRevealedArtifacts()).toBe(false);

    // Trusted DiffBlobPane after disposeAll renders [data-diff-media-reload="true"] and reloads on click
    const trustedDiffView = harness.mountDiffViewer({
      thread,
      worktree: undefined,
      diff: { ...untrustedDiff, trustLevel: "trusted" },
      diffLoading: false,
      diffError: null,
      conflicts: [],
      threads: { "th-u1": thread },
      prs: [],
      defaultBaseBranch: "main",
      isConnected: true,
      isCreatingPr: false,
      onRequestDiff: vi.fn(),
      onCreatePullRequest: vi.fn(),
      mediaSession: untrustedSession,
    });
    const trustedBtn = collectNodes(
      trustedDiffView.root,
      (n) => n.props["data-review-file"] === "assets/new.png",
    )[0];
    if (!trustedBtn) throw new Error("Expected trusted diff file button");
    invokePropOrEvent(trustedBtn, "onClick");
    await flushMicrotasks(6);
    expect(untrustedSession.hasRevealedArtifacts()).toBe(false);
    const loadsBeforeDispose = loadDiffSpy.mock.calls.length;
    untrustedSession.disposeAll();
    await flushMicrotasks(4);
    const reloadDiffBtn = collectNodes(
      trustedDiffView.root,
      (n) => n.props["data-diff-media-reload"] === "true",
    )[0];
    expect(reloadDiffBtn).toBeDefined();
    if (!reloadDiffBtn) throw new Error("Expected diff reload button");
    invokePropOrEvent(reloadDiffBtn, "onClick");
    await flushMicrotasks(6);
    expect(loadDiffSpy.mock.calls.length).toBe(loadsBeforeDispose + 1);
    trustedDiffView.dispose();

    // 2. E2EE MediaSessionManager serializes concurrent image transfers & closes transferId on chunk error + supports diff_blob target
    const activeTransferIds = new Set<string>();
    let inFlightReads = 0;
    let maxObservedOpen = 0;
    let maxObservedInFlightReads = 0;
    let seqId = 0;
    const closedIds: string[] = [];
    const openedTargets: unknown[] = [];

    const payloadBytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const payloadSha = createHash("sha256").update(payloadBytes).digest("hex");
    const payloadB64Url = Buffer.from(payloadBytes).toString("base64url");

    const e2eeSession = createMediaSessionManager({
      getDeliveryMode: () => "e2ee_chunk",
      requestMediaTicket: async () => {
        throw new Error("forbidden in e2ee");
      },
      openMediaTransfer: async (artifactId, openOpts) => {
        openedTargets.push(openOpts?.target ?? artifactId);
        if (activeTransferIds.size >= 4) {
          const err = new Error("TRANSFER_BUSY") as Error & { code: string };
          err.code = "TRANSFER_BUSY";
          throw err;
        }
        seqId += 1;
        const tid = `tr-${seqId}`;
        activeTransferIds.add(tid);
        maxObservedOpen = Math.max(maxObservedOpen, activeTransferIds.size);
        return {
          transferId: tid,
          mimeType: "image/png",
          totalBytes: payloadBytes.byteLength,
          sha256: payloadSha,
        };
      },
      readMediaChunk: async (transferId, offset) => {
        if (inFlightReads > 0) {
          const err = new Error("TRANSFER_BUSY") as Error & { code: string };
          err.code = "TRANSFER_BUSY";
          throw err;
        }
        inFlightReads += 1;
        maxObservedInFlightReads = Math.max(maxObservedInFlightReads, inFlightReads);
        await Promise.resolve();
        inFlightReads -= 1;
        if (transferId === "tr-7") {
          const err = new Error("boom") as Error & { code: string };
          err.code = "INTERNAL";
          throw err;
        }
        return {
          transferId,
          offset,
          dataBase64Url: payloadB64Url,
          eof: true,
        };
      },
      closeMediaTransfer: (transferId) => {
        activeTransferIds.delete(transferId);
        closedIds.push(transferId);
      },
      createObjectUrl: () => `blob:mem-${seqId}`,
      revokeObjectUrl: () => undefined,
    });

    const sixArts = Array.from({ length: 6 }, (_, i) =>
      makeArtifact({
        id: `conc-${i}`,
        sha256: payloadSha,
        byteLength: payloadBytes.byteLength,
      }),
    );
    const sixOutcomes = await Promise.all(sixArts.map((art) => e2eeSession.loadArtifact(art)));
    expect(sixOutcomes.every((o) => o.status === "ready")).toBe(true);
    expect(maxObservedOpen).toBeLessThanOrEqual(4);
    expect(maxObservedInFlightReads).toBe(1);
    expect(activeTransferIds.size).toBe(0);

    // 7th transfer fails mid-read -> closeMediaTransfer MUST still run!
    const failOutcome = await e2eeSession.loadArtifact(
      makeArtifact({ id: "fail-7", sha256: payloadSha, byteLength: payloadBytes.byteLength }),
    );
    expect(failOutcome.status).toBe("error");
    expect(closedIds).toContain("tr-7");
    expect(activeTransferIds.size).toBe(0);

    // loadDiffBlob in e2ee_chunk passes target: { kind: "diff_blob", ... }
    const diffOutcome = await e2eeSession.loadDiffBlob({
      threadId: "th-e2ee",
      repoId: "repo-1",
      blobOid: "b".repeat(40),
      path: "a.png",
      kind: "image",
      trustLevel: "trusted",
      userInitiated: true,
    });
    expect(diffOutcome.status).toBe("ready");
    expect(openedTargets).toContainEqual({
      kind: "diff_blob",
      threadId: "th-e2ee",
      repoId: "repo-1",
      blobOid: "b".repeat(40),
      path: "a.png",
    });

    // 3. MediaGallery: disposeAll renders Tap-to-load (not blank) & video/audio refresh after ticket expiry even while paused
    let fakeNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      let ticketCounter = 0;
      const ticketSession = createMediaSessionManager({
        getDeliveryMode: () => "direct_http",
        requestMediaTicket: async (target) => {
          ticketCounter += 1;
          const id = ticketTargetId(target);
          return {
            url: `https://127.0.0.1:4321/media/${id}?t=${ticketCounter}`,
            expiresAt: fakeNow + 60_000,
            mimeType: id.includes("audio") ? "audio/mpeg" : "video/mp4",
          };
        },
        openMediaTransfer: async () => {
          throw new Error("unused");
        },
        readMediaChunk: async () => {
          throw new Error("unused");
        },
        closeMediaTransfer: () => undefined,
      });

      const vidArt = makeArtifact({
        id: "art-vid-refresh",
        kind: "video",
        mimeType: "video/mp4",
        relativePath: "v.mp4",
      });
      const audArt = makeArtifact({
        id: "art-audio-refresh",
        kind: "audio",
        mimeType: "audio/mpeg",
        relativePath: "a.mp3",
      });

      const gallery = harness.mountMediaGallery({
        artifacts: [vidArt, audArt],
        mediaSession: ticketSession,
        mediaDeliveryMode: "direct_http",
      });
      await flushMicrotasks(6);
      expect(ticketCounter).toBe(2);

      const videoNode = collectNodes(gallery.root, (n) => n.tag === "video")[0];
      const audioNode = collectNodes(gallery.root, (n) => n.tag === "audio")[0];
      if (!videoNode || !audioNode) throw new Error("Expected video and audio elements");

      // Advance past 1st TTL, refresh while paused, advance past 2nd TTL (still paused) -> 2nd refresh fires!
      fakeNow += MEDIA_TICKET_TTL_MS;
      invokePropOrEvent(videoNode, "onError");
      await flushMicrotasks(4);
      expect(ticketCounter).toBe(3);
      fakeNow += MEDIA_TICKET_TTL_MS;
      invokePropOrEvent(videoNode, "onError");
      await flushMicrotasks(4);
      expect(ticketCounter).toBe(4);

      invokePropOrEvent(audioNode, "onError");
      await flushMicrotasks(4);
      expect(ticketCounter).toBe(5);
      fakeNow += MEDIA_TICKET_TTL_MS;
      invokePropOrEvent(audioNode, "onError");
      await flushMicrotasks(4);
      expect(ticketCounter).toBe(6);

      // disposeAll shows non-blank reload button instead of disappearing
      ticketSession.disposeAll();
      await flushMicrotasks(4);
      expect(
        collectNodes(gallery.root, (n) => n.props["data-media-tap-to-load"] === "true"),
      ).toHaveLength(2);
      gallery.dispose();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("Round 2 (#6 & #7): terminates broken video error refresh after 1 attempt, honors disposed state cleanly, and multiplexes <= 4 open E2EE transfers with <= 4 pipelined readMediaChunk", async () => {
    // 1. Playback error loop termination (#6)
    const harness = await buildPhase9UiHarness();
    let refreshRequests = 0;
    const brokenSession = createMediaSessionManager({
      getDeliveryMode: () => "direct_http",
      requestMediaTicket: async (target) => {
        refreshRequests += 1;
        const id = ticketTargetId(target);
        return {
          url: `https://127.0.0.1:4321/media/${id}?attempt=${refreshRequests}`,
          expiresAt: Date.now() + 60_000,
          mimeType: "video/mp4",
        };
      },
      openMediaTransfer: async () => {
        throw new Error("unused");
      },
      readMediaChunk: async () => {
        throw new Error("unused");
      },
      closeMediaTransfer: () => undefined,
    });
    const brokenVideo = makeArtifact({
      id: "art-broken-video",
      kind: "video",
      mimeType: "video/mp4",
      relativePath: "broken.mp4",
    });
    const trustedSmallImg = makeArtifact({
      id: "art-trusted-img",
      kind: "image",
      mimeType: "image/png",
      relativePath: "ok.png",
    });
    const gallery = harness.mountMediaGallery({
      artifacts: [brokenVideo, trustedSmallImg],
      mediaSession: brokenSession,
      mediaDeliveryMode: "direct_http",
    });
    await flushMicrotasks(6);
    expect(refreshRequests).toBe(2); // initial 1 video + 1 image

    const vNode = collectNodes(gallery.root, (n) => n.tag === "video")[0];
    if (!vNode) throw new Error("Expected video element");
    // 1st onError triggers 1 ticket refresh (?attempt=3)
    invokePropOrEvent(vNode, "onError");
    await flushMicrotasks(6);
    expect(refreshRequests).toBe(3);

    // 2nd onError on the refreshed URL (without loadedmetadata) MUST stop & show error instead of looping!
    invokePropOrEvent(vNode, "onError");
    await flushMicrotasks(6);
    expect(refreshRequests).toBe(3);
    expect(collectNodes(gallery.root, (n) => n.tag === "video")).toHaveLength(0);

    // disposeAll must NOT immediately re-trigger ticket fetch for trusted image
    brokenSession.disposeAll();
    await flushMicrotasks(6);
    expect(refreshRequests).toBe(3);
    gallery.dispose();

    // 2. E2EE concurrency <= 4 open transfers, <= 1 readMediaChunk at a time, small image interleaves,
    //    TRANSFER_BUSY retries cleanly, and disposeAll unblocks 5th queued transfer (#7).
    const payload = new Uint8Array(MAX_E2EE_MEDIA_CHUNK_BYTES * 2 + 128).fill(7);
    const smallPayload = new Uint8Array(64).fill(9);
    const shaBig = createHash("sha256").update(payload).digest("hex");
    const shaSmall = createHash("sha256").update(smallPayload).digest("hex");

    let openCount = 0;
    let maxOpenCount = 0;
    let readInFlight = 0;
    let maxReadInFlight = 0;
    let busyOnce = true;
    const transferMap = new Map<string, { artifactId: string; data: Uint8Array; sha: string }>();
    const completionOrder: string[] = [];
    const fifthOpenBlocked: Array<() => void> = [];
    let openSeq = 0;

    const e2eeConc = createMediaSessionManager({
      getDeliveryMode: () => "e2ee_chunk",
      requestMediaTicket: async () => {
        throw new Error("unused");
      },
      openMediaTransfer: async (artifactId) => {
        if (artifactId === "art-busy" && busyOnce) {
          busyOnce = false;
          const err = new Error("busy") as Error & { code: string };
          err.code = "TRANSFER_BUSY";
          throw err;
        }
        openSeq += 1;
        const tid = `tr-${artifactId}-${openSeq}`;
        openCount += 1;
        maxOpenCount = Math.max(maxOpenCount, openCount);
        const isSmall = artifactId === "art-small" || artifactId === "art-busy";
        const data = isSmall ? smallPayload : payload;
        const sha = isSmall ? shaSmall : shaBig;
        transferMap.set(tid, { artifactId, data, sha });
        return {
          transferId: tid,
          mimeType: isSmall ? "image/png" : "video/mp4",
          totalBytes: data.byteLength,
          sha256: sha,
          transcodeStatus: "native",
        };
      },
      readMediaChunk: async (transferId, offset, maxBytes = MAX_E2EE_MEDIA_CHUNK_BYTES) => {
        readInFlight += 1;
        maxReadInFlight = Math.max(maxReadInFlight, readInFlight);
        try {
          // Hold chunk reads on slot-holder items briefly so small image interleaves ahead of queued work
          if (transferId.includes("art-hold")) {
            await new Promise<void>((resolve) => {
              fifthOpenBlocked.push(resolve);
            });
          } else {
            await Promise.resolve();
          }
          const rec = transferMap.get(transferId);
          if (!rec) throw new Error(`Missing transfer ${transferId}`);
          const slice = rec.data.subarray(offset, offset + maxBytes);
          const eof = offset + slice.byteLength >= rec.data.byteLength;
          return {
            transferId,
            offset,
            dataBase64Url: Buffer.from(slice).toString("base64url"),
            eof,
          };
        } finally {
          readInFlight -= 1;
        }
      },
      closeMediaTransfer: (transferId) => {
        if (transferMap.delete(transferId)) {
          openCount = Math.max(0, openCount - 1);
        }
      },
    });

    // Interleaving + TRANSFER_BUSY retry check:
    // Start 1 multi-chunk video ("art-big") + 1 small image ("art-small") + 1 TRANSFER_BUSY image ("art-busy")
    const bigArt = makeArtifact({
      id: "art-big",
      kind: "video",
      mimeType: "video/mp4",
      sha256: shaBig,
      byteLength: payload.byteLength,
      relativePath: "big.mp4",
    });
    const smallArt = makeArtifact({
      id: "art-small",
      kind: "image",
      mimeType: "image/png",
      sha256: shaSmall,
      byteLength: smallPayload.byteLength,
      relativePath: "small.png",
    });
    const busyArt = makeArtifact({
      id: "art-busy",
      kind: "image",
      mimeType: "image/png",
      sha256: shaSmall,
      byteLength: smallPayload.byteLength,
      relativePath: "busy.png",
    });
    const pBig = e2eeConc.loadArtifact(bigArt, { userInitiated: true }).then((r) => {
      completionOrder.push("big");
      return r;
    });
    const pSmall = e2eeConc.loadArtifact(smallArt, { userInitiated: true }).then((r) => {
      completionOrder.push("small");
      return r;
    });
    const pBusy = e2eeConc.loadArtifact(busyArt, { userInitiated: true }).then((r) => {
      completionOrder.push("busy");
      return r;
    });

    const [resSmall, resBig, resBusy] = await Promise.all([pSmall, pBig, pBusy]);
    expect(resSmall.status).toBe("ready");
    expect(resBig.status).toBe("ready");
    expect(resBusy.status).toBe("ready");
    expect(maxOpenCount).toBeLessThanOrEqual(4);
    expect(maxReadInFlight).toBeGreaterThan(1);
    expect(maxReadInFlight).toBeLessThanOrEqual(4);
    // Small 1-chunk image finishes before multi-chunk video completes!
    expect(completionOrder.indexOf("small")).toBeLessThan(completionOrder.indexOf("big"));

    // Semaphore cap (<= 4) + disposeAll unblocking queued waiter (#7)
    const holdArts = [1, 2, 3, 4].map((i) =>
      makeArtifact({
        id: `art-hold-${i}`,
        kind: "video",
        mimeType: "video/mp4",
        sha256: shaBig,
        byteLength: payload.byteLength,
        relativePath: `hold-${i}.mp4`,
      }),
    );
    const queuedArt = makeArtifact({
      id: "art-queued-5",
      kind: "video",
      mimeType: "video/mp4",
      sha256: shaBig,
      byteLength: payload.byteLength,
      relativePath: "q5.mp4",
    });
    const holdPromises = holdArts.map((a) => e2eeConc.loadArtifact(a, { userInitiated: true }));
    await flushMicrotasks(8);
    expect(openCount).toBeLessThanOrEqual(4);
    const q5Promise = e2eeConc.loadArtifact(queuedArt, { userInitiated: true });
    await flushMicrotasks(4);
    // Calling disposeAll must reject/settle queued waiter + held transfers immediately without deadlock!
    e2eeConc.disposeAll();
    while (fifthOpenBlocked.length > 0) {
      fifthOpenBlocked.shift()?.();
    }
    const settled = await Promise.all([...holdPromises, q5Promise]);
    expect(settled.every((o) => o.status === "error")).toBe(true);
    expect(maxOpenCount).toBeLessThanOrEqual(4);
    expect(maxReadInFlight).toBeLessThanOrEqual(4);
  });

  it("Round 3 (#2, #4, #5): unblocks stalled readMediaChunk on disposeAll, ignores stale dispose-race refresh, blocks decode error loops, and throttles iOS preferMp4 opens <= 2 / maps TRANSFER_BUSY to tap_to_load", async () => {
    // 1. Client readMediaChunk deadlock unblock on disposeAll (#2)
    const neverBytes = new Uint8Array(64).fill(3);
    const neverSha = createHash("sha256").update(neverBytes).digest("hex");
    let readInvocations = 0;
    const stallSession = createMediaSessionManager({
      getDeliveryMode: () => "e2ee_chunk",
      requestMediaTicket: async () => {
        throw new Error("unused");
      },
      openMediaTransfer: async (artifactId) => ({
        transferId: `tr-${artifactId}`,
        mimeType: "image/png",
        totalBytes: neverBytes.byteLength,
        sha256: neverSha,
        transcodeStatus: "native",
      }),
      readMediaChunk: async () => {
        readInvocations += 1;
        // Intentionally never resolves (simulates dropped/stalled read before response)
        return new Promise<never>(() => undefined);
      },
      closeMediaTransfer: () => undefined,
    });
    const s1 = makeArtifact({
      id: "art-stall-1",
      mimeType: "image/png",
      sha256: neverSha,
      byteLength: neverBytes.byteLength,
    });
    const s2 = makeArtifact({
      id: "art-stall-2",
      mimeType: "image/png",
      sha256: neverSha,
      byteLength: neverBytes.byteLength,
    });
    const pStall1 = stallSession.loadArtifact(s1, { userInitiated: true });
    const pStall2 = stallSession.loadArtifact(s2, { userInitiated: true });
    await flushMicrotasks(8);
    expect(readInvocations).toBe(2);
    stallSession.disposeAll();
    const [o1, o2] = await Promise.all([pStall1, pStall2]);
    expect(o1.status).toBe("error");
    expect(o2.status).toBe("error");

    // 2. MediaGallery (#4): stale in-flight refresh after disposeAll must NOT overwrite gated state,
    //    MEDIA_ERR_DECODE goes straight to error with 0 refresh, and loadedmetadata without timeupdate
    //    does NOT reset lastRefreshedTicketUrl.
    const harness = await buildPhase9UiHarness();
    const pendingRefreshResolvers: Array<(ticket: { url: string; expiresAt: number }) => void> = [];
    let inflightCalls = 0;
    const raceSession = createMediaSessionManager({
      getDeliveryMode: () => "direct_http",
      requestMediaTicket: async (target) => {
        inflightCalls += 1;
        const id = ticketTargetId(target);
        if (inflightCalls === 1) {
          return {
            url: `https://127.0.0.1:4321/media/${id}?first`,
            expiresAt: Date.now() + 60_000,
          };
        }
        return new Promise<{ url: string; expiresAt: number }>((resolve) => {
          pendingRefreshResolvers.push(resolve);
        });
      },
      openMediaTransfer: async () => {
        throw new Error("unused");
      },
      readMediaChunk: async () => {
        throw new Error("unused");
      },
      closeMediaTransfer: () => undefined,
    });
    const untrustedVid = makeArtifact({
      id: "art-race-vid",
      kind: "video",
      mimeType: "video/mp4",
      trustLevel: "untrusted",
      relativePath: "race.mp4",
    });
    const raceGallery = harness.mountMediaGallery({
      artifacts: [untrustedVid],
      mediaSession: raceSession,
      mediaDeliveryMode: "direct_http",
    });
    const revealBtn = collectNodes(
      raceGallery.root,
      (n) => n.props["data-untrusted-media-gate"] === "true",
    )[0];
    if (!revealBtn) throw new Error("Expected reveal button");
    invokePropOrEvent(revealBtn, "onClick");
    await flushMicrotasks(6);
    const rVid = collectNodes(raceGallery.root, (n) => n.tag === "video")[0];
    if (!rVid) throw new Error("Expected revealed video");

    // Start refreshVideoTicketOnExpiry, then immediately disposeAll() while ticket request is still pending
    invokePropOrEvent(rVid, "onError");
    await flushMicrotasks(2);
    expect(pendingRefreshResolvers).toHaveLength(1);
    raceSession.disposeAll();
    // Resolve stale ticket after disposeAll -> untrusted gate button MUST remain visible (not overwritten with error)
    pendingRefreshResolvers[0]?.({
      url: "https://127.0.0.1:4321/media/stale",
      expiresAt: Date.now() + 60_000,
    });
    await flushMicrotasks(6);
    expect(
      collectNodes(raceGallery.root, (n) => n.props["data-untrusted-media-gate"] === "true"),
    ).toHaveLength(1);
    raceGallery.dispose();

    // MEDIA_ERR_DECODE (code 3) transitions straight to error without refreshing ticket
    let decodeTicketCount = 0;
    const decodeSession = createMediaSessionManager({
      getDeliveryMode: () => "direct_http",
      requestMediaTicket: async () => {
        decodeTicketCount += 1;
        return {
          url: `https://127.0.0.1:4321/media/d?${decodeTicketCount}`,
          expiresAt: Date.now() + 60_000,
        };
      },
      openMediaTransfer: async () => {
        throw new Error("unused");
      },
      readMediaChunk: async () => {
        throw new Error("unused");
      },
      closeMediaTransfer: () => undefined,
    });
    const decodeGallery = harness.mountMediaGallery({
      artifacts: [
        makeArtifact({
          id: "art-decode",
          kind: "video",
          mimeType: "video/mp4",
          relativePath: "d.mp4",
        }),
      ],
      mediaSession: decodeSession,
      mediaDeliveryMode: "direct_http",
    });
    await flushMicrotasks(6);
    expect(decodeTicketCount).toBe(1);
    const dVid = collectNodes(decodeGallery.root, (n) => n.tag === "video")[0];
    if (!dVid) throw new Error("Expected decode video");
    (dVid as unknown as { error: { code: number } }).error = { code: 3 };
    invokePropOrEvent(dVid, "onError");
    await flushMicrotasks(6);
    expect(decodeTicketCount).toBe(1);
    expect(collectNodes(decodeGallery.root, (n) => n.tag === "video")).toHaveLength(0);
    decodeGallery.dispose();

    // 3. iOS preferMp4 concurrent open cap <= 2 & exhausted TRANSFER_BUSY maps to tap_to_load (#5)
    let preferMp4InFlight = 0;
    let maxPreferMp4InFlight = 0;
    const webmBytes = new Uint8Array(64).fill(5);
    const webmSha = createHash("sha256").update(webmBytes).digest("hex");
    const webmB64 = Buffer.from(webmBytes).toString("base64url");
    const iosSession = createMediaSessionManager({
      getDeliveryMode: () => "e2ee_chunk",
      preferMp4: true,
      requestMediaTicket: async () => {
        throw new Error("unused");
      },
      openMediaTransfer: async (artifactId, openOpts) => {
        if (openOpts?.preferMp4) {
          preferMp4InFlight += 1;
          maxPreferMp4InFlight = Math.max(maxPreferMp4InFlight, preferMp4InFlight);
        }
        await Promise.resolve();
        if (openOpts?.preferMp4) {
          preferMp4InFlight -= 1;
        }
        return {
          transferId: `tr-${artifactId}`,
          mimeType: "video/mp4",
          totalBytes: webmBytes.byteLength,
          sha256: webmSha,
          transcodeStatus: "transcoded",
        };
      },
      readMediaChunk: async (transferId) => ({
        transferId,
        offset: 0,
        dataBase64Url: webmB64,
        eof: true,
      }),
      closeMediaTransfer: () => undefined,
      createObjectUrl: () => "blob:ios-mp4",
      revokeObjectUrl: () => undefined,
    });
    const webmArts = [1, 2, 3, 4].map((i) =>
      makeArtifact({
        id: `ios-webm-${i}`,
        kind: "video",
        mimeType: "video/webm",
        sha256: webmSha,
        byteLength: webmBytes.byteLength,
        relativePath: `w-${i}.webm`,
      }),
    );
    const iosResults = await Promise.all(
      webmArts.map((a) => iosSession.loadArtifact(a, { userInitiated: true })),
    );
    expect(iosResults.every((r) => r.status === "ready")).toBe(true);
    expect(maxPreferMp4InFlight).toBeLessThanOrEqual(2);

    // Exhausted TRANSFER_BUSY maps to tap_to_load (retryable) rather than terminal error
    const busySession = createMediaSessionManager({
      getDeliveryMode: () => "e2ee_chunk",
      preferMp4: true,
      requestMediaTicket: async () => {
        throw new Error("unused");
      },
      openMediaTransfer: async () => {
        const err = new Error("queue full") as Error & { code: string };
        err.code = "TRANSFER_BUSY";
        throw err;
      },
      readMediaChunk: async () => {
        throw new Error("unused");
      },
      closeMediaTransfer: () => undefined,
    });
    const busyOut = await busySession.loadArtifact(
      makeArtifact({
        id: "art-always-busy",
        kind: "video",
        mimeType: "video/webm",
        byteLength: 1024,
      }),
      { userInitiated: true },
    );
    expect(busyOut).toEqual({ status: "tap_to_load" });
  });

  it("Round 4 (#1, #2, #3, #4): handles paused/unmount refresh safety, Direct HTTP preferMp4 cap + semaphore ordering, and DiffBlobPane tap_to_load", async () => {
    const harness = await buildPhase9UiHarness();

    // 1. MediaGalleryItem unmount while refreshVideoTicketOnExpiry is pending (#2):
    //    isCurrent() returns false BEFORE videoEl.src = ticket.url AND does not overwrite src on unmount.
    const unmountTicketResolvers: Array<(t: { url: string; expiresAt: number }) => void> = [];
    let unmountTickets = 0;
    const unmountSession = createMediaSessionManager({
      getDeliveryMode: () => "direct_http",
      requestMediaTicket: async () => {
        unmountTickets += 1;
        if (unmountTickets === 1) {
          return { url: "https://127.0.0.1:4321/media/u?1", expiresAt: Date.now() + 60_000 };
        }
        return new Promise((resolve) => {
          unmountTicketResolvers.push(resolve);
        });
      },
      openMediaTransfer: async () => {
        throw new Error("unused");
      },
      readMediaChunk: async () => {
        throw new Error("unused");
      },
      closeMediaTransfer: () => undefined,
    });
    const unmountGallery = harness.mountMediaGallery({
      artifacts: [
        makeArtifact({
          id: "art-unmount",
          kind: "video",
          mimeType: "video/mp4",
          relativePath: "u.mp4",
        }),
      ],
      mediaSession: unmountSession,
      mediaDeliveryMode: "direct_http",
    });
    await flushMicrotasks(6);
    const uVid = collectNodes(unmountGallery.root, (n) => n.tag === "video")[0];
    if (!uVid) throw new Error("Expected video element");
    invokePropOrEvent(uVid, "onError");
    await flushMicrotasks(2);
    // Unmount clears DOM src & bumps refreshGeneration
    unmountGallery.dispose();
    const srcAfterUnmount = uVid.props.src;
    unmountTicketResolvers[0]?.({
      url: "https://127.0.0.1:4321/media/u?stale",
      expiresAt: Date.now() + 60_000,
    });
    await flushMicrotasks(4);
    expect(uVid.props.src).toBe(srcAfterUnmount);

    // Also verify refreshVideoTicketOnExpiry directly honors isCurrent() without clobbering src on mismatch
    const mockPlay = vi.fn();
    const mockEl: VideoElementLike & { listeners: Map<string, (ev: Event) => void> } = {
      src: "https://127.0.0.1:4321/media/keep",
      currentTime: 0,
      paused: false,
      listeners: new Map(),
      play: mockPlay,
      addEventListener(type, fn) {
        this.listeners.set(type, fn);
      },
      removeEventListener(type) {
        this.listeners.delete(type);
      },
    };
    let stillCurrent = true;
    const directRefreshResolvers: Array<(t: { url: string; expiresAt: number }) => void> = [];
    const directRefreshSession = createMediaSessionManager({
      getDeliveryMode: () => "direct_http",
      requestMediaTicket: () =>
        new Promise((resolve) => {
          directRefreshResolvers.push(resolve);
        }),
      openMediaTransfer: async () => {
        throw new Error("unused");
      },
      readMediaChunk: async () => {
        throw new Error("unused");
      },
      closeMediaTransfer: () => undefined,
    });
    const refreshPromise = directRefreshSession.refreshVideoTicketOnExpiry(
      mockEl,
      { kind: "artifact", artifactId: "art-cur" },
      { wasPlaying: true, isCurrent: () => stillCurrent },
    );
    stillCurrent = false;
    directRefreshResolvers[0]?.({
      url: "https://127.0.0.1:4321/media/new",
      expiresAt: Date.now() + 60_000,
    });
    expect(await refreshPromise).toBeNull();
    expect(mockEl.src).toBe("https://127.0.0.1:4321/media/keep");
    expect(mockPlay).not.toHaveBeenCalled();

    // 2. Direct HTTP preferMp4 semaphore cap <= 2 & TRANSFER_BUSY -> tap_to_load (#3)
    let directPreferInFlight = 0;
    let maxDirectPreferInFlight = 0;
    const directIosSession = createMediaSessionManager({
      getDeliveryMode: () => "direct_http",
      preferMp4: true,
      requestMediaTicket: async (target) => {
        const isPrefer = "preferMp4" in target && target.preferMp4;
        if (isPrefer) {
          directPreferInFlight += 1;
          maxDirectPreferInFlight = Math.max(maxDirectPreferInFlight, directPreferInFlight);
        }
        await Promise.resolve();
        if (isPrefer) {
          directPreferInFlight -= 1;
        }
        const id = ticketTargetId(target);
        return {
          url: `https://127.0.0.1:4321/media/${id}`,
          expiresAt: Date.now() + 60_000,
          mimeType: "video/mp4",
          transcodeStatus: "transcoded",
        };
      },
      openMediaTransfer: async () => {
        throw new Error("unused");
      },
      readMediaChunk: async () => {
        throw new Error("unused");
      },
      closeMediaTransfer: () => undefined,
    });
    const directWebms = [1, 2, 3, 4].map((i) =>
      makeArtifact({
        id: `dir-webm-${i}`,
        kind: "video",
        mimeType: "video/webm",
        relativePath: `w${i}.webm`,
      }),
    );
    const dirOutcomes = await Promise.all(
      directWebms.map((a) => directIosSession.loadArtifact(a, { userInitiated: true })),
    );
    expect(dirOutcomes.every((o) => o.status === "ready")).toBe(true);
    expect(maxDirectPreferInFlight).toBeLessThanOrEqual(2);

    const directBusySession = createMediaSessionManager({
      getDeliveryMode: () => "direct_http",
      preferMp4: true,
      requestMediaTicket: async () => {
        const err = new Error("busy") as Error & { code: string };
        err.code = "TRANSFER_BUSY";
        throw err;
      },
      openMediaTransfer: async () => {
        throw new Error("unused");
      },
      readMediaChunk: async () => {
        throw new Error("unused");
      },
      closeMediaTransfer: () => undefined,
    });
    expect(
      await directBusySession.loadArtifact(
        makeArtifact({ id: "dir-busy", kind: "video", mimeType: "video/webm" }),
        { userInitiated: true },
      ),
    ).toEqual({ status: "tap_to_load" });

    // 3. E2EE semaphore order: preferMp4OpenSemaphore acquired BEFORE transferSemaphore so 4 stalled WebMs
    //    (taking only 2 preferMp4 + 2 transferSemaphore slots) MUST NOT starve a concurrent PNG image! (#3)
    const imgBytes = new Uint8Array(64).fill(4);
    const imgSha = createHash("sha256").update(imgBytes).digest("hex");
    const imgB64 = Buffer.from(imgBytes).toString("base64url");
    const webmGates: Array<() => void> = [];
    const orderSession = createMediaSessionManager({
      getDeliveryMode: () => "e2ee_chunk",
      preferMp4: true,
      requestMediaTicket: async () => {
        throw new Error("unused");
      },
      openMediaTransfer: async (artifactId) => {
        if (artifactId.startsWith("order-webm-")) {
          await new Promise<void>((resolve) => {
            webmGates.push(resolve);
          });
        }
        return {
          transferId: `tr-${artifactId}`,
          mimeType: artifactId.startsWith("order-webm-") ? "video/mp4" : "image/png",
          totalBytes: imgBytes.byteLength,
          sha256: imgSha,
          transcodeStatus: "native",
        };
      },
      readMediaChunk: async (transferId) => ({
        transferId,
        offset: 0,
        dataBase64Url: imgB64,
        eof: true,
      }),
      closeMediaTransfer: () => undefined,
      createObjectUrl: () => "blob:order",
      revokeObjectUrl: () => undefined,
    });
    const stalledWebms = [1, 2, 3, 4].map((i) =>
      orderSession.loadArtifact(
        makeArtifact({
          id: `order-webm-${i}`,
          kind: "video",
          mimeType: "video/webm",
          sha256: imgSha,
          byteLength: imgBytes.byteLength,
          relativePath: `ow-${i}.webm`,
        }),
        { userInitiated: true },
      ),
    );
    await flushMicrotasks(8);
    expect(webmGates).toHaveLength(2); // only 2 preferMp4 slots + 2 transfer slots occupied!
    const fastImgOutcome = await orderSession.loadArtifact(
      makeArtifact({
        id: "order-fast-img",
        kind: "image",
        mimeType: "image/png",
        sha256: imgSha,
        byteLength: imgBytes.byteLength,
        relativePath: "fast.png",
      }),
      { userInitiated: true },
    );
    expect(fastImgOutcome.status).toBe("ready");
    orderSession.disposeAll();
    while (webmGates.length > 0) {
      webmGates.shift()?.();
    }
    await Promise.all(stalledWebms);

    // 4. DiffBlobPane renders [data-diff-media-reload="true"] retry button on tap_to_load (#4)
    let diffCalls = 0;
    const diffBusySession = createMediaSessionManager({
      getDeliveryMode: () => "e2ee_chunk",
      requestMediaTicket: async () => {
        throw new Error("unused");
      },
      openMediaTransfer: async () => {
        diffCalls += 1;
        if (diffCalls <= 4) {
          const err = new Error("busy") as Error & { code: string };
          err.code = "TRANSFER_BUSY";
          throw err;
        }
        return {
          transferId: "tr-diff-ok",
          mimeType: "image/png",
          totalBytes: imgBytes.byteLength,
          sha256: imgSha,
          transcodeStatus: "native",
        };
      },
      readMediaChunk: async (transferId) => ({
        transferId,
        offset: 0,
        dataBase64Url: imgB64,
        eof: true,
      }),
      closeMediaTransfer: () => undefined,
      createObjectUrl: () => "blob:diff-recovered",
      revokeObjectUrl: () => undefined,
    });
    const diffBusyThread: Thread = {
      id: "th-diff-busy",
      projectId: "p-1",
      role: "coordinator",
      origin: "primary",
      arenaGroupId: null,
      parentThreadId: null,
      forkFromSeq: null,
      title: "Coordinator",
      preferredEngine: "codex",
      preferredModel: null,
      preferredEffort: null,
      status: "idle",
      usedFamilies: [],
      remindAt: null,
      remindNote: null,
      finishSummary: null,
      finishNextSteps: null,
      latestCheckpointSummary: null,
      latestCheckpointRef: null,
      conflictThreadIds: [],
      repairAttemptsSinceUser: 0,
      pendingVerificationTurnId: null,
      planId: null,
      planNodeId: null,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const busyDiffPayload: ThreadDiffPayload = {
      threadId: diffBusyThread.id,
      repoId: "repo-busy",
      baseCommit: "1".repeat(40),
      headRef: "HEAD",
      truncated: false,
      trustLevel: "trusted",
      files: [
        {
          path: "shot.png",
          status: "added",
          additions: 0,
          deletions: 0,
          binary: true,
          oldBlobOid: null,
          newBlobOid: "c".repeat(40),
          patch: "",
        },
      ],
    };
    const diffView = harness.mountDiffViewer({
      thread: diffBusyThread,
      worktree: undefined,
      diff: busyDiffPayload,
      diffLoading: false,
      diffError: null,
      conflicts: [],
      threads: { [diffBusyThread.id]: diffBusyThread },
      prs: [],
      defaultBaseBranch: "main",
      isConnected: true,
      isCreatingPr: false,
      onRequestDiff: vi.fn(),
      onCreatePullRequest: vi.fn(),
      mediaSession: diffBusySession,
    });
    const diffBtn = collectNodes(
      diffView.root,
      (n) => n.props["data-review-file"] === "shot.png",
    )[0];
    if (!diffBtn) throw new Error("Expected diff file button");
    invokePropOrEvent(diffBtn, "onClick");
    for (
      let i = 0;
      i < 40 &&
      collectNodes(diffView.root, (n) => n.props["data-diff-media-reload"] === "true").length === 0;
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const retryDiffBtn = collectNodes(
      diffView.root,
      (n) => n.props["data-diff-media-reload"] === "true",
    )[0];
    expect(retryDiffBtn).toBeDefined();
    // Loading text MUST be hidden while tap_to_load retry button is shown
    expect(collectText(diffView.root)).not.toContain("Loading");
    if (!retryDiffBtn) throw new Error("Expected diff retry button");
    invokePropOrEvent(retryDiffBtn, "onClick");
    for (
      let i = 0;
      i < 40 && collectNodes(diffView.root, (n) => n.tag === "img").length === 0;
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const diffImg = collectNodes(diffView.root, (n) => n.tag === "img")[0];
    expect(diffImg?.props.src).toBe("blob:diff-recovered");
    diffView.dispose();
    expect(diffImg?.props.src).toBeUndefined();
  });

  it("Round 5 (#1, #2): resists remote clock skew on ticket TTL, skips pre-RPC ticket fetch when stale after preferMp4 wait, and ignores post-dispose/unmount error events", async () => {
    const harness = await buildPhase9UiHarness();

    // 1. Remote clock skew on ticket.expiresAt (server clock 10m behind OR 1h ahead of client Date.now)
    let fakeNow = 1_700_100_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      let skewCalls = 0;
      const skewSession = createMediaSessionManager({
        getDeliveryMode: () => "direct_http",
        requestMediaTicket: async () => {
          skewCalls += 1;
          return {
            url: `https://127.0.0.1:4321/media/skew?${skewCalls}`,
            // Even with server clock skewed -10m on initial/1st ticket (looks expired immediately),
            // client elapsed time prevents looping within TTL; with +1h skew, elapsed TTL still allows 2nd refresh!
            expiresAt: skewCalls <= 2 ? fakeNow - 600_000 : fakeNow + 3_600_000,
            mimeType: "video/mp4",
          };
        },
        openMediaTransfer: async () => {
          throw new Error("unused");
        },
        readMediaChunk: async () => {
          throw new Error("unused");
        },
        closeMediaTransfer: () => undefined,
      });

      // Skewed behind (-10m expiresAt): 2nd immediate onError on refreshed URL MUST stop in error without looping!
      const skewGallery1 = harness.mountMediaGallery({
        artifacts: [
          makeArtifact({
            id: "art-skew-1",
            kind: "video",
            mimeType: "video/mp4",
            relativePath: "s1.mp4",
          }),
        ],
        mediaSession: skewSession,
        mediaDeliveryMode: "direct_http",
      });
      await flushMicrotasks(6);
      expect(skewCalls).toBe(1);
      const sv1 = collectNodes(skewGallery1.root, (n) => n.tag === "video")[0];
      if (!sv1) throw new Error("Expected skew video 1");
      invokePropOrEvent(sv1, "onError");
      await flushMicrotasks(4);
      expect(skewCalls).toBe(2);
      // Immediate 2nd error on url2 (expiresAt was -10m!) still stops without looping
      invokePropOrEvent(sv1, "onError");
      await flushMicrotasks(4);
      expect(skewCalls).toBe(2);
      // Post-error / post-dispose error event cannot re-fetch
      invokePropOrEvent(sv1, "onError");
      await flushMicrotasks(4);
      expect(skewCalls).toBe(2);
      skewGallery1.dispose();

      // Skewed ahead (+1h expiresAt): once client elapsed >= MEDIA_TICKET_TTL_MS - 30s, 2nd refresh STILL works!
      const skewGallery2 = harness.mountMediaGallery({
        artifacts: [
          makeArtifact({
            id: "art-skew-2",
            kind: "video",
            mimeType: "video/mp4",
            relativePath: "s2.mp4",
          }),
        ],
        mediaSession: skewSession,
        mediaDeliveryMode: "direct_http",
      });
      await flushMicrotasks(6);
      expect(skewCalls).toBe(3);
      const sv2 = collectNodes(skewGallery2.root, (n) => n.tag === "video")[0];
      if (!sv2) throw new Error("Expected skew video 2");
      fakeNow += MEDIA_TICKET_TTL_MS;
      invokePropOrEvent(sv2, "onError");
      await flushMicrotasks(4);
      expect(skewCalls).toBe(4);
      fakeNow += MEDIA_TICKET_TTL_MS;
      invokePropOrEvent(sv2, "onError");
      await flushMicrotasks(4);
      expect(skewCalls).toBe(5);

      // disposeAll + unmount must drop any subsequent playback error events (INV-MED-003)
      skewSession.disposeAll();
      await flushMicrotasks(4);
      invokePropOrEvent(sv2, "onError");
      await flushMicrotasks(4);
      expect(skewCalls).toBe(5);
      skewGallery2.dispose();
      invokePropOrEvent(sv2, "onError");
      await flushMicrotasks(4);
      expect(skewCalls).toBe(5);
    } finally {
      nowSpy.mockRestore();
    }

    // 2. Pre-RPC isCurrent() guard in refreshVideoTicketOnExpiry after preferMp4OpenSemaphore wait (#1)
    const ticketResolvers: Array<(t: { url: string; expiresAt: number }) => void> = [];
    const requestedIds: string[] = [];
    const semSession = createMediaSessionManager({
      getDeliveryMode: () => "direct_http",
      preferMp4: true,
      requestMediaTicket: async (target) => {
        const id = ticketTargetId(target);
        requestedIds.push(id);
        if (id === "hold-1" || id === "hold-2") {
          return new Promise((resolve) => {
            ticketResolvers.push(resolve);
          });
        }
        return { url: `https://127.0.0.1:4321/media/${id}`, expiresAt: Date.now() + 60_000 };
      },
      openMediaTransfer: async () => {
        throw new Error("unused");
      },
      readMediaChunk: async () => {
        throw new Error("unused");
      },
      closeMediaTransfer: () => undefined,
    });
    // Saturate the 2-slot preferMp4OpenSemaphore
    const pHold1 = semSession.loadArtifact(
      makeArtifact({ id: "hold-1", kind: "video", mimeType: "video/webm" }),
      { userInitiated: true },
    );
    const pHold2 = semSession.loadArtifact(
      makeArtifact({ id: "hold-2", kind: "video", mimeType: "video/webm" }),
      { userInitiated: true },
    );
    await flushMicrotasks(4);
    expect(requestedIds).toEqual(["hold-1", "hold-2"]);

    let staleCandidateCurrent = true;
    const staleEl: VideoElementLike = {
      src: "https://127.0.0.1:4321/media/original",
      currentTime: 0,
      paused: true,
      play: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    const pStaleRefresh = semSession.refreshVideoTicketOnExpiry(
      staleEl,
      { kind: "artifact", artifactId: "stale-queued", preferMp4: true },
      { isCurrent: () => staleCandidateCurrent },
    );
    // Mark stale BEFORE preferMp4OpenSemaphore slot opens -> requestMediaTicket MUST NOT be called!
    staleCandidateCurrent = false;
    while (ticketResolvers.length > 0) {
      ticketResolvers.shift()?.({
        url: "https://127.0.0.1:4321/media/h",
        expiresAt: Date.now() + 60_000,
      });
    }
    await Promise.all([pHold1, pHold2]);
    expect(await pStaleRefresh).toBeNull();
    expect(requestedIds).toEqual(["hold-1", "hold-2"]);
    expect(staleEl.src).toBe("https://127.0.0.1:4321/media/original");

    // 3. clearMediaElementSrc calls removeAttribute("src") BEFORE load() without setting src = ""
    const callOrder: string[] = [];
    let assignedEmptySrc = false;
    const htmlMediaDouble: VideoElementLike = {
      get src() {
        return "https://127.0.0.1:4321/media/active";
      },
      set src(val: string) {
        if (val === "") {
          assignedEmptySrc = true;
        }
      },
      currentTime: 5,
      paused: false,
      play: () => undefined,
      removeAttribute: (attr: string) => {
        callOrder.push(`removeAttribute:${attr}`);
      },
      load: () => {
        callOrder.push("load");
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    clearMediaElementSrc(htmlMediaDouble);
    expect(assignedEmptySrc).toBe(false);
    expect(callOrder).toEqual(["removeAttribute:src", "load"]);
  });

  it("pipelines up to 4 E2EE chunks with out-of-order reassembly, zero-copy completion, legacy TRANSFER_BUSY fallback, and bounded uncachedBlobUrls eviction", async () => {
    // 1. Out-of-order pipelined chunk assembly + zero-copy verification
    const multiPayload = new Uint8Array(MAX_E2EE_MEDIA_CHUNK_BYTES * 4 + 321);
    for (let i = 0; i < multiPayload.byteLength; i += 1) {
      multiPayload[i] = (i * 31 + 7) & 0xff;
    }
    const multiSha = sha256Hex(multiPayload);
    const pendingReads: Array<{
      offset: number;
      resolve: (res: {
        transferId: string;
        offset: number;
        dataBase64Url: string;
        eof: boolean;
      }) => void;
    }> = [];
    let inFlight = 0;
    let peakInFlight = 0;
    let verifiedTightBuffer = false;
    let createdBlobSize = 0;

    const pipeSession = createMediaSessionManager({
      getDeliveryMode: () => "e2ee_chunk",
      requestMediaTicket: vi.fn(),
      openMediaTransfer: async () => ({
        transferId: "tr-pipe",
        mimeType: "video/mp4",
        totalBytes: multiPayload.byteLength,
        sha256: multiSha,
      }),
      readMediaChunk: async (transferId, offset, length = MAX_E2EE_MEDIA_CHUNK_BYTES) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        const slice = multiPayload.subarray(offset, offset + length);
        const result = {
          transferId,
          offset,
          dataBase64Url: toBase64Url(slice),
          eof: offset + slice.byteLength >= multiPayload.byteLength,
        };
        if (offset < MAX_E2EE_MEDIA_CHUNK_BYTES * 4) {
          return await new Promise((resolve) => {
            pendingReads.push({
              offset,
              resolve: (val) => {
                inFlight -= 1;
                resolve(val);
              },
            });
            // Once 4 chunks are in flight, resolve them in REVERSE order to prove in-order reassembly
            if (pendingReads.length === 4) {
              const reversed = pendingReads.splice(0, 4).reverse();
              for (const entry of reversed) {
                const s = multiPayload.subarray(
                  entry.offset,
                  entry.offset + MAX_E2EE_MEDIA_CHUNK_BYTES,
                );
                entry.resolve({
                  transferId,
                  offset: entry.offset,
                  dataBase64Url: toBase64Url(s),
                  eof: entry.offset + s.byteLength >= multiPayload.byteLength,
                });
              }
            }
          });
        }
        inFlight -= 1;
        return result;
      },
      closeMediaTransfer: vi.fn(),
      verifySha256: async (bytes, expected) => {
        verifiedTightBuffer =
          bytes.buffer instanceof ArrayBuffer &&
          bytes.byteOffset === 0 &&
          bytes.byteLength === bytes.buffer.byteLength;
        return sha256Hex(bytes) === expected;
      },
      createObjectUrl: (blob) => {
        createdBlobSize = blob.size;
        return "blob:pipelined";
      },
      revokeObjectUrl: vi.fn(),
    });

    const pipeArt = makeArtifact({
      id: "art-pipe",
      kind: "video",
      mimeType: "video/mp4",
      byteLength: multiPayload.byteLength,
      sha256: multiSha,
    });
    const pipeOutcome = await pipeSession.loadArtifact(pipeArt, { userInitiated: true });
    expect(pipeOutcome).toMatchObject({ status: "ready", url: "blob:pipelined" });
    expect(peakInFlight).toBe(4);
    expect(verifiedTightBuffer).toBe(true);
    expect(createdBlobSize).toBe(multiPayload.byteLength);
    pipeSession.disposeAll();

    // 2. Legacy 1-in-flight server rejecting concurrent reads with TRANSFER_BUSY downgrades cleanly
    let legacyActive = 0;
    let legacyBusyRejects = 0;
    const legacySession = createMediaSessionManager({
      getDeliveryMode: () => "e2ee_chunk",
      requestMediaTicket: vi.fn(),
      openMediaTransfer: async () => ({
        transferId: "tr-legacy",
        mimeType: "video/mp4",
        totalBytes: multiPayload.byteLength,
        sha256: multiSha,
      }),
      readMediaChunk: async (transferId, offset, length = MAX_E2EE_MEDIA_CHUNK_BYTES) => {
        if (legacyActive > 0) {
          legacyBusyRejects += 1;
          const err = new Error("busy") as Error & { code: string };
          err.code = "TRANSFER_BUSY";
          throw err;
        }
        legacyActive += 1;
        try {
          await Promise.resolve();
          const slice = multiPayload.subarray(offset, offset + length);
          return {
            transferId,
            offset,
            dataBase64Url: toBase64Url(slice),
            eof: offset + slice.byteLength >= multiPayload.byteLength,
          };
        } finally {
          legacyActive -= 1;
        }
      },
      closeMediaTransfer: vi.fn(),
      createObjectUrl: () => "blob:legacy",
      revokeObjectUrl: vi.fn(),
    });
    const legacyOutcome = await legacySession.loadArtifact(pipeArt, { userInitiated: true });
    expect(legacyOutcome).toMatchObject({ status: "ready", url: "blob:legacy" });
    expect(legacyBusyRejects).toBeGreaterThan(0);
    legacySession.disposeAll();

    // 3. uncachedBlobUrls revokes superseded same-key URLs and LRU-evicts oldest past maxUncachedBlobUrls
    const bigImgBytes = new Uint8Array(128).fill(5);
    const bigImgSha = sha256Hex(bigImgBytes);
    const revokedUncached: string[] = [];
    let uncachedSeq = 0;
    const uncachedSession = createMediaSessionManager({
      getDeliveryMode: () => "e2ee_chunk",
      maxImageCacheBytes: 64, // Force every 128B image into uncachedBlobUrls
      maxUncachedBlobUrls: 2,
      requestMediaTicket: vi.fn(),
      openMediaTransfer: async (artifactId) => ({
        transferId: `tr-${artifactId}`,
        mimeType: "image/png",
        totalBytes: bigImgBytes.byteLength,
        sha256: bigImgSha,
      }),
      readMediaChunk: async (transferId, offset, length = MAX_E2EE_MEDIA_CHUNK_BYTES) => {
        const slice = bigImgBytes.subarray(offset, offset + length);
        return {
          transferId,
          offset,
          dataBase64Url: toBase64Url(slice),
          eof: true,
        };
      },
      closeMediaTransfer: vi.fn(),
      createObjectUrl: () => `blob:uncached-${++uncachedSeq}`,
      revokeObjectUrl: (url) => {
        revokedUncached.push(url);
      },
    });
    const mkOversizedImg = (id: string) =>
      makeArtifact({
        id,
        kind: "image",
        mimeType: "image/png",
        byteLength: bigImgBytes.byteLength,
        sha256: bigImgSha,
      });

    // Load img-1 twice -> first blob URL is superseded and immediately revoked
    const first1 = await uncachedSession.loadArtifact(mkOversizedImg("oversized-1"), {
      userInitiated: true,
    });
    expect(first1).toMatchObject({ status: "ready", url: "blob:uncached-1" });
    const second1 = await uncachedSession.loadArtifact(mkOversizedImg("oversized-1"), {
      userInitiated: true,
    });
    expect(second1).toMatchObject({ status: "ready", url: "blob:uncached-2" });
    expect(revokedUncached).toEqual(["blob:uncached-1"]);

    // Load img-2 and img-3 -> cap of 2 evicts oldest (blob:uncached-2)
    await uncachedSession.loadArtifact(mkOversizedImg("oversized-2"), { userInitiated: true });
    expect(revokedUncached).toEqual(["blob:uncached-1"]);
    await uncachedSession.loadArtifact(mkOversizedImg("oversized-3"), { userInitiated: true });
    expect(revokedUncached).toEqual(["blob:uncached-1", "blob:uncached-2"]);

    // Pre-aborted previewSignal never creates or leaks a blob URL
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedOutcome = await uncachedSession.loadArtifact(mkOversizedImg("oversized-4"), {
      userInitiated: true,
      previewSignal: preAborted.signal,
    });
    expect(abortedOutcome.status).toBe("error");
    expect(uncachedSeq).toBe(4);

    uncachedSession.disposeAll();
    expect(revokedUncached).toEqual([
      "blob:uncached-1",
      "blob:uncached-2",
      "blob:uncached-3",
      "blob:uncached-4",
    ]);

    // 4. Fair-share E2EE scheduling: an 8-chunk video does not starve a concurrently started 1-chunk image,
    //    and ramps back up to 4-way pipelining once the small image finishes reading its chunk.
    const eightChunkVideo = new Uint8Array(MAX_E2EE_MEDIA_CHUNK_BYTES * 8).fill(11);
    const eightChunkSha = sha256Hex(eightChunkVideo);
    const tinyImg = new Uint8Array(64).fill(13);
    const tinyImgSha = sha256Hex(tinyImg);
    const fairOrder: string[] = [];
    let fairInFlight = 0;
    let fairPeakWhileVideoAlone = 0;
    let smallChunksRead = false;

    const fairSession = createMediaSessionManager({
      getDeliveryMode: () => "e2ee_chunk",
      requestMediaTicket: vi.fn(),
      openMediaTransfer: async (artifactId) =>
        artifactId === "fair-vid"
          ? {
              transferId: "tr-fair-vid",
              mimeType: "video/mp4",
              totalBytes: eightChunkVideo.byteLength,
              sha256: eightChunkSha,
            }
          : {
              transferId: "tr-fair-img",
              mimeType: "image/png",
              totalBytes: tinyImg.byteLength,
              sha256: tinyImgSha,
            },
      readMediaChunk: async (transferId, offset, length = MAX_E2EE_MEDIA_CHUNK_BYTES) => {
        fairInFlight += 1;
        if (smallChunksRead && transferId === "tr-fair-vid") {
          fairPeakWhileVideoAlone = Math.max(fairPeakWhileVideoAlone, fairInFlight);
        }
        try {
          await Promise.resolve();
          const source = transferId === "tr-fair-vid" ? eightChunkVideo : tinyImg;
          const slice = source.subarray(offset, offset + length);
          const eof = offset + slice.byteLength >= source.byteLength;
          // チャンク割り当ての公平性は、後続の非同期 WebCrypto 検証の完了順に依存しない。
          if (eof) fairOrder.push(transferId === "tr-fair-img" ? "img" : "vid");
          if (transferId === "tr-fair-img" && eof) {
            smallChunksRead = true;
          }
          return {
            transferId,
            offset,
            dataBase64Url: toBase64Url(slice),
            eof,
          };
        } finally {
          fairInFlight -= 1;
        }
      },
      closeMediaTransfer: vi.fn(),
      createObjectUrl: () => "blob:fair",
      revokeObjectUrl: vi.fn(),
    });
    const pFairVid = fairSession.loadArtifact(
      makeArtifact({
        id: "fair-vid",
        kind: "video",
        mimeType: "video/mp4",
        byteLength: eightChunkVideo.byteLength,
        sha256: eightChunkSha,
      }),
      { userInitiated: true },
    );
    const pFairImg = fairSession.loadArtifact(
      makeArtifact({
        id: "fair-img",
        kind: "image",
        mimeType: "image/png",
        byteLength: tinyImg.byteLength,
        sha256: tinyImgSha,
      }),
      { userInitiated: true },
    );
    const [fairVidRes, fairImgRes] = await Promise.all([pFairVid, pFairImg]);
    expect(fairVidRes.status).toBe("ready");
    expect(fairImgRes.status).toBe("ready");
    expect(fairOrder).toEqual(["img", "vid"]);
    expect(fairPeakWhileVideoAlone).toBe(4);
    fairSession.disposeAll();
  });
});
