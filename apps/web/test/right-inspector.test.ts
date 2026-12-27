import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { describe, expect, it, vi } from "vitest";
import type { RightPaneTab } from "../src/components/RightInspector.js";

interface TestNode {
  readonly kind: "element" | "text";
  readonly tag?: string;
  readonly props: Record<string, unknown>;
  text: string;
  readonly children: TestNode[];
  parent: TestNode | null;
}

interface RightInspectorHarness {
  readonly root: TestNode;
  readonly setVisible: (next: boolean) => void;
  readonly setActiveTab: (next: RightPaneTab) => void;
  readonly resolveModule: (name: string) => void;
  readonly rejectModule: (name: string, err: unknown) => void;
  readonly getLoadCount: (name: string) => number;
  readonly getPickerOptions: () => object;
  readonly getRepositoryActions: () => readonly unknown[];
  readonly getLastTaskComparisonsCount: () => number;
  readonly getEvidenceMemoReads: () => {
    readonly runs: number;
    readonly verdicts: number;
    readonly workspaceRuns: number;
  };
  readonly bumpVerificationData: () => void;
  readonly dispose: () => void;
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

function getText(node: TestNode): string {
  if (node.kind === "text") return node.text;
  return node.children.map(getText).join("");
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

let mountInstanceCounter = 0;

async function mountRightInspectorInSolid(
  initialVisible = true,
  localFolder = false,
): Promise<RightInspectorHarness> {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const webRoot = resolve(testDir, "..");
  const rightInspectorPath = resolve(webRoot, "src/components/RightInspector.tsx");
  const repoSettingsPath = resolve(webRoot, "src/components/RepositorySettings.tsx");
  const universalModuleId = "virtual:test-ri-universal";
  const resolvedUniversalId = "\0test-ri-universal";
  const entryModuleId = "virtual:test-ri-entry";
  const resolvedEntryId = "\0test-ri-entry";
  const iconStubId = "\0test-ri-icon-stub";
  const engineBadgeStubId = "\0test-ri-engine-badge-stub";
  const confirmDialogStubId = "\0test-ri-confirm-dialog-stub";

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
    import { createRoot, createSignal } from "solid-js";
    import { createComponent, createElement, insert } from ${JSON.stringify(universalModuleId)};
    import { RepositorySettings } from ${JSON.stringify(repoSettingsPath)};
    import { RightInspector } from ${JSON.stringify(rightInspectorPath)};

    export function mount(initialVisible = true) {
      let dispose = () => {};
      const root = createElement("div");
      const [visible, setVisible] = createSignal(initialVisible);
      const [activeTab, setActiveTab] = createSignal("inspector");
      let pickerOptions;
      const actions = [];
      let lastTaskComparisonsCount = -1;
      let runsReadCount = 0;
      let verdictsReadCount = 0;
      let workspaceRunsReadCount = 0;
      const [verificationTick, setVerificationTick] = createSignal(0);

      const deferreds = new Map();
      const loadCounts = new Map();
      const getDeferred = (name) => {
        let entry = deferreds.get(name);
        if (!entry) {
          let resolveFn = () => {};
          let rejectFn = () => {};
          const promise = new Promise((res, rej) => {
            resolveFn = res;
            rejectFn = rej;
          });
          // Prevent transient unhandledRejection before Solid attaches its handler on microtask
          promise.catch(() => {});
          entry = { promise, resolve: resolveFn, reject: rejectFn };
          deferreds.set(name, entry);
        }
        return entry;
      };

      const makeLoadedModule = (name) => {
        if (name === "SettingsPanels") {
          return {
            RepositorySettings,
            ProjectSettingsExtraFields: (props) => {
              const el = createElement("div");
              insert(el, () => "settings-visible:" + String(props.visible));
              return el;
            },
            SettingsTelemetrySections: () => createElement("div"),
          };
        }
        if (name === "TaskBoard") {
          return {
            TaskBoard: (props) => {
              const el = createElement("div");
              insert(el, () => {
                lastTaskComparisonsCount = props.comparisons.length;
                return "tasks:" + String(props.comparisons.length);
              });
              return el;
            },
          };
        }
        return {
          [name]: () => {
            const el = createElement("div");
            insert(el, "loaded:" + name);
            return el;
          },
        };
      };

      globalThis.__rightInspectorLazyLoader = (name) => {
        loadCounts.set(name, (loadCounts.get(name) ?? 0) + 1);
        return getDeferred(name).promise;
      };

      const reviewThread = {
        id: "t-worker-1",
        projectId: "proj-1",
        role: "worker",
        origin: "spawned",
        title: "Worker 1",
        preferredEngine: "codex",
        preferredModel: null,
        preferredEffort: null,
        usedFamilies: [],
        status: "idle",
        readOnly: false,
        requiresWorktree: ${!localFolder},
        repoId: "repo-1",
        parentThreadId: null,
        forkFromSeq: null,
        arenaGroupId: null,
        remindAt: null,
        remindNote: null,
        latestCheckpointRef: null,
        latestCheckpointSummary: null,
        finishSummary: null,
        finishNextSteps: null,
        conflictThreadIds: [],
        conflictDetails: [],
        revision: 1,
        createdAt: 100,
        updatedAt: 100,
      };
      const readyArena = {
        id: "arena-1",
        projectId: "proj-1",
        repoId: "repo-1",
        title: "Compare",
        prompt: "p",
        engines: ["claude", "codex"],
        workerThreadIds: ["t-worker-1"],
        status: "ready",
        createdAt: 100,
        updatedAt: 100,
      };
      const project = {
        id: "proj-1",
        name: "Demo",
        rootPath: "/repo",
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
        autoFailoverEnabled: true,
        worktreeSetupScript: null,
        createdAt: 100,
        updatedAt: 100,
      };
      const repo = {
        id: "repo-1",
        projectId: "proj-1",
        rootPath: "/repo",
        kind: "${localFolder ? "folder" : "git"}",
        defaultBaseBranch: "${localFolder ? "" : "main"}",
        isPrimary: true,
        checkoutIdentity: "id-1",
        createdAt: 100,
        updatedAt: 100,
      };
      const activity = {
        attention: 0,
        permissions: [],
        privilegedCommands: [],
        pendingPrivileged: [],
        failovers: [],
        waiting: [],
        ready: [readyArena],
        comparing: [],
        review: [],
        proposals: [],
        arenaIds: new Set(["arena-1"]),
        byId: new Map([[reviewThread.id, reviewThread]]),
      };

      createRoot((d) => {
        dispose = d;
        insert(
          root,
          createComponent(RightInspector, {
            get visible() {
              return visible();
            },
            onClose: () => setVisible(false),
            activity,
            onSelectArena: () => {},
            onAcceptFailover: () => {},
            onDismissFailover: () => {},
            connectionStatus: "connected",
            reconnectAttempt: 0,
            wsUrl: "ws://127.0.0.1:4100/ws",
            epoch: "e1",
            seq: 1,
            activeProject: project,
            requestVerification: async () => null,
            localProjectsPath: null,
            localChatsPath: null,
            repositories: [repo],
            onRepositoryChange: (action, _settle) => {
              // Keep the first request intentionally in-flight (never calling _settle)
              actions.push(action);
            },
            pickRepositoryDirectory: async (options) => {pickerOptions=options;return ({
              supported: false,
              cancelled: true,
              paths: [],
            });},
            listDirectory: async (targetPath) =>
              targetPath === "/Users/dev/repos/app-b"
                ? {
                    path: "/Users/dev/repos/app-b",
                    parent: "/Users/dev/repos",
                    isRepository: true,
                    folders: [],
                  }
                : {
                    path: "/Users/dev/repos",
                    parent: "/Users/dev",
                    isRepository: false,
                    folders: [{ name: "app-b", path: "/Users/dev/repos/app-b" }],
                  },
            activeTurn: undefined,
            selectedThreadId: reviewThread.id,
            threads: { [reviewThread.id]: reviewThread },
            permissions: [],
            tasks: [],
            sharedContext: { docs: {}, proposals: [] },
            reviewProposals: false,
            onToggleProposals: () => {},
            engineCircuits: {},
            inboxPendingCount: 0,
            autonomousPaused: false,
            autonomousTurnsSinceUser: 0,
            worktree: undefined,
            reviewThread,
            reviewWorktree: undefined,
            onOpenThreadDiff: () => {},
            diffError: null,
            diff: undefined,
            diffLoading: false,
            conflicts: [],
            conflictsByThread: {},
            prs: [],
            prsByThread: {},
            defaultBaseBranch: "main",
            isConnected: true,
            isCreatingPr: false,
            get activeTab() {
              return activeTab();
            },
            onActiveTabChange: setActiveTab,
            onSelectThread: () => {},
            onResolvePermission: () => {},
            onReconnect: () => {},
            onRequestDiff: () => {},
            onCreatePullRequest: () => {},
            onUpdateTaskStatus: () => {},
            onUpdateGoalDocument: () => {},
            onReplaceContextSection: () => {},
            onAppendContextEntry: () => {},
            onReviewContextProposal: () => {},
            onScheduleReminder: () => {},
            onCancelReminder: () => {},
            onUpdateProjectSettings: () => {},
            get verificationSpecs() {
              return {};
            },
            get verificationRuns() {
              runsReadCount += 1;
              void verificationTick();
              return {};
            },
            get reviewVerdicts() {
              verdictsReadCount += 1;
              void verificationTick();
              return {};
            },
            get workspaceVerificationRuns() {
              workspaceRunsReadCount += 1;
              void verificationTick();
              return {};
            },
          }),
        );
      });

      return {
        root,
        setVisible,
        setActiveTab,
        resolveModule: (name) => {
          const entry = getDeferred(name);
          deferreds.delete(name);
          entry.resolve(makeLoadedModule(name));
        },
        rejectModule: (name, err) => {
          const entry = getDeferred(name);
          deferreds.delete(name);
          entry.reject(err);
        },
        getLoadCount: (name) => loadCounts.get(name) ?? 0,
        getPickerOptions:()=>pickerOptions,
        getRepositoryActions: () => actions,
        getLastTaskComparisonsCount: () => lastTaskComparisonsCount,
        getEvidenceMemoReads: () => ({
          runs: runsReadCount,
          verdicts: verdictsReadCount,
          workspaceRuns: workspaceRunsReadCount,
        }),
        bumpVerificationData: () => setVerificationTick((n) => n + 1),
        dispose: () => {
          delete globalThis.__rightInspectorLazyLoader;
          dispose();
        },
      };
    }
  `;

  const result = await build({
    root: webRoot,
    configFile: false,
    logLevel: "silent",
    resolve: {
      conditions: ["browser"],
    },
    plugins: [
      {
        name: "right-inspector-test-virtual-modules",
        enforce: "pre",
        resolveId(id, importer) {
          if (id === entryModuleId || id.endsWith(entryModuleId)) return resolvedEntryId;
          if (id === universalModuleId || id.endsWith(universalModuleId)) {
            return resolvedUniversalId;
          }
          if (
            importer &&
            (id === "./Icon.js" || id === "./EngineBadge.js" || id === "./ConfirmationDialog.js")
          ) {
            if (id === "./Icon.js") return iconStubId;
            if (id === "./EngineBadge.js") return engineBadgeStubId;
            if (id === "./ConfirmationDialog.js") return confirmDialogStubId;
          }
          return null;
        },
        load(id) {
          if (id === resolvedUniversalId) return universalRendererSource;
          if (id === resolvedEntryId) return entrySource;
          if (id === iconStubId) {
            return `export function Icon() { return null; }`;
          }
          if (id === engineBadgeStubId) {
            return `export const ENGINE_META = {
              claude: { label: "Claude" },
              codex: { label: "Codex" },
              antigravity: { label: "Antigravity" },
              grok: { label: "Grok" },
            };`;
          }
          if (id === confirmDialogStubId) {
            return `export function ConfirmationDialog(props) { return props.children; }`;
          }
          return null;
        },
        transform(code, id) {
          if (id === rightInspectorPath) {
            const next = code.replace(
              /import\("\.\/(InspectorInboxPanel|TaskBoard|SharedContextPanel|DiffViewer|FormalVerificationPanel|SubscriptionsPanel|RemoteAccessPanel|SettingsPanels)\.js"\)/g,
              'globalThis.__rightInspectorLazyLoader("$1")',
            );
            return { code: next, map: null };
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
      lib: {
        entry: entryModuleId,
        formats: ["es"],
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  });

  const outputs = Array.isArray(result) ? result : [result];
  const firstOutput = outputs[0];
  if (!firstOutput || !("output" in firstOutput)) {
    throw new Error("Expected RollupOutput from Vite in-memory build");
  }
  const chunk = firstOutput.output.find((item) => item.type === "chunk");
  if (chunk?.type !== "chunk") {
    throw new Error("Expected JS chunk from Vite in-memory build");
  }
  mountInstanceCounter += 1;
  const freshChunkCode = `${chunk.code}\n// mount-instance-${String(mountInstanceCounter)}\n`;
  const modUrl = `data:text/javascript;base64,${Buffer.from(freshChunkCode, "utf8").toString("base64")}`;
  const mod = (await import(modUrl)) as {
    readonly mount: (initialVisible?: boolean) => RightInspectorHarness;
  };
  return mod.mount(initialVisible);
}

describe("RightInspector lazy Suspense fallbacks and visibility state retention", () => {
  it("renders role=status loading fallbacks for all lazy tabs and preserves in-flight RepositorySettings state across close/reopen", async () => {
    const harness = await mountRightInspectorInSolid();
    try {
      const statusTexts = () =>
        collectNodes(harness.root, (n) => n.kind === "element" && n.props["role"] === "status").map(
          getText,
        );

      // 1. Every lazy tab renders a role="status" loading indicator while its chunk is pending
      expect(statusTexts()).toEqual(["Loading inbox…"]);
      harness.resolveModule("InspectorInboxPanel");
      await flushMicrotasks();
      expect(statusTexts()).toEqual([]);
      expect(getText(harness.root)).toContain("loaded:InspectorInboxPanel");

      const lazyTabCases: ReadonlyArray<readonly [RightPaneTab, string, string]> = [
        ["tasks", "TaskBoard", "Loading tasks…"],
        ["context", "SharedContextPanel", "Loading context…"],
        ["diff", "DiffViewer", "Loading changes…"],
        ["verify", "FormalVerificationPanel", "Loading verification…"],
        ["subs", "SubscriptionsPanel", "Loading subscriptions…"],
        ["remote", "RemoteAccessPanel", "Loading remote access…"],
      ];
      for (const [tab, moduleName, expectedStatus] of lazyTabCases) {
        harness.setActiveTab(tab);
        expect(statusTexts()).toEqual(
          tab === "diff" ? [expectedStatus, "Loading verification…"] : [expectedStatus],
        );
        harness.resolveModule(moduleName);
        await flushMicrotasks();
        expect(statusTexts()).toEqual(tab === "diff" ? ["Loading verification…"] : []);
        if (tab === "verify") {
          expect(getText(harness.root)).toContain("loaded:DiffViewer");
          expect(getText(harness.root)).toContain("loaded:FormalVerificationPanel");
          expect(
            collectNodes(harness.root, (n) => n.props["data-evidence-verification"] === "true")[0]
              ?.props.open,
          ).toBe(true);
        }
      }

      // activeComparisons still returns empty when !visible while mounted
      harness.setActiveTab("tasks");
      expect(harness.getLastTaskComparisonsCount()).toBe(1);
      harness.setVisible(false);
      expect(harness.getLastTaskComparisonsCount()).toBe(0);
      harness.setVisible(true);
      expect(harness.getLastTaskComparisonsCount()).toBe(1);

      // reviewThreadsList returns empty and DiffViewer unmounts while !visible (freeing diff DOM/tokens
      // without re-fetching its lazy chunk on reopen)
      harness.setActiveTab("diff");
      const optionCount = () =>
        collectNodes(harness.root, (n) => n.kind === "element" && n.tag === "option").length;
      expect(optionCount()).toBe(1);
      expect(getText(harness.root)).toContain("loaded:DiffViewer");
      expect(harness.getLoadCount("DiffViewer")).toBe(1);
      harness.setVisible(false);
      expect(optionCount()).toBe(0);
      expect(getText(harness.root)).not.toContain("loaded:DiffViewer");

      // Background verification store updates while !visible must not churn allRunsList/allVerdictsList/allWorkspaceRunsList
      const readsWhileHidden = harness.getEvidenceMemoReads();
      harness.bumpVerificationData();
      harness.bumpVerificationData();
      expect(harness.getEvidenceMemoReads()).toEqual(readsWhileHidden);

      harness.setVisible(true);
      expect(optionCount()).toBe(1);
      expect(getText(harness.root)).toContain("loaded:DiffViewer");
      expect(harness.getLoadCount("DiffViewer")).toBe(1);
      expect(harness.getEvidenceMemoReads().runs).toBeGreaterThan(readsWhileHidden.runs);

      // 2. General settings tab shows role="status" loading fallbacks while SettingsPanels loads
      harness.setActiveTab("settings");
      expect(statusTexts()).toEqual([
        "Loading repositories…",
        "Loading settings…",
        "Loading status…",
      ]);
      harness.resolveModule("SettingsPanels");
      await flushMicrotasks();
      expect(statusTexts()).toEqual([]);

      // 3. Open the Connect repository form, submit an AttachRepository request that stays in-flight,
      // close the inspector (visible=false), reopen (visible=true), and verify the form & pending state
      // stayed mounted so duplicate submission is blocked.
      const connectBtn = collectNodes(
        harness.root,
        (n) => n.kind === "element" && n.tag === "button" && getText(n) === "Connect repository",
      )[0];
      expect(connectBtn).toBeDefined();
      (connectBtn?.props["onClick"] as (() => void) | undefined)?.();

      const pathInput = collectNodes(
        harness.root,
        (n) =>
          n.kind === "element" &&
          n.tag === "input" &&
          n.props["placeholder"] === "/path/to/repository",
      )[0];
      expect(pathInput).toBeDefined();
      (
        pathInput?.props["onInput"] as
          | ((ev: { currentTarget: { value: string } }) => void)
          | undefined
      )?.({ currentTarget: { value: "/tmp/example-repo" } });

      const form = collectNodes(harness.root, (n) => n.kind === "element" && n.tag === "form")[0];
      expect(form).toBeDefined();
      const submitForm = () => {
        (form?.props["onSubmit"] as ((ev: { preventDefault: () => void }) => void) | undefined)?.({
          preventDefault: () => {},
        });
      };

      submitForm();
      expect(harness.getRepositoryActions()).toHaveLength(1);

      const submitBtn = () =>
        collectNodes(
          harness.root,
          (n) => n.kind === "element" && n.tag === "button" && n.props["type"] === "submit",
        )[0];
      expect(submitBtn()?.props["disabled"]).toBe(true);

      // Close and reopen RightInspector: aside toggles hidden, RepositorySettings must NOT unmount
      const aside = collectNodes(harness.root, (n) => n.kind === "element" && n.tag === "aside")[0];
      harness.setVisible(false);
      expect(aside?.props["hidden"]).toBe(true);
      harness.setVisible(true);
      expect(aside?.props["hidden"]).toBe(false);

      // Pending form and disabled submit button survive close/reopen; re-submitting does NOT duplicate
      expect(submitBtn()?.props["disabled"]).toBe(true);
      submitForm();
      expect(harness.getRepositoryActions()).toHaveLength(1);
    } finally {
      harness.dispose();
    }
  });

  it("renders role=alert recovery UI with Retry and Reload page when a lazy panel import rejects", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    const harness = await mountRightInspectorInSolid();
    try {
      const alertNodes = () =>
        collectNodes(harness.root, (n) => n.kind === "element" && n.props["role"] === "alert");
      const statusTexts = () =>
        collectNodes(harness.root, (n) => n.kind === "element" && n.props["role"] === "status").map(
          getText,
        );
      const findButton = (label: string) =>
        collectNodes(
          harness.root,
          (n) => n.kind === "element" && n.tag === "button" && getText(n) === label,
        )[0];

      // Reject initial Inbox lazy chunk load
      expect(statusTexts()).toEqual(["Loading inbox…"]);
      expect(harness.getLoadCount("InspectorInboxPanel")).toBe(1);
      harness.rejectModule("InspectorInboxPanel", new Error("Chunk load failed: 404"));
      await flushMicrotasks();

      expect(statusTexts()).toEqual([]);
      const alerts = alertNodes();
      expect(alerts).toHaveLength(1);
      const alertText = alerts[0] ? getText(alerts[0]) : "";
      expect(alertText).toContain("Couldn't load this panel.");
      expect(alertText).toContain("Chunk load failed: 404");

      // Reload page button invokes location.reload()
      const reloadBtn = findButton("Reload page");
      expect(reloadBtn).toBeDefined();
      (reloadBtn?.props["onClick"] as (() => void) | undefined)?.();
      expect(reload).toHaveBeenCalledTimes(1);

      // Retry button resets the ErrorBoundary, re-invokes lazy import, and recovers cleanly
      const retryBtn = findButton("Retry");
      expect(retryBtn).toBeDefined();
      (retryBtn?.props["onClick"] as (() => void) | undefined)?.();
      expect(alertNodes()).toHaveLength(0);
      expect(statusTexts()).toEqual(["Loading inbox…"]);
      expect(harness.getLoadCount("InspectorInboxPanel")).toBe(2);

      harness.resolveModule("InspectorInboxPanel");
      await flushMicrotasks();
      expect(statusTexts()).toEqual([]);
      expect(alertNodes()).toHaveLength(0);
      expect(getText(harness.root)).toContain("loaded:InspectorInboxPanel");

      // Multi-lazy General settings tab collapses chunk failure into a single alert,
      // does not block switching away to another tab, and recovers via Retry
      harness.setActiveTab("settings");
      harness.rejectModule("SettingsPanels", new Error("Network offline"));
      await flushMicrotasks();
      expect(alertNodes()).toHaveLength(1);
      expect(getText(alertNodes()[0] as TestNode)).toContain("Network offline");

      // Switching away to Inbox remains healthy (ErrorBoundary is scoped per tab)
      harness.setActiveTab("inspector");
      expect(alertNodes()).toHaveLength(0);
      expect(getText(harness.root)).toContain("loaded:InspectorInboxPanel");

      // Switching back to Settings retries cleanly and loads RepositorySettings
      harness.setActiveTab("settings");
      harness.resolveModule("SettingsPanels");
      await flushMicrotasks();
      expect(alertNodes()).toHaveLength(0);
      expect(findButton("Connect repository")).toBeDefined();
    } finally {
      harness.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("defers lazy panel chunk loading while initially closed and keeps state mounted after first open", async () => {
    const harness = await mountRightInspectorInSolid(false);
    try {
      const aside = collectNodes(harness.root, (n) => n.kind === "element" && n.tag === "aside")[0];
      expect(aside).toBeDefined();
      expect(aside?.props["hidden"]).toBe(true);
      // Cold boot with hidden inspector must not fetch or mount any lazy tab chunk
      expect(harness.getLoadCount("InspectorInboxPanel")).toBe(0);

      // First open triggers lazy chunk load once
      harness.setVisible(true);
      expect(harness.getLoadCount("InspectorInboxPanel")).toBe(1);
      harness.resolveModule("InspectorInboxPanel");
      await flushMicrotasks();
      expect(getText(harness.root)).toContain("loaded:InspectorInboxPanel");

      // Closing and reopening preserves mounted panel without triggering another import
      harness.setVisible(false);
      expect(aside?.props["hidden"]).toBe(true);
      harness.setVisible(true);
      expect(harness.getLoadCount("InspectorInboxPanel")).toBe(1);
      expect(getText(harness.root)).toContain("loaded:InspectorInboxPanel");
    } finally {
      harness.dispose();
    }
  });

  it("閉じても残る Project Settings に、パネルの表示状態を渡す", async () => {
    const harness = await mountRightInspectorInSolid();
    try {
      harness.setActiveTab("settings");
      harness.resolveModule("SettingsPanels");
      await vi.waitFor(() => expect(getText(harness.root)).toContain("settings-visible:true"));
      harness.setVisible(false);
      expect(getText(harness.root)).toContain("settings-visible:false");
      harness.setVisible(true);
      expect(getText(harness.root)).toContain("settings-visible:true");
    } finally {
      harness.dispose();
    }
  });

  it("renders modal LazyPanelBoundary fallback with Retry and Close on chunk failure and recovers on Retry", async () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const webRoot = resolve(testDir, "..");
    const lazyBoundaryPath = resolve(webRoot, "src/components/LazyBoundary.tsx");
    const universalId = "\0test-lb-universal";
    const entryId = "\0test-lb-entry";
    const built = await build({
      root: webRoot,
      configFile: false,
      logLevel: "silent",
      resolve: {
        conditions: ["browser"],
      },
      plugins: [
        {
          name: "virtual-lb-test",
          enforce: "pre",
          resolveId(id) {
            if (id === "virtual:lb-universal" || id.endsWith("virtual:lb-universal")) {
              return universalId;
            }
            if (id === "virtual:lb-entry" || id.endsWith("virtual:lb-entry")) {
              return entryId;
            }
            return null;
          },
          load(id) {
            if (id === universalId) {
              return `
                import { createRenderer } from "solid-js/universal";
                const renderer = createRenderer({
                  createElement(tag) { return { kind: "element", tag, props: {}, text: "", children: [], parent: null }; },
                  createTextNode(value) { return { kind: "text", props: {}, text: String(value), children: [], parent: null }; },
                  replaceText(node, value) { node.text = String(value); },
                  setProperty(node, name, value) { node.props[name] = value; },
                  insertNode(parent, node, anchor) {
                    if (node.parent) {
                      const prev = node.parent.children.indexOf(node);
                      if (prev >= 0) node.parent.children.splice(prev, 1);
                    }
                    node.parent = parent;
                    if (!anchor) { parent.children.push(node); return; }
                    const idx = parent.children.indexOf(anchor);
                    if (idx < 0) parent.children.push(node);
                    else parent.children.splice(idx, 0, node);
                  },
                  isTextNode(node) { return node.kind === "text"; },
                  removeNode(parent, node) {
                    const idx = parent.children.indexOf(node);
                    if (idx >= 0) parent.children.splice(idx, 1);
                    node.parent = null;
                  },
                  getParentNode(node) { return node.parent; },
                  getFirstChild(node) { return node.children[0] ?? null; },
                  getNextSibling(node) {
                    if (!node.parent) return null;
                    const idx = node.parent.children.indexOf(node);
                    return idx >= 0 ? (node.parent.children[idx + 1] ?? null) : null;
                  },
                });
                export const { render, effect, memo, createComponent, createElement, createTextNode, insertNode, insert, spread, setProp, mergeProps, use } = renderer;
              `;
            }
            if (id === entryId) {
              return `
                import { lazy } from "solid-js";
                import { render, createComponent, createElement } from "virtual:lb-universal";
                import { LazyPanelBoundary } from ${JSON.stringify(lazyBoundaryPath)};

                export function mountModalBoundary() {
                  let attempts = 0;
                  let dismissed = 0;
                  const LazyDialog = lazy(() => {
                    attempts += 1;
                    if (attempts === 1) {
                      return Promise.reject(new Error("Dialog chunk 503"));
                    }
                    return Promise.resolve({
                      default: () => {
                        const el = createElement("div");
                        el.children.push({ kind: "text", props: {}, text: "dialog-loaded", children: [], parent: el });
                        return el;
                      },
                    });
                  });
                  const root = createElement("div");
                  const dispose = render(
                    () =>
                      createComponent(LazyPanelBoundary, {
                        modal: true,
                        title: "Couldn't load test dialog.",
                        onDismiss: () => {
                          dismissed += 1;
                        },
                        get children() {
                          return createComponent(LazyDialog, {});
                        },
                      }),
                    root,
                  );
                  return {
                    root,
                    getAttempts: () => attempts,
                    getDismissed: () => dismissed,
                    dispose,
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
            moduleName: "virtual:lb-universal",
          },
        }),
      ],
      build: {
        write: false,
        minify: false,
        lib: { entry: "virtual:lb-entry", formats: ["es"], fileName: "entry" },
      },
    });
    const output = Array.isArray(built) ? built[0] : built;
    const chunk =
      output && "output" in output ? output.output.find((o) => o.type === "chunk") : null;
    if (chunk?.type !== "chunk") {
      throw new Error("Expected bundled LazyBoundary test chunk");
    }
    const mod = (await import(
      `data:text/javascript;base64,${Buffer.from(chunk.code, "utf8").toString("base64")}`
    )) as {
      mountModalBoundary: () => {
        root: TestNode;
        getAttempts: () => number;
        getDismissed: () => number;
        dispose: () => void;
      };
    };
    const harness = mod.mountModalBoundary();
    try {
      await flushMicrotasks();
      const alerts = collectNodes(harness.root, (n) => n.props["role"] === "alert");
      expect(alerts).toHaveLength(1);
      expect(getText(alerts[0] as TestNode)).toContain("Couldn't load test dialog.");
      expect(getText(alerts[0] as TestNode)).toContain("Dialog chunk 503");

      const findBtn = (label: string) =>
        collectNodes(harness.root, (n) => n.kind === "element" && n.tag === "button").find(
          (b) => getText(b).trim() === label,
        );
      const closeBtn = findBtn("Close");
      expect(closeBtn).toBeDefined();
      (closeBtn?.props["onClick"] as (() => void) | undefined)?.();
      expect(harness.getDismissed()).toBe(1);

      const retryBtn = findBtn("Retry");
      expect(retryBtn).toBeDefined();
      (retryBtn?.props["onClick"] as (() => void) | undefined)?.();
      await flushMicrotasks();
      expect(harness.getAttempts()).toBe(2);
      expect(collectNodes(harness.root, (n) => n.props["role"] === "alert")).toHaveLength(0);
      expect(getText(harness.root)).toContain("dialog-loaded");
    } finally {
      harness.dispose();
    }
  });

  it("ローカルフォルダの変更対象には接続先名とパスを表示し、Git 差分を読み込まない", async () => {
    const harness = await mountRightInspectorInSolid(true, true);
    try {
      harness.setActiveTab("diff");
      await flushMicrotasks();
      const text = getText(harness.root);
      expect(text).toContain("Worker 1 · repo");
      expect(text).toContain("Local folder — files are edited directly in place");
      expect(text).toContain("/repo");
      expect(text).not.toContain("Disconnected repository");
      expect(text).not.toContain("Reconnect this repository");
      expect(harness.getLoadCount("DiffViewer")).toBe(0);
    } finally {
      harness.dispose();
    }
  });

  it("falls back to daemon folder browser in RepositorySettings when native picker is unsupported", async () => {
    const harness = await mountRightInspectorInSolid();
    try {
      const findButton = (label: string) =>
        collectNodes(harness.root, (n) => n.kind === "element" && n.tag === "button").find((b) =>
          getText(b).includes(label),
        );

      harness.setActiveTab("settings");
      await flushMicrotasks();
      harness.resolveModule("SettingsPanels");
      await flushMicrotasks();

      (findButton("Connect repository")?.props["onClick"] as (() => void) | undefined)?.();
      await flushMicrotasks();

      // Clicking "Choose folder…" gets supported=false (e.g. Android remote session) and opens
      // the daemon host folder browser so the user can pick a PC folder.
      (findButton("Choose folder…")?.props["onClick"] as (() => void) | undefined)?.();
      await flushMicrotasks();
      expect(Object.getOwnPropertyDescriptor(harness.getPickerOptions(), "title")).toMatchObject({
        value: "Select repository or folder",
      });
      expect(
        Object.getOwnPropertyDescriptor(harness.getPickerOptions(), "title")?.get,
      ).toBeUndefined();
      expect(getText(harness.root)).toContain("Folder on daemon host");
      expect(getText(harness.root)).toContain("Local folder");
      expect(findButton("Use this folder")?.props["disabled"]).toBe(false);

      (findButton("Use this folder")?.props["onClick"] as (() => void) | undefined)?.();
      await flushMicrotasks();
      expect(getText(harness.root)).toContain("files are edited directly in place");
      expect(collectNodes(harness.root, (n) => n.props["placeholder"] === "main")).toHaveLength(0);
      (findButton("Choose folder…")?.props["onClick"] as (() => void) | undefined)?.();
      await flushMicrotasks();

      // Navigate into the Git repository folder on the PC host
      (findButton("app-b")?.props["onClick"] as (() => void) | undefined)?.();
      await flushMicrotasks();
      expect(getText(harness.root)).toContain("Git repository");
      expect(findButton("Use this folder")?.props["disabled"]).toBe(false);

      // Apply the selected folder to the Local repository path input
      (findButton("Use this folder")?.props["onClick"] as (() => void) | undefined)?.();
      await flushMicrotasks();
      const pathInput = collectNodes(
        harness.root,
        (n) =>
          n.kind === "element" &&
          n.tag === "input" &&
          n.props["placeholder"] === "/path/to/repository",
      )[0];
      expect(pathInput?.props["value"]).toBe("/Users/dev/repos/app-b");
    } finally {
      harness.dispose();
    }
  });
});
