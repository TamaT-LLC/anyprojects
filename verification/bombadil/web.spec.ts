import { always, eventually, now } from "@antithesishq/bombadil";
import { actions, extract, registerCustomAction, weighted } from "@antithesishq/bombadil/browser";
import {
  back,
  clicks,
  forward,
  reload,
  scroll,
} from "@antithesishq/bombadil/browser/defaults/actions";
import { type FiledChat, firstChatStep } from "./first-chat.mts";
import { inspectGroup } from "./group-view.ts";
import { inspectSpace, spaceControls, spaceStep } from "./space-view.ts";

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
  readonly activeProjectId: string;
  readonly activeThreadId: string;
  readonly hasActiveThread: boolean;
  readonly group: ReturnType<typeof inspectGroup>;
  readonly hasSpaceView: boolean;
  readonly space: ReturnType<typeof inspectSpace>;
  readonly composingChat: boolean;
  readonly soloChat: boolean;
  readonly projectChat: boolean;
  readonly canFileChat: boolean;
  readonly filedChatMatches: boolean;
  readonly firstChatStep: ReturnType<typeof firstChatStep>;
  readonly chatRowsUnique: boolean;
  readonly providerUpdatesValid: boolean;
  readonly libraryActionsValid: boolean;
  readonly accessiblePanels: boolean;
  readonly canCloseDetails: boolean;
  readonly hasProjectDialog: boolean;
  readonly reviewTargetMatches: boolean;
  readonly reviewingOtherThread: boolean;
  readonly selectedEngine: string;
  readonly appLogoMatches: boolean;
  readonly providerIconsMatch: boolean;
  readonly threadCount: number;
  readonly workerCountsMatch: boolean;
  readonly repositoriesConsistent: boolean;
  readonly userMessageCount: number;
  readonly assistantMessageCount: number;
  readonly streamingMessageCount: number;
  readonly duplicateMessageIdCount: number;
  readonly approveButtonCount: number;
  readonly denyButtonCount: number;
  readonly hasRecentDecisions: boolean;
  readonly hasStopTurnButton: boolean;
  readonly safeModeBannerVisible: boolean;
  readonly commandErrorText: string;
  readonly hasCommandError: boolean;
  readonly unsafeLinkCount: number;
  readonly safeLinkCount: number;
  readonly hasNaNOrUndefinedText: boolean;
  readonly http5xxCount: number;
  readonly canSendPrompt: boolean;
  readonly activeRightTab: string;
  readonly canDiagnose: boolean;
  readonly requestedDiagnosis: boolean;
  readonly hasDiffViewer: boolean;
  readonly diffLineCount: number;
  readonly prLinkCount: number;
  readonly guideConsistent: boolean;
  readonly hasConflictBadge: boolean;
  readonly hasTaskBoard: boolean;
  readonly taskCardCount: number;
  readonly updatedTaskCount: number;
  readonly hasSharedContext: boolean;
  readonly pendingProposalCount: number;
  readonly resolvedProposalCount: number;
  readonly contextEntryCount: number;
  readonly autonomousPausedBannerVisible: boolean;
  readonly hasArenaView: boolean;
  readonly arenaCount: number;
  readonly hasOpenableArena: boolean;
  readonly arenaWorkerColumnCount: number;
  readonly arenaAdopted: boolean;
  readonly arenaPreviewReady: boolean;
  readonly previewFramesIsolated: boolean;
  readonly arenaDecisionOpen: boolean;
  readonly btwChipCount: number;
  readonly remindedCount: number;
  readonly hasSeedReminder: boolean;
  readonly hasRemindLaterControls: boolean;
  readonly pendingFailoverCount: number;
  readonly hasSeedFailoverBanner: boolean;
  readonly hasPendingFailoverMarker: boolean;
  readonly seedFailoverPendingInProject: boolean;
  readonly openCircuitCount: number;
  readonly hasSubscriptionsPanel: boolean;
  readonly subscriptionCount: number;
  readonly sidebarSubscriptionCount: number;
  readonly hasRemotePanel: boolean;
  readonly pairedDeviceCount: number;
  readonly revokedDeviceCount: number;
  readonly hasIssuedTokenCard: boolean;
  readonly tailscaleServeActive: boolean;
  readonly hasCompanionControls: boolean;
  readonly hasMobileQrTicket: boolean;
  readonly companionActiveRouteCount: number;
  readonly mobileNavUsesAside: boolean;
  readonly untrustedPermissionCount: number;
  readonly untrustedCalloutCount: number;
  readonly seedUntrustedPending: boolean;
  readonly drainBannerVisible: boolean;
  readonly connectionMode: string;
  readonly hasEvidenceCard: boolean;
  readonly evidenceStatus: string;
  readonly nonAdoptableGatePreserved: boolean;
  readonly decisionQueueCount: number;
  readonly hasAutoRepairToggle: boolean;
  readonly hasVerificationCommandsEditor: boolean;
  readonly hasExecutionPlanCard: boolean;
  readonly executionPlanFourPointConsistent: boolean;
  readonly hasExpandedExecutionPlanGraph: boolean;
  readonly hasUntrustedMediaGate: boolean;
  readonly untrustedMediaGatesValid: boolean;
  readonly capturedMediaCount: number;
  readonly capturedMediaValid: boolean;
  readonly hasElicitationDock: boolean;
  readonly privilegedValid: boolean;
  readonly privilegedActionable: boolean;
  readonly privilegedExercised: boolean;
  readonly elicitationDockValid: boolean;
  readonly hasSettledElicitation: boolean;
};

const UNSAFE_HREF_RE = /^\s*(javascript|vbscript|data\s*:\s*text\/html)/i;
const NAN_OR_UNDEFINED_RE = /(?:^|[\s:(])(?:NaN|undefined)(?:$|[\s),.!?;:])/;

// 追加ボタンを押す直前の ID を保持し、別チャットを開いただけでは成立させない。
const filedChats = new WeakMap<Document, FiledChat>();

const pageSnapshot = extract<PageSnapshot>((state) => {
  const doc = state.document;
  const root = doc.getElementById("root");
  const hasMountedRoot = Boolean(root && root.childElementCount > 0);

  const asides = Array.from(doc.querySelectorAll("aside"));
  const mainEl = doc.querySelector("main");
  const hasThreePanes = asides.length === 2 && mainEl !== null;
  const hasSpaceView = mainEl?.getAttribute("data-space-view") === "true";

  const connectionStatus =
    doc.querySelector("[data-connection-status]")?.getAttribute("data-connection-status") ??
    "unknown";
  const isConnected = connectionStatus === "connected";

  const activeProjectNode = doc.querySelector('[data-project-node][data-active-project="true"]');
  const projectSelect = doc.querySelector(
    'select:is([aria-label="Active Project"],[aria-label="アクティブなプロジェクト"])',
  ) as HTMLSelectElement | null;
  const activeProjectId = (
    activeProjectNode?.getAttribute("data-project-node") ??
    projectSelect?.value ??
    ""
  ).trim();
  const hasActiveProject = activeProjectId.length > 0;

  const activeThreadId = mainEl?.getAttribute("data-thread-id") ?? "";
  const hasActiveThread = activeThreadId.length > 0;
  const composingChat =
    !!mainEl?.querySelector(
      '[data-welcome="true"] textarea:is([aria-label="Message"],[aria-label="メッセージ"])',
    ) && !hasActiveThread;
  const soloChat = !!mainEl?.querySelector(
    'button:is([aria-label="Add to project"],[aria-label="プロジェクトに追加"])',
  );
  const projectChat = !!mainEl?.querySelector(
    'button:is([aria-label="Move chat"],[aria-label="チャットを移動"])',
  );
  const canFileChat = !!doc.querySelector('dialog[open] .ap-move-chat [type="submit"]:enabled');
  const chatIds = Array.from(doc.querySelectorAll('[data-chat-item="true"]'), (row) =>
    row.getAttribute("data-thread-id"),
  );
  const chatRowsUnique =
    new Set(chatIds).size === chatIds.length &&
    !doc.querySelector('section:is([aria-label="Workers"],[aria-label="Worker"]) [data-chat-item]');

  const providerUpdatesValid = Array.from(
    doc.querySelectorAll('[data-provider-updates="true"]'),
  ).every((section) => {
    const allowed = section.getAttribute("data-can-update") === "true";
    const all = section.querySelector<HTMLButtonElement>("button[data-update-all-providers]");
    const busy = !!section.querySelector('[data-provider-card][data-updating="true"]');
    return (
      !!all &&
      all.disabled === (!allowed || !isConnected || busy) &&
      ["claude", "codex", "antigravity", "grok"].every((engine) => {
        const card = section.querySelector(`[data-provider-card="${engine}"]`);
        const version = card?.querySelector(`[data-provider-version="${engine}"]`)?.textContent;
        const button = card?.querySelector<HTMLButtonElement>(
          `button[data-update-provider="${engine}"]`,
        );
        return (
          !!version &&
          /^v\d+\.\d+\.\d+$/.test(version) &&
          (allowed
            ? !!button &&
              button.disabled === (!isConnected || card?.getAttribute("data-updating") === "true")
            : !button)
        );
      })
    );
  });
  const libraryActionsValid =
    !doc.querySelector('section:is([aria-label="Workers"],[aria-label="Worker"]) .ap-chat-menu') &&
    Array.from(doc.querySelectorAll("dialog[open]")).every((dialog) => {
      if (
        !["Move project to trash?", "プロジェクトをゴミ箱に移動しますか？"].includes(
          dialog.querySelector("h2")?.textContent ?? "",
        )
      )
        return true;
      const choices = 'input[type="radio"][name="chats"]';
      const description = dialog.querySelector(".ap-library-explainer")?.textContent ?? "";
      return (
        dialog.querySelectorAll(choices).length === 2 &&
        dialog.querySelectorAll(`${choices}:checked`).length === 1 &&
        (description.includes("30 days") || description.includes("30 日")) &&
        (description.includes("Git repositories, worktrees and local files stay on disk.") ||
          description.includes("Git リポジトリ、Worktree、ローカルファイルはディスクに残ります。"))
      );
    });

  const engineSelect = doc.querySelector("main .ap-model-trigger");
  const selectedEngine = engineSelect?.getAttribute("data-engine") ?? "";
  // プロバイダー名はボタンのラベルで読み上げる。画像の読込中は失敗扱いにしない。
  const providerIconsMatch = Array.from(
    doc.querySelectorAll(
      [
        ".ap-model-trigger",
        ".ap-model-engines [data-provider]",
        ".ap-model-row[data-engine]:has(small)",
        "[data-chat-item]",
        'section:is([aria-label="Workers"],[aria-label="Worker"]) [data-thread-item]',
        "[data-reminded-worker]",
        "[data-archived-worker]",
      ].join(", "),
    ),
  ).every((element) => {
    const engine = element.getAttribute("data-engine") ?? element.getAttribute("data-provider");
    const icon = element.querySelector<HTMLImageElement>("img[data-provider-icon]");
    const activeRow = element.getAttribute("data-thread-id") === activeThreadId;
    return (
      (!activeRow || !selectedEngine || engine === selectedEngine) &&
      icon !== null &&
      icon.getAttribute("data-provider-icon") === engine &&
      icon.getAttribute("alt") === "" &&
      icon.getAttribute("aria-hidden") === "true" &&
      (!icon.complete || icon.naturalWidth > 0)
    );
  });

  const leftAside = asides[0] ?? null;
  const appLogo = leftAside?.querySelector<HTMLImageElement>(".ap-pane-head img");
  const appLogoMatches =
    !hasMountedRoot ||
    (!!appLogo &&
      appLogo.src === doc.querySelector<HTMLLinkElement>('link[rel="icon"]')?.href &&
      appLogo.getAttribute("alt") === "" &&
      appLogo.getAttribute("aria-hidden") === "true" &&
      (!appLogo.complete || appLogo.naturalWidth > 0));
  const rightAside = asides[1]?.hasAttribute("hidden") ? null : (asides[1] ?? null);
  const canCloseDetails = Boolean(rightAside);
  const hasProjectDialog = Boolean(doc.querySelector("dialog[open]"));
  const leftOpen = !!leftAside && !leftAside.hasAttribute("hidden");
  const overlay = state.window.matchMedia("(width < 1060px)").matches && (leftOpen || !!rightAside);
  const leftToggle = doc.querySelector('.ap-header [aria-controls="ap-left"]');
  const accessiblePanels = Boolean(
    leftToggle?.getAttribute("aria-expanded") === String(leftOpen) &&
      leftToggle.hasAttribute("hidden") === leftOpen &&
      (doc.querySelector("[data-group-home]")
        ? !rightAside
        : doc.querySelector("[data-open-details]")?.getAttribute("aria-expanded") ===
          String(!!rightAside)) &&
      mainEl?.hasAttribute("inert") === overlay &&
      !!doc.querySelector(".ap-backdrop") === overlay,
  );

  const threadButtons = leftAside
    ? Array.from(leftAside.querySelectorAll('button[data-thread-item="true"]'))
    : [];
  const threadCount = threadButtons.length;
  const repositoriesConsistent = Array.from(
    doc.querySelectorAll('section:is([aria-label="Repositories"],[aria-label="リポジトリ"])'),
  ).every((panel) => {
    const rows = Array.from(panel.querySelectorAll("[data-repository-id]"));
    return (
      rows.length === new Set(rows.map((r) => r.getAttribute("data-repository-id"))).size &&
      rows.filter((r) => r.getAttribute("data-repository-primary") === "true").length ===
        (rows.length ? 1 : 0)
    );
  });
  const workerCountsMatch = Array.from(doc.querySelectorAll("[data-project-node]")).every(
    (node) => {
      const visibleCount = Number(node.querySelector("[data-worker-count]")?.textContent ?? 0);
      return (
        visibleCount ===
        node.querySelectorAll(
          'section:is([aria-label="Workers"],[aria-label="Worker"]) [data-thread-item]',
        ).length
      );
    },
  );

  const messageCards = mainEl ? Array.from(mainEl.querySelectorAll("[data-message-id]")) : [];

  let userMessageCount = 0;
  let assistantMessageCount = 0;
  let streamingMessageCount = 0;
  const seenMessageIds = new Set<string>();
  let duplicateMessageIdCount = 0;

  for (const card of messageCards) {
    const role = card.getAttribute("data-message-role");
    if (role === "user") {
      userMessageCount += 1;
    } else if (role === "assistant") {
      assistantMessageCount += 1;
    }
    if (card.getAttribute("data-message-status") === "streaming") {
      streamingMessageCount += 1;
    }
    const idText = card.getAttribute("data-message-id") ?? "";
    if (idText.length > 0) {
      if (seenMessageIds.has(idText)) {
        duplicateMessageIdCount += 1;
      } else {
        seenMessageIds.add(idText);
      }
    }
  }

  const filed = filedChats.get(doc);
  const selectedChat = activeProjectNode?.querySelector(
    '[data-chat-item="true"][aria-current="page"]',
  );
  const filedChatMatches =
    !!filed &&
    projectChat &&
    activeProjectId === filed.projectId &&
    activeThreadId === filed.threadId &&
    selectedChat?.getAttribute("data-thread-id") === filed.threadId &&
    selectedChat.getAttribute("data-project-id") === filed.projectId &&
    messageCards.some(
      (card) =>
        card.getAttribute("data-message-role") === "user" &&
        card.getAttribute("data-message-id") === filed.userId,
    ) &&
    messageCards.some(
      (card) =>
        card.getAttribute("data-message-role") === "assistant" &&
        card.getAttribute("data-message-id") === filed.assistantId,
    );

  const rightButtons = rightAside ? Array.from(rightAside.querySelectorAll("button")) : [];
  let approveButtonCount = 0;
  let denyButtonCount = 0;
  for (const btn of rightButtons) {
    const label = (btn.textContent ?? "").trim();
    if (["Approve", "承認"].includes(label)) {
      approveButtonCount += 1;
    } else if (["Deny", "拒否"].includes(label)) {
      denyButtonCount += 1;
    }
  }

  const rightText = rightAside?.textContent ?? "";
  const hasRecentDecisions = /Recent Decisions|最近の判断/.test(rightText);

  const mainButtons = mainEl ? Array.from(mainEl.querySelectorAll("button")) : [];
  const hasStopTurnButton = mainButtons.some((btn) =>
    ["Stop Turn", "ターン停止"].includes((btn.textContent ?? "").trim()),
  );
  const errorBanner = mainEl?.querySelector('[data-command-error="true"]');
  const hasCommandError = Boolean(errorBanner);
  const commandErrorText = Array.from(
    errorBanner?.querySelectorAll("span") ?? [],
    (node) => node.textContent,
  )
    .join(" ")
    .replace(/\s+/g, " ")
    .replace(/apd_[\w-]+/g, "[redacted]")
    .replace(/(bearer\s+|(?:token|password|secret)=)[^\s&]+/gi, "$1[redacted]")
    .trim()
    .slice(0, 200);

  const safeModeBannerVisible = mainEl
    ? Array.from(mainEl.querySelectorAll("span")).some((span) =>
        ["Safe Mode", "セーフモード"].includes((span.textContent ?? "").trim()),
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
  const canSendPrompt = Boolean(
    textarea?.matches(":enabled") &&
      mainEl?.matches('[data-prompt-ready="true"]:not([inert])') &&
      isConnected,
  );

  const activeRightTab = rightAside?.getAttribute("data-panel") ?? "closed";
  const diffSection = rightAside?.querySelector(
    'section:is([aria-label="Diff and Pull Request"],[aria-label="差分と PR"])',
  );
  const hasDiffViewer = Boolean(diffSection);
  const reviewTarget = diffSection?.getAttribute("data-review-thread-id") ?? "";
  const targetSelect = rightAside?.querySelector<HTMLSelectElement>(
    'select:is([aria-label="Review changes in"],[aria-label="変更の確認対象"])',
  );
  const reviewTargetMatches = !diffSection || (targetSelect?.value ?? "") === reviewTarget;
  const reviewingOtherThread = Boolean(
    reviewTarget && activeThreadId && reviewTarget !== activeThreadId,
  );
  // 初期 PR とそのガイドの差分だけでは、既存の PR 作成と作業差分の検証を満たさない。
  const diffLineCount =
    diffSection?.querySelectorAll("[data-review-file] + div .ap-diff-line").length ?? 0;
  const prLinkCount = diffSection
    ? Array.from(diffSection.querySelectorAll('a[href*="#pr-"]')).filter((a) =>
        ["Open PR ↗", "PR を開く ↗"].includes((a.textContent ?? "").trim()),
      ).length
    : 0;
  const hasConflictBadge = Boolean(
    doc.querySelector(':is([aria-label="Worktree conflicts"],[aria-label="Worktree の競合"])'),
  );

  const taskBoardSection = rightAside?.querySelector(
    'section:is([aria-label="Shared Task Board"],[aria-label="共有 Task Board"])',
  );
  const hasTaskBoard = Boolean(taskBoardSection);
  const taskCards = taskBoardSection
    ? Array.from(taskBoardSection.querySelectorAll("article[data-task-id]"))
    : [];
  const taskCardCount = taskCards.length;
  const updatedTaskCount = taskCards.filter((card) => {
    const status = card.getAttribute("data-task-status");
    return status === "review" || status === "merged";
  }).length;

  const sharedContextSection = rightAside?.querySelector(
    'section:is([aria-label="Shared Context"],[aria-label="共有コンテキスト"])',
  );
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
    mainEl?.querySelector(
      'div[role="status"]:is([aria-label="Autonomous Loop Paused"],[aria-label="自律実行を一時停止中"])',
    ),
  );

  const hasArenaView = Boolean(mainEl?.getAttribute("data-arena-view"));
  const arenaButtons = leftAside
    ? Array.from(leftAside.querySelectorAll("button[data-arena-item]"))
    : [];
  const arenaCount = arenaButtons.length;
  const hasOpenableArena = arenaButtons.some((btn) => {
    const status = btn.getAttribute("data-arena-status");
    return status !== "adopted" && status !== "discarded";
  });
  const arenaWorkerColumnCount = mainEl
    ? mainEl.querySelectorAll("article[data-arena-worker-id]").length
    : 0;
  const arenaPreviewReady = Boolean(
    mainEl?.querySelector('.ap-arena[data-mode="preview"] [data-preview-state="ready"] iframe'),
  );
  // Every iframe must stay opaque and unprivileged, including when switching
  // modes or resizing the inspector. No local app is attached by this harness.
  const previewFramesIsolated = Array.from(mainEl?.querySelectorAll("iframe") ?? []).every(
    (frame) => {
      const src = frame.getAttribute("src");
      return (
        Boolean(frame.closest("article[data-arena-worker-id]")) &&
        frame.getAttribute("sandbox") === "allow-scripts" &&
        frame.getAttribute("referrerpolicy") === "no-referrer" &&
        (!src || /^http:\/\/[0-9a-f]{32}\.localhost:\d+\/$/.test(src))
      );
    },
  );
  const arenaDecisionOpen = Boolean(
    mainEl?.querySelector("dialog[open] button[data-confirm-arena]"),
  );
  const arenaAdopted =
    mainEl?.getAttribute("data-arena-status") === "adopted" ||
    arenaButtons.some((btn) => btn.getAttribute("data-arena-status") === "adopted");
  const btwChipCount = mainEl ? mainEl.querySelectorAll("button[data-btw-chip-id]").length : 0;
  const remindedCount = leftAside ? leftAside.querySelectorAll("[data-reminder-thread]").length : 0;
  const hasSeedReminder = Boolean(
    leftAside?.querySelector('[data-reminder-thread="thread-reminded-01"]'),
  );
  const hasRemindLaterControls = Boolean(
    rightAside?.querySelector(
      'section:is([aria-label="Remind Later"],[aria-label="後で通知"]) button[data-remind-preset]',
    ),
  );
  const pendingFailoverCount = rightAside
    ? rightAside.querySelectorAll("[data-failover-id]").length
    : 0;
  const hasSeedFailoverBanner = Boolean(
    rightAside?.querySelector('[data-failover-id="failover-seed-01"]'),
  );
  const pendingFailoverEl = doc.querySelector("[data-pending-failover-ids]");
  const hasPendingFailoverMarker = pendingFailoverEl !== null;
  const pendingFailoverAttr = pendingFailoverEl?.getAttribute("data-pending-failover-ids") ?? "";
  const seedFailoverPendingInProject = pendingFailoverAttr
    .split(",")
    .map((v) => v.trim())
    .includes("failover-seed-01");
  const openCircuitCount = rightAside
    ? rightAside.querySelectorAll('[data-circuit-state="open"]').length
    : 0;
  const subsSection = rightAside?.querySelector(
    'section:is([aria-label="Subscriptions Panel"],[aria-label="自動トリガーパネル"])',
  );
  const hasSubscriptionsPanel = Boolean(subsSection);
  const subscriptionCount = subsSection
    ? subsSection.querySelectorAll("li[data-subscription-id]").length
    : 0;
  const sidebarSubscriptionCount = leftAside
    ? leftAside.querySelectorAll("button[data-sidebar-subscription]").length
    : 0;
  const remoteSection = rightAside?.querySelector("section[data-remote-access-panel]");
  const hasRemotePanel = Boolean(remoteSection);
  const pairedDeviceCount = remoteSection
    ? remoteSection.querySelectorAll("li[data-paired-device-id]").length
    : 0;
  const revokedDeviceCount = remoteSection
    ? remoteSection.querySelectorAll('li[data-paired-device-status="revoked"]').length
    : 0;
  const hasIssuedTokenCard = Boolean(
    remoteSection?.querySelector(
      'section:is([aria-label="Issued Pairing Token"],[aria-label="発行済みペアリングトークン"])',
    ),
  );
  const tailscaleServeActive =
    remoteSection
      ?.querySelector("[data-tailscale-serve-active]")
      ?.getAttribute("data-tailscale-serve-active") === "true";
  const hasCompanionControls = Boolean(
    remoteSection?.querySelector(
      '[data-pair-mobile-qr], :is([aria-label="Pair Mobile App (QR)"],[aria-label="モバイルアプリをペアリング（QR）"]), button[role="switch"]:is([aria-label^="Toggle "],[aria-label$="を切り替え"])',
    ),
  );
  const hasMobileQrTicket = Boolean(
    remoteSection?.querySelector(
      '[data-mobile-pairing-qr], :is([aria-label="Mobile Pairing QR"],[aria-label="モバイルペアリング QR"])',
    ),
  );
  const companionActiveRouteCount = remoteSection
    ? remoteSection.querySelectorAll("[data-active-route-kind]").length
    : 0;
  const mobileNavUsesAside = Boolean(doc.querySelector("aside.ap-mobile-nav"));
  const untrustedPermissionCount = rightAside
    ? rightAside.querySelectorAll('[data-permission-trust="untrusted"]').length
    : 0;
  const untrustedCalloutCount = rightAside
    ? rightAside.querySelectorAll('[data-untrusted-approval-gate="true"]').length
    : 0;
  const seedUntrustedPending = Boolean(
    rightAside?.querySelector('[data-permission-card="perm-untrusted-01"]'),
  );
  const drainBannerVisible = Boolean(
    doc.querySelector(
      ':is([aria-label="Daemon Drain Banner"],[aria-label="デーモンの処理完了待ち"])[data-daemon-draining="true"]',
    ),
  );
  const connectionMode =
    leftAside?.querySelector("[data-connection-mode]")?.getAttribute("data-connection-mode") ?? "";

  const NON_ADOPTABLE_STATUSES = new Set([
    "contract_partial",
    "stale",
    "failed",
    "unmergeable",
    "awaiting_approval",
    "running",
    "unverifiable",
    "workspace_manifest_verified",
    "workspace_manifest_stale",
  ]);
  const evidenceCards = Array.from(doc.querySelectorAll("[data-evidence-card]"));
  const rightEvidenceCard = rightAside?.querySelector("[data-evidence-card]") ?? null;
  const hasEvidenceCard = Boolean(rightEvidenceCard);
  const evidenceStatus = rightEvidenceCard?.getAttribute("data-evidence-status") ?? "";
  let nonAdoptableGatePreserved = true;
  for (const card of evidenceCards) {
    const status = card.getAttribute("data-evidence-status") ?? "";
    if (!NON_ADOPTABLE_STATUSES.has(status)) {
      continue;
    }
    const diffParent = card.closest(
      'section:is([aria-label="Diff and Pull Request"],[aria-label="差分と PR"])',
    );
    if (diffParent) {
      const prBtn = diffParent.querySelector<HTMLButtonElement>("button[data-create-pr-button]");
      if (prBtn && !prBtn.disabled) {
        nonAdoptableGatePreserved = false;
      }
    }
    const arenaArticle = card.closest("article[data-arena-worker-id]");
    if (arenaArticle) {
      const adoptBtn = arenaArticle.querySelector<HTMLButtonElement>("button[data-arena-adopt]");
      if (adoptBtn && !adoptBtn.disabled) {
        nonAdoptableGatePreserved = false;
      }
    }
    const openDialog = card.closest("dialog[open]");
    if (openDialog) {
      const confirmBtn = openDialog.querySelector<HTMLButtonElement>(
        'button[data-confirm-arena="adopt"]',
      );
      if (confirmBtn && !confirmBtn.disabled) {
        nonAdoptableGatePreserved = false;
      }
    }
  }
  const decisionQueueCount = rightAside
    ? rightAside.querySelectorAll("[data-decision-card]").length
    : 0;
  const hasAutoRepairToggle = Boolean(
    rightAside?.querySelector(
      'section:is([aria-label="Bounded Self-Healing"],[aria-label="制限付き自己修復"]) input:is([aria-label="Enable Bounded Auto-Repair"],[aria-label="制限付き自動修復を有効にする"])',
    ),
  );
  const hasVerificationCommandsEditor = Boolean(
    rightAside?.querySelector(
      'section:is([aria-label="Verification Commands"],[aria-label="検証コマンド"])',
    ),
  );
  const planCards = Array.from(doc.querySelectorAll("[data-execution-plan-card]"));
  const hasExecutionPlanCard = planCards.length > 0;
  const executionPlanFourPointConsistent = planCards.every((card) => {
    const goalText = (card.querySelector("[data-plan-goal]")?.textContent ?? "").trim();
    const progressText = (card.querySelector("[data-plan-progress]")?.textContent ?? "").trim();
    const blockersText = (card.querySelector("[data-plan-blockers]")?.textContent ?? "").trim();
    const nextDecisionText = (
      card.querySelector("[data-plan-next-decision]")?.textContent ?? ""
    ).trim();
    const inspectBtn = card.querySelector("button[data-inspect-plan]");
    const expanded = inspectBtn?.getAttribute("aria-expanded");
    return (
      goalText.length > 0 &&
      progressText.length > 0 &&
      blockersText.length > 0 &&
      nextDecisionText.length > 0 &&
      (expanded === "true" || expanded === "false")
    );
  });
  const hasExpandedExecutionPlanGraph = planCards.some((card) =>
    card.querySelector('button[data-inspect-plan][aria-expanded="true"]'),
  );
  const untrustedMediaGates = Array.from(
    doc.querySelectorAll('[data-untrusted-media-gate="true"]'),
  );
  const hasUntrustedMediaGate = untrustedMediaGates.length > 0;
  const untrustedMediaGatesValid = untrustedMediaGates.every((gate) => {
    const container =
      gate.closest("[data-media-artifact-id]") ??
      gate.closest("[data-media-item]") ??
      gate.parentElement ??
      gate;
    const mediaEls = Array.from(container.querySelectorAll("img, video, audio"));
    return mediaEls.every((el) => {
      const src = el.getAttribute("src");
      const poster = el.getAttribute("poster");
      return (src === null || src === "") && (poster === null || poster === "");
    });
  });

  const capturedMediaSections = Array.from(
    doc.querySelectorAll(
      'section:is([aria-label="Captured Media"],[aria-label="記録したメディア"])',
    ),
  );
  const capturedMediaCount = capturedMediaSections.length;
  const capturedMediaValid = capturedMediaSections.every((section) => {
    const imgs = Array.from(section.querySelectorAll<HTMLImageElement>("img[src]"));
    const videos = Array.from(section.querySelectorAll<HTMLVideoElement>("video[src]"));
    const imgsClean = imgs.every((img) => !img.complete || img.naturalWidth > 0);
    const videosClean = videos.every((video) => video.error === null);
    const noErrorAlert = !section.querySelector('[role="alert"]');
    return imgsClean && videosClean && noErrorAlert;
  });

  const cards = Array.from(doc.querySelectorAll<HTMLElement>("[data-privileged-command-card]"));
  const secrets = doc.querySelectorAll<HTMLInputElement>("input[data-privileged-secret]");
  const privilegedValid =
    secrets.length <= 1 &&
    Array.from(secrets).every(
      (input) =>
        input.type === "password" &&
        input.autocomplete === "off" &&
        !input.hasAttribute("value") &&
        !!input.closest('[data-privileged-phase="awaiting_secret"][data-privileged-owner="true"]'),
    ) &&
    cards.every((card) => {
      const status = card.dataset.privilegedStatus;
      const phase = card.dataset.privilegedPhase;
      const owner = card.dataset.privilegedOwner === "true";
      const ready = card.dataset.privilegedReady === "true";
      const has = (action: string) => !!card.querySelector(`[data-privileged-action="${action}"]`);
      const secret = !!card.querySelector("[data-privileged-secret]");
      const terminal = !["awaiting_approval", "approved", "started"].includes(status ?? "");
      return (
        !!card.closest('[data-privileged-command-tray="true"]') &&
        !card.closest("fieldset") &&
        !!card.querySelector('[dir="ltr"] [data-privileged-argv]') &&
        (ready ||
          !card.querySelector(
            '[data-privileged-action]:enabled:not([data-privileged-action="dismiss"])',
          )) &&
        has("allow-once") === has("deny") &&
        has("deny") === (status === "awaiting_approval" && !phase) &&
        has("submit") === secret &&
        secret === (ready && owner && phase === "awaiting_secret" && !terminal) &&
        has("cancel") ===
          (owner && (phase === "starting" || phase === "awaiting_secret") && !terminal) &&
        has("dismiss") === terminal &&
        !card.querySelector("[data-permission-card]")
      );
    });
  const privilegedActionable = !!doc.querySelector(
    '[data-privileged-action]:enabled:not([data-privileged-action="dismiss"])',
  );
  const privilegedExercised = cards.some(
    (card) => card.dataset.privilegedStatus !== "awaiting_approval",
  );
  const elicitationDocks = Array.from(doc.querySelectorAll("[data-elicitation-dock]"));
  const hasElicitationDock = elicitationDocks.length > 0;
  const elicitationDockValid = elicitationDocks.every((dock) => {
    const hasAccept = Boolean(dock.querySelector('button[data-elicitation-action="accept"]'));
    const hasDecline = Boolean(dock.querySelector('button[data-elicitation-action="decline"]'));
    const hasCancel = Boolean(dock.querySelector('button[data-elicitation-action="cancel"]'));
    const trust = dock.getAttribute("data-elicitation-trust");
    const untrustedOk =
      trust !== "untrusted" ||
      Boolean(dock.querySelector('[data-elicitation-untrusted-warning="true"]'));
    return hasAccept && hasDecline && hasCancel && untrustedOk;
  });
  const hasSettledElicitation = Boolean(doc.querySelector("[data-settled-elicitation]"));

  return {
    hasMountedRoot,
    hasThreePanes,
    connectionStatus,
    isConnected,
    hasActiveProject,
    activeProjectId,
    activeThreadId,
    hasActiveThread,
    hasSpaceView,
    space: inspectSpace(doc),
    group: inspectGroup(doc),
    composingChat,
    soloChat,
    projectChat,
    canFileChat,
    filedChatMatches,
    firstChatStep: firstChatStep(filed, {
      hasActiveProject,
      composingChat,
      soloChat,
      filedChatMatches,
    }),
    chatRowsUnique,
    providerUpdatesValid,
    libraryActionsValid,
    accessiblePanels,
    canCloseDetails,
    hasProjectDialog,
    reviewTargetMatches,
    reviewingOtherThread,
    selectedEngine,
    appLogoMatches,
    providerIconsMatch,
    threadCount,
    workerCountsMatch,
    repositoriesConsistent,
    userMessageCount,
    assistantMessageCount,
    streamingMessageCount,
    duplicateMessageIdCount,
    approveButtonCount,
    denyButtonCount,
    hasRecentDecisions,
    hasStopTurnButton,
    safeModeBannerVisible,
    commandErrorText,
    hasCommandError,
    unsafeLinkCount,
    safeLinkCount,
    hasNaNOrUndefinedText,
    http5xxCount,
    canSendPrompt,
    activeRightTab,
    canDiagnose: Boolean(rightAside?.querySelector("[data-verify-diagnose-all]:enabled")),
    requestedDiagnosis: messageCards.some(
      (card) =>
        card.getAttribute("data-message-role") === "user" &&
        card.textContent?.includes("get_verification_playbook"),
    ),
    hasDiffViewer,
    diffLineCount,
    prLinkCount,
    guideConsistent:
      !diffSection?.querySelector(
        "[data-changed-files] [data-guide-file], [data-guide-body] :is(a, img, iframe, script)",
      ) &&
      !Array.from(diffSection?.querySelectorAll("[data-review-guide]") ?? []).some(
        (panel) =>
          (panel.querySelector('[data-guide-status="generating"]') &&
            panel.querySelector("[data-generate-guide]:enabled")) ||
          panel.querySelectorAll("[data-diff-revealed]").length > 1 ||
          panel.querySelectorAll("[data-guide-freshness]").length > 1,
      ),
    hasConflictBadge,
    hasTaskBoard,
    taskCardCount,
    updatedTaskCount,
    hasSharedContext,
    pendingProposalCount,
    resolvedProposalCount,
    contextEntryCount,
    autonomousPausedBannerVisible,
    hasArenaView,
    arenaCount,
    hasOpenableArena,
    arenaWorkerColumnCount,
    arenaAdopted,
    arenaPreviewReady,
    previewFramesIsolated,
    arenaDecisionOpen,
    btwChipCount,
    remindedCount,
    hasSeedReminder,
    hasRemindLaterControls,
    pendingFailoverCount,
    hasSeedFailoverBanner,
    hasPendingFailoverMarker,
    seedFailoverPendingInProject,
    openCircuitCount,
    hasSubscriptionsPanel,
    subscriptionCount,
    sidebarSubscriptionCount,
    hasRemotePanel,
    pairedDeviceCount,
    revokedDeviceCount,
    hasIssuedTokenCard,
    tailscaleServeActive,
    hasCompanionControls,
    hasMobileQrTicket,
    companionActiveRouteCount,
    mobileNavUsesAside,
    untrustedPermissionCount,
    untrustedCalloutCount,
    seedUntrustedPending,
    drainBannerVisible,
    connectionMode,
    hasEvidenceCard,
    evidenceStatus,
    nonAdoptableGatePreserved,
    decisionQueueCount,
    hasAutoRepairToggle,
    hasVerificationCommandsEditor,
    hasExecutionPlanCard,
    executionPlanFourPointConsistent,
    hasExpandedExecutionPlanGraph,
    hasUntrustedMediaGate,
    untrustedMediaGatesValid,
    capturedMediaCount,
    capturedMediaValid,
    hasElicitationDock,
    privilegedValid,
    privilegedActionable,
    privilegedExercised,
    elicitationDockValid,
    hasSettledElicitation,
  };
});

const sendPrompt = registerCustomAction(
  "sendPrompt",
  async (doc, _win, promptText: string, threadId: string) => {
    // 選択後に ACK が届くと、新規 Chat の操作が既存スレッドへの送信に化ける。
    const main = doc.querySelector('main[data-prompt-ready="true"]:not([inert])');
    const textarea = main?.querySelector<HTMLTextAreaElement>("textarea:enabled");
    if (
      !textarea ||
      (main?.getAttribute("data-thread-id") ?? "") !== threadId ||
      (!threadId && !textarea.closest('[data-welcome="true"]')) ||
      doc.querySelector('[data-daemon-draining="true"]')
    ) {
      return;
    }
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    if (setter) {
      setter.call(textarea, promptText);
    } else {
      textarea.value = promptText;
    }
    textarea.dispatchEvent(new Event("input", { bubbles: true }));

    const sendBtn = Array.from(doc.querySelectorAll("main button")).find((btn) =>
      ["Send", "送信"].includes((btn.textContent ?? "").trim()),
    ) as HTMLButtonElement | undefined;
    if (sendBtn && !sendBtn.disabled) {
      sendBtn.click();
    }
  },
);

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
      (btn) =>
        [targetLabel, decision === "approved" ? "承認" : "拒否"].includes(
          (btn.textContent ?? "").trim(),
        ) && !btn.disabled,
    ) as HTMLButtonElement | undefined;
    button?.click();
  },
);

const switchEngine = registerCustomAction("switchEngine", async (doc, _win, engine: string) => {
  const trigger = doc.querySelector<HTMLButtonElement>("main .ap-model-trigger:enabled");
  if (!trigger || trigger.getAttribute("data-engine") === engine) return;
  if (!doc.querySelector("dialog[open]")) trigger.click();
  const dialog = doc.querySelector(
    'main dialog[open]:is([aria-label="Choose model"],[aria-label="モデルを選択"])',
  );
  dialog?.querySelector<HTMLButtonElement>(`[data-provider="${engine}"]`)?.click();
  dialog
    ?.querySelector<HTMLButtonElement>(`[role="option"][data-engine="${engine}"][data-model=""]`)
    ?.click();
});

const selectThreadByIndex = registerCustomAction(
  "selectThreadByIndex",
  async (doc, _win, index: number) => {
    if (doc.querySelector("main[inert]"))
      doc
        .querySelector<HTMLButtonElement>(
          '#ap-right:not([hidden]) button:is([aria-label="Close details"],[aria-label="詳細を閉じる"])',
        )
        ?.click();
    if (doc.querySelector("#ap-left[hidden]")) {
      doc.querySelector<HTMLButtonElement>('button[aria-controls="ap-left"]')?.click();
    }
    const leftAside = doc.querySelector("#ap-left:not([hidden])");
    if (!leftAside) {
      return;
    }
    const threadButtons = Array.from(
      leftAside.querySelectorAll<HTMLButtonElement>('button[data-thread-item="true"]'),
    );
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
    if (doc.querySelector("main[inert]"))
      doc
        .querySelector<HTMLButtonElement>(
          '#ap-right:not([hidden]) button:is([aria-label="Close details"],[aria-label="詳細を閉じる"])',
        )
        ?.click();
    if (doc.querySelector("#ap-left[hidden]")) {
      doc.querySelector<HTMLButtonElement>('button[aria-controls="ap-left"]')?.click();
    }
    const leftAside = doc.querySelector("#ap-left:not([hidden])");
    if (!leftAside) {
      return;
    }
    let input = leftAside.querySelector("#new-worker-title") as HTMLInputElement | null;
    if (!input) {
      const toggleBtn =
        leftAside.querySelector<HTMLButtonElement>("button[data-new-worker-toggle]") ??
        (Array.from(leftAside.querySelectorAll("button")).find((btn) =>
          ["+ Thread", "+ スレッド"].includes((btn.textContent ?? "").trim()),
        ) as HTMLButtonElement | undefined);
      toggleBtn?.click();
      input = leftAside.querySelector("#new-worker-title") as HTMLInputElement | null;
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

    const addBtn = Array.from(leftAside.querySelectorAll("button")).find((btn) =>
      ["Add", "追加"].includes((btn.textContent ?? "").trim()),
    ) as HTMLButtonElement | undefined;
    addBtn?.click();
  },
);

const cancelActiveTurn = registerCustomAction("cancelActiveTurn", async (doc) => {
  const stopBtn = Array.from(doc.querySelectorAll("main button")).find((btn) =>
    ["Stop Turn", "ターン停止"].includes((btn.textContent ?? "").trim()),
  ) as HTMLButtonElement | undefined;
  stopBtn?.click();
});

const closeWorkspacePanel = registerCustomAction("closeWorkspacePanel", async (doc) => {
  const button =
    doc.querySelector<HTMLButtonElement>(
      'dialog[open] :is([aria-label="Close new project"],[aria-label="新規プロジェクトを閉じる"])',
    ) ??
    doc.querySelector<HTMLButtonElement>(
      '#ap-right:not([hidden]) button:is([aria-label="Close details"],[aria-label="詳細を閉じる"])',
    ) ??
    doc.querySelector<HTMLButtonElement>(
      '#ap-left:not([hidden]) button:is([aria-label="Close projects"],[aria-label="プロジェクト一覧を閉じる"])',
    );
  button?.click();
});

const switchRightTab = registerCustomAction("switchRightTab", async (doc, _win, tab: string) => {
  if (doc.querySelector("main[inert]"))
    doc
      .querySelector<HTMLButtonElement>(
        '#ap-left:not([hidden]) button:is([aria-label="Close projects"],[aria-label="プロジェクト一覧を閉じる"])',
      )
      ?.click();
  if (doc.querySelector("#ap-right[hidden]")) {
    doc.querySelector<HTMLButtonElement>("button[data-open-details]")?.click();
  }
  const isSettings =
    doc.querySelector("#ap-right .ap-panel-tabs")?.getAttribute("data-settings") === "true";
  if (isSettings !== ["settings", "subs", "remote", "context", "tasks"].includes(tab)) {
    doc
      .querySelector<HTMLButtonElement>(
        '#ap-right button:is([aria-label="Project settings"],[aria-label="プロジェクト設定"]),#ap-right button:is([aria-label="Back to project details"],[aria-label="プロジェクト詳細に戻る"])',
      )
      ?.click();
  }
  const btn = doc.querySelector<HTMLButtonElement>(
    `#ap-right #tab-${tab === "verify" ? "diff" : tab}[role="tab"]`,
  );
  btn?.click();
  if (tab === "verify")
    doc
      .querySelector<HTMLElement>("details[data-evidence-verification]:not([open]) summary")
      ?.click();
});

const updateFirstTaskStatus = registerCustomAction(
  "updateFirstTaskStatus",
  async (doc, _win, nextStatus: string) => {
    const select = doc.querySelector(
      'section:is([aria-label="Shared Task Board"],[aria-label="共有 Task Board"]) select:is([aria-label^="Task Status:"],[aria-label^="Tasks の状態："])',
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
      `section:is([aria-label="Shared Task Board"],[aria-label="共有 Task Board"]) button:is([aria-label="${ariaLabel}"],[aria-label="${mode === "list" ? "リスト表示" : "カンバン表示"}"])`,
    ) as HTMLButtonElement | null;
    btn?.click();
  },
);

const reviewFirstProposal = registerCustomAction(
  "reviewFirstProposal",
  async (doc, _win, decision: string) => {
    doc
      .querySelector<HTMLButtonElement>(
        'section:is([aria-label="Shared Context"],[aria-label="共有コンテキスト"]) button[aria-expanded="false"]',
      )
      ?.click();
    const queue = doc.querySelector(
      'section:is([aria-label="Worker Proposals Queue"],[aria-label="Worker の提案一覧"])',
    );
    if (!queue) {
      return;
    }
    const label = decision === "accept" ? "Accept" : "Reject";
    const btn = Array.from(queue.querySelectorAll("button")).find(
      (b) =>
        [label, decision === "accept" ? "採用" : "却下"].includes((b.textContent ?? "").trim()) &&
        !b.disabled,
    ) as HTMLButtonElement | undefined;
    btn?.click();
  },
);

const selectContextDoc = registerCustomAction(
  "selectContextDoc",
  async (doc, _win, docLabel: string) => {
    const group = doc.querySelector(
      'fieldset:is([aria-label="Context Document Selector"],[aria-label="Context の文書を選択"])',
    );
    if (!group) {
      return;
    }
    const btn = group.querySelector<HTMLButtonElement>(
      `button[data-context-doc="${docLabel.toLowerCase()}"]`,
    );
    btn?.click();
  },
);

const appendContextEntry = registerCustomAction(
  "appendContextEntry",
  async (doc, _win, title: string) => {
    const section = doc.querySelector(
      'section:is([aria-label="Shared Context"],[aria-label="共有コンテキスト"])',
    );
    if (!section) {
      return;
    }
    const titleInput = section.querySelector(
      'input:is([aria-label="Context Entry Title"],[aria-label="Context のタイトル"])',
    ) as HTMLInputElement | null;
    const bodyInput = section.querySelector(
      'textarea:is([aria-label="Context Entry Body"],[aria-label="Context の本文"])',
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

    const submitBtn = Array.from(section.querySelectorAll('button[type="submit"]')).find((b) =>
      ["Save note", "メモを保存"].includes((b.textContent ?? "").trim()),
    ) as HTMLButtonElement | undefined;
    if (submitBtn && !submitBtn.disabled) {
      submitBtn.click();
    }
  },
);

const reviewAnotherThread = registerCustomAction("reviewAnotherThread", async (doc) => {
  const select = doc.querySelector<HTMLSelectElement>(
    'select:is([aria-label="Review changes in"],[aria-label="変更の確認対象"])',
  );
  if (!select || select.options.length < 2) return;
  select.selectedIndex = (select.selectedIndex + 1) % select.options.length;
  select.dispatchEvent(new Event("change", { bubbles: true }));
});

const inspectGuide = registerCustomAction("inspectGuide", async (doc, win) => {
  const select = doc.querySelector<HTMLSelectElement>(
    '#ap-right select:has(option[value="thread-worker-01"])',
  );
  if (!select) return;
  if (select.value !== "thread-worker-01") {
    select.value = "thread-worker-01";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }
  // WS の応答を待つ間に別タブへ遷移せず、初回は生成、再訪時は保存済みの差分を開く。
  let started = false;
  for (let frame = 0; frame < 60; frame++) {
    const open = doc.querySelector<HTMLButtonElement>('button[data-open-guide$="/pull/42"]');
    if (!open) return;
    if (open.getAttribute("aria-expanded") === "false") open.click();
    const panel = doc.querySelector('[data-review-guide$="/pull/42"]');
    const file = panel?.querySelector<HTMLButtonElement>("button[data-guide-file]");
    if (file) {
      if (file.getAttribute("aria-expanded") === "false") file.click();
      else panel?.querySelector<HTMLButtonElement>("[data-refresh-guide]:enabled")?.click();
      return;
    }
    const generate = panel?.querySelector<HTMLButtonElement>("button[data-generate-guide]:enabled");
    if (generate && !started) {
      started = true;
      generate.click();
    }
    await new Promise<void>((resolve) => win.requestAnimationFrame(() => resolve()));
  }
});

const refreshDiff = registerCustomAction("refreshDiff", async (doc) => {
  const btn = doc.querySelector(
    'button:is([aria-label="Refresh Diff"],[aria-label="差分を更新"])',
  ) as HTMLButtonElement | null;
  if (btn && !btn.disabled) {
    btn.click();
  }
  doc.querySelector<HTMLButtonElement>('button[data-review-file][aria-expanded="false"]')?.click();
});

const createPullRequest = registerCustomAction(
  "createPullRequest",
  async (doc, _win, title: string) => {
    doc.querySelector<HTMLElement>("details[data-pr-form]:not([open]) summary")?.click();
    doc
      .querySelector<HTMLButtonElement>('button[data-review-file][aria-expanded="false"]')
      ?.click();
    const titleInput = doc.querySelector(
      'input:is([aria-label="PR Title"],[aria-label="PR タイトル"])',
    ) as HTMLInputElement | null;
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
      'textarea:is([aria-label="PR Body"],[aria-label="PR 本文"])',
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
      doc.querySelectorAll(
        'section:is([aria-label="Diff and Pull Request"],[aria-label="差分と PR"]) button[type="submit"]',
      ),
    )[0] as HTMLButtonElement | undefined;
    if (submitBtn && !submitBtn.disabled) {
      submitBtn.click();
    }
  },
);

const openFirstArena = registerCustomAction("openFirstArena", async (doc) => {
  if (doc.querySelector("main[inert]"))
    doc
      .querySelector<HTMLButtonElement>(
        '#ap-right:not([hidden]) button:is([aria-label="Close details"],[aria-label="詳細を閉じる"])',
      )
      ?.click();
  if (doc.querySelector("#ap-left[hidden]"))
    doc.querySelector<HTMLButtonElement>('button[aria-controls="ap-left"]')?.click();
  const btn =
    doc.querySelector<HTMLButtonElement>(
      'aside button[data-arena-item="arena-seed-01"][data-arena-status="ready"]',
    ) ??
    doc.querySelector<HTMLButtonElement>(
      'aside button[data-arena-item]:not([data-arena-status="adopted"]):not([data-arena-status="discarded"])',
    );
  btn?.click();
});

const switchComparisonMode = registerCustomAction("switchComparisonMode", async (doc) => {
  const group = doc.querySelector(
    'main fieldset:is([aria-label="Compare by"],[aria-label="比較方法"])',
  );
  if (!group) return;
  const choices = Array.from(group.querySelectorAll<HTMLButtonElement>("button"));
  const current = choices.findIndex((btn) => btn.getAttribute("aria-pressed") === "true");
  choices[(current + 1) % choices.length]?.click();
});

const changePreviewWidth = registerCustomAction("changePreviewWidth", async (doc) => {
  doc
    .querySelector<HTMLButtonElement>(
      'main fieldset:is([aria-label="Preview width"],[aria-label="プレビュー幅"]) button[aria-pressed="false"]',
    )
    ?.click();
  doc
    .querySelector<HTMLButtonElement>(
      'main fieldset:is([aria-label="Switch version"],[aria-label="候補を切り替え"]) button[aria-pressed="false"]',
    )
    ?.click();
});

const chooseFirstVersion = registerCustomAction("chooseFirstVersion", async (doc) => {
  if (
    doc.querySelector('main[data-arena-view="arena-seed-01"]') &&
    !doc.querySelector('main [data-preview-state="ready"]')
  )
    return;
  doc.querySelector<HTMLButtonElement>("main button[data-arena-adopt]:enabled")?.click();
});

const confirmArenaWinner = registerCustomAction("confirmArenaWinner", async (doc) => {
  doc
    .querySelector<HTMLButtonElement>(
      'main dialog[open] button[data-confirm-arena="adopt"]:enabled',
    )
    ?.click();
});

const cancelArenaDecision = registerCustomAction("cancelArenaDecision", async (doc) => {
  doc
    .querySelector<HTMLButtonElement>(
      'main dialog[open] button:is([aria-label="Close dialog"],[aria-label="ダイアログを閉じる"])',
    )
    ?.click();
});

const backFromArena = registerCustomAction("backFromArena", async (doc) => {
  const btn = doc.querySelector(
    'main button:is([aria-label="Back to Chat"],[aria-label="チャットに戻る"])',
  ) as HTMLButtonElement | null;
  btn?.click();
});

const wakeFirstReminder = registerCustomAction("wakeFirstReminder", async (doc) => {
  if (doc.querySelector("main[inert]"))
    doc
      .querySelector<HTMLButtonElement>(
        '#ap-right:not([hidden]) button:is([aria-label="Close details"],[aria-label="詳細を閉じる"])',
      )
      ?.click();
  if (doc.querySelector("#ap-left[hidden]"))
    doc.querySelector<HTMLButtonElement>('button[aria-controls="ap-left"]')?.click();
  const btn = doc.querySelector("aside button[data-reminder-wake]") as HTMLButtonElement | null;
  if (btn && !btn.disabled) {
    btn.click();
  }
});

const scheduleWorkerReminder = registerCustomAction("scheduleWorkerReminder", async (doc) => {
  doc.querySelector<HTMLElement>("details[data-remind-disclosure]:not([open]) summary")?.click();
  const btn = doc.querySelector(
    'section:is([aria-label="Remind Later"],[aria-label="後で通知"]) button[data-remind-preset="15m"]',
  ) as HTMLButtonElement | null;
  if (btn && !btn.disabled) {
    btn.click();
  }
});

const resolveFailoverBanner = registerCustomAction(
  "resolveFailoverBanner",
  async (doc, _win, action: string) => {
    const selector =
      action === "accept"
        ? '#ap-right:not([hidden]) button[data-failover-action="accept"]'
        : '#ap-right:not([hidden]) button[data-failover-action="dismiss"]';
    const btn = doc.querySelector(selector) as HTMLButtonElement | null;
    if (btn && !btn.disabled) {
      btn.click();
    }
  },
);

const toggleAutoFailoverSetting = registerCustomAction("toggleAutoFailoverSetting", async (doc) => {
  doc
    .querySelector<HTMLButtonElement>(
      'button:is([aria-label="Project settings"],[aria-label="プロジェクト設定"])',
    )
    ?.click();
  const checkbox = doc.querySelector(
    'section:is([aria-label="Project Settings"],[aria-label="プロジェクト設定"]) input:is([aria-label="Auto-failover"],[aria-label="自動フェイルオーバー"])',
  ) as HTMLInputElement | null;
  if (checkbox && !checkbox.disabled) {
    checkbox.click();
  }
});

const createCronSubscription = registerCustomAction(
  "createCronSubscription",
  async (doc, _win, name: string) => {
    const panel = doc.querySelector(
      'section:is([aria-label="Subscriptions Panel"],[aria-label="自動トリガーパネル"])',
    );
    if (!panel) {
      return;
    }
    panel
      .querySelector<HTMLElement>(
        "details[data-manual-subscription-disclosure]:not([open]) summary",
      )
      ?.click();
    const form = panel.querySelector(
      'form:is([aria-label="Create Subscription"],[aria-label="自動トリガーを作成"])',
    );
    if (!form) {
      return;
    }
    const sourceSelect = form.querySelector(
      'select:is([aria-label="Subscription Source"],[aria-label="トリガーの種類"])',
    ) as HTMLSelectElement | null;
    if (sourceSelect && sourceSelect.value !== "cron") {
      sourceSelect.value = "cron";
      sourceSelect.dispatchEvent(new Event("change", { bubbles: true }));
    }
    const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    const taSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;

    const nameInput = form.querySelector(
      'input:is([aria-label="Subscription Name"],[aria-label="自動トリガー名"])',
    ) as HTMLInputElement | null;
    if (nameInput) {
      if (inputSetter) {
        inputSetter.call(nameInput, name);
      } else {
        nameInput.value = name;
      }
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    }

    const scheduleInput = form.querySelector(
      'input:is([aria-label="Cron Schedule"],[aria-label="Cron スケジュール"])',
    ) as HTMLInputElement | null;
    if (scheduleInput) {
      if (inputSetter) {
        inputSetter.call(scheduleInput, "*/15 * * * *");
      } else {
        scheduleInput.value = "*/15 * * * *";
      }
      scheduleInput.dispatchEvent(new Event("input", { bubbles: true }));
    }

    const promptInput = form.querySelector(
      'textarea:is([aria-label="Cron Prompt"],[aria-label="Cron プロンプト"])',
    ) as HTMLTextAreaElement | null;
    if (promptInput) {
      if (taSetter) {
        taSetter.call(promptInput, "Run periodic verification audit");
      } else {
        promptInput.value = "Run periodic verification audit";
      }
      promptInput.dispatchEvent(new Event("input", { bubbles: true }));
    }

    const submitBtn = form.querySelector('button[type="submit"]') as HTMLButtonElement | null;
    if (submitBtn && !submitBtn.disabled) {
      submitBtn.click();
    }
  },
);

const toggleFirstSubscription = registerCustomAction("toggleFirstSubscription", async (doc) => {
  const checkbox = doc.querySelector(
    'section:is([aria-label="Subscriptions Panel"],[aria-label="自動トリガーパネル"]) li[data-subscription-id] input[type="checkbox"]',
  ) as HTMLInputElement | null;
  if (checkbox && !checkbox.disabled) {
    checkbox.click();
  }
});

const pollFirstSubscription = registerCustomAction("pollFirstSubscription", async (doc) => {
  const btn = doc.querySelector(
    'section:is([aria-label="Subscriptions Panel"],[aria-label="自動トリガーパネル"]) button[data-subscription-poll]:enabled',
  ) as HTMLButtonElement | null;
  btn?.click();
});

const issueDeviceToken = registerCustomAction(
  "issueDeviceToken",
  async (doc, _win, deviceName: string) => {
    doc.querySelector<HTMLElement>("details.ap-pair:not([open]) summary")?.click();
    const form = doc.querySelector(
      'section[data-remote-access-panel] form:is([aria-label="Pair New Device"],[aria-label="新しい端末をペアリング"])',
    );
    if (!form) {
      return;
    }
    const nameInput = form.querySelector(
      'input:is([aria-label="Device Name"],[aria-label="端末名"])',
    ) as HTMLInputElement | null;
    if (!nameInput || nameInput.disabled) {
      return;
    }
    const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (inputSetter) {
      inputSetter.call(nameInput, deviceName);
    } else {
      nameInput.value = deviceName;
    }
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));

    const submitBtn = form.querySelector('button[type="submit"]') as HTMLButtonElement | null;
    if (submitBtn && !submitBtn.disabled) {
      submitBtn.click();
    }
  },
);

const dismissIssuedToken = registerCustomAction("dismissIssuedToken", async (doc) => {
  const btn = doc.querySelector(
    'section:is([aria-label="Issued Pairing Token"],[aria-label="発行済みペアリングトークン"]) button:is([aria-label="Dismiss Token"],[aria-label="トークンを閉じる"])',
  ) as HTMLButtonElement | null;
  btn?.click();
});

const revokeExtraDevice = registerCustomAction("revokeExtraDevice", async (doc) => {
  const btn = doc.querySelector(
    'section:is([aria-label="Paired Devices"],[aria-label="ペアリング済み端末"]) button[data-revoke-device]:not([data-revoke-device="device-seed-01"]):enabled',
  ) as HTMLButtonElement | null;
  btn?.click();
  doc.querySelector<HTMLButtonElement>("dialog[open] button[data-confirm-action]:enabled")?.click();
});

const toggleTailscaleServe = registerCustomAction("toggleTailscaleServe", async (doc) => {
  const btn = doc.querySelector(
    'section:is([aria-label="Tailscale Status"],[aria-label="Tailscale の状態"]) button:enabled',
  ) as HTMLButtonElement | null;
  btn?.click();
});

const issueMobilePairingQr = registerCustomAction("issueMobilePairingQr", async (doc) => {
  const btn = doc.querySelector(
    'section[data-remote-access-panel] button[data-pair-mobile-qr]:enabled, section[data-remote-access-panel] button:is([aria-label="Pair Mobile App (QR)"],[aria-label="モバイルアプリをペアリング（QR）"]):enabled',
  ) as HTMLButtonElement | null;
  btn?.click();
});

const toggleCompanionRoute = registerCustomAction("toggleCompanionRoute", async (doc) => {
  const control = doc.querySelector(
    'section[data-remote-access-panel] button[role="switch"]:is([aria-label^="Toggle "],[aria-label$="を切り替え"]):enabled',
  ) as HTMLButtonElement | null;
  control?.click();
});

const beginDaemonDrain = registerCustomAction("beginDaemonDrain", async (doc) => {
  const btn = doc.querySelector(
    'section:is([aria-label="Daemon Lifecycle"],[aria-label="デーモンの管理"]) button:is([aria-label="Begin Daemon Drain"],[aria-label="デーモンの新規受付を停止"]):enabled',
  ) as HTMLButtonElement | null;
  btn?.click();
  doc.querySelector<HTMLButtonElement>("dialog[open] button[data-confirm-action]:enabled")?.click();
});

const cancelDaemonDrain = registerCustomAction("cancelDaemonDrain", async (doc) => {
  const btn = doc.querySelector(
    ':is([aria-label="Daemon Drain Banner"],[aria-label="デーモンの処理完了待ち"]) button:is([aria-label="Cancel Drain"],[aria-label="待機を解除"]):enabled',
  ) as HTMLButtonElement | null;
  btn?.click();
});

const fileChat = registerCustomAction("fileChat", async (doc) => {
  const dialog = doc.querySelector("dialog[open] .ap-move-chat");
  if (!dialog) {
    doc
      .querySelector<HTMLButtonElement>(
        'main button:is([aria-label="Add to project"],[aria-label="プロジェクトに追加"]):enabled',
      )
      ?.click();
    return;
  }
  const submit = dialog.querySelector<HTMLButtonElement>('[type="submit"]:enabled');
  if (!submit) return;
  const main = doc.querySelector("main");
  const threadId = main?.getAttribute("data-thread-id");
  const userId = main?.querySelector('[data-message-role="user"]')?.getAttribute("data-message-id");
  const assistantId = main
    ?.querySelector('[data-message-role="assistant"]')
    ?.getAttribute("data-message-id");
  const title = dialog.querySelector('button[aria-pressed="true"][title]')?.getAttribute("title");
  const targets = Array.from(doc.querySelectorAll("[data-project-node]")).filter(
    (node) =>
      title &&
      node
        .querySelector(
          'button:is([aria-label^="Select project "],[aria-label^="プロジェクトを選択 "])',
        )
        ?.getAttribute("title") === title,
  );
  const projectId = targets.length === 1 ? targets[0]?.getAttribute("data-project-node") : null;
  if (
    !filedChats.has(doc) &&
    projectId &&
    threadId &&
    userId &&
    assistantId &&
    main?.querySelector(
      'button:is([aria-label="Add to project"],[aria-label="プロジェクトに追加"])',
    )
  )
    filedChats.set(doc, { threadId, projectId, userId, assistantId, confirmed: false });
  submit.click();
});

const startChatActions = actions(() => [sendPrompt("Draft a travel itinerary", "")]).when(
  () =>
    pageSnapshot.current.composingChat &&
    !pageSnapshot.current.drainBannerVisible &&
    pageSnapshot.current.canSendPrompt &&
    !pageSnapshot.current.hasProjectDialog,
);
const fileChatActions = actions(() => [fileChat()]).when(
  () =>
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.soloChat &&
    !pageSnapshot.current.hasStopTurnButton &&
    pageSnapshot.current.streamingMessageCount === 0 &&
    pageSnapshot.current.assistantMessageCount > 0 &&
    (pageSnapshot.current.canFileChat || !pageSnapshot.current.hasProjectDialog),
);
const coordinatorActions = actions(() => [selectThreadByIndex(0)]).when(
  () =>
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.projectChat &&
    !pageSnapshot.current.hasStopTurnButton,
);
const promptActions = actions(() => [
  sendPrompt(
    "Inspect workspace invariants and stream Markdown",
    pageSnapshot.current.activeThreadId,
  ),
  sendPrompt(
    "Verify permission approval flow for tool execution",
    pageSnapshot.current.activeThreadId,
  ),
  sendPrompt("Check engine switch consistency across threads", pageSnapshot.current.activeThreadId),
]).when(
  () =>
    pageSnapshot.current.hasActiveProject &&
    pageSnapshot.current.hasActiveThread &&
    !pageSnapshot.current.drainBannerVisible &&
    pageSnapshot.current.canSendPrompt &&
    !pageSnapshot.current.hasStopTurnButton &&
    pageSnapshot.current.streamingMessageCount === 0,
);

const btwSlashActions = actions(() => [
  sendPrompt(
    "/btw --engine codex --read-only Check Phase 4 chip rendering",
    pageSnapshot.current.activeThreadId,
  ),
  sendPrompt(
    "/ask --engine claude Summarize circuit breaker policy",
    pageSnapshot.current.activeThreadId,
  ),
]).when(
  () =>
    pageSnapshot.current.hasActiveProject &&
    pageSnapshot.current.hasActiveThread &&
    !pageSnapshot.current.drainBannerVisible &&
    pageSnapshot.current.canSendPrompt &&
    !pageSnapshot.current.hasStopTurnButton &&
    !pageSnapshot.current.projectChat &&
    pageSnapshot.current.btwChipCount < 2,
);

const exercisePrivileged = registerCustomAction(
  "exercisePrivileged",
  async (doc, _win, allow: boolean) => {
    const button = (name: string) =>
      doc.querySelector<HTMLButtonElement>(`[data-privileged-action="${name}"]:enabled`);
    const input = doc.querySelector<HTMLInputElement>("input[data-privileged-secret]:enabled");
    if (input && allow) {
      input.value = "fixture";
      button("submit")?.click();
    } else (button("cancel") ?? button(allow ? "allow-once" : "deny"))?.click();
  },
);
const privilegedActions = actions(() => [exercisePrivileged(true), exercisePrivileged(false)]).when(
  () => pageSnapshot.current.isConnected && pageSnapshot.current.privilegedActionable,
);
const permissionActions = actions(() => [
  resolvePermission("approved"),
  resolvePermission("denied"),
]).when(() => pageSnapshot.current.isConnected && pageSnapshot.current.approveButtonCount > 0);

const answerElicitationDock = registerCustomAction("answerElicitationDock", async (doc) => {
  const dock = doc.querySelector("[data-elicitation-dock]");
  if (!dock) return;
  const optBtn = dock.querySelector<HTMLButtonElement>("button[data-elicitation-option]:enabled");
  optBtn?.click();
  const acceptBtn = dock.querySelector<HTMLButtonElement>(
    'button[data-elicitation-action="accept"]:enabled',
  );
  acceptBtn?.click();
});

const elicitationActions = actions(() => [answerElicitationDock()]).when(
  () => pageSnapshot.current.isConnected && pageSnapshot.current.hasElicitationDock,
);

const engineSwitchActions = actions(() => [
  switchEngine("codex"),
  switchEngine("claude"),
  switchEngine("antigravity"),
  switchEngine("grok"),
]).when(
  () =>
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.hasActiveThread &&
    pageSnapshot.current.selectedEngine.length > 0,
);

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
    pageSnapshot.current.threadCount < 11,
);

const cancelTurnActions = actions(() => [cancelActiveTurn()]).when(
  () => pageSnapshot.current.hasStopTurnButton,
);

const arenaOpenActions = actions(() => [openFirstArena()]).when(
  () =>
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.hasOpenableArena &&
    !pageSnapshot.current.hasArenaView,
);

const arenaViewActions = actions(() =>
  pageSnapshot.current.arenaDecisionOpen
    ? [confirmArenaWinner(), confirmArenaWinner(), cancelArenaDecision()]
    : [chooseFirstVersion(), switchComparisonMode(), changePreviewWidth(), backFromArena()],
).when(() => pageSnapshot.current.isConnected && pageSnapshot.current.hasArenaView);

const reminderActions = actions(() => [wakeFirstReminder()]).when(
  () => pageSnapshot.current.isConnected && pageSnapshot.current.remindedCount > 0,
);

const scheduleReminderActions = actions(() => [scheduleWorkerReminder()]).when(
  () =>
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.hasRemindLaterControls &&
    pageSnapshot.current.remindedCount === 0,
);

const failoverActions = actions(() => [
  resolveFailoverBanner("accept"),
  resolveFailoverBanner("dismiss"),
]).when(() => pageSnapshot.current.isConnected && pageSnapshot.current.pendingFailoverCount > 0);

const switchLocale = registerCustomAction("switchLocale", async (doc) => {
  const select = doc.querySelector<HTMLSelectElement>("select[data-ui-locale]");
  if (!select) return;
  select.value = doc.documentElement.lang === "ja" ? "en" : "ja";
  select.dispatchEvent(new Event("change", { bubbles: true }));
});
const languageActions = actions(() => [
  pageSnapshot.current.activeRightTab === "settings" ? switchLocale() : switchRightTab("settings"),
]).when(() => pageSnapshot.current.isConnected);
const projectSettingsActions = actions(() => [toggleAutoFailoverSetting()]).when(
  () => pageSnapshot.current.isConnected && pageSnapshot.current.activeRightTab === "inspector",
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

const openVerificationTabActions = actions(() => [switchRightTab("verify")]).when(
  () =>
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.hasActiveProject &&
    pageSnapshot.current.activeRightTab !== "verify",
);
const diagnoseVerification = registerCustomAction(
  "diagnoseVerification",
  async (doc, _win, focused: boolean) => {
    const panel = doc.querySelector("#ap-right:not([hidden])");
    if (focused)
      panel?.querySelector<HTMLButtonElement>('[data-verify-layer="boundaries"]')?.click();
    const target = focused ? "[data-verify-propose-layer]" : "[data-verify-diagnose-all]";
    panel?.querySelector<HTMLButtonElement>(`${target}:enabled`)?.click();
  },
);
const verificationActions = actions(() => [
  diagnoseVerification(false),
  diagnoseVerification(true),
]).when(() => pageSnapshot.current.canDiagnose && !pageSnapshot.current.requestedDiagnosis);

const openSharedContextTabActions = actions(() => [switchRightTab("context")]).when(
  () =>
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.hasActiveThread &&
    pageSnapshot.current.activeRightTab !== "context",
);

const openInspectorTabActions = actions(() => [switchRightTab("inspector")]).when(
  () => pageSnapshot.current.activeRightTab !== "inspector",
);

const openSubscriptionsTabActions = actions(() => [switchRightTab("subs")]).when(
  () =>
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.hasActiveThread &&
    pageSnapshot.current.activeRightTab !== "subs",
);

const openRemoteTabActions = actions(() => [switchRightTab("remote")]).when(
  () =>
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.hasActiveThread &&
    pageSnapshot.current.activeRightTab !== "remote",
);

const subscriptionsPanelActions = actions(() => [
  createCronSubscription("Bombadil Cron Audit"),
  toggleFirstSubscription(),
  pollFirstSubscription(),
]).when(
  () =>
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.hasSubscriptionsPanel &&
    pageSnapshot.current.subscriptionCount < 5,
);

const remotePanelActions = actions(() => [
  issueDeviceToken("iPad — Bombadil Audit"),
  dismissIssuedToken(),
  revokeExtraDevice(),
  toggleTailscaleServe(),
  issueMobilePairingQr(),
  toggleCompanionRoute(),
  beginDaemonDrain(),
]).when(() => pageSnapshot.current.isConnected && pageSnapshot.current.hasRemotePanel);

const cancelDrainActions = actions(() => [cancelDaemonDrain()]).when(
  () => pageSnapshot.current.isConnected && pageSnapshot.current.drainBannerVisible,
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

const guideActions = actions(() => [inspectGuide()]).when(
  () => pageSnapshot.current.isConnected && pageSnapshot.current.hasDiffViewer,
);
const reviewThreadActions = actions(() => [reviewAnotherThread()]).when(
  () => pageSnapshot.current.isConnected && pageSnapshot.current.hasDiffViewer,
);
const diffAndPrActions = actions(() => [
  refreshDiff(),
  createPullRequest("feat: verify Shiki diff viewer and PR flow"),
]).when(
  () =>
    pageSnapshot.current.isConnected &&
    pageSnapshot.current.hasDiffViewer &&
    pageSnapshot.current.prLinkCount < 2,
);

const resolveFirstDecision = registerCustomAction("resolveFirstDecision", async (doc) => {
  const btn = doc.querySelector<HTMLButtonElement>(
    "#ap-right:not([hidden]) [data-decision-card] button[data-decision-option]:enabled",
  );
  btn?.click();
});

const decisionQueueActions = actions(() => [resolveFirstDecision()]).when(
  () => pageSnapshot.current.isConnected && pageSnapshot.current.decisionQueueCount > 0,
);

const toggleInspectPlan = registerCustomAction("toggleInspectPlan", async (doc) => {
  const card = doc.querySelector("#ap-right:not([hidden]) [data-execution-plan-card]");
  if (!card) return;
  const btn = card.querySelector<HTMLButtonElement>("button[data-inspect-plan]:enabled");
  btn?.click();
});

const inspectPlanActions = actions(() => [toggleInspectPlan()]).when(
  () => pageSnapshot.current.isConnected && pageSnapshot.current.hasExecutionPlanCard,
);

const closePanelActions = actions(() => [closeWorkspacePanel()]).when(
  () => pageSnapshot.current.canCloseDetails || pageSnapshot.current.hasProjectDialog,
);

// 初回送信と追加の間にランダムな画面遷移や停止を挟まず、以後は通常の探索に戻す。
const firstChatActions = weighted([
  [20, startChatActions],
  [20, fileChatActions],
  [1, "Wait"],
]);

const explorationActions = weighted([
  [230, startChatActions],
  [350, fileChatActions],
  [150, coordinatorActions],
  [42, closePanelActions],
  [44, promptActions],
  [36, btwSlashActions],
  [55, privilegedActions],
  [38, permissionActions],
  [44, elicitationActions],
  [38, decisionQueueActions],
  [26, inspectPlanActions],
  [38, failoverActions],
  [34, arenaOpenActions],
  [42, arenaViewActions],
  [32, reminderActions],
  [10, scheduleReminderActions],
  [12, projectSettingsActions],
  [28, languageActions],
  [28, engineSwitchActions],
  [22, threadSwitchActions],
  [28, openTaskBoardTabActions],
  [30, taskBoardActions],
  [28, openSharedContextTabActions],
  [28, openVerificationTabActions],
  [150, verificationActions],
  [32, sharedContextActions],
  [26, openDiffTabActions],
  [26, diffAndPrActions],
  [130, guideActions],
  [24, reviewThreadActions],
  [22, openInspectorTabActions],
  [28, openSubscriptionsTabActions],
  [30, subscriptionsPanelActions],
  [28, openRemoteTabActions],
  [30, remotePanelActions],
  [38, cancelDrainActions],
  [12, createThreadActions],
  [10, cancelTurnActions],
  [8, spaceControls],
  [12, clicks],
  [4, scroll],
  [2, reload],
  [1, back],
  [1, forward],
  [1, "Wait"],
]);

export const workspaceActions = actions(() => {
  const page = pageSnapshot.current;
  if (page.firstChatStep === "start") return firstChatActions.generate();
  if (page.firstChatStep === "wait") return ["Wait"];
  if (page.isConnected && !page.space.returned && (page.filedChatMatches || page.hasSpaceView))
    return spaceStep(page.space.next).generate();
  if (page.space.returned && (!page.group.visited || page.group.open))
    return spaceStep(page.group.next).generate();
  return explorationActions.generate();
});

export const spaceShellAndDrawerIntegrity = always(() => pageSnapshot.current.space.valid);
export const exercisesSpaceView = eventually(() => pageSnapshot.current.space.returned);

// --- Standard + Resource Health Properties ---

export const noUnexpectedHttp5xx = always(() => pageSnapshot.current.http5xxCount === 0);

// --- Domain Safety Invariants ---

export const threePaneShellIntegrity = always(() =>
  pageSnapshot.current.hasMountedRoot
    ? pageSnapshot.current.hasThreePanes &&
      pageSnapshot.current.accessiblePanels &&
      !pageSnapshot.current.hasCommandError
    : true,
);

export const mobileNavNeverUsesAside = always(() => !pageSnapshot.current.mobileNavUsesAside);

export const exactlyOnePrimaryWhenConnected = always(
  () => pageSnapshot.current.repositoriesConsistent,
);

export const sidebarUsesAppLogo = always(() => pageSnapshot.current.appLogoMatches);
export const providerIconsMatchEngine = always(() => pageSnapshot.current.providerIconsMatch);

export const workerCountsMatchSidebar = always(() => pageSnapshot.current.workerCountsMatch);

export const reviewGuideIsConsistent = always(() => pageSnapshot.current.guideConsistent);
export const changesMatchReviewSelection = always(() => pageSnapshot.current.reviewTargetMatches);

export const noJavascriptLinks = always(() => pageSnapshot.current.unsafeLinkCount === 0);

export const noDuplicateMessageIds = always(
  () => pageSnapshot.current.duplicateMessageIdCount === 0,
);

export const noNaNOrUndefinedText = always(() => !pageSnapshot.current.hasNaNOrUndefinedText);

export const privilegedCommandControlsValid = always(() => pageSnapshot.current.privilegedValid);
export const exercisesPrivilegedCommand = eventually(
  () => pageSnapshot.current.privilegedExercised,
);
export const permissionButtonsSymmetric = always(
  () => pageSnapshot.current.approveButtonCount === pageSnapshot.current.denyButtonCount,
);

export const safeModeNotUnexpectedlyActive = always(
  () => !pageSnapshot.current.safeModeBannerVisible,
);

export const untrustedPermissionsAlwaysHaveGateCallout = always(
  () =>
    pageSnapshot.current.untrustedPermissionCount === pageSnapshot.current.untrustedCalloutCount,
);

export const localConnectionModeDisplayed = always(() =>
  pageSnapshot.current.hasMountedRoot && pageSnapshot.current.isConnected
    ? pageSnapshot.current.connectionMode === "Local"
    : true,
);

// --- Temporal Convergence Properties ---

export const connectionConvergesToConnected = always(
  now(
    () =>
      pageSnapshot.current.hasMountedRoot &&
      (!pageSnapshot.current.isConnected ||
        (!pageSnapshot.current.hasActiveThread &&
          !pageSnapshot.current.composingChat &&
          !pageSnapshot.current.group.open &&
          !pageSnapshot.current.hasSpaceView)),
  ).implies(
    eventually(
      () =>
        pageSnapshot.current.isConnected &&
        (pageSnapshot.current.hasActiveThread ||
          pageSnapshot.current.composingChat ||
          pageSnapshot.current.group.open ||
          pageSnapshot.current.hasSpaceView),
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

export const chatsAreUniqueAndSeparateFromWorkers = always(
  () => pageSnapshot.current.chatRowsUnique,
);
export const providerUpdateControlsValid = always(() => pageSnapshot.current.providerUpdatesValid);
export const libraryActionsAreSafe = always(() => pageSnapshot.current.libraryActionsValid);
export const exercisesUnfiledChat = eventually(
  () =>
    pageSnapshot.current.soloChat &&
    !pageSnapshot.current.hasActiveProject &&
    pageSnapshot.current.userMessageCount > 0 &&
    pageSnapshot.current.assistantMessageCount > 0,
);
export const exercisesAddChatToProject = eventually(
  () => pageSnapshot.current.filedChatMatches,
).within(10, "seconds");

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

export const exercisesReviewAcrossThreads = eventually(
  () => pageSnapshot.current.reviewingOtherThread,
);

export const exercisesTaskBoardTab = eventually(
  () =>
    pageSnapshot.current.hasTaskBoard &&
    pageSnapshot.current.taskCardCount >= 1 &&
    pageSnapshot.current.updatedTaskCount >= 1,
);

export const exercisesVerificationOnboarding = eventually(
  () => pageSnapshot.current.requestedDiagnosis,
);

export const exercisesSharedContextProposals = eventually(
  () => pageSnapshot.current.hasSharedContext && pageSnapshot.current.resolvedProposalCount >= 1,
);

export const exercisesBtwSlashCommand = eventually(() => pageSnapshot.current.btwChipCount >= 1);

export const exercisesArenaSplitView = eventually(
  () => pageSnapshot.current.hasArenaView && pageSnapshot.current.arenaWorkerColumnCount >= 2,
);

export const previewFramesAreIsolated = always(() => pageSnapshot.current.previewFramesIsolated);
export const exercisesLivePreview = eventually(() => pageSnapshot.current.arenaPreviewReady);
export const exercisesArenaConfirmation = eventually(() => pageSnapshot.current.arenaDecisionOpen);

export const exercisesArenaAdoption = eventually(() => pageSnapshot.current.arenaAdopted);

export const exercisesReminders = eventually(() => {
  const seedProjectId = pageSnapshot.current.activeProjectId;
  return now(
    () =>
      seedProjectId.length > 0 &&
      pageSnapshot.current.isConnected &&
      pageSnapshot.current.hasActiveProject &&
      pageSnapshot.current.hasSeedReminder,
  ).and(
    eventually(
      () =>
        pageSnapshot.current.isConnected &&
        pageSnapshot.current.hasActiveProject &&
        pageSnapshot.current.activeProjectId === seedProjectId &&
        !pageSnapshot.current.hasSeedReminder,
    ),
  );
});

export const exercisesFailoverBanner = eventually(() => {
  const seedProjectId = pageSnapshot.current.activeProjectId;
  return now(
    () =>
      seedProjectId.length > 0 &&
      pageSnapshot.current.isConnected &&
      pageSnapshot.current.hasActiveProject &&
      pageSnapshot.current.hasSeedFailoverBanner &&
      pageSnapshot.current.seedFailoverPendingInProject,
  ).and(
    eventually(
      () =>
        pageSnapshot.current.isConnected &&
        pageSnapshot.current.hasActiveProject &&
        pageSnapshot.current.activeProjectId === seedProjectId &&
        pageSnapshot.current.hasPendingFailoverMarker &&
        !pageSnapshot.current.seedFailoverPendingInProject,
    ),
  );
});

export const exercisesSubscriptionsPanel = eventually(
  () =>
    pageSnapshot.current.hasSubscriptionsPanel &&
    pageSnapshot.current.subscriptionCount >= 3 &&
    pageSnapshot.current.sidebarSubscriptionCount >= 3,
);

export const exercisesRemotePairingAndDrain = eventually(
  () =>
    pageSnapshot.current.hasRemotePanel &&
    pageSnapshot.current.pairedDeviceCount >= 2 &&
    pageSnapshot.current.revokedDeviceCount >= 1 &&
    pageSnapshot.current.drainBannerVisible,
);

export const exercisesUntrustedPermissionGate = eventually(() => {
  const seedProjectId = pageSnapshot.current.activeProjectId;
  return now(
    () =>
      seedProjectId.length > 0 &&
      pageSnapshot.current.isConnected &&
      pageSnapshot.current.seedUntrustedPending,
  ).and(
    eventually(
      () =>
        pageSnapshot.current.isConnected &&
        pageSnapshot.current.activeProjectId === seedProjectId &&
        !pageSnapshot.current.seedUntrustedPending &&
        pageSnapshot.current.hasRecentDecisions,
    ),
  );
});

export const nonAdoptableEvidenceDisablesAdoptAndPr = always(
  () => pageSnapshot.current.nonAdoptableGatePreserved,
);

export const executionPlanFourPointSummaryConsistent = always(() =>
  pageSnapshot.current.hasExecutionPlanCard
    ? pageSnapshot.current.executionPlanFourPointConsistent
    : true,
);

export const exercisesDecisionQueueAndEvidenceCard = eventually(
  () => pageSnapshot.current.hasEvidenceCard,
);

export const exercisesExecutionPlanFourPointSummary = eventually(
  () =>
    pageSnapshot.current.hasExecutionPlanCard &&
    pageSnapshot.current.executionPlanFourPointConsistent,
);

export const untrustedMediaNeverLoadsBeforeReveal = always(
  () => pageSnapshot.current.untrustedMediaGatesValid,
);

export const capturedMediaRendersCleanly = always(() => pageSnapshot.current.capturedMediaValid);

export const elicitationDockControlsValid = always(() => pageSnapshot.current.elicitationDockValid);

export const exercisesElicitationResolution = eventually(
  () => pageSnapshot.current.hasSettledElicitation,
);

export const groupDispatchIntegrity = always(() => pageSnapshot.current.group.valid);
export const exercisesReservations = eventually(
  () => pageSnapshot.current.group.reservations,
).within(4, "seconds");
export const exercisesGroupHome = eventually(() => pageSnapshot.current.group.visited);
