import { always, eventually, now } from "@antithesishq/bombadil";
import { actions, extract, registerCustomAction, weighted } from "@antithesishq/bombadil/browser";
import {
  back,
  clicks,
  forward,
  reload,
  scroll,
} from "@antithesishq/bombadil/browser/defaults/actions";

export {
  noConsoleErrors,
  noHttpErrorCodes,
  noUncaughtExceptions,
  noUnhandledPromiseRejections,
} from "@antithesishq/bombadil/browser/defaults/properties";

type PageSnapshot = {
  readonly hasMountedRoot: boolean;
  readonly hasThreePanes: boolean;
  readonly connectionStatus: string;
  readonly isConnected: boolean;
  readonly hasActiveProject: boolean;
  readonly hasActiveThread: boolean;
  readonly threadTitle: string;
  readonly selectedEngine: string;
  readonly threadCount: number;
  readonly userMessageCount: number;
  readonly assistantMessageCount: number;
  readonly streamingMessageCount: number;
  readonly duplicateMessageIdCount: number;
  readonly approveButtonCount: number;
  readonly denyButtonCount: number;
  readonly hasRecentDecisions: boolean;
  readonly hasStopTurnButton: boolean;
  readonly safeModeBannerVisible: boolean;
  readonly hasCommandError: boolean;
  readonly unsafeLinkCount: number;
  readonly safeLinkCount: number;
  readonly hasNaNOrUndefinedText: boolean;
  readonly http5xxCount: number;
  readonly canSendPrompt: boolean;
  readonly activeRightTab: string;
  readonly hasDiffViewer: boolean;
  readonly diffLineCount: number;
  readonly prLinkCount: number;
  readonly hasConflictBadge: boolean;
  readonly hasTaskBoard: boolean;
  readonly taskCardCount: number;
  readonly updatedTaskCount: number;
  readonly hasSharedContext: boolean;
  readonly pendingProposalCount: number;
  readonly resolvedProposalCount: number;
  readonly contextEntryCount: number;
  readonly autonomousPausedBannerVisible: boolean;
};

const UNSAFE_HREF_RE = /^\s*(javascript|vbscript|data\s*:\s*text\/html)/i;
const NAN_OR_UNDEFINED_RE = /(?:^|[\s:(])(?:NaN|undefined)(?:$|[\s),.!?;:])/;

const pageSnapshot = extract<PageSnapshot>((state) => {
  const doc = state.document;
  const root = doc.getElementById("root");
  const hasMountedRoot = Boolean(root && root.childElementCount > 0);

  const asides = Array.from(doc.querySelectorAll("aside"));
  const mainEl = doc.querySelector("main");
  const hasThreePanes = asides.length === 2 && mainEl !== null;

  const connSpan = doc.querySelector('span[title^="WebSocket:"]');
  const connTitle = connSpan?.getAttribute("title") ?? "";
  const connectionStatus = connTitle.startsWith("WebSocket: ")
    ? connTitle.slice("WebSocket: ".length).trim()
    : "unknown";
  const isConnected = connectionStatus === "connected";

  const projectSelect = doc.querySelector(
    'select[aria-label="Active Project"]',
  ) as HTMLSelectElement | null;
  const hasActiveProject = Boolean(projectSelect && projectSelect.value.trim().length > 0);

  const h1 = mainEl?.querySelector("header h1") ?? null;
  const threadTitle = (h1?.textContent ?? "").trim();
  const hasActiveThread = threadTitle.length > 0;

  const engineSelect = doc.querySelector(
    'select[aria-label="Switch Thread Engine"]',
  ) as HTMLSelectElement | null;
  const selectedEngine = (engineSelect?.value ?? "").trim();

  const leftAside = asides[0] ?? null;
  const rightAside = asides[1] ?? null;

  const threadButtons = leftAside
    ? Array.from(leftAside.querySelectorAll("button")).filter((btn) => {
        const label = (btn.textContent ?? "").trim();
        return (
          label !== "+ New" &&
          label !== "Cancel" &&
          label !== "Create Project" &&
          label !== "+ Thread" &&
          label !== "×" &&
          label !== "Add"
        );
      })
    : [];
  const threadCount = threadButtons.length;

  const messageCards = mainEl
    ? Array.from(mainEl.querySelectorAll("div.rounded-xl.border.px-4.py-3"))
    : [];

  let userMessageCount = 0;
  let assistantMessageCount = 0;
  let streamingMessageCount = 0;
  const seenMessageIds = new Set<string>();
  let duplicateMessageIdCount = 0;

  for (const card of messageCards) {
    const headerSpans = Array.from(card.querySelectorAll("span"));
    const roleLabel = (headerSpans[0]?.textContent ?? "").trim();
    if (roleLabel === "You") {
      userMessageCount += 1;
    } else if (roleLabel === "Agent") {
      assistantMessageCount += 1;
    }

    const isStreaming = headerSpans.some((s) => (s.textContent ?? "").trim() === "streaming");
    if (isStreaming) {
      streamingMessageCount += 1;
    }

    const idSpan = card.querySelector("span.font-mono.text-zinc-600");
    const idText = (idSpan?.textContent ?? "").trim();
    if (idText.length > 0) {
      if (seenMessageIds.has(idText)) {
        duplicateMessageIdCount += 1;
      } else {
        seenMessageIds.add(idText);
      }
    }
  }

  const rightButtons = rightAside ? Array.from(rightAside.querySelectorAll("button")) : [];
  let approveButtonCount = 0;
  let denyButtonCount = 0;
  for (const btn of rightButtons) {
    const label = (btn.textContent ?? "").trim();
    if (label === "Approve") {
      approveButtonCount += 1;
    } else if (label === "Deny") {
      denyButtonCount += 1;
    }
  }

  const rightText = rightAside?.textContent ?? "";
  const hasRecentDecisions = rightText.includes("Recent Decisions");

  const mainButtons = mainEl ? Array.from(mainEl.querySelectorAll("button")) : [];
  const hasStopTurnButton = mainButtons.some(
    (btn) => (btn.textContent ?? "").trim() === "Stop Turn",
  );
  const hasCommandError = mainButtons.some((btn) => (btn.textContent ?? "").trim() === "Dismiss");

  const safeModeBannerVisible = mainEl
    ? Array.from(mainEl.querySelectorAll("span")).some(
        (span) => (span.textContent ?? "").trim() === "Safe Mode",
      )
    : false;

  const anchors = Array.from(doc.querySelectorAll("a[href]"));
  let unsafeLinkCount = 0;
  let safeLinkCount = 0;
  for (const anchor of anchors) {
    const href = anchor.getAttribute("href") ?? "";
    if (UNSAFE_HREF_RE.test(href)) {
      unsafeLinkCount += 1;
    } else if (/^https?:\/\//i.test(href.trim())) {
      safeLinkCount += 1;
    }
  }

  const bodyText = doc.body?.textContent ?? "";
  const hasNaNOrUndefinedText = NAN_OR_UNDEFINED_RE.test(bodyText);

  let http5xxCount = 0;
  if (state.window.performance && typeof state.window.performance.getEntriesByType === "function") {
    const resources = state.window.performance.getEntriesByType("resource");
    for (const entry of resources) {
      const status = (
        entry as PerformanceResourceTiming & {
          responseStatus?: number;
        }
      ).responseStatus;
      if (typeof status === "number" && status >= 500) {
        http5xxCount += 1;
      }
    }
  }

  const textarea = mainEl?.querySelector("textarea") as HTMLTextAreaElement | null;
  const canSendPrompt = Boolean(textarea && !textarea.disabled && isConnected);

  const diffTab = rightAside?.querySelector(
    'button[role="tab"][aria-label="Diff & PR"]',
  ) as HTMLButtonElement | null;
  const tasksTab = rightAside?.querySelector(
    'button[role="tab"][aria-label="Task Board"]',
  ) as HTMLButtonElement | null;
  const contextTab = rightAside?.querySelector(
    'button[role="tab"][aria-label="Shared Context"]',
  ) as HTMLButtonElement | null;

  let activeRightTab = "inspector";
  if (tasksTab?.getAttribute("aria-selected") === "true") {
    activeRightTab = "tasks";
  } else if (contextTab?.getAttribute("aria-selected") === "true") {
    activeRightTab = "context";
  } else if (diffTab?.getAttribute("aria-selected") === "true") {
    activeRightTab = "diff";
  }

  const diffSection = rightAside?.querySelector('section[aria-label="Diff and Pull Request"]');
  const hasDiffViewer = Boolean(diffSection);
  const diffLineCount = diffSection ? diffSection.querySelectorAll(".ap-diff-line").length : 0;
  const prLinkCount = diffSection
    ? Array.from(diffSection.querySelectorAll("a[href]")).filter(
        (a) => (a.textContent ?? "").trim() === "Open PR ↗",
      ).length
    : 0;
  const hasConflictBadge = bodyText.includes("! Conflicts:");

  const taskBoardSection = rightAside?.querySelector('section[aria-label="Shared Task Board"]');
  const hasTaskBoard = Boolean(taskBoardSection);
  const taskCards = taskBoardSection
    ? Array.from(taskBoardSection.querySelectorAll("article[data-task-id]"))
    : [];
  const taskCardCount = taskCards.length;
  const updatedTaskCount = taskCards.filter((card) => {
    const status = card.getAttribute("data-task-status");
    return status === "review" || status === "merged";
  }).length;

  const sharedContextSection = rightAside?.querySelector('section[aria-label="Shared Context"]');
  const hasSharedContext = Boolean(sharedContextSection);
  const proposalEls = sharedContextSection
    ? Array.from(sharedContextSection.querySelectorAll("[data-proposal-id]"))
    : [];
  const pendingProposalCount = proposalEls.filter(
    (el) => el.getAttribute("data-proposal-status") === "pending",
  ).length;
  const resolvedProposalCount = proposalEls.filter((el) => {
    const st = el.getAttribute("data-proposal-status");
    return st === "accepted" || st === "rejected";
  }).length;
  const contextEntryCount = sharedContextSection
    ? sharedContextSection.querySelectorAll("[data-context-entry-id]").length
    : 0;

  const autonomousPausedBannerVisible = Boolean(
    mainEl?.querySelector('div[role="status"][aria-label="Autonomous Loop Paused"]'),
  );

  return {
    hasMountedRoot,
    hasThreePanes,
    connectionStatus,
    isConnected,
    hasActiveProject,
    hasActiveThread,
    threadTitle,
    selectedEngine,
    threadCount,
    userMessageCount,
    assistantMessageCount,
    streamingMessageCount,
    duplicateMessageIdCount,
    approveButtonCount,
    denyButtonCount,
    hasRecentDecisions,
    hasStopTurnButton,
    safeModeBannerVisible,
    hasCommandError,
    unsafeLinkCount,
    safeLinkCount,
    hasNaNOrUndefinedText,
    http5xxCount,
    canSendPrompt,
    activeRightTab,
    hasDiffViewer,
    diffLineCount,
    prLinkCount,
    hasConflictBadge,
    hasTaskBoard,
    taskCardCount,
    updatedTaskCount,
    hasSharedContext,
    pendingProposalCount,
    resolvedProposalCount,
    contextEntryCount,
    autonomousPausedBannerVisible,
  };
});

const sendPrompt = registerCustomAction("sendPrompt", async (doc, _win, promptText: string) => {
  const textarea = doc.querySelector("main textarea") as HTMLTextAreaElement | null;
  if (!textarea || textarea.disabled) {
    return;
  }
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (setter) {
    setter.call(textarea, promptText);
  } else {
    textarea.value = promptText;
  }
  textarea.dispatchEvent(new Event("input", { bubbles: true }));

  const sendBtn = Array.from(doc.querySelectorAll("main button")).find(
    (btn) => (btn.textContent ?? "").trim() === "Send",
  ) as HTMLButtonElement | undefined;
  if (sendBtn && !sendBtn.disabled) {
    sendBtn.click();
  }
});

const resolvePermission = registerCustomAction(
  "resolvePermission",
  async (doc, _win, decision: string) => {
    const asides = Array.from(doc.querySelectorAll("aside"));
    const rightAside = asides[1];
    if (!rightAside) {
      return;
    }
    const targetLabel = decision === "approved" ? "Approve" : "Deny";
    const button = Array.from(rightAside.querySelectorAll("button")).find(
      (btn) => (btn.textContent ?? "").trim() === targetLabel && !btn.disabled,
    ) as HTMLButtonElement | undefined;
    button?.click();
  },
);

const switchEngine = registerCustomAction("switchEngine", async (doc, _win, engine: string) => {
  const select = doc.querySelector(
    'select[aria-label="Switch Thread Engine"]',
  ) as HTMLSelectElement | null;
  if (!select || select.disabled || select.value === engine) {
    return;
  }
  select.value = engine;
  select.dispatchEvent(new Event("change", { bubbles: true }));
});

const selectThreadByIndex = registerCustomAction(
  "selectThreadByIndex",
  async (doc, _win, index: number) => {
    const leftAside = doc.querySelector("aside");
    if (!leftAside) {
      return;
    }
    const threadButtons = Array.from(leftAside.querySelectorAll("button")).filter((btn) => {
      const label = (btn.textContent ?? "").trim();
      return (
        label !== "+ New" &&
        label !== "Cancel" &&
        label !== "Create Project" &&
        label !== "+ Thread" &&
        label !== "×" &&
        label !== "Add"
      );
    });
    if (threadButtons.length === 0) {
      return;
    }
    const target = threadButtons[index % threadButtons.length];
    target?.click();
  },
);

const createWorkerThread = registerCustomAction(
  "createWorkerThread",
  async (doc, _win, title: string) => {
    const leftAside = doc.querySelector("aside");
    if (!leftAside) {
      return;
    }
    let input = leftAside.querySelector(
      'input[placeholder="Worker task title"]',
    ) as HTMLInputElement | null;
    if (!input) {
      const toggleBtn = Array.from(leftAside.querySelectorAll("button")).find(
        (btn) => (btn.textContent ?? "").trim() === "+ Thread",
      ) as HTMLButtonElement | undefined;
      toggleBtn?.click();
      input = leftAside.querySelector(
        'input[placeholder="Worker task title"]',
      ) as HTMLInputElement | null;
    }
    if (!input) {
      return;
    }
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (setter) {
      setter.call(input, title);
    } else {
      input.value = title;
    }
    input.dispatchEvent(new Event("input", { bubbles: true }));

    const addBtn = Array.from(leftAside.querySelectorAll("button")).find(
      (btn) => (btn.textContent ?? "").trim() === "Add",
    ) as HTMLButtonElement | undefined;
    addBtn?.click();
  },
);

const cancelActiveTurn = registerCustomAction("cancelActiveTurn", async (doc) => {
  const stopBtn = Array.from(doc.querySelectorAll("main button")).find(
    (btn) => (btn.textContent ?? "").trim() === "Stop Turn",
  ) as HTMLButtonElement | undefined;
  stopBtn?.click();
});

const switchRightTab = registerCustomAction("switchRightTab", async (doc, _win, tab: string) => {
  const ariaLabel =
    tab === "diff"
      ? "Diff & PR"
      : tab === "tasks"
        ? "Task Board"
        : tab === "context"
          ? "Shared Context"
          : "Inspector & Permissions";
  const btn = doc.querySelector(
    `button[role="tab"][aria-label="${ariaLabel}"]`,
  ) as HTMLButtonElement | null;
  btn?.click();
});

const updateFirstTaskStatus = registerCustomAction(
  "updateFirstTaskStatus",
  async (doc, _win, nextStatus: string) => {
    const select = doc.querySelector(
      'section[aria-label="Shared Task Board"] select[aria-label^="Task Status:"]',
    ) as HTMLSelectElement | null;
    if (!select || select.disabled || select.value === nextStatus) {
      return;
    }
    select.value = nextStatus;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  },
);

const toggleTaskBoardView = registerCustomAction(
  "toggleTaskBoardView",
  async (doc, _win, mode: string) => {
    const ariaLabel = mode === "list" ? "List View" : "Kanban View";
    const btn = doc.querySelector(
      `section[aria-label="Shared Task Board"] button[aria-label="${ariaLabel}"]`,
    ) as HTMLButtonElement | null;
    btn?.click();
  },
);

const reviewFirstProposal = registerCustomAction(
  "reviewFirstProposal",
  async (doc, _win, decision: string) => {
    const queue = doc.querySelector('section[aria-label="Worker Proposals Queue"]');
    if (!queue) {
      return;
    }
    const label = decision === "accept" ? "Accept" : "Reject";
    const btn = Array.from(queue.querySelectorAll("button")).find(
      (b) => (b.textContent ?? "").trim() === label && !b.disabled,
    ) as HTMLButtonElement | undefined;
    btn?.click();
  },
);

const selectContextDoc = registerCustomAction(
  "selectContextDoc",
  async (doc, _win, docLabel: string) => {
    const group = doc.querySelector('fieldset[aria-label="Context Document Selector"]');
    if (!group) {
      return;
    }
    const btn = Array.from(group.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes(docLabel),
    ) as HTMLButtonElement | undefined;
    btn?.click();
  },
);

const appendContextEntry = registerCustomAction(
  "appendContextEntry",
  async (doc, _win, title: string) => {
    const section = doc.querySelector('section[aria-label="Shared Context"]');
    if (!section) {
      return;
    }
    const titleInput = section.querySelector(
      'input[aria-label="Context Entry Title"]',
    ) as HTMLInputElement | null;
    const bodyInput = section.querySelector(
      'textarea[aria-label="Context Entry Body"]',
    ) as HTMLTextAreaElement | null;
    if (!titleInput || !bodyInput || titleInput.disabled || bodyInput.disabled) {
      return;
    }
    const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (inputSetter) {
      inputSetter.call(titleInput, title);
    } else {
      titleInput.value = title;
    }
    titleInput.dispatchEvent(new Event("input", { bubbles: true }));

    const taSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    if (taSetter) {
      taSetter.call(bodyInput, "Verified via Phase 3 Bombadil UI exploration.");
    } else {
      bodyInput.value = "Verified via Phase 3 Bombadil UI exploration.";
    }
    bodyInput.dispatchEvent(new Event("input", { bubbles: true }));

    const submitBtn = Array.from(section.querySelectorAll('button[type="submit"]')).find(
      (b) => (b.textContent ?? "").trim() === "Append Entry",
    ) as HTMLButtonElement | undefined;
    if (submitBtn && !submitBtn.disabled) {
      submitBtn.click();
    }
  },
);

const refreshDiff = registerCustomAction("refreshDiff", async (doc) => {
  const btn = doc.querySelector('button[aria-label="Refresh Diff"]') as HTMLButtonElement | null;
  if (btn && !btn.disabled) {
    btn.click();
  }
});

const createPullRequest = registerCustomAction(
  "createPullRequest",
  async (doc, _win, title: string) => {
    const titleInput = doc.querySelector('input[aria-label="PR Title"]') as HTMLInputElement | null;
    if (!titleInput || titleInput.disabled) {
      return;
    }
    const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (inputSetter) {
      inputSetter.call(titleInput, title);
    } else {
      titleInput.value = title;
    }
    titleInput.dispatchEvent(new Event("input", { bubbles: true }));

    const bodyInput = doc.querySelector(
      'textarea[aria-label="PR Body"]',
    ) as HTMLTextAreaElement | null;
    if (bodyInput && !bodyInput.disabled) {
      const taSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (taSetter) {
        taSetter.call(bodyInput, "Automated Phase 2 verification PR summary");
      } else {
        bodyInput.value = "Automated Phase 2 verification PR summary";
      }
      bodyInput.dispatchEvent(new Event("input", { bubbles: true }));
    }

    const submitBtn = Array.from(
      doc.querySelectorAll('section[aria-label="Diff and Pull Request"] button[type="submit"]'),
    )[0] as HTMLButtonElement | undefined;
    if (submitBtn && !submitBtn.disabled) {
      submitBtn.click();
    }
  },
);

const promptActions = actions(() => [
  sendPrompt("Inspect workspace invariants and stream Markdown"),
  sendPrompt("Verify permission approval flow for tool execution"),
  sendPrompt("Check engine switch consistency across threads"),
]).when(
  () =>
    pageSnapshot.current.canSendPrompt &&
    !pageSnapshot.current.hasStopTurnButton &&
    pageSnapshot.current.streamingMessageCount === 0,
);

const permissionActions = actions(() => [
  resolvePermission("approved"),
  resolvePermission("denied"),
]).when(() => pageSnapshot.current.isConnected && pageSnapshot.current.approveButtonCount > 0);

const engineSwitchActions = actions(() => [
  switchEngine("codex"),
  switchEngine("claude"),
  switchEngine("antigravity"),
  switchEngine("grok"),
]).when(() => pageSnapshot.current.isConnected && pageSnapshot.current.hasActiveThread);

const threadSwitchActions = actions(() => [
  selectThreadByIndex(0),
  selectThreadByIndex(1),
  selectThreadByIndex(2),
]).when(() => pageSnapshot.current.threadCount >= 2);

const createThreadActions = actions(() => [
  createWorkerThread("Worker — Harness Audit"),
  createWorkerThread("Worker — Timeline Check"),
]).when(
  () =>
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.hasActiveProject &&
    pageSnapshot.current.threadCount < 5,
);

const cancelTurnActions = actions(() => [cancelActiveTurn()]).when(
  () => pageSnapshot.current.hasStopTurnButton,
);

const openDiffTabActions = actions(() => [switchRightTab("diff")]).when(
  () =>
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.hasActiveThread &&
    pageSnapshot.current.activeRightTab !== "diff",
);

const openTaskBoardTabActions = actions(() => [switchRightTab("tasks")]).when(
  () =>
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.hasActiveThread &&
    pageSnapshot.current.activeRightTab !== "tasks",
);

const openSharedContextTabActions = actions(() => [switchRightTab("context")]).when(
  () =>
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.hasActiveThread &&
    pageSnapshot.current.activeRightTab !== "context",
);

const openInspectorTabActions = actions(() => [switchRightTab("inspector")]).when(
  () => pageSnapshot.current.activeRightTab !== "inspector",
);

const taskBoardActions = actions(() => [
  updateFirstTaskStatus("review"),
  updateFirstTaskStatus("merged"),
  toggleTaskBoardView("list"),
  toggleTaskBoardView("kanban"),
]).when(
  () =>
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.hasTaskBoard &&
    pageSnapshot.current.taskCardCount > 0,
);

const sharedContextActions = actions(() => [
  reviewFirstProposal("accept"),
  reviewFirstProposal("reject"),
  selectContextDoc("Decisions"),
  selectContextDoc("Discoveries"),
  selectContextDoc("Architecture"),
  appendContextEntry("Phase 3 Verification Decision"),
]).when(() => pageSnapshot.current.isConnected && pageSnapshot.current.hasSharedContext);

const diffAndPrActions = actions(() => [
  refreshDiff(),
  createPullRequest("feat: verify Shiki diff viewer and PR flow"),
]).when(
  () =>
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.hasDiffViewer &&
    pageSnapshot.current.prLinkCount < 2,
);

export const workspaceActions = weighted([
  [42, promptActions],
  [38, permissionActions],
  [28, engineSwitchActions],
  [22, threadSwitchActions],
  [28, openTaskBoardTabActions],
  [30, taskBoardActions],
  [28, openSharedContextTabActions],
  [32, sharedContextActions],
  [26, openDiffTabActions],
  [26, diffAndPrActions],
  [22, openInspectorTabActions],
  [12, createThreadActions],
  [10, cancelTurnActions],
  [16, clicks],
  [5, scroll],
  [2, reload],
  [1, back],
  [1, forward],
  [1, "Wait"],
]);

// --- Standard + Resource Health Properties ---

export const noUnexpectedHttp5xx = always(() => pageSnapshot.current.http5xxCount === 0);

// --- Domain Safety Invariants ---

export const threePaneShellIntegrity = always(() =>
  pageSnapshot.current.hasMountedRoot
    ? pageSnapshot.current.hasThreePanes && !pageSnapshot.current.hasCommandError
    : true,
);

export const noJavascriptLinks = always(() => pageSnapshot.current.unsafeLinkCount === 0);

export const noDuplicateMessageIds = always(
  () => pageSnapshot.current.duplicateMessageIdCount === 0,
);

export const noNaNOrUndefinedText = always(() => !pageSnapshot.current.hasNaNOrUndefinedText);

export const permissionButtonsSymmetric = always(
  () => pageSnapshot.current.approveButtonCount === pageSnapshot.current.denyButtonCount,
);

export const safeModeNotUnexpectedlyActive = always(
  () => !pageSnapshot.current.safeModeBannerVisible,
);

// --- Temporal Convergence Properties ---

export const connectionConvergesToConnected = always(
  now(
    () =>
      pageSnapshot.current.hasMountedRoot &&
      (!pageSnapshot.current.isConnected || !pageSnapshot.current.hasActiveThread),
  ).implies(
    eventually(
      () => pageSnapshot.current.isConnected && pageSnapshot.current.hasActiveThread,
    ).within(5, "seconds"),
  ),
);

export const streamingTurnConverges = always(
  now(
    () => pageSnapshot.current.streamingMessageCount > 0 || pageSnapshot.current.hasStopTurnButton,
  ).implies(
    eventually(
      () =>
        pageSnapshot.current.streamingMessageCount === 0 && !pageSnapshot.current.hasStopTurnButton,
    ).within(5, "seconds"),
  ),
);

// --- Liveness Properties (Prevent Vacuous Passes) ---

export const reachesConnectedWorkspaceShell = eventually(
  () =>
    pageSnapshot.current.hasThreePanes &&
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.hasActiveProject &&
    pageSnapshot.current.hasActiveThread,
);

export const exercisesPromptAndStreaming = eventually(
  () =>
    pageSnapshot.current.userMessageCount >= 1 && pageSnapshot.current.assistantMessageCount >= 2,
);

export const exercisesPermissionResolution = eventually(
  () => pageSnapshot.current.hasRecentDecisions,
);

export const exercisesEngineOrThreadInteraction = eventually(
  () => pageSnapshot.current.selectedEngine !== "claude" || pageSnapshot.current.threadCount >= 3,
);

export const exercisesDiffAndPrTab = eventually(
  () =>
    pageSnapshot.current.hasDiffViewer &&
    pageSnapshot.current.diffLineCount >= 1 &&
    pageSnapshot.current.prLinkCount >= 1,
);

export const exercisesTaskBoardTab = eventually(
  () =>
    pageSnapshot.current.hasTaskBoard &&
    pageSnapshot.current.taskCardCount >= 1 &&
    pageSnapshot.current.updatedTaskCount >= 1,
);

export const exercisesSharedContextProposals = eventually(
  () => pageSnapshot.current.hasSharedContext && pageSnapshot.current.resolvedProposalCount >= 1,
);
