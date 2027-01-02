import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { WebSocketServer } from "ws";
import { chatHandoffPrompt } from "../../packages/contracts/src/chat-handoff.ts";
import {
  CHAT_SCOPE,
  chatTitle,
  isEngineAccountOverridesPatch,
  isPermissionMode,
  mergeEngineAccountOverrides,
  newConversation,
} from "../../packages/contracts/src/domain.ts";
import {
  computeVerificationSpecHash,
  computeWorkspaceManifestHash,
  DEFAULT_TEST_FILE_GLOBS,
  DEFAULT_VERIFICATION_SURFACE_GLOBS,
  EMPTY_TEST_DELTA_SUMMARY,
} from "../../packages/contracts/src/evidence.ts";
import { pendingInteractiveSurfaces } from "../../packages/contracts/src/html-artifact.ts";
import {
  isHidden,
  isTrashExpired,
  LIBRARY_NAME_MAX_LENGTH,
  TRASH_RETENTION_MS,
} from "../../packages/contracts/src/library.ts";
import { MEDIA_TICKET_TTL_MS } from "../../packages/contracts/src/media.ts";
import {
  authorizeDecisionResolution,
  LOCAL_WS_TOKEN_HEADER,
  LOCAL_WS_TOKEN_PREFIX,
  LOCAL_WS_TOKEN_QUERY_PARAM,
  REMOTE_COMMAND_ACCESS,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
} from "../../packages/contracts/src/remote.ts";

const REPO_ROOT_URL = new URL("../../", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.startsWith(REPO_ROOT_URL) &&
      !context.parentURL.includes("/node_modules/") &&
      specifier.startsWith(".") &&
      (specifier.endsWith(".js") || specifier.endsWith(".jsx"))
    ) {
      const candidateJs = fileURLToPath(new URL(specifier, context.parentURL));
      if (!fs.existsSync(candidateJs)) {
        const tsExt = specifier.endsWith(".jsx") ? ".tsx" : ".ts";
        const tsSpecifier = `${specifier.slice(0, specifier.lastIndexOf("."))}${tsExt}`;
        const candidateTs = fileURLToPath(new URL(tsSpecifier, context.parentURL));
        if (fs.existsSync(candidateTs)) {
          return nextResolve(pathToFileURL(candidateTs).href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const { ENGINE_ACCOUNT_LIMIT, ENGINE_LOGIN, isEngineAuthAction } = await import(
  "../../packages/contracts/src/engine-login.ts"
);
const { isPrivilegedRequestFrame } = await import(
  "../../packages/contracts/src/privileged-command.ts"
);
const { ALL_ROUTING_SLOTS, parseSlotRouteOverrides } = await import(
  "../../packages/contracts/src/routing.ts"
);
const loginUrls = {
  antigravity:
    "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=fixture&code_challenge=test&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fexample.invalid&response_type=code&scope=test&state=fixture",
  claude: `https://claude.ai/oauth/authorize?z-${"A".repeat(43)}`,
  codex: "https://auth.openai.com/codex/device",
  grok:
    "https://cursor.com/loginDeepControl?challenge=" +
    "B".repeat(43) +
    "&uuid=12345678-1234-1234-1234-123456789abc&mode=login&redirectTarget=cli&surface=grok-build&supportsSelectedTeamLogin=true",
};
const { ArenaPreviewSession } = await import("../../apps/server/src/ws/arena-preview.ts");

// Only the two checked-in sample pages are reachable. No path comes from a WS frame.
const SAMPLE_DIR = fileURLToPath(new URL("./fixtures/arena/", import.meta.url));

const VALID_ENGINES = new Set(["claude", "codex", "antigravity", "grok"]);
const VALID_DECISIONS = new Set(["approved", "denied"]);
const VALID_TASK_STATUSES = new Set(["queued", "in_progress", "review", "merged", "cancelled"]);
const VALID_ENTRY_DOCS = new Set(["decisions", "discoveries"]);
const VALID_PROPOSAL_DECISIONS = new Set(["accept", "reject"]);
const MAX_PENDING_PERMISSIONS = 4;

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

/** 既定のプロジェクトだけに、現行世代と旧世代の実績を用意する。 */
function routingOutcomes(projectId) {
  const summarize = (sampleSize, verifiedCount, firstPassVerifiedCount, cleanReviewCount) => ({
    sampleSize,
    verdictCount: sampleSize,
    verifiedCount,
    passRate: sampleSize ? verifiedCount / sampleSize : null,
    firstPassVerifiedCount,
    firstPassRate: sampleSize ? firstPassVerifiedCount / sampleSize : null,
    adoptedCount: 0,
    cleanReviewCount,
    cleanReviewRate: sampleSize ? cleanReviewCount / sampleSize : null,
    avgRepairAttempts: sampleSize ? 0.5 : 0,
  });
  const generation = (actualModel, isCurrentGeneration, metrics) => ({
    ...metrics,
    profileId: "impl-claude-high",
    engine: "claude",
    actualModel,
    actualEffort: "high",
    isCurrentGeneration,
    adoptRate: 0,
    avgRepairs: 0.5,
    avgReviewRejects: 0.25,
  });
  return {
    maxSamplesPerSlot: 50,
    slots: ALL_ROUTING_SLOTS.map((slot) => {
      if (projectId === DEFAULT_FIXTURE.projectId && slot === "implement") {
        return {
          slot,
          ...summarize(12, 9, 7, 10),
          generations: [
            generation("claude-opus-5-6", true, summarize(8, 7, 6, 7)),
            generation("claude-opus-5-5", false, summarize(4, 2, 1, 3)),
          ],
          omittedGenerations: 0,
        };
      }
      if (projectId === DEFAULT_FIXTURE.projectId && slot === "perf") {
        const metrics = summarize(4, 4, 3, 3);
        return {
          slot,
          ...metrics,
          generations: [
            {
              ...generation("gemini-4-neon-high", true, metrics),
              profileId: "perf-agy-neon",
              engine: "antigravity",
            },
          ],
          omittedGenerations: 0,
        };
      }
      return { slot, ...summarize(0, 0, 0, 0), generations: [], omittedGenerations: 0 };
    }),
  };
}

export const DEFAULT_FIXTURE = {
  epoch: "01JHARNESS0000000000000001",
  projectId: "proj-harness-01",
  projectName: "AnyProjects Verification Workspace",
  repoId: "repo-harness-01",
  folderId: "notes",
  repoPath: "/tmp/anyprojects-harness-repo",
  coordinatorThreadId: "thread-coord-01",
  workerThreadId: "thread-worker-01",
  seedPermissionId: "perm-seed-01",
  seedTaskId: "task-seed-01",
  seedProposalId: "prop-seed-01",
  seedArenaId: "arena-seed-01",
  seedArenaClaudeId: "thread-arena-claude",
  seedArenaCodexId: "thread-arena-codex",
  seedRemindedThreadId: "thread-reminded-01",
  seedFailoverId: "failover-seed-01",
  seedUntrustedPermissionId: "perm-untrusted-01",
  seedSubscriptionPrId: "sub-seed-github-pr",
  seedSubscriptionCronId: "sub-seed-cron",
  seedDeviceId: "device-seed-01",
  seedSupervisorToken: "apd_harnessSupervisorToken0001",
  tailscaleDnsName: "anyprojects-harness.tail1234.ts.net",
  seedPartialThreadId: "thread-verify-partial",
  seedFailedThreadId: "thread-verify-failed",
  seedUnmergeableThreadId: "thread-verify-unmergeable",
  seedStaleThreadId: "thread-verify-stale",
  seedNonGitThreadId: "thread-nongit-01",
  seedDecisionQuestionId: "decision-question-01",
  seedDecisionAdoptPartialId: "decision-adopt-partial",
  seedExecutionPlanId: "plan-seed-01",
  seedWorkspaceRunId: "ws-run-nongit-01",
  seedTrustedMediaArtifactId: "media-verif-01",
  seedUntrustedMediaArtifactId: "media-untrusted-01",
};

// Minimal valid 1x1 transparent PNG (68 bytes) for deterministic media streaming tests.
const TINY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);
const TINY_PNG_SHA256 = crypto.createHash("sha256").update(TINY_PNG_BYTES).digest("hex");

const DEVICE_TOKEN_PREFIX_LENGTH = 12;
const DEFAULT_DEVICE_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const VALID_SUBSCRIPTION_SOURCES = new Set(["github_pr", "github_ci", "slack", "cron"]);
const VALID_REMOTE_SCOPES = new Set(["supervisor", "full"]);
const LOCAL_AUTH_CONTEXT = Object.freeze({ mode: "local", scope: "local" });
const PROXY_HEADER_NAMES = [
  "tailscale-user-login",
  "tailscale-user-name",
  "tailscale-user-profile-pic",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
  "x-real-ip",
];
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function hasRemoteProxyHeaders(headers) {
  if (!headers) return false;
  if (headers["x-anyprojects-remote"] === "1") return true;
  return PROXY_HEADER_NAMES.some((name) => {
    const val = headers[name];
    return typeof val === "string" && val.length > 0;
  });
}

function parseHostHeaderHostname(host) {
  if (typeof host !== "string" || host.trim().length === 0) return null;
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end === -1 ? trimmed : trimmed.slice(0, end + 1);
  }
  const colon = trimmed.lastIndexOf(":");
  return colon === -1 ? trimmed : trimmed.slice(0, colon);
}

function timingSafeStringMatch(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isCommandAllowedForHarnessAuth(type, authContext) {
  if (!authContext || authContext.mode === "local") {
    return true;
  }
  const access = REMOTE_COMMAND_ACCESS[type];
  if (access === "supervisor") return true;
  if (access === "full") return authContext.scope === "full";
  return false;
}

function isOneShotPrWatch(config) {
  const watch = config.source === "github_pr" ? config.oneShot : undefined;
  return (
    typeof watch === "object" &&
    watch !== null &&
    Number.isInteger(watch.prNumber) &&
    watch.prNumber >= 1 &&
    Number.isSafeInteger(watch.expiresAt) &&
    Array.isArray(config.events) &&
    config.events.length === 0 &&
    (config.baseBranch === undefined || config.baseBranch === null)
  );
}

function resolveSubscriptionTrustLevel(config) {
  if (isOneShotPrWatch(config)) {
    return "trusted";
  }
  if (config.source === "cron") {
    return config.trustLevel === "untrusted" ? "untrusted" : "trusted";
  }
  return "untrusted";
}

function isValidHarnessCronExpression(expression) {
  const fields = String(expression ?? "")
    .trim()
    .split(/\s+/);
  return fields.length === 5 && fields.every((field) => /^[\d*,/-]+$/.test(field));
}

function validateSubscriptionConfig(config) {
  if (!config || typeof config !== "object" || !VALID_SUBSCRIPTION_SOURCES.has(config.source)) {
    return "config.source must be github_pr | github_ci | slack | cron";
  }
  switch (config.source) {
    case "github_pr":
      return typeof config.repo === "string" &&
        config.repo.includes("/") &&
        Array.isArray(config.events) &&
        (config.oneShot === undefined ? config.events.length > 0 : isOneShotPrWatch(config))
        ? null
        : "github_pr requires repo and events";
    case "github_ci":
      return typeof config.repo === "string" && config.repo.includes("/")
        ? null
        : "github_ci requires repo";
    case "slack":
      return typeof config.channelId === "string" && config.channelId.length > 0
        ? null
        : "slack requires channelId";
    case "cron":
      return isValidHarnessCronExpression(config.schedule) &&
        typeof config.prompt === "string" &&
        config.prompt.trim().length > 0
        ? null
        : "cron requires a 5-field schedule and prompt";
    default:
      return "unsupported source";
  }
}

function isPairedDeviceActive(device, nowMs) {
  return device.revokedAt === null && (device.expiresAt === null || nowMs < device.expiresAt);
}

// A ready candidate needs its terminal turn as well as a checkpoint. This lets
// the browser exercise adoption through the same guard as the live workspace.
function completedArenaTurn(thread) {
  return {
    id: `turn-${thread.id}`,
    threadId: thread.id,
    engineSessionId: `session-${thread.id}`,
    triggerKind: "user",
    trustLevel: "trusted",
    status: "completed",
    ordinal: 1,
    preambleBlobSha256: null,
    startCheckpointRef: null,
    endCheckpointRef: thread.latestCheckpointRef,
    errorKind: null,
    errorDetail: null,
    startedAt: thread.createdAt,
    endedAt: thread.updatedAt,
  };
}

function createInitialState(origin) {
  const now = Date.now();
  const safeHref = `${origin}/#harness-doc`;

  const project = {
    id: DEFAULT_FIXTURE.projectId,
    name: DEFAULT_FIXTURE.projectName,
    repoGroupId: "studio",
    defaultCoordinatorEngine: "claude",
    defaultWorkerEngine: "codex",
    autoFailoverEnabled: true,
    maxConcurrentWorkers: 4,
    maxAutonomousTurns: 12,
    worktreeSetupScript: null,
    routingPreset: "balanced",
    requireIndependentReview: true,
    autoRepairEnabled: false,
    maxRepairAttempts: 2,
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
  };

  const repository = {
    id: DEFAULT_FIXTURE.repoId,
    projectId: DEFAULT_FIXTURE.projectId,
    rootPath: DEFAULT_FIXTURE.repoPath,
    checkoutIdentity: DEFAULT_FIXTURE.repoId,
    defaultBaseBranch: "main",
    isPrimary: true,
  };

  const coordThread = {
    id: DEFAULT_FIXTURE.coordinatorThreadId,
    projectId: DEFAULT_FIXTURE.projectId,
    role: "coordinator",
    origin: "primary",
    arenaGroupId: null,
    parentThreadId: null,
    forkFromSeq: null,
    title: "Coordinator — Harness Session",
    preferredEngine: "claude",
    preferredModel: null,
    preferredEffort: null,
    status: "awaiting_permission",
    remindAt: null,
    finishSummary: null,
    finishNextSteps: null,
    latestCheckpointSummary: null,
    latestCheckpointRef: null,
    conflictThreadIds: [],
    revision: 1,
    createdAt: now - 55_000,
    updatedAt: now - 55_000,
  };

  const studio = {
    id: DEFAULT_FIXTURE.folderId,
    projectId: project.id,
    kind: "folder",
    rootPath: "/tmp/anyprojects-harness-notes",
    isPrimary: false,
    defaultBaseBranch: "",
  };
  const second = {
    ...project,
    repoGroupId: "studio",
    id: "proj-studio",
    name: "Release planning",
    createdAt: now - 1000,
  };
  const secondRepo = {
    ...repository,
    id: "release",
    projectId: second.id,
    rootPath: "/tmp/anyprojects-harness-release",
    checkoutIdentity: "release",
  };
  const secondCoordinator = {
    ...coordThread,
    id: "thread-studio",
    projectId: second.id,
    title: "Release schedule",
    status: "idle",
    preferredEngine: "codex",
  };

  const workerConflict = {
    threadId: DEFAULT_FIXTURE.workerThreadId,
    conflictingThreadId: DEFAULT_FIXTURE.coordinatorThreadId,
    conflictingFiles: ["src/auth.ts", "src/sync.ts"],
  };

  const workerWorktree = {
    threadId: DEFAULT_FIXTURE.workerThreadId,
    repoId: DEFAULT_FIXTURE.repoId,
    worktreePath: `${DEFAULT_FIXTURE.repoPath}/.worktrees/worker-01`,
    branchName: "ap/verify-streaming-01",
    baseBranch: "main",
    baseCommit: "a1b2c3d4e5f67890",
  };

  const workerThread = {
    id: DEFAULT_FIXTURE.workerThreadId,
    projectId: DEFAULT_FIXTURE.projectId,
    role: "worker",
    repoId: DEFAULT_FIXTURE.repoId,
    origin: "spawned",
    arenaGroupId: null,
    parentThreadId: DEFAULT_FIXTURE.coordinatorThreadId,
    forkFromSeq: null,
    title: "Worker — Verify Streaming",
    preferredEngine: "grok",
    preferredModel: null,
    preferredEffort: null,
    status: "idle",
    remindAt: null,
    finishSummary: null,
    finishNextSteps: null,
    latestCheckpointSummary: "Implemented token validator and added unit tests",
    latestCheckpointRef: "refs/anyprojects/checkpoints/thread-worker-01/seed-end",
    conflictThreadIds: [DEFAULT_FIXTURE.coordinatorThreadId],
    conflictDetails: [workerConflict],
    revision: 1,
    createdAt: now - 50_000,
    updatedAt: now - 50_000,
  };

  const seedTurn = {
    id: "turn-seed-01",
    threadId: DEFAULT_FIXTURE.coordinatorThreadId,
    engineSessionId: "sess-harness-01",
    triggerKind: "user",
    trustLevel: "trusted",
    status: "completed",
    ordinal: 1,
    preambleBlobSha256: null,
    startCheckpointRef: "refs/anyprojects/checkpoints/coord/seed-start",
    endCheckpointRef: "refs/anyprojects/checkpoints/coord/seed-end",
    errorKind: null,
    errorDetail: null,
    startedAt: now - 45_000,
    endedAt: now - 40_000,
  };

  const welcomeMessage = {
    kind: "message",
    id: "msg-welcome-000001",
    threadId: DEFAULT_FIXTURE.coordinatorThreadId,
    turnId: seedTurn.id,
    role: "assistant",
    status: "complete",
    text: [
      "## Verification Harness Ready",
      "",
      "Connected to the local single-origin stub daemon.",
      "",
      `- Reference guide: [Harness Guide](${safeHref})`,
      "- Untrusted link check: [click](javascript:alert(1))",
    ].join("\n"),
    ordinal: 1,
    createdAt: now - 44_000,
  };

  const seedToolCall = {
    kind: "toolCall",
    id: "tc-seed-000001",
    threadId: DEFAULT_FIXTURE.coordinatorThreadId,
    turnId: seedTurn.id,
    acpToolCallId: "acp-tc-seed-01",
    toolName: "workspace.inspect",
    toolKind: "read",
    status: "completed",
    inputSummary: "Inspecting verification harness workspace",
    outputBlobSha256: null,
    ordinal: 2,
    createdAt: now - 43_000,
  };

  const seedPermission = {
    id: DEFAULT_FIXTURE.seedPermissionId,
    threadId: DEFAULT_FIXTURE.coordinatorThreadId,
    turnId: seedTurn.id,
    engineGeneration: 1,
    acpRequestId: "acp-perm-seed-01",
    toolName: "shell.exec",
    toolKind: "exec",
    inputSummary: "pnpm --filter @anyprojects/web typecheck",
    status: "pending",
    createdAt: now - 42_000,
    resolvedAt: null,
    escalationReason: { code: "standard_mode" },
  };

  const seedElicitation = {
    id: "elicit-seed-01",
    threadId: DEFAULT_FIXTURE.coordinatorThreadId,
    turnId: seedTurn.id,
    engineGeneration: 1,
    acpRequestId: "acp-elicit-seed-01",
    toolCallId: seedToolCall.acpToolCallId,
    sourceKind: "ask_user_question",
    delivery: "async",
    trustLevel: "trusted",
    message: "Choose target verification profile",
    requestedSchema: {
      type: "object",
      properties: {
        question_0: {
          type: "string",
          title: "Verification profile",
          oneOf: [
            {
              const: "strict",
              title: "Strict (Full Gate)",
              description: "Runs typecheck, unit tests, TLA+, Lean 4, and UI checks",
              preview: "pnpm check && pnpm verify:ui",
            },
            {
              const: "fast",
              title: "Fast (Incremental)",
              description: "Runs targeted package typecheck and unit tests",
            },
          ],
        },
        question_0_custom: {
          type: "string",
          title: "Other",
          description: "Custom verification profile",
          companionOf: "question_0",
          companionRole: "custom_answer",
        },
      },
    },
    hasSecretField: false,
    hasFreeformField: true,
    autoResolutionAt: null,
    status: "pending",
    deliveryStatus: "pending",
    responseAction: null,
    responseContent: null,
    createdAt: now - 41_500,
    resolvedAt: null,
  };

  const seedTaskPrimary = {
    id: DEFAULT_FIXTURE.seedTaskId,
    projectId: DEFAULT_FIXTURE.projectId,
    title: "Verify Streaming & Checkpoint Diff",
    assignedThreadId: DEFAULT_FIXTURE.workerThreadId,
    arenaGroupId: null,
    status: "in_progress",
    createdAt: now - 48_000,
    updatedAt: now - 40_000,
  };

  const seedTaskSecondary = {
    id: "task-seed-02",
    projectId: DEFAULT_FIXTURE.projectId,
    title: "Audit Coordinator Read-Only Guard",
    assignedThreadId: null,
    arenaGroupId: null,
    status: "queued",
    createdAt: now - 46_000,
    updatedAt: now - 46_000,
  };

  const sharedContext = {
    docs: {
      goal: {
        projectId: DEFAULT_FIXTURE.projectId,
        docName: "goal",
        version: 1,
        sections: [
          {
            sectionId: "goal-primary",
            heading: "Local-First Control Plane",
            body: "Coordinate Claude, Codex, Antigravity, and Grok safely via ACP and role-scoped MCP.",
          },
        ],
        updatedAt: now - 55_000,
      },
      architecture: {
        projectId: DEFAULT_FIXTURE.projectId,
        docName: "architecture",
        version: 1,
        sections: [
          {
            sectionId: "sync-spine",
            heading: "Zero-Flicker Sync Spine",
            body: "Single SQLite writer with UTF-16 offset streaming and durable event log.",
          },
        ],
        updatedAt: now - 52_000,
      },
      decisions: {
        projectId: DEFAULT_FIXTURE.projectId,
        docName: "decisions",
        version: 1,
        sections: [],
        updatedAt: now - 45_000,
      },
      discoveries: {
        projectId: DEFAULT_FIXTURE.projectId,
        docName: "discoveries",
        version: 1,
        sections: [],
        updatedAt: now - 44_000,
      },
    },
    entries: [
      {
        id: "entry-dec-01",
        projectId: DEFAULT_FIXTURE.projectId,
        docName: "decisions",
        authorRole: "coordinator",
        sourceThreadId: DEFAULT_FIXTURE.coordinatorThreadId,
        title: "Use UDS 0600 for MCP Bridge",
        body: "Avoid TCP ports and authenticate via capability env tokens.",
        versionAdded: 1,
        createdAt: now - 45_000,
      },
      {
        id: "entry-disc-01",
        projectId: DEFAULT_FIXTURE.projectId,
        docName: "discoveries",
        authorRole: "worker",
        sourceThreadId: DEFAULT_FIXTURE.workerThreadId,
        title: "Shiki JS RegExp Engine Offline",
        body: "Runs inside Web Worker without WASM fetch overhead.",
        versionAdded: 1,
        createdAt: now - 44_000,
      },
    ],
    curationProposals: [
      {
        id: "curation-seed",
        projectId: DEFAULT_FIXTURE.projectId,
        proposerThreadId: DEFAULT_FIXTURE.coordinatorThreadId,
        createdAt: now,
        baseVersion: 2,
        expectedArchVersion: 1,
        expectedSections: [{ sectionId: "mcp-socket", previous: null }],
        status: "pending",
        summary: "Document the MCP socket boundary",
        sectionUpserts: [
          {
            sectionId: "mcp-socket",
            heading: "MCP Bridge",
            body: "Use a private UDS (0600) and capability tokens.",
          },
        ],
        entryRetirements: [
          { entryId: "entry-dec-01", reason: "absorbed", absorbedInto: "architecture#mcp-socket" },
        ],
      },
    ],
    proposals: [
      {
        id: DEFAULT_FIXTURE.seedProposalId,
        projectId: DEFAULT_FIXTURE.projectId,
        workerThreadId: DEFAULT_FIXTURE.workerThreadId,
        targetDoc: "decisions",
        title: "Pin Fixed 20px Diff Line Height",
        body: "Guarantees zero layout shift when syntax tokens stream from the worker.",
        status: "pending",
        createdAt: now - 41_000,
      },
      {
        id: "prop-seed-02",
        projectId: DEFAULT_FIXTURE.projectId,
        workerThreadId: DEFAULT_FIXTURE.workerThreadId,
        targetDoc: "discoveries",
        title: "Cache Checkpoint File Intersection",
        body: "Only run git merge-tree when changed file sets overlap.",
        status: "pending",
        createdAt: now - 40_500,
      },
    ],
    overallVersion: 2,
  };

  const arenaClaudeThread = {
    id: DEFAULT_FIXTURE.seedArenaClaudeId,
    projectId: DEFAULT_FIXTURE.projectId,
    role: "worker",
    repoId: DEFAULT_FIXTURE.repoId,
    origin: "arena",
    arenaGroupId: DEFAULT_FIXTURE.seedArenaId,
    parentThreadId: DEFAULT_FIXTURE.coordinatorThreadId,
    forkFromSeq: 1,
    title: "Conference schedule · A",
    preferredEngine: "claude",
    preferredModel: null,
    preferredEffort: null,
    status: "completed",
    remindAt: null,
    remindNote: null,
    finishSummary: "A time-ordered list lets you scan the full day and save talks in one click.",
    finishNextSteps: "Check the saved view after bookmarking a talk.",
    latestCheckpointSummary: "Compact, filterable agenda",
    latestCheckpointRef: "refs/anyprojects/checkpoints/thread-arena-claude/end",
    conflictThreadIds: [],
    revision: 1,
    createdAt: now - 35_000,
    updatedAt: now - 30_000,
  };

  const arenaCodexThread = {
    id: DEFAULT_FIXTURE.seedArenaCodexId,
    projectId: DEFAULT_FIXTURE.projectId,
    role: "worker",
    repoId: DEFAULT_FIXTURE.repoId,
    origin: "arena",
    arenaGroupId: DEFAULT_FIXTURE.seedArenaId,
    parentThreadId: DEFAULT_FIXTURE.coordinatorThreadId,
    forkFromSeq: 1,
    title: "Conference schedule · B",
    preferredEngine: "codex",
    preferredModel: null,
    preferredEffort: null,
    status: "completed",
    remindAt: null,
    remindNote: null,
    finishSummary: "Illustrated session cards highlight topics and speakers before the time slot.",
    finishNextSteps: "Check the cards at mobile width.",
    latestCheckpointSummary: "Responsive session cards",
    latestCheckpointRef: "refs/anyprojects/checkpoints/thread-arena-codex/end",
    conflictThreadIds: [],
    revision: 1,
    createdAt: now - 35_000,
    updatedAt: now - 29_000,
  };

  const remindedWorkerThread = {
    id: DEFAULT_FIXTURE.seedRemindedThreadId,
    projectId: DEFAULT_FIXTURE.projectId,
    role: "worker",
    repoId: DEFAULT_FIXTURE.repoId,
    origin: "spawned",
    arenaGroupId: null,
    parentThreadId: DEFAULT_FIXTURE.coordinatorThreadId,
    forkFromSeq: null,
    title: "Worker — Deferred Audit",
    preferredEngine: "antigravity",
    preferredModel: null,
    preferredEffort: null,
    status: "reminded",
    remindAt: now + 3_600_000,
    remindNote: "Revisit after verification completes",
    finishSummary: null,
    finishNextSteps: null,
    latestCheckpointSummary: "Paused pending reminder wake",
    latestCheckpointRef: null,
    conflictThreadIds: [],
    revision: 1,
    createdAt: now - 38_000,
    updatedAt: now - 32_000,
  };

  const seedArena = {
    id: DEFAULT_FIXTURE.seedArenaId,
    repoId: DEFAULT_FIXTURE.repoId,
    projectId: DEFAULT_FIXTURE.projectId,
    title: "Conference schedule",
    prompt:
      "Help people find and save talks at a design conference. Compare a compact list with a visual program.",
    baseCommit: "a1b2c3d4e5f67890",
    contextVersion: 2,
    sourceThreadId: DEFAULT_FIXTURE.coordinatorThreadId,
    sourceSeq: 1,
    engines: ["claude", "codex"],
    workerThreadIds: [DEFAULT_FIXTURE.seedArenaClaudeId, DEFAULT_FIXTURE.seedArenaCodexId],
    status: "ready",
    winnerThreadId: null,
    createdAt: now - 35_000,
    updatedAt: now - 29_000,
  };

  const engineCircuits = {
    claude: {
      engine: "claude",
      state: "closed",
      consecutiveQuotaErrors: 0,
      openedAt: null,
      cooldownUntil: null,
      lastError: null,
    },
    codex: {
      engine: "codex",
      state: "closed",
      consecutiveQuotaErrors: 0,
      openedAt: null,
      cooldownUntil: null,
      lastError: null,
    },
    antigravity: {
      engine: "antigravity",
      state: "closed",
      consecutiveQuotaErrors: 0,
      openedAt: null,
      cooldownUntil: null,
      lastError: null,
    },
    grok: {
      engine: "grok",
      state: "open",
      consecutiveQuotaErrors: 2,
      openedAt: now - 20_000,
      cooldownUntil: now + 280_000,
      lastError: "Grok rate limit reached (429)",
    },
  };

  const seedFailover = {
    id: DEFAULT_FIXTURE.seedFailoverId,
    projectId: DEFAULT_FIXTURE.projectId,
    threadId: DEFAULT_FIXTURE.workerThreadId,
    failedEngine: "grok",
    suggestedEngine: "codex",
    reason: "Grok quota limit reached (429)",
    status: "pending",
    createdAt: now - 15_000,
    resolvedAt: null,
  };

  const seedUntrustedPermission = {
    id: DEFAULT_FIXTURE.seedUntrustedPermissionId,
    threadId: DEFAULT_FIXTURE.coordinatorThreadId,
    turnId: seedTurn.id,
    engineGeneration: 1,
    acpRequestId: "mcp-perm-untrusted-01",
    toolName: "spawn_worker",
    toolKind: "mcp_spawn_worker",
    inputSummary:
      'spawn_worker(engine: "codex", task: "Address review comment on PR #42: tighten token validation")',
    status: "pending",
    createdAt: now - 41_000,
    resolvedAt: null,
    trustLevel: "untrusted",
    origin: "mcp_spawn_worker",
    subscriptionId: DEFAULT_FIXTURE.seedSubscriptionPrId,
    escalationReason: { code: "untrusted_turn" },
  };

  const originMessage = {
    ...welcomeMessage,
    id: "msg-request-origin",
    role: "user",
    text: "Review the changes",
    ordinal: 0,
    createdAt: now - 45000,
  };
  const request = {
    id: "request-seed",
    projectId: project.id,
    title: "Review the changes",
    originTurnId: seedTurn.id,
    originMessageId: originMessage.id,
    latestReportMessageId: welcomeMessage.id,
    threadIds: [workerThread.id],
    planIds: [DEFAULT_FIXTURE.seedExecutionPlanId],
    planSummary: {
      planId: DEFAULT_FIXTURE.seedExecutionPlanId,
      status: "running",
      hold: false,
      draining: false,
      approvedShards: 0,
      totalShards: 1,
      usedReviewRounds: 1,
      maxReviewRounds: 2,
    },
    arenaIds: [],
    waits: [],
    next: null,
    closure: null,
    revision: 1,
    createdAt: now - 45000,
    updatedAt: now - 40000,
    derivedStatus: "waiting_on_user",
    statusReason: "approval",
    subStatus: "approval",
    canClose: false,
    closeBlockers: [`permission:${seedUntrustedPermission.id}`],
    closedSinceLastUserPrompt: false,
  };
  const completed = {
    ...request,
    id: "request-done",
    planIds: [],
    planSummary: undefined,
    title: "Prepare the release notes",
    originMessageId: null,
    threadIds: [],
    derivedStatus: "closed",
    statusReason: "closed",
    subStatus: "closed",
    closeBlockers: [],
    closure: { closedAt: now - 2000, closedBy: "user" },
    closedSinceLastUserPrompt: true,
  };
  const subscriptions = {
    "watch-stopped": {
      id: "watch-stopped",
      projectId: project.id,
      name: "PR watch test/app#42",
      source: "github_pr",
      config: {
        source: "github_pr",
        repo: "test/app",
        events: [],
        oneShot: { prNumber: 42, expiresAt: now - 1000 },
      },
      cursorStateJson: null,
      enabled: false,
      trustLevel: "trusted",
      lastTriggeredAt: null,
      lastError: null,
      createdAt: now - 60000,
      updatedAt: now - 1000,
    },
    [DEFAULT_FIXTURE.seedSubscriptionPrId]: {
      id: DEFAULT_FIXTURE.seedSubscriptionPrId,
      projectId: DEFAULT_FIXTURE.projectId,
      name: "PR reviews · tamat-llc/anyprojects",
      source: "github_pr",
      config: {
        source: "github_pr",
        repo: "tamat-llc/anyprojects",
        events: ["opened", "review_comment"],
      },
      cursorStateJson: '{"lastCommentId":345}',
      enabled: true,
      trustLevel: "untrusted",
      lastTriggeredAt: now - 45_000,
      lastError: null,
      createdAt: now - 58_000,
      updatedAt: now - 45_000,
    },
    [DEFAULT_FIXTURE.seedSubscriptionCronId]: {
      id: DEFAULT_FIXTURE.seedSubscriptionCronId,
      projectId: DEFAULT_FIXTURE.projectId,
      name: "Weekday standup digest",
      source: "cron",
      config: {
        source: "cron",
        schedule: "0 9 * * 1-5",
        prompt: "Summarize open worker threads and blockers",
      },
      cursorStateJson: null,
      enabled: false,
      trustLevel: "trusted",
      lastTriggeredAt: null,
      lastError: null,
      createdAt: now - 57_000,
      updatedAt: now - 57_000,
    },
  };

  const seedDevice = {
    id: DEFAULT_FIXTURE.seedDeviceId,
    deviceName: "iPhone — Harness Supervisor",
    scope: "supervisor",
    tokenPrefix: DEFAULT_FIXTURE.seedSupervisorToken.slice(0, DEVICE_TOKEN_PREFIX_LENGTH),
    createdAt: now - 3_600_000,
    expiresAt: now + DEFAULT_DEVICE_TOKEN_TTL_MS,
    lastUsedAt: now - 600_000,
    revokedAt: null,
  };

  const tailscaleStatus = {
    installed: true,
    running: true,
    dnsName: DEFAULT_FIXTURE.tailscaleDnsName,
    tailnetIp: "100.101.102.103",
    serveUrl: null,
    serveActive: false,
  };

  const companionStatus = {
    hostId: "01JHARNESSHOST000000000001",
    hostName: "AnyProjects Harness Host",
    hostPublicKeyBase64Url: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEharnessMockPubKey",
    hostKeyFingerprint: "harness-fp-01",
    lanEnabled: false,
    lanPort: null,
    mdnsActive: false,
    tailscaleEnabled: false,
    cloudflaredEnabled: false,
    cloudflaredMode: { kind: "quick" },
    cloudflaredRunning: false,
    cloudflaredPublicUrl: null,
    sleepPolicy: "ac_only",
    caffeinateActive: false,
    activeRoutes: [],
  };

  function toPublicCompanionStatus(status) {
    if (
      status?.cloudflaredMode?.kind === "named" &&
      status.cloudflaredMode.auth?.kind === "token"
    ) {
      return {
        ...status,
        cloudflaredMode: {
          ...status.cloudflaredMode,
          auth: { kind: "token", token: "" },
        },
      };
    }
    return status;
  }

  const daemonStatus = {
    phase: "running",
    pid: 4242,
    version: "0.6.3-harness",
    protocolVersion: 1,
    startedAt: now - 120_000,
    wsPort: 0,
    safeMode: false,
    activeTurnCount: 0,
    pendingPermissionCount: 2,
    activeWorkerCount: 1,
  };

  const defaultCommands = [
    {
      id: "typecheck",
      label: "pnpm typecheck",
      executable: "pnpm",
      args: ["typecheck"],
      stages: ["contract", "implement"],
      networkMode: "loopback",
      timeoutMs: 120_000,
    },
    {
      id: "test",
      label: "pnpm test",
      executable: "pnpm",
      args: ["test"],
      stages: ["implement"],
      networkMode: "loopback",
      timeoutMs: 120_000,
    },
  ];
  const defaultSurfaceGlobs = [...DEFAULT_VERIFICATION_SURFACE_GLOBS];
  const defaultTestGlobs = [...DEFAULT_TEST_FILE_GLOBS];
  const defaultSpecHash = computeVerificationSpecHash({
    commands: defaultCommands,
    surfaceGlobs: defaultSurfaceGlobs,
    testGlobs: defaultTestGlobs,
  });

  const verificationSpecs = Object.fromEntries(
    [repository, secondRepo].map((repo) => [
      repo.id,
      {
        repoId: repo.id,
        projectId: repo.projectId,
        commands: defaultCommands,
        surfaceGlobs: defaultSurfaceGlobs,
        testGlobs: defaultTestGlobs,
        specHash: defaultSpecHash,
        updatedAt: now - 58_000,
      },
    ]),
  );

  const partialThread = {
    id: DEFAULT_FIXTURE.seedPartialThreadId,
    projectId: DEFAULT_FIXTURE.projectId,
    role: "worker",
    repoId: DEFAULT_FIXTURE.repoId,
    origin: "spawned",
    arenaGroupId: null,
    parentThreadId: DEFAULT_FIXTURE.coordinatorThreadId,
    forkFromSeq: null,
    title: "Worker — Contract Partial",
    preferredEngine: "claude",
    preferredModel: null,
    preferredEffort: null,
    status: "idle",
    remindAt: null,
    finishSummary: "Added contract interfaces and test stubs.",
    finishNextSteps: "Implement remaining runtime handlers.",
    latestCheckpointSummary: "Contract stage checkpoint",
    latestCheckpointRef: "refs/anyprojects/checkpoints/thread-verify-partial/end",
    conflictThreadIds: [],
    revision: 1,
    createdAt: now - 36_000,
    updatedAt: now - 31_000,
  };

  const failedThread = {
    id: DEFAULT_FIXTURE.seedFailedThreadId,
    projectId: DEFAULT_FIXTURE.projectId,
    role: "worker",
    repoId: DEFAULT_FIXTURE.repoId,
    origin: "spawned",
    arenaGroupId: null,
    parentThreadId: DEFAULT_FIXTURE.coordinatorThreadId,
    forkFromSeq: null,
    title: "Worker — Verification Failed",
    preferredEngine: "codex",
    preferredModel: null,
    preferredEffort: null,
    status: "blocked",
    remindAt: null,
    finishSummary: "Updated auth guard.",
    finishNextSteps: null,
    latestCheckpointSummary: "Auth patch checkpoint",
    latestCheckpointRef: "refs/anyprojects/checkpoints/thread-verify-failed/end",
    conflictThreadIds: [],
    revision: 1,
    createdAt: now - 34_000,
    updatedAt: now - 28_000,
  };

  const unmergeableThread = {
    id: DEFAULT_FIXTURE.seedUnmergeableThreadId,
    projectId: DEFAULT_FIXTURE.projectId,
    role: "worker",
    repoId: DEFAULT_FIXTURE.repoId,
    origin: "spawned",
    arenaGroupId: null,
    parentThreadId: DEFAULT_FIXTURE.coordinatorThreadId,
    forkFromSeq: null,
    title: "Worker — Merge Conflict",
    preferredEngine: "codex",
    preferredModel: null,
    preferredEffort: null,
    status: "blocked",
    remindAt: null,
    finishSummary: "Edited shared auth module.",
    finishNextSteps: null,
    latestCheckpointSummary: "Conflicting checkpoint",
    latestCheckpointRef: "refs/anyprojects/checkpoints/thread-verify-unmergeable/end",
    conflictThreadIds: [],
    revision: 1,
    createdAt: now - 33_000,
    updatedAt: now - 27_000,
  };

  const staleThread = {
    id: DEFAULT_FIXTURE.seedStaleThreadId,
    projectId: DEFAULT_FIXTURE.projectId,
    role: "worker",
    repoId: DEFAULT_FIXTURE.repoId,
    origin: "spawned",
    arenaGroupId: null,
    parentThreadId: DEFAULT_FIXTURE.coordinatorThreadId,
    forkFromSeq: null,
    title: "Worker — Stale Evidence",
    preferredEngine: "antigravity",
    preferredModel: null,
    preferredEffort: null,
    status: "idle",
    remindAt: null,
    finishSummary: "Refactored store helpers.",
    finishNextSteps: null,
    latestCheckpointSummary: "Post-verification edit",
    latestCheckpointRef: "refs/anyprojects/checkpoints/thread-verify-stale/end-2",
    conflictThreadIds: [],
    revision: 2,
    createdAt: now - 31_000,
    updatedAt: now - 26_000,
  };

  const nonGitThread = {
    id: DEFAULT_FIXTURE.seedNonGitThreadId,
    projectId: DEFAULT_FIXTURE.projectId,
    role: "worker",
    repoId: studio.id,
    requiresWorktree: false,
    origin: "spawned",
    arenaGroupId: null,
    parentThreadId: DEFAULT_FIXTURE.coordinatorThreadId,
    forkFromSeq: null,
    title: "Worker — Non-Git Notes",
    preferredEngine: "claude",
    preferredModel: null,
    preferredEffort: null,
    status: "idle",
    remindAt: null,
    finishSummary: "Drafted workspace notes.",
    finishNextSteps: null,
    latestCheckpointSummary: null,
    latestCheckpointRef: null,
    conflictThreadIds: [],
    revision: 1,
    createdAt: now - 30_000,
    updatedAt: now - 25_000,
  };

  const verificationRuns = {
    "vrun-worker-01": {
      id: "vrun-worker-01",
      projectId: DEFAULT_FIXTURE.projectId,
      repoId: DEFAULT_FIXTURE.repoId,
      threadId: DEFAULT_FIXTURE.workerThreadId,
      turnId: null,
      checkpointRef: workerThread.latestCheckpointRef,
      baseRef: "refs/heads/main",
      baseTarget: "local",
      baseSha: "a1b2c3d4e5f67890",
      headTreeHash: "head-worker-01-aabbccdd",
      mergedTreeHash: "merged-worker-01-11223344",
      verifiedCommitSha: "verified-worker-01-55667788",
      specHash: defaultSpecHash,
      requestedScope: "full_adoptable",
      adoptable: true,
      executedCommandIds: ["typecheck", "test"],
      status: "passed",
      failureKind: null,
      exitCode: 0,
      failedCommandId: null,
      errorKind: null,
      logBlobSha256: null,
      logDigest: "digest-worker-01",
      testDelta: EMPTY_TEST_DELTA_SUMMARY,
      conflictingFiles: [],
      sandboxMode: "os_sandbox",
      envFingerprint: "darwin-arm64",
      startedAt: now - 29_000,
      endedAt: now - 28_000,
    },
    "vrun-arena-claude": {
      id: "vrun-arena-claude",
      projectId: DEFAULT_FIXTURE.projectId,
      repoId: DEFAULT_FIXTURE.repoId,
      threadId: DEFAULT_FIXTURE.seedArenaClaudeId,
      turnId: `turn-${DEFAULT_FIXTURE.seedArenaClaudeId}`,
      checkpointRef: arenaClaudeThread.latestCheckpointRef,
      baseRef: "refs/heads/main",
      baseTarget: "local",
      baseSha: "a1b2c3d4e5f67890",
      headTreeHash: "head-arena-claude-01",
      mergedTreeHash: "merged-arena-claude-01",
      verifiedCommitSha: "verified-arena-claude-01",
      specHash: defaultSpecHash,
      requestedScope: "full_adoptable",
      adoptable: true,
      executedCommandIds: ["typecheck", "test"],
      status: "passed",
      failureKind: null,
      exitCode: 0,
      failedCommandId: null,
      errorKind: null,
      logBlobSha256: null,
      logDigest: "digest-arena-claude",
      testDelta: EMPTY_TEST_DELTA_SUMMARY,
      conflictingFiles: [],
      sandboxMode: "os_sandbox",
      envFingerprint: "darwin-arm64",
      startedAt: now - 29_000,
      endedAt: now - 28_500,
    },
    "vrun-arena-codex": {
      id: "vrun-arena-codex",
      projectId: DEFAULT_FIXTURE.projectId,
      repoId: DEFAULT_FIXTURE.repoId,
      threadId: DEFAULT_FIXTURE.seedArenaCodexId,
      turnId: `turn-${DEFAULT_FIXTURE.seedArenaCodexId}`,
      checkpointRef: arenaCodexThread.latestCheckpointRef,
      baseRef: "refs/heads/main",
      baseTarget: "local",
      baseSha: "a1b2c3d4e5f67890",
      headTreeHash: "head-arena-codex-01",
      mergedTreeHash: "merged-arena-codex-01",
      verifiedCommitSha: "verified-arena-codex-01",
      specHash: defaultSpecHash,
      requestedScope: "full_adoptable",
      adoptable: true,
      executedCommandIds: ["typecheck", "test"],
      status: "passed",
      failureKind: null,
      exitCode: 0,
      failedCommandId: null,
      errorKind: null,
      logBlobSha256: null,
      logDigest: "digest-arena-codex",
      testDelta: EMPTY_TEST_DELTA_SUMMARY,
      conflictingFiles: [],
      sandboxMode: "os_sandbox",
      envFingerprint: "darwin-arm64",
      startedAt: now - 28_500,
      endedAt: now - 28_000,
    },
    "vrun-partial-01": {
      id: "vrun-partial-01",
      projectId: DEFAULT_FIXTURE.projectId,
      repoId: DEFAULT_FIXTURE.repoId,
      threadId: DEFAULT_FIXTURE.seedPartialThreadId,
      turnId: null,
      checkpointRef: partialThread.latestCheckpointRef,
      baseRef: "refs/heads/main",
      baseTarget: "local",
      baseSha: "a1b2c3d4e5f67890",
      headTreeHash: "head-partial-01",
      mergedTreeHash: "merged-partial-01",
      verifiedCommitSha: "verified-partial-01",
      specHash: defaultSpecHash,
      requestedScope: "contract_partial",
      adoptable: false,
      executedCommandIds: ["typecheck"],
      status: "passed",
      failureKind: null,
      exitCode: 0,
      failedCommandId: null,
      errorKind: null,
      logBlobSha256: null,
      logDigest: "digest-partial-01",
      testDelta: EMPTY_TEST_DELTA_SUMMARY,
      conflictingFiles: [],
      sandboxMode: "os_sandbox",
      envFingerprint: "darwin-arm64",
      startedAt: now - 27_000,
      endedAt: now - 26_500,
    },
    "vrun-failed-01": {
      id: "vrun-failed-01",
      projectId: DEFAULT_FIXTURE.projectId,
      repoId: DEFAULT_FIXTURE.repoId,
      threadId: DEFAULT_FIXTURE.seedFailedThreadId,
      turnId: null,
      checkpointRef: failedThread.latestCheckpointRef,
      baseRef: "refs/heads/main",
      baseTarget: "local",
      baseSha: "a1b2c3d4e5f67890",
      headTreeHash: "head-failed-01",
      mergedTreeHash: "merged-failed-01",
      verifiedCommitSha: null,
      specHash: defaultSpecHash,
      requestedScope: "full_adoptable",
      adoptable: false,
      executedCommandIds: ["typecheck", "test"],
      status: "failed",
      failureKind: "command_exit",
      exitCode: 1,
      failedCommandId: "test",
      errorKind: null,
      logBlobSha256: null,
      logDigest: "digest-failed-01",
      testDelta: {
        verificationSurfaceTouched: true,
        touchedSurfacePaths: ["package.json"],
        upstreamLockedTestsTouched: false,
        testFilesAdded: 0,
        testFilesModified: 1,
        testFilesDeleted: 1,
        skipMarkersAdded: 1,
        skipMarkersRemoved: 0,
      },
      conflictingFiles: [],
      sandboxMode: "os_sandbox",
      envFingerprint: "darwin-arm64",
      startedAt: now - 26_000,
      endedAt: now - 25_500,
    },
    "vrun-unmergeable-01": {
      id: "vrun-unmergeable-01",
      projectId: DEFAULT_FIXTURE.projectId,
      repoId: DEFAULT_FIXTURE.repoId,
      threadId: DEFAULT_FIXTURE.seedUnmergeableThreadId,
      turnId: null,
      checkpointRef: unmergeableThread.latestCheckpointRef,
      baseRef: "refs/heads/main",
      baseTarget: "local",
      baseSha: "a1b2c3d4e5f67890",
      headTreeHash: "head-unmergeable-01",
      mergedTreeHash: null,
      verifiedCommitSha: null,
      specHash: defaultSpecHash,
      requestedScope: "full_adoptable",
      adoptable: false,
      executedCommandIds: [],
      status: "unmergeable",
      failureKind: null,
      exitCode: null,
      failedCommandId: null,
      errorKind: null,
      logBlobSha256: null,
      logDigest: null,
      testDelta: EMPTY_TEST_DELTA_SUMMARY,
      conflictingFiles: ["src/auth.ts"],
      sandboxMode: null,
      envFingerprint: null,
      startedAt: now - 25_000,
      endedAt: now - 24_500,
    },
    "vrun-stale-01": {
      id: "vrun-stale-01",
      projectId: DEFAULT_FIXTURE.projectId,
      repoId: DEFAULT_FIXTURE.repoId,
      threadId: DEFAULT_FIXTURE.seedStaleThreadId,
      turnId: null,
      checkpointRef: "refs/anyprojects/checkpoints/thread-verify-stale/end-1",
      baseRef: "refs/heads/main",
      baseTarget: "local",
      baseSha: "a1b2c3d4e5f67890",
      headTreeHash: "head-stale-01",
      mergedTreeHash: "merged-stale-01",
      verifiedCommitSha: "verified-stale-01",
      specHash: defaultSpecHash,
      requestedScope: "full_adoptable",
      adoptable: false,
      executedCommandIds: ["typecheck", "test"],
      status: "failed",
      failureKind: "command_exit",
      exitCode: 1,
      failedCommandId: "test",
      errorKind: null,
      logBlobSha256: null,
      logDigest: "digest-stale-01",
      testDelta: EMPTY_TEST_DELTA_SUMMARY,
      conflictingFiles: [],
      sandboxMode: "os_sandbox",
      envFingerprint: "darwin-arm64",
      startedAt: now - 24_000,
      endedAt: now - 23_500,
    },
    "vrun-stale-02": {
      id: "vrun-stale-02",
      projectId: DEFAULT_FIXTURE.projectId,
      repoId: DEFAULT_FIXTURE.repoId,
      threadId: DEFAULT_FIXTURE.seedStaleThreadId,
      turnId: null,
      checkpointRef: "refs/anyprojects/checkpoints/thread-verify-stale/end-1",
      baseRef: "refs/heads/main",
      baseTarget: "local",
      baseSha: "a1b2c3d4e5f67890",
      headTreeHash: "head-stale-01",
      mergedTreeHash: "merged-stale-01",
      verifiedCommitSha: "verified-stale-01",
      specHash: defaultSpecHash,
      requestedScope: "full_adoptable",
      adoptable: true,
      executedCommandIds: ["typecheck", "test"],
      status: "passed",
      failureKind: null,
      exitCode: 0,
      failedCommandId: null,
      errorKind: null,
      logBlobSha256: null,
      logDigest: "digest-stale-02",
      testDelta: EMPTY_TEST_DELTA_SUMMARY,
      conflictingFiles: [],
      sandboxMode: "os_sandbox",
      envFingerprint: "darwin-arm64",
      startedAt: now - 23_000,
      endedAt: now - 22_500,
    },
  };

  const reviewVerdicts = {
    "verdict-worker-01": {
      id: "verdict-worker-01",
      projectId: DEFAULT_FIXTURE.projectId,
      repoId: DEFAULT_FIXTURE.repoId,
      reviewerThreadId: DEFAULT_FIXTURE.coordinatorThreadId,
      targetThreadId: DEFAULT_FIXTURE.workerThreadId,
      targetTreeHash: "merged-worker-01-11223344",
      verdict: "approve",
      independence: "independent",
      reviewerFamily: "anthropic",
      summary: "Token validation logic and unit tests look solid.",
      findings: [
        {
          severity: "info",
          file: "src/auth.ts",
          line: 2,
          message: "Document whitespace handling.",
          suggestion: "Add an example.",
        },
      ],
      createdAt: now - 22_000,
    },
  };

  reviewVerdicts["verdict-worker-00"] = {
    ...reviewVerdicts["verdict-worker-01"],
    id: "verdict-worker-00",
    targetTreeHash: "abcde1234567",
    verdict: "request_changes",
    findings: [],
    summary: "Cover empty tokens.",
    createdAt: now - 32_000,
  };

  const decisions = {
    [DEFAULT_FIXTURE.seedDecisionQuestionId]: {
      id: DEFAULT_FIXTURE.seedDecisionQuestionId,
      projectId: DEFAULT_FIXTURE.projectId,
      threadId: DEFAULT_FIXTURE.workerThreadId,
      kind: "question",
      status: "pending",
      trustLevel: "trusted",
      sourceRefId: DEFAULT_FIXTURE.workerThreadId,
      riskLevel: "low",
      question: "Retry verification once on transient loopback socket reset?",
      options: [
        {
          id: "opt-no",
          label: "Keep strict single attempt",
          consequenceSummary: "Fails fast without retrying.",
          riskLevel: "low",
        },
        {
          id: "opt-yes",
          label: "Allow 1 retry on ECONNRESET",
          consequenceSummary: "Retries transient local socket reset once.",
          riskLevel: "medium",
        },
      ],
      recommendedOptionId: "opt-no",
      evidence: null,
      blockingScope: {
        blockedThreadIds: [DEFAULT_FIXTURE.workerThreadId],
        blockedNodeIds: [],
        continuingCount: 1,
        impactSummary: "Blocks 1 worker; 1 other thread continues.",
      },
      defaultOnIdle: "hold_blocked_continue_others",
      chosenOptionId: null,
      responseNote: null,
      createdAt: now - 21_000,
      resolvedAt: null,
    },
    [DEFAULT_FIXTURE.seedDecisionAdoptPartialId]: {
      id: DEFAULT_FIXTURE.seedDecisionAdoptPartialId,
      projectId: DEFAULT_FIXTURE.projectId,
      threadId: DEFAULT_FIXTURE.seedPartialThreadId,
      kind: "adopt",
      status: "pending",
      trustLevel: "trusted",
      sourceRefId: "vrun-partial-01",
      riskLevel: "medium",
      question: "Contract verification passed; full verification required before PR.",
      options: [
        {
          id: "create_pr",
          label: "Create PR",
          consequenceSummary: "Requires full adoptable verification.",
          riskLevel: "low",
          action: "create_pr",
        },
        {
          id: "discard",
          label: "Discard",
          consequenceSummary: "Discard contract partial branch.",
          riskLevel: "medium",
          action: "discard",
        },
      ],
      recommendedOptionId: null,
      evidence: {
        verificationRunId: "vrun-partial-01",
        baseSha: "a1b2c3d4e5f67890",
        mergedTreeHash: "merged-partial-01",
      },
      blockingScope: {
        blockedThreadIds: [DEFAULT_FIXTURE.seedPartialThreadId],
        blockedNodeIds: [],
        continuingCount: 2,
        impactSummary: "Blocks 1 worker; 2 other threads continue.",
      },
      defaultOnIdle: "hold_blocked_continue_others",
      chosenOptionId: null,
      responseNote: null,
      createdAt: now - 20_500,
      resolvedAt: null,
    },
    "decision:elicit:elicit-seed-01": {
      id: "decision:elicit:elicit-seed-01",
      projectId: DEFAULT_FIXTURE.projectId,
      threadId: DEFAULT_FIXTURE.coordinatorThreadId,
      kind: "question",
      reason: "elicitation",
      status: "pending",
      trustLevel: "trusted",
      sourceRefId: "elicit-seed-01",
      riskLevel: "low",
      question: "Choose target verification profile",
      options: [
        {
          id: "decline",
          label: "Skip question",
          consequenceSummary: "Decline form input and continue turn.",
          riskLevel: "low",
        },
      ],
      recommendedOptionId: null,
      evidence: null,
      blockingScope: {
        blockedThreadIds: [],
        blockedNodeIds: [],
        continuingCount: 1,
        impactSummary: "Non-blocking question waiting in Coordinator thread.",
      },
      defaultOnIdle: "hold_blocked_continue_others",
      chosenOptionId: null,
      responseNote: null,
      createdAt: now - 20_000,
      resolvedAt: null,
    },
  };

  return {
    group: {
      id: "studio",
      name: "Studio",
      version: 1,
      maxConcurrentWorkers: 4,
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
      routingPreset: "balanced",
      worktreeSetupScript: null,
      coordinatorThreadId: "studio-root",
      createdAt: now,
      updatedAt: now,
    },
    dispatchReceipts: new Map(),
    intakes: {
      ...Object.fromEntries(
        ["waiting_on_user", "failed", "interrupted", "completed", "cancelled"].map((status, i) => [
          `card${i}`,
          {
            id: `card${i}`,
            projectId: second.id,
            coordinatorThreadId: secondCoordinator.id,
            createdAt: now + i,
            dispatchId: `dispatch${i}`,
            ...(i === 1 ? { releaseGate: "work_completed", settledOutcome: "failed" } : {}),
            ...(i === 3 ? { releaseGate: "landed", settledOutcome: "blocked_untrusted" } : {}),
            originMessageId: i === 1 ? "studio-user" : `earlier-${i}`,
            ...(status === "waiting_on_user"
              ? {}
              : {
                  terminalAt: now + (i === 3 ? 10 : i),
                  result: {
                    projectName: i === 3 ? second.name : null,
                    mergedPrNumbers: i === 3 ? [42] : [],
                    landedShas: i === 3 ? ["a".repeat(40)] : [],
                  },
                }),
            deliveredTurnId: `turn${i}`,
            status,
            excerpt: "Studio reply",
            excerptTurnId: `turn${i}`,
          },
        ]),
      ),
      // 元発話が表示範囲外の予約。5 は成功済みでも保留、6 は先行カードが非公開。
      card5: {
        id: "card5",
        projectId: second.id,
        coordinatorThreadId: secondCoordinator.id,
        createdAt: now - 5,
        dispatchId: "dispatch5",
        originMessageId: "earlier-5",
        holdStatus: "ready",
        settledOutcome: "succeeded",
        status: "completed",
        deliveredTurnId: "turn5",
      },
      ...Object.fromEntries(
        [1, 3, 5, 6].map((i) => [
          `hold${i}`,
          {
            id: `hold${i}`,
            projectId: project.id,
            coordinatorThreadId: coordThread.id,
            createdAt: i > 3 ? now - i : now + i,
            dispatchId: `dispatch${i}`,
            originMessageId: i === 1 ? "studio-user" : `earlier-${i}`,
            holdStatus: "held",
            afterIntakeIds: [`card${i}`],
            status: "pending",
            deliveredTurnId: null,
          },
        ]),
      ),
    },
    epoch: DEFAULT_FIXTURE.epoch,
    seq: 1,
    activeProjectId: DEFAULT_FIXTURE.projectId,
    subscriptions,
    workRequests: { [request.id]: request, [completed.id]: completed },
    pairedDevices: { [seedDevice.id]: seedDevice },
    deviceTokens: { [DEFAULT_FIXTURE.seedSupervisorToken]: seedDevice.id },
    pushSubscriptions: {},
    tailscaleStatus,
    companionConfig: companionStatus,
    companionStatus: toPublicCompanionStatus(companionStatus),
    daemonStatus,
    projects: { [project.id]: project, [second.id]: second },
    repositories: { [repository.id]: repository, [studio.id]: studio, [secondRepo.id]: secondRepo },
    threads: {
      [coordThread.id]: coordThread,
      [workerThread.id]: workerThread,
      [arenaClaudeThread.id]: arenaClaudeThread,
      [arenaCodexThread.id]: arenaCodexThread,
      [remindedWorkerThread.id]: remindedWorkerThread,
      [partialThread.id]: partialThread,
      [failedThread.id]: failedThread,
      [unmergeableThread.id]: unmergeableThread,
      [staleThread.id]: staleThread,
      [nonGitThread.id]: nonGitThread,
      [secondCoordinator.id]: secondCoordinator,
    },
    turns: Object.fromEntries(
      [seedTurn, completedArenaTurn(arenaClaudeThread), completedArenaTurn(arenaCodexThread)].map(
        (turn) => [turn.id, turn],
      ),
    ),
    permissions: {
      [seedPermission.id]: seedPermission,
      [seedUntrustedPermission.id]: seedUntrustedPermission,
    },
    elicitations: {
      [seedElicitation.id]: seedElicitation,
    },
    timeline: {
      [coordThread.id]: [originMessage.id, welcomeMessage.id, seedToolCall.id],
      [workerThread.id]: [],
      [arenaClaudeThread.id]: [],
      [arenaCodexThread.id]: [],
      [remindedWorkerThread.id]: [],
      [partialThread.id]: [],
      [failedThread.id]: [],
      [unmergeableThread.id]: [],
      [staleThread.id]: [],
      [nonGitThread.id]: [],
      [secondCoordinator.id]: [],
    },
    items: {
      [originMessage.id]: originMessage,
      [welcomeMessage.id]: welcomeMessage,
      [seedToolCall.id]: seedToolCall,
    },
    worktrees: {
      [DEFAULT_FIXTURE.workerThreadId]: workerWorktree,
      [partialThread.id]: {
        threadId: partialThread.id,
        repoId: DEFAULT_FIXTURE.repoId,
        worktreePath: `${DEFAULT_FIXTURE.repoPath}/.worktrees/verify-partial`,
        branchName: "ap/verify-partial",
        baseBranch: "main",
        baseCommit: "a1b2c3d4e5f67890",
      },
      [failedThread.id]: {
        threadId: failedThread.id,
        repoId: DEFAULT_FIXTURE.repoId,
        worktreePath: `${DEFAULT_FIXTURE.repoPath}/.worktrees/verify-failed`,
        branchName: "ap/verify-failed",
        baseBranch: "main",
        baseCommit: "a1b2c3d4e5f67890",
      },
      [unmergeableThread.id]: {
        threadId: unmergeableThread.id,
        repoId: DEFAULT_FIXTURE.repoId,
        worktreePath: `${DEFAULT_FIXTURE.repoPath}/.worktrees/verify-unmergeable`,
        branchName: "ap/verify-unmergeable",
        baseBranch: "main",
        baseCommit: "a1b2c3d4e5f67890",
      },
      [staleThread.id]: {
        threadId: staleThread.id,
        repoId: DEFAULT_FIXTURE.repoId,
        worktreePath: `${DEFAULT_FIXTURE.repoPath}/.worktrees/verify-stale`,
        branchName: "ap/verify-stale",
        baseBranch: "main",
        baseCommit: "a1b2c3d4e5f67890",
      },
      [DEFAULT_FIXTURE.seedArenaClaudeId]: {
        threadId: DEFAULT_FIXTURE.seedArenaClaudeId,
        repoId: DEFAULT_FIXTURE.repoId,
        worktreePath: `${DEFAULT_FIXTURE.repoPath}/.worktrees/arena-claude`,
        branchName: "ap/arena-claude-01",
        baseBranch: "main",
        baseCommit: "a1b2c3d4e5f67890",
      },
      [DEFAULT_FIXTURE.seedArenaCodexId]: {
        threadId: DEFAULT_FIXTURE.seedArenaCodexId,
        repoId: DEFAULT_FIXTURE.repoId,
        worktreePath: `${DEFAULT_FIXTURE.repoPath}/.worktrees/arena-codex`,
        branchName: "ap/arena-codex-01",
        baseBranch: "main",
        baseCommit: "a1b2c3d4e5f67890",
      },
    },
    conflicts: {
      [DEFAULT_FIXTURE.workerThreadId]: [workerConflict],
    },
    prs: {
      [workerThread.id]: [
        {
          threadId: workerThread.id,
          repoId: workerThread.repoId,
          prUrl: `${origin}/example/anyprojects/pull/42`,
          title: "Validate streaming offsets",
          branchName: workerWorktree.branchName,
          createdAt: now,
        },
      ],
    },
    tasks: {
      [seedTaskPrimary.id]: seedTaskPrimary,
      [seedTaskSecondary.id]: seedTaskSecondary,
    },
    sharedContextByProject: new Map([
      [DEFAULT_FIXTURE.projectId, sharedContext],
      [second.id, { docs: {}, entries: [], proposals: [], overallVersion: 0 }],
    ]),
    arenas: {
      [seedArena.id]: seedArena,
    },
    engineCircuits,
    engineUsage: {
      binaries: Object.fromEntries(
        [
          ["claude", "2.1.358", "managed"],
          ["codex", "0.180.0", "bundled"],
          ["antigravity", "1.6.7", "local_cli"],
          ["grok", "2.0.21", "local_cli"],
        ].map(([id, version, source]) => [
          id,
          {
            version,
            source,
            selfUpdateSupported: true,
            selfUpdateBlockedReason: null,
            updating: false,
            pendingIdle: false,
            lastCheckedAt: Date.now() - 3600000,
            lastUpdatedAt: source === "managed" ? Date.now() - 86400000 : null,
            updateError: null,
          },
        ]),
      ),
      accounts: Object.fromEntries(
        Object.keys(ENGINE_LOGIN).map((engine) => [
          engine,
          {
            supportsMultiple: engine !== "antigravity",
            activeAccountId: "default",
            accounts: [
              {
                id: "default",
                label: "Default",
                isDefault: true,
                profilePath:
                  engine === "antigravity" ? "~/.gemini/antigravity-cli" : `~/.${engine}`,
                authState: engine === "codex" ? "reauth_required" : "login_required",
              },
            ],
          },
        ]),
      ),
      authActions: {
        login: Object.keys(ENGINE_LOGIN),
        logout: ["claude", "codex", "antigravity", "grok"],
      },
      auth: Object.fromEntries(
        ["claude", "codex", "antigravity", "grok"].map((engine) => [
          engine,
          {
            state: engine === "codex" ? "reauth_required" : "login_required",
            reason: engine === "antigravity" ? "rpc_auth_required" : "status_logged_out",
            nextAction: "login",
            checking: false,
            profilePath: engine === "antigravity" ? "~/.gemini/antigravity-cli" : `~/.${engine}`,
            importsOtherClients: false,
            retention: "persist_profile_and_credential_store",
          },
        ]),
      ),
      updatedAt: now,
      refreshingEngines: [],
      engines: {
        claude: {
          engine: "claude",
          quotaSource: "acp_quota",
          planLabel: null,
          pools: [
            {
              poolId: "plan",
              label: "Plan usage",
              description: null,
              state: "available",
              modelHint: null,
              meters: [
                {
                  meterId: "five_hour",
                  label: "5-hour limit",
                  usedPercent: 18,
                  used: null,
                  limit: null,
                  remaining: null,
                  unit: null,
                  window: "PT5H",
                  resetsAt: now + 3 * 60 * 60 * 1_000,
                  status: "ok",
                },
                {
                  meterId: "seven_day",
                  label: "Weekly limit",
                  usedPercent: 39,
                  used: null,
                  limit: null,
                  remaining: null,
                  unit: null,
                  window: "P7D",
                  resetsAt: now + 3 * 24 * 60 * 60 * 1_000,
                  status: "ok",
                },
              ],
            },
            {
              poolId: "seven_day_fable",
              label: "Fable weekly",
              description: null,
              state: "available",
              modelHint: "fable",
              meters: [
                {
                  meterId: "seven_day",
                  label: "Weekly limit",
                  usedPercent: 8,
                  used: null,
                  limit: null,
                  remaining: null,
                  unit: null,
                  window: "P7D",
                  resetsAt: now + 3 * 24 * 60 * 60 * 1_000,
                  status: "ok",
                },
              ],
            },
          ],
          quotaFetchedAt: now,
          quotaError: null,
          consumption: {
            turnsLast5h: 4,
            turnsLast24h: 12,
            turnsLast7d: 28,
            totalTokensLast24h: 84_000,
            totalTokensLast7d: 210_000,
            byModel: [
              {
                model: "claude-opus-5",
                turnsLast5h: 4,
                turnsLast24h: 12,
                turnsLast7d: 28,
                totalTokensLast24h: 84_000,
                totalTokensLast7d: 210_000,
              },
            ],
          },
        },
        codex: {
          engine: "codex",
          quotaSource: "acp_quota",
          planLabel: null,
          pools: [
            {
              poolId: "codex",
              label: null,
              description: null,
              state: "available",
              modelHint: null,
              meters: [
                {
                  meterId: "primary",
                  label: null,
                  usedPercent: 61,
                  used: null,
                  limit: null,
                  remaining: null,
                  unit: null,
                  window: "P7D",
                  resetsAt: now + 4 * 24 * 60 * 60 * 1_000,
                  status: "ok",
                },
              ],
            },
          ],
          quotaFetchedAt: now,
          quotaError: null,
          consumption: {
            turnsLast5h: 2,
            turnsLast24h: 6,
            turnsLast7d: 14,
            totalTokensLast24h: null,
            totalTokensLast7d: null,
            byModel: [],
          },
        },
        antigravity: {
          engine: "antigravity",
          quotaSource: "tier_only",
          planLabel: "Google AI Ultra",
          pools: [],
          quotaFetchedAt: now,
          quotaError: null,
          consumption: {
            turnsLast5h: 1,
            turnsLast24h: 5,
            turnsLast7d: 9,
            totalTokensLast24h: null,
            totalTokensLast7d: null,
            byModel: [],
          },
        },
        grok: {
          engine: "grok",
          quotaSource: "cli_usage",
          planLabel: "Ultra",
          pools: [
            {
              poolId: "plan",
              label: "Ultra plan",
              description: null,
              state: "available",
              modelHint: null,
              meters: [
                {
                  meterId: "monthly",
                  label: "Monthly limit",
                  usedPercent: 1,
                  used: null,
                  limit: null,
                  remaining: null,
                  unit: null,
                  window: "P1M",
                  resetsAt: now + 15 * 24 * 60 * 60 * 1_000,
                  status: "ok",
                },
              ],
            },
          ],
          quotaFetchedAt: now,
          quotaError: null,
          consumption: {
            turnsLast5h: 0,
            turnsLast24h: 2,
            turnsLast7d: 5,
            totalTokensLast24h: null,
            totalTokensLast7d: null,
            byModel: [],
          },
        },
      },
    },
    failoverSuggestions: {
      [seedFailover.id]: seedFailover,
    },
    inboxPendingCount: 1,
    autonomousPaused: false,
    autonomousTurnsSinceUser: 1,
    safeMode: { active: false },
    verificationSpecs,
    verificationRuns,
    reviewVerdicts,
    decisions,
    executionPlans: {
      [DEFAULT_FIXTURE.seedExecutionPlanId]: {
        id: DEFAULT_FIXTURE.seedExecutionPlanId,
        projectId: DEFAULT_FIXTURE.projectId,
        coordinatorThreadId: DEFAULT_FIXTURE.coordinatorThreadId,
        title: "Token Verification & Audit",
        goal: "Verify token validator and audit security",
        template: "contract_separated",
        status: "running",
        planVersion: 2,
        permissionEnvelope: {
          allowedRepoIds: [DEFAULT_FIXTURE.repoId],
          allowWorktreeMutations: true,
          allowedVerificationSpecHashes: { [DEFAULT_FIXTURE.repoId]: defaultSpecHash },
          extraAllowedCommands: [],
        },
        revision: 1,
        createdAt: now - 37_000,
        updatedAt: now - 28_000,
      },
    },
    executionPlanNodes: {
      [DEFAULT_FIXTURE.seedExecutionPlanId]: [
        {
          planId: DEFAULT_FIXTURE.seedExecutionPlanId,
          nodeId: "node-contract",
          stage: "contract",
          title: "Contract tests",
          prompt: "Define token validator contract tests",
          repoId: DEFAULT_FIXTURE.repoId,
          dependsOn: [],
          scopeHints: ["src/auth.test.ts"],
          lockUpstreamTests: false,
          lockedTestPaths: ["src/auth.test.ts"],
          requestedSlot: "implement",
          assignedThreadId: DEFAULT_FIXTURE.seedPartialThreadId,
          status: "verified",
          verifiedRunId: "vrun-partial-01",
        },
        {
          planId: DEFAULT_FIXTURE.seedExecutionPlanId,
          nodeId: "node-implement",
          stage: "implement",
          title: "Implement token validator",
          prompt: "Implement token validator against contract tests",
          repoId: DEFAULT_FIXTURE.repoId,
          dependsOn: ["node-contract"],
          scopeHints: ["src/auth.ts"],
          lockUpstreamTests: true,
          lockedTestPaths: ["src/auth.test.ts"],
          requestedSlot: "implement",
          assignedThreadId: DEFAULT_FIXTURE.workerThreadId,
          status: "running",
          verifiedRunId: null,
        },
        {
          planId: DEFAULT_FIXTURE.seedExecutionPlanId,
          nodeId: "node-audit",
          synthesizedForNodeId: "node-implement",
          maxReviewRounds: 2,
          reviewRepairRemaining: 1,
          stage: "audit",
          title: "Audit security & diff",
          prompt: "Audit token validator merged tree",
          repoId: DEFAULT_FIXTURE.repoId,
          dependsOn: ["node-implement"],
          scopeHints: [],
          lockUpstreamTests: false,
          lockedTestPaths: [],
          requestedSlot: "review",
          assignedThreadId: null,
          status: "pending",
          verifiedRunId: null,
        },
      ],
    },
    integrationTrains: {},
    workspaceVerificationRuns: {
      [DEFAULT_FIXTURE.seedWorkspaceRunId]: {
        id: DEFAULT_FIXTURE.seedWorkspaceRunId,
        projectId: DEFAULT_FIXTURE.projectId,
        threadId: DEFAULT_FIXTURE.seedNonGitThreadId,
        turnId: null,
        manifestSha256: computeWorkspaceManifestHash([
          {
            path: "notes/plan.md",
            sha256: "a".repeat(64),
            size: 256,
            executable: false,
          },
        ]),
        fileCount: 1,
        totalBytes: 256,
        commands: [
          {
            id: "notes-lint",
            label: "Check notes manifest",
            executable: "echo",
            args: ["ok"],
            stages: ["implement"],
            networkMode: "none",
            timeoutMs: 30_000,
          },
        ],
        executedCommandIds: ["notes-lint"],
        status: "passed",
        exitCode: 0,
        failedCommandId: null,
        logBlobSha256: null,
        logDigest: "digest-ws-nongit-01",
        sandboxMode: "os_sandbox",
        startedAt: now - 24_000,
        endedAt: now - 23_500,
      },
    },
    mediaArtifacts: {
      [DEFAULT_FIXTURE.seedTrustedMediaArtifactId]: {
        id: DEFAULT_FIXTURE.seedTrustedMediaArtifactId,
        projectId: DEFAULT_FIXTURE.projectId,
        repoId: DEFAULT_FIXTURE.repoId,
        threadId: DEFAULT_FIXTURE.workerThreadId,
        source: { kind: "repository_verification", runId: "vrun-worker-01" },
        commandId: "test",
        kind: "image",
        relativePath: "test-results/token-validator-pass.png",
        label: "Token validator snapshot",
        mimeType: "image/png",
        byteLength: TINY_PNG_BYTES.length,
        sha256: TINY_PNG_SHA256,
        width: 1,
        height: 1,
        durationMs: null,
        trustLevel: "trusted",
        availability: "available",
        createdAt: now - 28_000,
      },
      [DEFAULT_FIXTURE.seedUntrustedMediaArtifactId]: {
        id: DEFAULT_FIXTURE.seedUntrustedMediaArtifactId,
        projectId: DEFAULT_FIXTURE.projectId,
        repoId: DEFAULT_FIXTURE.repoId,
        threadId: DEFAULT_FIXTURE.coordinatorThreadId,
        source: { kind: "turn", turnId: seedTurn.id },
        commandId: null,
        kind: "image",
        relativePath: "artifacts/untrusted-preview.png",
        label: "Untrusted turn preview",
        mimeType: "image/png",
        byteLength: TINY_PNG_BYTES.length,
        sha256: TINY_PNG_SHA256,
        width: 1,
        height: 1,
        durationMs: null,
        trustLevel: "untrusted",
        availability: "available",
        createdAt: now - 40_500,
      },
    },
  };
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
    "content-type": "application/json; charset=utf-8",
  });
  res.end(body);
}

function resolveSafeFilePath(distRoot, pathname) {
  const relativePath = pathname.replace(/^\/+/, "");
  const resolved = path.resolve(distRoot, relativePath);
  const rootWithSep = distRoot.endsWith(path.sep) ? distRoot : `${distRoot}${path.sep}`;
  if (resolved !== distRoot && !resolved.startsWith(rootWithSep)) {
    return null;
  }
  return resolved;
}

function serveStaticFile(res, method, filePath, injectedLocalWsToken = null) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
  let content = fs.readFileSync(filePath);
  if (ext === ".html") {
    const html = content.toString("utf8");
    const tokenScript = injectedLocalWsToken
      ? `window.__ANYPROJECTS_DEV_LOCAL_TOKEN__=${JSON.stringify(injectedLocalWsToken)};`
      : "";
    const scriptTag = `<script>const lang = new URLSearchParams(location.search).get("lang");
      if (lang === "en" || lang === "ja") localStorage.setItem("anyprojects.ui.locale", lang);
      ${tokenScript}</script>`;
    const injected = html.includes("</head>")
      ? html.replace("</head>", `${scriptTag}</head>`)
      : `${scriptTag}${html}`;
    content = Buffer.from(injected, "utf8");
  }
  res.writeHead(200, {
    "cache-control": ext === ".html" ? "no-store" : "public, max-age=300",
    "content-length": content.length,
    "content-type": contentType,
  });
  if (method === "HEAD") {
    res.end();
    return;
  }
  res.end(content);
}

function splitIntoChunks(text, chunkSize) {
  const chunks = [];
  for (let offset = 0; offset < text.length; offset += chunkSize) {
    chunks.push({
      off: offset,
      text: text.slice(offset, offset + chunkSize),
    });
  }
  return chunks;
}

export async function startHarnessServer(options = {}) {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  let distDir = path.resolve(options.distDir ?? path.join(process.cwd(), "apps/web/dist"));

  const counters = {
    http_requests: 0,
    http_assets_served: 0,
    http_spa_fallbacks: 0,
    http_404s: 0,
    http_errors: 0,
    ws_connections: 0,
    ws_subscribes: 0,
    reservations_released: 0,
    reservations_cancelled: 0,
    supervisor_group_requests: 0,
    ws_body_requests: 0,
    ws_diff_requests: 0,
    review_guide_reads: 0,
    review_guide_generations: 0,
    review_guide_patches: 0,
    ws_errors: 0,
    projects_created: 0,
    threads_created: 0,
    prompts_sent: 0,
    stream_chunks_sent: 0,
    chats_started: 0,
    chats_moved: 0,
    permissions_requested: 2,
    permissions_resolved: 0,
    turns_completed: 0,
    turns_cancelled: 0,
    engine_switches: 0,
    prs_created: 0,
    goal_updates: 0,
    context_entries_appended: 0,
    context_sections_replaced: 0,
    context_proposals_reviewed: 0,
    task_status_updates: 0,
    autonomous_resumes: 0,
    btw_spawned: 0,
    threads_forked: 0,
    arenas_started: 0,
    arenas_adopted: 0,
    arenas_discarded: 0,
    reminders_scheduled: 0,
    reminders_cancelled: 0,
    failovers_accepted: 0,
    failovers_dismissed: 0,
    project_settings_updated: 0,
    subscriptions_created: 0,
    subscriptions_updated: 0,
    subscriptions_deleted: 0,
    subscription_polls: 0,
    permissions_batch_resolved: 0,
    device_tokens_issued: 0,
    device_tokens_revoked: 0,
    tailscale_serve_toggles: 0,
    mobile_pairing_tickets_issued: 0,
    companion_transports_configured: 0,
    push_subscriptions_registered: 0,
    push_subscriptions_unregistered: 0,
    drains_begun: 0,
    drains_cancelled: 0,
    drains_forced: 0,
    remote_auth_rejections: 0,
    remote_scope_rejections: 0,
    verification_specs_updated: 0,
    verifications_run: 0,
    workspace_verifications_run: 0,
    decisions_resolved: 0,
    media_tickets_issued: 0,
    media_http_served: 0,
    media_http_rejected: 0,
  };

  const localWsToken =
    typeof options.localWsToken === "string" &&
    options.localWsToken.startsWith(LOCAL_WS_TOKEN_PREFIX)
      ? options.localWsToken
      : `${LOCAL_WS_TOKEN_PREFIX}${crypto.randomBytes(24).toString("base64url")}`;
  const mediaTicketSecret = crypto.randomBytes(32);

  function signMediaTicket(payload) {
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = crypto.createHmac("sha256", mediaTicketSecret).update(encoded).digest("base64url");
    return `${encoded}.${sig}`;
  }

  function verifyMediaTicket(token) {
    if (typeof token !== "string") return null;
    const dot = token.indexOf(".");
    if (dot <= 0 || dot === token.length - 1) return null;
    const encoded = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expectedSig = crypto
      .createHmac("sha256", mediaTicketSecret)
      .update(encoded)
      .digest("base64url");
    if (!timingSafeStringMatch(sig, expectedSig)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  let idCounter = 100;
  function nextId(prefix) {
    const suffix = String(idCounter).padStart(6, "0");
    idCounter += 1;
    return `${prefix}-${suffix}`;
  }

  let origin = `http://${host}:${port}`;
  let baseWsUrl = `ws://${host}:${port}/ws`;
  let wsUrl = `${baseWsUrl}?${LOCAL_WS_TOKEN_QUERY_PARAM}=${encodeURIComponent(localWsToken)}`;
  let state = createInitialState(origin);
  // スタブの人間による単独配送も、再接続時は元の宛先・本文ハッシュで照合する。
  function rememberDispatch({ dispatchId, projectId, coordinatorThreadId, id }, route, text) {
    const hash = crypto.hash("sha256", text);
    state.dispatchReceipts.set(dispatchId, {
      request: {
        dispatchId,
        repoGroupId: state.group.id,
        originKind: "human_direct",
        originMessageId: null,
        route,
        targets: route === "existing" ? [{ projectId, wireBodySha256: hash }] : [],
        createBodySha256: route === "create" ? hash : null,
      },
      deliveries: [{ projectId, coordinatorThreadId, intakeId: id }],
    });
  }
  const terminalSeqs = new Map(Object.keys(state.turns).map((id) => [id, state.seq]));
  const guides = new Map();
  const guideRevision = {
    headSha: "a7e9".repeat(10),
    baseSha: "be52".repeat(10),
    mergeBaseSha: "c6f8".repeat(10),
    baseRefName: "main",
  };
  const guidePath = "src/stream.ts";
  const guidePatch = [
    "@@ -1,243 +1,243 @@",
    ...Array.from({ length: 180 }, (_, i) => ` // offset ${i}`),
    "-if (offset > length) return;",
    "+if (offset !== length) return;",
    ...Array.from({ length: 62 }, (_, i) => ` // next ${i}`),
  ].join("\n");
  function guideKey({ repoId, prUrl }) {
    return JSON.stringify([repoId, prUrl]);
  }
  function registeredPr(projectId, { repoId, prUrl, threadId }) {
    return Object.values(state.prs).some((prs) =>
      prs.some(
        (pr) =>
          pr.repoId === repoId &&
          pr.prUrl === prUrl &&
          (!threadId || pr.threadId === threadId) &&
          state.threads[pr.threadId]?.projectId === projectId,
      ),
    );
  }

  const subscribedClients = new Set();
  const subscriptionsBySocket = new WeakMap();
  const clientAuthContexts = new WeakMap();
  // 各ブラウザは Studio の実行中の会話を開き、停止後の状態まで確認する。
  const groupConversations = new WeakMap();
  function sendGroupConversation(ws, view) {
    if (!view.requestId) return;
    safeSend(ws, {
      t: "groupDetails",
      requestId: view.requestId,
      details: {
        coordinator: {
          activeTurnId: view.activeTurnId,
          latestTurn: view.latestTurn,
          busy: view.activeTurnId !== null,
          messages: view.messages.slice(-40),
        },
      },
    });
  }
  const activeTimers = new Set();
  const activeTurns = new Map();

  function addProject(project) {
    state.projects[project.id] = project;
    state.sharedContextByProject.set(project.id, {
      docs: {},
      entries: [],
      proposals: [],
      overallVersion: 0,
    });
  }

  function hasActiveTurn(threadId) {
    return [...activeTurns.values()].some((turn) => turn.threadId === threadId);
  }

  function statusAfterTurn(thread) {
    if (hasActiveTurn(thread.id)) return "running";
    if (
      Object.values(state.permissions).some(
        (p) => p.threadId === thread.id && p.status === "pending",
      )
    )
      return "awaiting_permission";
    return thread.role !== "coordinator" &&
      thread.remindAt !== null &&
      thread.remindAt !== undefined
      ? "reminded"
      : "idle";
  }

  function isBusy(thread) {
    return (
      ["running", "queued", "awaiting_permission"].includes(thread.status) ||
      hasActiveTurn(thread.id)
    );
  }

  function trackTimer(fn, delayMs) {
    const handle = setTimeout(() => {
      activeTimers.delete(handle);
      try {
        fn();
      } catch (err) {
        counters.ws_errors += 1;
        console.error("[harness-server] stream timer error:", err);
      }
    }, delayMs);
    handle.unref();
    activeTimers.add(handle);
    return handle;
  }

  function nextTurnOrdinal(threadId) {
    let maxOrdinal = 0;
    for (const turn of Object.values(state.turns)) {
      if (
        turn.threadId === threadId &&
        typeof turn.ordinal === "number" &&
        turn.ordinal > maxOrdinal
      ) {
        maxOrdinal = turn.ordinal;
      }
    }
    return maxOrdinal + 1;
  }

  function clearTurnTimers(turnId) {
    const entry = activeTurns.get(turnId);
    if (!entry) {
      return null;
    }
    for (const handle of entry.timers) {
      clearTimeout(handle);
      activeTimers.delete(handle);
    }
    entry.cancelled = true;
    activeTurns.delete(turnId);
    return entry;
  }

  function cancelActiveTurnsForThread(threadId, ops, now) {
    for (const [turnId, entry] of [...activeTurns.entries()]) {
      if (entry.threadId !== threadId) {
        continue;
      }
      const control = clearTurnTimers(turnId);
      if (control) {
        const msg = state.items[control.assistantMessageId];
        if (msg && msg.kind === "message" && msg.status === "streaming") {
          const interrupted = { ...msg, status: "interrupted" };
          state.items[msg.id] = interrupted;
          ops.push({
            op: "message.interrupted",
            id: interrupted.id,
            text: interrupted.text,
          });
        }
      }
      const existingTurn = state.turns[turnId];
      if (existingTurn && existingTurn.status !== "completed" && existingTurn.status !== "failed") {
        const interruptedTurn = {
          ...existingTurn,
          status: "interrupted",
          errorDetail: "archived",
          endedAt: now,
        };
        state.turns[turnId] = interruptedTurn;
        ops.push({ op: "turn.upserted", turn: interruptedTurn });
      }
    }
    for (const perm of Object.values(state.permissions)) {
      if (perm.threadId === threadId && perm.status === "pending") {
        const cancelledPerm = {
          ...perm,
          status: "cancelled",
          resolvedAt: now,
        };
        state.permissions[perm.id] = cancelledPerm;
        ops.push({ op: "permission.upserted", permission: cancelledPerm });
      }
    }
  }

  function safeSend(ws, frame) {
    if (ws.readyState !== 1) {
      return;
    }
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      counters.ws_errors += 1;
    }
  }

  function syncDaemonStatusSnapshot() {
    let activeWorkerCount = 0;
    for (const thread of Object.values(state.threads)) {
      if (thread.role === "worker" && thread.status !== "archived") {
        activeWorkerCount += 1;
      }
    }
    state.daemonStatus = {
      ...state.daemonStatus,
      activeTurnCount: activeTurns.size,
      pendingPermissionCount: countPendingPermissions(),
      pendingElicitationCount: Object.values(state.elicitations ?? {}).filter(
        (e) => e.status === "pending",
      ).length,
      activeWorkerCount,
    };
    return state.daemonStatus;
  }

  function broadcastSystemEvent(event) {
    const frame = { t: "system", event };
    for (const client of subscribedClients) {
      safeSend(client, frame);
    }
  }

  // 実行系を持たない UI 試験用。タイマーにも入力フレームを渡さない。
  let issued = 0;
  function seedPrivileged() {
    const now = Date.now();
    return {
      operationId: `fixture-privileged-${++issued}`,
      hostId: "fixture-daemon",
      threadId: DEFAULT_FIXTURE.workerThreadId,
      projectId: DEFAULT_FIXTURE.projectId,
      argv: ["/usr/bin/stat", "/private/var/log/system.log"],
      cwd: DEFAULT_FIXTURE.repoPath,
      reason: "Inspect file metadata",
      mutableInputs: [{ path: "/private/var/log/system.log", unavailable: "EACCES" }],
      status: "awaiting_approval",
      requestDigest: "a".repeat(64),
      createdAt: now,
      updatedAt: now,
      approvalExpiresAt: now + 600000,
      outcome: "not_started",
      commandMayHaveRun: false,
    };
  }
  let privileged = seedPrivileged();
  let phase;
  let expiresAt;
  const terminalSessions = new Map();
  function publishPrivileged() {
    broadcastDelta([{ op: "privilegedCommand.upserted", command: privileged }]);
  }
  function sessionView() {
    return { ...privileged, phase, expiresAt };
  }
  function setPhase(next) {
    phase = next;
    expiresAt = phase === "awaiting_secret" ? Date.now() + 90000 : undefined;
    for (const ws of subscribedClients) {
      if (
        clientAuthContexts.get(ws)?.mode === "local" &&
        subscriptionsBySocket.get(ws) === privileged.projectId
      )
        safeSend(ws, { t: "privileged.session", session: sessionView() });
    }
  }
  function finishPrivileged(status) {
    privileged = {
      ...privileged,
      status,
      updatedAt: Date.now(),
      ...(status === "finished" ? { outcome: "completed", exitCode: 0 } : {}),
    };
    phase = undefined;
    expiresAt = undefined;
    terminalSessions.set(privileged.operationId, {
      ...privileged,
      ...(status === "finished" ? { stdoutSummary: "fixture.log: 128 bytes" } : {}),
    });
    publishPrivileged();
    if (issued < 5)
      trackTimer(() => {
        privileged = seedPrivileged();
        publishPrivileged();
      }, 1800);
  }
  function advancePrivileged(kind) {
    if (kind === "deny") return finishPrivileged("denied");
    if (kind === "cancel") {
      setPhase("cancelling");
      trackTimer(() => finishPrivileged("cancelled"), 250);
    } else if (kind === "approve") {
      privileged = { ...privileged, status: "started", updatedAt: Date.now() };
      publishPrivileged();
      setPhase("starting");
      trackTimer(() => {
        if (phase === "starting") setPhase("awaiting_secret");
      }, 500);
    } else if (kind === "submit") {
      setPhase("submitting");
      trackTimer(() => setPhase("running"), 250);
      trackTimer(() => finishPrivileged("finished"), 1800);
    }
  }
  function handlePrivileged(ws, frame) {
    const reply = { t: "privileged.result", requestId: frame.requestId, ok: true };
    const reject = () => safeSend(ws, { ...reply, ok: false, failure: "forbidden" });
    if (
      clientAuthContexts.get(ws)?.mode !== "local" ||
      !isPrivilegedRequestFrame(frame) ||
      frame.action.hostId !== privileged.hostId
    )
      return reject();
    const { kind, operationId } = frame.action;
    if (kind === "resume") {
      const session =
        terminalSessions.get(operationId) ??
        (phase && operationId === privileged.operationId ? sessionView() : undefined);
      return session ? safeSend(ws, { ...reply, session }) : reject();
    }
    if (
      operationId !== privileged.operationId ||
      subscriptionsBySocket.get(ws) !== privileged.projectId
    )
      return reject();
    if (kind === "approve" || kind === "deny") {
      if (
        privileged.status !== "awaiting_approval" ||
        frame.action.requestDigest !== privileged.requestDigest
      )
        return reject();
    } else if (kind === "cancel") {
      if (phase !== "starting" && phase !== "awaiting_secret") return reject();
    } else if (phase !== "awaiting_secret" || frame.action.expiresAt !== expiresAt) return reject();
    advancePrivileged(kind);
    safeSend(ws, reply);
  }
  function threadSummary(thread) {
    const replies = new Set(
      Object.values(state.items)
        .filter(
          (m) =>
            m.threadId === thread.id &&
            m.role === "assistant" &&
            m.status === "complete" &&
            m.text.trim(),
        )
        .map((m) => m.turnId),
    );
    const latest =
      thread.status === "archived" || thread.id.startsWith("triage:")
        ? null
        : Object.values(state.turns)
            .filter(
              (t) =>
                t.threadId === thread.id &&
                replies.has(t.id) &&
                t.status === "completed" &&
                (thread.role === "chat" ||
                  (thread.role === "worker"
                    ? t.triggerKind === "user" &&
                      !thread.readOnly &&
                      thread.origin !== "arena" &&
                      thread.arenaGroupId == null &&
                      (t.ordinal > 1 ||
                        (!(thread.origin === "spawned" && thread.parentThreadId != null) &&
                          thread.scheduledBy !== "coordinator" &&
                          !thread.routing &&
                          !thread.planId))
                    : t.disposition !== "silent")),
            )
            .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))[0];
    const pendingInteractive =
      thread.status === "archived" || isHidden(thread)
        ? []
        : pendingInteractiveSurfaces(
            Object.values(state.items).filter((item) => item.threadId === thread.id),
          );
    return {
      latestReplyAt: latest?.endedAt ?? latest?.startedAt ?? null,
      latestReplyTurnId: latest?.id ?? null,
      library: thread.library,
      repoId: thread.repoId ?? null,
      arenaGroupId: thread.arenaGroupId ?? null,
      additionalWriteRepoIds: thread.additionalWriteRepoIds ?? [],
      reviewOfThreadId: thread.reviewOfThreadId ?? null,
      id: thread.id,
      projectId: thread.projectId,
      role: thread.role,
      origin: thread.origin,
      title: thread.title,
      preferredEngine: thread.preferredEngine,
      status: thread.status,
      remindAt: thread.remindAt,
      updatedAt: thread.updatedAt,
      worktreeBranch: state.worktrees[thread.id]?.branchName ?? null,
      conflictCount: state.conflicts[thread.id]?.length ?? 0,
      pendingPrivilegedCount:
        privileged.threadId === thread.id && privileged.status === "awaiting_approval" ? 1 : 0,
      pendingPermissionCount: Object.values(state.permissions).filter(
        (p) => p.threadId === thread.id && p.status === "pending",
      ).length,
      pendingInteractive,
      pendingInteractiveCount: pendingInteractive.length,
      pendingElicitationCount: Object.values(state.elicitations ?? {}).filter(
        (e) => e.threadId === thread.id && e.status === "pending",
      ).length,
    };
  }

  function buildSnapshot(projectId, authContext = LOCAL_AUTH_CONTEXT) {
    const requested =
      projectId === CHAT_SCOPE || (projectId && state.projects[projectId])
        ? projectId
        : state.activeProjectId;
    const targetProjectId = isHidden(state.projects[requested]) ? CHAT_SCOPE : requested;
    const scoped = (records, accept) =>
      Object.fromEntries(Object.entries(records).filter(([key, val]) => accept(val, key)));
    const inProject = (row) => row.projectId === targetProjectId;
    const threads = scoped(state.threads, (thread) => inProject(thread) && !isHidden(thread));
    const libraryItems = [];
    for (const project of Object.values(state.projects)) {
      if (isHidden(project) && !isTrashExpired(project.library, Date.now())) {
        libraryItems.push({
          target: { kind: "project" },
          projectId: project.id,
          name: project.name,
          library: project.library,
        });
      }
    }
    for (const chat of Object.values(state.threads)) {
      if (
        isHidden(chat) &&
        !isHidden(state.projects[chat.projectId]) &&
        !isTrashExpired(chat.library, Date.now())
      ) {
        libraryItems.push({
          target: { kind: chat.role, threadId: chat.id },
          projectId: chat.projectId,
          name: chat.title,
          library: chat.library,
        });
      }
    }
    for (const arena of Object.values(state.arenas)) {
      if (
        arena.library?.status === "trashed" &&
        !isHidden(state.projects[arena.projectId]) &&
        !isTrashExpired(arena.library, Date.now())
      )
        libraryItems.push({
          target: { kind: "arena", arenaGroupId: arena.id },
          projectId: arena.projectId,
          name: arena.title,
          library: arena.library,
        });
    }
    libraryItems.sort((a, b) => b.library.changedAt - a.library.changedAt);
    const inThread = (row) => !!threads[row.threadId];
    const byThread = (_, id) => !!threads[id];
    const threadSummaries = Object.fromEntries(
      Object.values(state.threads)
        .filter((thread) => !isHidden(thread) && !isHidden(state.projects[thread.projectId]))
        .map((thread) => [thread.id, threadSummary(thread)]),
    );
    const projectSubscriptions = {};
    for (const [id, sub] of Object.entries(state.subscriptions)) {
      if (sub.projectId === targetProjectId) {
        projectSubscriptions[id] = sub;
      }
    }
    const snapshotDaemonStatus = syncDaemonStatusSnapshot();
    return {
      t: "snapshot",
      ...(targetProjectId !== requested ? { redirectedFrom: requested } : {}),
      epoch: state.epoch,
      seq: state.seq,
      state: {
        projectId: targetProjectId,
        ...(authContext.scope === "supervisor"
          ? {
              repoGroups: !isHidden(state.projects["proj-studio"])
                ? { studio: { id: "studio", name: state.group.name } }
                : {},
            }
          : {
              repoGroups: { studio: state.group },
              projectIntakes: scoped(state.intakes, (i) => !isHidden(state.projects[i.projectId])),
              groupClosedCounts: { studio: 1 },
            }),
        projects: scoped(state.projects, (project) => !isHidden(project)),
        libraryItems,
        repositories: scoped(state.repositories, inProject),
        threads,
        threadSummaries,
        turns: scoped(state.turns, inThread),
        privilegedCommands:
          inThread(privileged) && !terminalSessions.has(privileged.operationId) ? [privileged] : [],
        privilegedCommandsSupported: authContext.mode === "local",
        permissions: scoped(state.permissions, inThread),
        elicitations: scoped(state.elicitations ?? {}, inThread),
        timeline: scoped(state.timeline, byThread),
        items: scoped(state.items, inThread),
        worktrees: scoped(state.worktrees, byThread),
        conflicts: scoped(state.conflicts, byThread),
        prs: scoped(state.prs, byThread),
        tasks: scoped(state.tasks, inProject),
        sharedContext: state.sharedContextByProject.get(targetProjectId),
        arenas: scoped(state.arenas, (a) => inProject(a) && !isHidden(a)),
        engineCircuits: state.engineCircuits,
        engineUsage: state.engineUsage,
        failoverSuggestions: scoped(state.failoverSuggestions, inProject),
        inboxPendingCount:
          targetProjectId === DEFAULT_FIXTURE.projectId ? state.inboxPendingCount : 0,
        autonomousPaused: state.autonomousPaused,
        autonomousTurnsSinceUser: state.autonomousTurnsSinceUser,
        safeMode: state.safeMode,
        subscriptions: projectSubscriptions,
        workRequests: scoped(state.workRequests, inProject),
        verificationSpecs: scoped(
          state.verificationSpecs,
          (spec) => spec.projectId === targetProjectId,
        ),
        verificationRuns: scoped(
          state.verificationRuns,
          (run) => run.projectId === targetProjectId,
        ),
        reviewVerdicts: scoped(
          state.reviewVerdicts,
          (verdict) => verdict.projectId === targetProjectId,
        ),
        decisions: scoped(
          state.decisions,
          (decision) =>
            decision.projectId === targetProjectId ||
            (targetProjectId === CHAT_SCOPE && decision.projectId === null),
        ),
        executionPlans: scoped(state.executionPlans, (plan) => plan.projectId === targetProjectId),
        executionPlanNodes: scoped(
          state.executionPlanNodes,
          (_, planId) => state.executionPlans[planId]?.projectId === targetProjectId,
        ),
        integrationTrains: scoped(
          state.integrationTrains,
          (train) => train.projectId === targetProjectId,
        ),
        workspaceVerificationRuns: scoped(
          state.workspaceVerificationRuns,
          (run) => run.projectId === targetProjectId,
        ),
        mediaArtifacts: scoped(state.mediaArtifacts, (artifact) => inThread(artifact)),
        mediaDeliveryMode: "direct_http",
        ...(authContext.mode === "local" ? { pairedDevices: state.pairedDevices } : {}),
        tailscaleStatus: state.tailscaleStatus,
        ...(authContext.mode === "local" ? { companionStatus: state.companionStatus } : {}),
        daemonStatus: snapshotDaemonStatus,
        authContext,
      },
    };
  }

  function buildDeterministicDiff(threadId) {
    const thread = state.threads[threadId];
    const repo = thread && workerRepository(thread.projectId, thread.repoId);
    if (!repo || repo.kind === "folder")
      return { threadId, baseCommit: "", headRef: "HEAD", truncated: false, files: [] };
    const engine = thread?.preferredEngine ?? "claude";
    const headRef =
      thread?.latestCheckpointRef ?? `refs/anyprojects/checkpoints/${threadId}/head-01`;
    if (thread?.arenaGroupId === DEFAULT_FIXTURE.seedArenaId) {
      const html = fs
        .readFileSync(path.join(SAMPLE_DIR, threadId, "preview.html"), "utf8")
        .trim()
        .split("\n");
      return {
        threadId,
        repoId: repo.id,
        baseCommit: state.arenas[DEFAULT_FIXTURE.seedArenaId].baseCommit,
        headRef,
        truncated: false,
        files: [
          {
            path: "preview.html",
            status: "added",
            additions: html.length,
            deletions: 0,
            binary: false,
            patch: [
              "diff --git a/preview.html b/preview.html",
              "--- /dev/null",
              "+++ b/preview.html",
              `@@ -0,0 +1,${html.length} @@`,
              ...html.map((line) => `+${line}`),
              "",
            ].join("\n"),
          },
        ],
      };
    }
    return {
      threadId,
      repoId: repo.id,
      baseCommit: "a1b2c3d4e5f67890",
      headRef,
      truncated: false,
      files: [
        {
          path: "src/auth.ts",
          status: "modified",
          additions: 4,
          deletions: 1,
          binary: false,
          patch: [
            "diff --git a/src/auth.ts b/src/auth.ts",
            "index 1111111..2222222 100644",
            "--- a/src/auth.ts",
            "+++ b/src/auth.ts",
            "@@ -1,4 +1,7 @@ export interface SessionToken {",
            " export function validateToken(raw: string): boolean {",
            "-  return raw.length > 0;",
            "+  const trimmed = raw.trim();",
            "+  if (trimmed.length === 0) {",
            "+    return false;",
            "+  }",
            `+  return trimmed.startsWith("${engine}_");`,
            " }",
            "",
          ].join("\n"),
        },
        {
          path: "docs/phase2-notes.md",
          status: "added",
          additions: 3,
          deletions: 0,
          binary: false,
          patch: [
            "diff --git a/docs/phase2-notes.md b/docs/phase2-notes.md",
            "new file mode 100644",
            "--- /dev/null",
            "+++ b/docs/phase2-notes.md",
            "@@ -0,0 +1,3 @@",
            "+# Phase 2 Verification Diff",
            "+",
            "+Shiki Web Worker highlighting verified with fixed 20px line height.",
            "",
          ].join("\n"),
        },
      ],
    };
  }

  const previews = new Map();
  function clearPreview(ws) {
    previews.get(ws)?.close();
    previews.delete(ws);
  }
  // 本体の gateway と同様に、操作の実体から配信先を決める。強制停止では複数の所属が混在する。
  function opProjectId(op, projectId) {
    switch (op.op) {
      case "project.upserted":
        return op.project.id;
      case "repositories.changed":
        return op.projectId;
      case "thread.upserted":
        return op.thread.projectId;
      case "turn.upserted":
        return state.threads[op.turn.threadId]?.projectId;
      case "message.started":
        return state.threads[op.item.threadId]?.projectId;
      case "message.completed":
      case "message.interrupted":
        return state.threads[state.items[op.id]?.threadId]?.projectId;
      case "privilegedCommand.upserted":
        return op.command.projectId;
      case "permission.upserted":
        return state.threads[op.permission.threadId]?.projectId;
      case "elicitation.upserted":
        return state.threads[op.elicitation.threadId]?.projectId;
      case "worktree.created":
        return state.threads[op.worktree.threadId]?.projectId;
      case "worktree.removed":
        return state.threads[op.threadId]?.projectId;
      case "pr.created":
        return state.threads[op.pr.threadId]?.projectId;
      case "btw.spawned":
        return state.threads[op.chip.threadId]?.projectId;
      case "context.docUpdated":
        return op.doc.projectId;
      case "context.entryAppended":
        return op.entry.projectId;
      case "context.curated":
        return op.change.proposal.projectId;
      case "context.curationProposalUpserted":
      case "context.proposalUpserted":
        return op.proposal.projectId;
      case "workRequest.upserted":
        return op.workRequest.projectId;
      case "task.upserted":
        return op.task.projectId;
      case "arena.upserted":
        return op.arena.projectId;
      case "failover.upserted":
        return op.suggestion.projectId;
      case "subscription.upserted":
        return op.subscription.projectId;
      case "subscription.removed":
      case "autonomous.changed":
        return projectId;
      case "verificationSpec.upserted":
        return op.spec.projectId;
      case "verificationRun.upserted":
        return op.run.projectId;
      case "reviewVerdict.recorded":
        return op.verdict.projectId;
      case "decision.upserted":
        return op.decision.projectId ?? CHAT_SCOPE;
      case "plan.upserted":
        return op.plan.projectId;
      case "integrationTrain.upserted":
        return op.train.projectId;
      case "workspaceVerificationRun.upserted":
        return op.run.projectId;
      case "mediaArtifact.recorded":
      case "mediaArtifact.evicted":
        return op.projectId ?? CHAT_SCOPE;
      default:
        throw new Error(`Unscoped operation: ${op.op}`);
    }
  }

  let lockRevision = 0;
  function sendSpaceCatalog(client, summaries, projects) {
    const visible = (row) => !isHidden(state.projects[row.projectId]) && !isHidden(row);
    const repositorySummaries = Object.values(state.repositories)
      .filter(visible)
      .map(({ id, projectId, kind }) => ({ id, projectId, kind: kind ?? "git" }));
    const arenaSummaries = Object.values(state.arenas)
      .filter(visible)
      .map(({ id, projectId, status, workerThreadIds }) => ({
        id,
        projectId,
        status,
        candidateThreadIds: workerThreadIds,
      }));
    safeSend(client, {
      t: "threadSummaries",
      summaries,
      projects,
      repositorySummaries,
      arenaSummaries,
    });
    const folder = repositorySummaries.find((r) => r.id === DEFAULT_FIXTURE.folderId);
    const owner = state.threads[DEFAULT_FIXTURE.seedNonGitThreadId];
    const detailed = clientAuthContexts.get(client)?.scope !== "supervisor";
    const entry = detailed
      ? {
          held: true,
          ownerThreadId: owner && visible(owner) && owner.status !== "archived" ? owner.id : null,
          waitingThreadIds: [],
        }
      : { held: true };
    safeSend(client, {
      t: "space.folderLocks",
      epoch: state.epoch,
      revision: ++lockRevision,
      byRepoId: folder ? { [folder.id]: entry } : {},
    });
  }

  function broadcastDelta(ops, projectId) {
    for (const [ws, session] of previews) {
      if (["adopted", "discarded"].includes(state.arenas[session.arenaId]?.status))
        clearPreview(ws);
    }
    const byProject = new Map();
    const changedThreads = new Set();
    const projects = [];
    for (const op of ops) {
      const scope = opProjectId(op, projectId);
      if (!scope) throw new Error(`Missing project for ${op.op}`);
      if (!byProject.has(scope)) byProject.set(scope, []);
      byProject.get(scope).push(op);
      if (op.op === "project.upserted") projects.push(op.project);
      if (op.op === "turn.upserted") {
        changedThreads.add(op.turn.threadId);
        if (op.turn.endedAt && !terminalSeqs.has(op.turn.id))
          terminalSeqs.set(op.turn.id, state.seq + 1);
      }
      if (op.op === "thread.upserted") changedThreads.add(op.thread.id);
      if (op.op === "privilegedCommand.upserted") changedThreads.add(op.command.threadId);
      if (op.op === "permission.upserted") changedThreads.add(op.permission.threadId);
    }
    const summaries = [...changedThreads].map((id) => threadSummary(state.threads[id]));
    const prevSeq = state.seq;
    state.seq += 1;
    for (const client of subscribedClients) {
      // 全体の seq を使うため、購読対象外でも空の差分でカーソルだけ進める。
      const scopedOps = byProject.get(subscriptionsBySocket.get(client)) ?? [];
      safeSend(client, { t: "delta", prevSeq, seq: state.seq, ops: scopedOps });
      if (
        summaries.length ||
        projects.length ||
        ops.some((op) => op.op === "arena.upserted" || op.op === "repositories.changed")
      )
        sendSpaceCatalog(client, summaries, projects);
    }
    return state.seq;
  }

  function canReadMessage(ws, item) {
    const thread = state.threads[item?.threadId];
    return (
      !!thread &&
      !isHidden(thread) &&
      !isHidden(state.projects[thread.projectId]) &&
      thread.projectId === subscriptionsBySocket.get(ws)
    );
  }

  function broadcastStream(mid, off, text) {
    const frame = { t: "stream", mid, off, text };
    counters.stream_chunks_sent += 1;
    for (const client of subscribedClients) {
      if (canReadMessage(client, state.items[mid])) safeSend(client, frame);
    }
  }

  function ensureTimelineEntry(threadId, itemId) {
    if (!state.timeline[threadId]) {
      state.timeline[threadId] = [];
    }
    if (!state.timeline[threadId].includes(itemId)) {
      state.timeline[threadId].push(itemId);
    }
  }

  function countPendingPermissions() {
    let count = 0;
    for (const perm of Object.values(state.permissions)) {
      if (perm.status === "pending") {
        count += 1;
      }
    }
    return count;
  }

  function resolvePermissionsBatch(permissionIds, decision, now) {
    const ops = [];
    const touchedThreads = new Set();
    for (const permissionId of permissionIds) {
      const perm = state.permissions[permissionId];
      if (perm?.status !== "pending") {
        continue;
      }
      const resolvedPerm = {
        ...perm,
        status: decision,
        resolvedAt: now,
      };
      state.permissions[perm.id] = resolvedPerm;
      ops.push({ op: "permission.upserted", permission: resolvedPerm });
      touchedThreads.add(perm.threadId);
    }
    for (const threadId of touchedThreads) {
      const thread = state.threads[threadId];
      if (thread && thread.status === "awaiting_permission") {
        const remaining = Object.values(state.permissions).some(
          (p) => p.threadId === thread.id && p.status === "pending",
        );
        if (!remaining) {
          const settledStatus =
            thread.role !== "coordinator" &&
            thread.remindAt !== null &&
            thread.remindAt !== undefined
              ? "reminded"
              : "idle";
          const nextThread = { ...thread, status: settledStatus, updatedAt: now };
          state.threads[thread.id] = nextThread;
          ops.push({ op: "thread.upserted", thread: nextThread });
        }
      }
    }
    return ops;
  }

  const disconnected = new Map();
  // ファイルシステムには触れず、ローカルフォルダと Git の選択を再現する。
  const isLocalFolderPath = (path) => path === "/fixtures/docs" || path === "/fixtures";
  function projectRepositories(projectId) {
    return Object.values(state.repositories).filter((r) => r.projectId === projectId);
  }

  function workerRepository(projectId, repoId) {
    if (repoId === null) return undefined;
    return projectRepositories(projectId).find((repo) =>
      repoId === undefined ? repo.isPrimary : repo.id === repoId,
    );
  }

  function latestVerificationRunForThread(threadId, repoId) {
    let latest = null;
    for (const run of Object.values(state.verificationRuns)) {
      if (run.threadId !== threadId || run.repoId !== repoId) continue;
      if (
        !latest ||
        run.startedAt > latest.startedAt ||
        (run.startedAt === latest.startedAt && (run.endedAt ?? 0) > (latest.endedAt ?? 0))
      ) {
        latest = run;
      }
    }
    return latest;
  }

  function checkAdoptionEvidenceGate(thread, repo) {
    if (!thread || thread.role === "chat" || thread.repoId === null || !repo) {
      return { ok: false, message: "Non-Git workspaces are unverifiable and cannot be adopted." };
    }
    const spec = state.verificationSpecs[repo.id];
    if (!spec || spec.commands.length === 0) {
      return { ok: true };
    }
    const run = latestVerificationRunForThread(thread.id, repo.id);
    if (!run) {
      return { ok: false, message: "Verification has not been recorded for this thread." };
    }
    if (run.status !== "passed" || !run.adoptable || run.requestedScope !== "full_adoptable") {
      return {
        ok: false,
        message: `Evidence status '${run.status}' (scope '${run.requestedScope}') is not adoptable.`,
      };
    }
    if (run.specHash !== spec.specHash) {
      return { ok: false, message: "Verification evidence is stale (specHash mismatch)." };
    }
    if (thread.latestCheckpointRef && run.checkpointRef !== thread.latestCheckpointRef) {
      return { ok: false, message: "Verification evidence is stale (checkpoint mismatch)." };
    }
    if (run.testDelta?.upstreamLockedTestsTouched) {
      return { ok: false, message: "Upstream locked tests were modified." };
    }
    return { ok: true };
  }

  function refreshWorkspace(ws, commandId) {
    state.seq += 1;
    for (const client of subscribedClients) {
      const frame = buildSnapshot(
        subscriptionsBySocket.get(client),
        clientAuthContexts.get(client),
      );
      if (frame.redirectedFrom) clearPreview(client);
      subscriptionsBySocket.set(client, frame.state.projectId);
      safeSend(client, frame);
    }
    if (commandId) safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
  }

  function handleCommand(ws, commandId, payload) {
    if (!payload || typeof payload !== "object" || typeof payload.type !== "string") {
      safeSend(ws, {
        t: "command.error",
        commandId,
        code: "INVALID_COMMAND",
        message: "Command payload is missing a valid type.",
      });
      return;
    }

    const authContext = clientAuthContexts.get(ws) ?? LOCAL_AUTH_CONTEXT;
    if (!isCommandAllowedForHarnessAuth(payload.type, authContext)) {
      counters.remote_scope_rejections += 1;
      safeSend(ws, {
        t: "command.error",
        commandId,
        code: "REMOTE_SCOPE_FORBIDDEN",
        message: `${payload.type} is not allowed for remote scope ${authContext.scope}.`,
      });
      return;
    }

    const now = Date.now();

    if (
      state.daemonStatus.phase !== "running" &&
      (payload.type === "StartChat" ||
        payload.type === "HandoffChatToCoordinator" ||
        payload.type === "SendPrompt" ||
        payload.type === "BtwRequested" ||
        payload.type === "StartArena")
    ) {
      safeSend(ws, {
        t: "command.error",
        commandId,
        code: "daemon_draining",
        message: "Daemon is draining for an update and is not accepting new turns.",
      });
      return;
    }

    const sharedContext = state.sharedContextByProject.get(payload.projectId);
    const rejectRepository = (
      message = "Choose a connected repository in this project.",
      code = "INVALID_STATE",
    ) =>
      safeSend(ws, {
        t: "command.error",
        commandId,
        code,
        message,
      });
    const parent = state.projects[payload.projectId];
    if (
      payload.type !== "ManageLibraryItem" &&
      (isHidden(parent) || isHidden(state.threads[payload.threadId]))
    )
      return rejectRepository("Restore this item first.");
    switch (payload.type) {
      case "SendGroupPrompt":
      case "CancelGroupCoordinatorTurn": {
        const view = groupConversations.get(ws);
        if (!view || payload.projectId !== "@global" || payload.repoGroupId !== state.group.id)
          return rejectRepository();
        if (payload.type === "CancelGroupCoordinatorTurn") {
          if (!view.activeTurnId || payload.turnId !== view.activeTurnId) return rejectRepository();
          view.activeTurnId = null;
          view.latestTurn = { status: "interrupted", errorKind: null };
          view.messages.at(-1).status = "interrupted";
        } else {
          if (view.activeTurnId || !payload.text?.trim()) return rejectRepository();
          view.messages.push({
            id: nextId("user"),
            role: "user",
            text: payload.text,
            status: "complete",
          });
          // 起動時のターンを停止した後、初回だけ応答前の利用上限エラーを再現する。
          if (view.failNextPrompt) {
            view.failNextPrompt = false;
            view.latestTurn = { status: "failed", errorKind: "quota" };
          } else {
            view.activeTurnId = nextId("group-turn");
            view.latestTurn = { status: "streaming", errorKind: null };
            view.messages.push({
              id: nextId("assistant"),
              role: "assistant",
              text: "…",
              status: "streaming",
            });
          }
        }
        sendGroupConversation(ws, view);
        safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
        return;
      }
      case "TrashPastArenas": {
        const ids = payload.arenaGroupIds;
        if (
          !parent ||
          isHidden(parent) ||
          (ids !== undefined &&
            (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id)))
        )
          return rejectRepository();
        const past = (a) =>
          a?.projectId === payload.projectId && ["adopted", "discarded"].includes(a.status);
        const arenas = ids
          ? [...new Set(ids)].map((id) => state.arenas[id])
          : Object.values(state.arenas).filter(past);
        if (!arenas.every(past)) return rejectRepository();
        for (const arena of arenas) {
          if (isHidden(arena)) continue;
          arena.library = {
            status: "trashed",
            version: (arena.library?.version ?? 0) + 1,
            changedAt: now,
          };
          arena.updatedAt = now;
        }
        return refreshWorkspace(ws, commandId);
      }
      case "TrashArchivedWorkers": {
        const ids = payload.workerThreadIds;
        if (!parent || isHidden(parent) || (ids !== undefined && !Array.isArray(ids)))
          return rejectRepository();
        const workers = ids
          ? [...new Set(ids)].map((id) => state.threads[id])
          : Object.values(state.threads).filter(
              (t) =>
                t.projectId === payload.projectId &&
                t.role === "worker" &&
                t.status === "archived" &&
                !isBusy(t),
            );
        if (
          workers.some(
            (t) =>
              t?.role !== "worker" ||
              t.projectId !== payload.projectId ||
              t.status !== "archived" ||
              (!isHidden(t) && isBusy(t)),
          )
        )
          return rejectRepository();
        for (const t of workers) {
          if (isHidden(t)) continue;
          t.library = { status: "trashed", version: (t.library?.version ?? 0) + 1, changedAt: now };
          t.revision += 1;
          t.updatedAt = now;
        }
        return refreshWorkspace(ws, commandId);
      }
      case "ManageLibraryItem": {
        const { projectId, target, action, expectedVersion } = payload;
        const project = target?.kind === "project";
        const arena = target?.kind === "arena";
        const item = project
          ? parent
          : arena
            ? state.arenas[target.arenaGroupId]
            : state.threads[target?.threadId];
        if (
          arena &&
          (!item ||
            !parent ||
            isHidden(parent) ||
            item.projectId !== projectId ||
            !(action?.kind === "trash"
              ? !isHidden(item) && ["adopted", "discarded"].includes(item.status)
              : ["restore", "delete"].includes(action?.kind) && item.library?.status === "trashed"))
        )
          return rejectRepository();
        if (
          !item ||
          (!project &&
            !arena &&
            (!["chat", "worker"].includes(target?.kind) ||
              item.role !== target.kind ||
              item.projectId !== projectId ||
              isHidden(parent))) ||
          (item.library && isTrashExpired(item.library, now))
        )
          return rejectRepository("Item unavailable", "NOT_FOUND");
        if (expectedVersion !== (item.library?.version ?? 0))
          return rejectRepository("Item changed", "VERSION_CONFLICT");
        if (action?.kind === "delete") {
          if (item.library?.status !== "trashed") return rejectRepository();
        } else if (
          target.kind === "worker" &&
          (!["trash", "restore"].includes(action?.kind) ||
            (action?.kind === "trash" && (item.status !== "archived" || isHidden(item))))
        )
          return rejectRepository();
        else if (action?.kind === "restore") {
          if (!isHidden(item)) return rejectRepository("Already visible");
        } else if (
          isHidden(item) &&
          !(action?.kind === "trash" && item.library.status === "archived")
        ) {
          return rejectRepository("Restore first");
        } else if (action?.kind === "rename") {
          const name = action.name?.trim();
          if (!name || name.length > LIBRARY_NAME_MAX_LENGTH || /[\r\n]/.test(name))
            return rejectRepository("Invalid name");
          item[project ? "name" : "title"] = name;
        } else if (action?.kind === "archive" || action?.kind === "trash") {
          const affected = project
            ? Object.values(state.threads).filter((t) => t.projectId === projectId)
            : [item];
          if (!arena && affected.some(isBusy)) return rejectRepository("Item busy", "THREAD_BUSY");
          if (project && action.kind === "trash") {
            if (!["keep", "trash"].includes(action.chats))
              return rejectRepository("Choose what to do with chats");
            if (action.chats === "keep") {
              for (const chat of affected) {
                if (chat.role !== "chat") continue;
                chat.projectId = CHAT_SCOPE;
                chat.revision += 1;
                chat.updatedAt = now;
              }
            }
          }
        } else return rejectRepository("Invalid action");
        item.updatedAt = now;
        if (!project && !arena) item.revision += 1;
        item.library = {
          status:
            action.kind === "archive"
              ? "archived"
              : ["trash", "delete"].includes(action.kind)
                ? "trashed"
                : "active",
          version: expectedVersion + 1,
          changedAt: action.kind === "delete" ? now - TRASH_RETENTION_MS : now,
        };
        return refreshWorkspace(ws, commandId);
      }
      case "AttachRepository":
      case "SetFolderSharedWrite":
      case "SetPrimaryRepository":
      case "DetachRepository": {
        const { projectId, repoId } = payload;
        if (!state.projects[projectId]) return rejectRepository();
        const repos = projectRepositories(projectId);
        const primary = repos.find((r) => r.isPrimary);
        const localFolder = isLocalFolderPath(payload.rootPath);
        const changesPrimary =
          payload.type === "AttachRepository"
            ? !primary
            : payload.type === "SetPrimaryRepository"
              ? primary?.id !== repoId
              : payload.type === "DetachRepository" && primary?.id === repoId;
        const running = new Set([...activeTurns.values()].map((turn) => turn.threadId));
        const threads = Object.values(state.threads).filter((th) => th.projectId === projectId);
        if (
          changesPrimary &&
          threads.some((th) => th.role === "coordinator" && running.has(th.id))
        ) {
          return rejectRepository("Wait for Main chat to finish before changing its repository");
        }
        if (payload.type === "AttachRepository") {
          const rootPath = payload.rootPath?.trimStart();
          if (!rootPath || repos.some((r) => r.rootPath === rootPath)) return rejectRepository();
          const key = JSON.stringify([projectId, rootPath]);
          const id = disconnected.get(key) ?? repoId ?? nextId("repo");
          disconnected.delete(key);
          state.repositories[id] = {
            id,
            projectId,
            rootPath,
            checkoutIdentity: id,
            kind: localFolder ? "folder" : "git",
            defaultBaseBranch: localFolder ? "" : payload.defaultBaseBranch || "main",
            isPrimary: !primary,
          };
        } else {
          const repo = repos.find((r) => r.id === repoId);
          if (!repo) return rejectRepository();
          if (payload.type === "SetFolderSharedWrite") {
            if (repo.kind !== "folder" || typeof payload.sharedWrite !== "boolean")
              return rejectRepository();
            repo.sharedWrite = payload.sharedWrite;
          } else if (payload.type === "DetachRepository") {
            const busy = threads.some(
              (th) =>
                th.role === "worker" &&
                th.repoId === repoId &&
                (running.has(th.id) ||
                  th.status === "queued" ||
                  th.status === "awaiting_permission" ||
                  (th.arenaGroupId &&
                    ["running", "ready"].includes(state.arenas[th.arenaGroupId]?.status))),
            );
            if (busy)
              return rejectRepository(
                "Finish pending work or comparisons before disconnecting this repository",
              );
            disconnected.set(JSON.stringify([projectId, repo.rootPath]), repoId);
            delete state.repositories[repoId];
            const next = projectRepositories(projectId).sort((a, b) => a.id.localeCompare(b.id))[0];
            if (repo.isPrimary && next) next.isPrimary = true;
          } else {
            for (const item of repos) item.isPrimary = item.id === repoId;
          }
        }
        const seq = broadcastDelta([
          { op: "repositories.changed", projectId, repositories: projectRepositories(projectId) },
        ]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }
      case "ReleaseProjectIntake":
      case "CancelProjectIntakeReservation": {
        const item = state.intakes[payload.intakeId];
        if (
          item?.holdStatus !== "held" ||
          item.projectId !== payload.projectId ||
          payload.repoGroupId !== state.group.id ||
          state.projects[item.projectId]?.repoGroupId !== state.group.id
        )
          return rejectRepository("Reservation unavailable.");
        const release = payload.type === "ReleaseProjectIntake";
        item.holdStatus = release ? "released" : "cancelled";
        if (release) counters.reservations_released += 1;
        else counters.reservations_cancelled += 1;
        for (const client of subscribedClients) {
          if (clientAuthContexts.get(client)?.scope === "supervisor") continue;
          safeSend(client, {
            t: "threadSummaries",
            summaries: [],
            groupPatch: true,
            projectIntakes: { [item.id]: item },
          });
        }
        safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
        return;
      }
      case "EnqueueProjectIntake": {
        const target = payload.targets[0];
        const p = state.projects[target.projectId];
        const coordinator = Object.values(state.threads).find(
          (t) => t.projectId === p?.id && t.role === "coordinator",
        );
        if (!p || isHidden(p) || p.repoGroupId !== payload.repoGroupId || !coordinator)
          return rejectRepository();
        const id = payload.dispatchId;
        state.intakes[id] = {
          id,
          projectId: p.id,
          coordinatorThreadId: coordinator.id,
          createdAt: now,
          dispatchId: id,
          status: "pending",
          deliveredTurnId: null,
        };
        rememberDispatch(state.intakes[id], "existing", target.text);
        safeSend(ws, {
          t: "threadSummaries",
          summaries: [],
          groupPatch: true,
          projectIntakes: { [id]: state.intakes[id] },
        });
        safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
        return;
      }
      case "CreateProject": {
        const name = String(payload.name ?? payload.initialIntake?.text ?? "")
          .trim()
          .split("\n")[0];
        const paths = [
          String(payload.rootPath ?? "").trimStart(),
          ...(payload.additionalRootPaths ?? []),
        ].filter(Boolean);
        const rootPath = paths[0];
        if (!name) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_PROJECT",
            message: "Project name is required.",
          });
          return;
        }
        const projectId =
          typeof payload.projectId === "string" && payload.projectId.length > 0
            ? payload.projectId
            : nextId("proj");
        const repoId =
          typeof payload.repoId === "string" && payload.repoId.length > 0
            ? payload.repoId
            : nextId("repo");
        const primaryThreadId =
          typeof payload.primaryThreadId === "string" && payload.primaryThreadId.length > 0
            ? payload.primaryThreadId
            : nextId("thread");
        if (projectId === CHAT_SCOPE || state.projects[projectId] || state.threads[primaryThreadId])
          return rejectRepository("Invalid project or primary thread ID");
        const coordEngine = VALID_ENGINES.has(payload.defaultCoordinatorEngine)
          ? payload.defaultCoordinatorEngine
          : "claude";
        const workerEngine = VALID_ENGINES.has(payload.defaultWorkerEngine)
          ? payload.defaultWorkerEngine
          : "codex";

        const project = {
          id: projectId,
          name,
          defaultCoordinatorEngine: coordEngine,
          defaultWorkerEngine: workerEngine,
          autoFailoverEnabled: true,
          maxConcurrentWorkers: 4,
          maxAutonomousTurns: 12,
          worktreeSetupScript: null,
          createdAt: now,
          updatedAt: now,
        };
        const repository = {
          id: repoId,
          projectId,
          rootPath,
          checkoutIdentity: repoId,
          kind: isLocalFolderPath(rootPath) ? "folder" : "git",
          defaultBaseBranch: isLocalFolderPath(rootPath)
            ? ""
            : typeof payload.defaultBaseBranch === "string" && payload.defaultBaseBranch.trim()
              ? payload.defaultBaseBranch.trim()
              : "main",
          isPrimary: true,
        };
        const primaryThread = {
          id: primaryThreadId,
          projectId,
          role: "coordinator",
          origin: "primary",
          arenaGroupId: null,
          parentThreadId: null,
          forkFromSeq: null,
          title: `${name} — Coordinator`,
          preferredEngine: coordEngine,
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
          createdAt: now,
          updatedAt: now,
        };

        addProject(project);
        if (rootPath) state.repositories[repoId] = repository;
        for (const path of paths) {
          if (path === rootPath) continue;
          const id = nextId("repo");
          state.repositories[id] = {
            ...repository,
            id,
            checkoutIdentity: id,
            rootPath: path,
            isPrimary: false,
            kind: isLocalFolderPath(path) ? "folder" : "git",
            defaultBaseBranch: isLocalFolderPath(path)
              ? ""
              : payload.defaultBaseBranch?.trim() || "main",
          };
        }
        state.threads[primaryThreadId] = primaryThread;
        state.timeline[primaryThreadId] = [];
        if (payload.initialIntake && payload.repoGroupId === state.group.id) {
          project.repoGroupId = payload.repoGroupId;
          const id = payload.initialIntake.dispatchId;
          state.intakes[id] = {
            id,
            projectId,
            coordinatorThreadId: primaryThreadId,
            createdAt: now,
            dispatchId: id,
            status: "pending",
            deliveredTurnId: null,
          };
          rememberDispatch(state.intakes[id], "create", payload.initialIntake.text);
          refreshWorkspace(ws, commandId);
          return;
        }
        state.activeProjectId = projectId;
        counters.projects_created += 1;

        const seq = broadcastDelta([
          { op: "project.upserted", project, ...(rootPath ? { repository } : {}) },
          { op: "repositories.changed", projectId, repositories: projectRepositories(projectId) },
          { op: "thread.upserted", thread: primaryThread },
        ]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "CreateThread": {
        const project = state.projects[payload.projectId];
        const title = String(payload.title ?? "").trim();
        if (!project || !title) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_THREAD",
            message: "Valid projectId and non-empty thread title are required.",
          });
          return;
        }
        const threadId =
          typeof payload.threadId === "string" && payload.threadId.length > 0
            ? payload.threadId
            : nextId("thread");
        const engine = VALID_ENGINES.has(payload.preferredEngine)
          ? payload.preferredEngine
          : project.defaultWorkerEngine;
        if (payload.role === "coordinator" && payload.repoId !== undefined)
          return rejectRepository("Coordinator threads always use the primary repository");
        const repo = workerRepository(project.id, payload.repoId);
        if (payload.repoId != null && !repo) return rejectRepository();
        const thread = {
          id: threadId,
          projectId: project.id,
          ...(payload.role === "coordinator" ? {} : { repoId: repo?.id ?? null }),
          role: payload.role === "coordinator" ? "coordinator" : "worker",
          origin:
            payload.origin === "primary" ||
            payload.origin === "spawned" ||
            payload.origin === "btw" ||
            payload.origin === "fork" ||
            payload.origin === "arena"
              ? payload.origin
              : "spawned",
          arenaGroupId: null,
          parentThreadId: null,
          forkFromSeq: null,
          title,
          preferredEngine: engine,
          preferredModel:
            typeof payload.model === "string" && payload.model.trim().length > 0
              ? payload.model.trim()
              : null,
          preferredEffort:
            typeof payload.effort === "string" && payload.effort.trim().length > 0
              ? payload.effort.trim()
              : null,
          status: "idle",
          remindAt: null,
          finishSummary: null,
          finishNextSteps: null,
          latestCheckpointSummary: null,
          latestCheckpointRef: null,
          conflictThreadIds: [],
          revision: 1,
          createdAt: now,
          updatedAt: now,
        };

        state.threads[threadId] = thread;
        state.timeline[threadId] = [];
        counters.threads_created += 1;

        const ops = [{ op: "thread.upserted", thread }];
        if (payload.createWorktree && repo && repo.kind !== "folder") {
          const slug = title
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "")
            .slice(0, 24);
          const worktree = {
            threadId,
            repoId: repo.id,
            worktreePath: `${repo.rootPath}/.worktrees/${threadId.slice(-6)}`,
            branchName: `ap/${slug || "worker"}-${threadId.slice(-4)}`,
            baseBranch:
              typeof payload.baseBranch === "string" && payload.baseBranch.trim().length > 0
                ? payload.baseBranch.trim()
                : repo.defaultBaseBranch,
            baseCommit: "a1b2c3d4e5f67890",
          };
          state.worktrees[threadId] = worktree;
          ops.push({ op: "worktree.created", worktree });
        }

        const seq = broadcastDelta(ops);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "HandoffChatToCoordinator":
      case "MoveChat": {
        const thread = state.threads[payload.threadId];
        const target = payload.destination;
        if (thread?.role !== "chat" || thread.projectId !== payload.projectId)
          return rejectRepository("Chat no longer here", "NOT_FOUND");
        if (payload.expectedRevision !== undefined && payload.expectedRevision !== thread.revision)
          return rejectRepository("Chat changed", "VERSION_CONFLICT");
        if (isBusy(thread)) return rejectRepository("Chat busy", "THREAD_BUSY");
        let prompt;
        if (payload.type === "HandoffChatToCoordinator") {
          const projectId = target?.projectId ?? thread.projectId;
          if (
            projectId === CHAT_SCOPE ||
            (thread.projectId !== CHAT_SCOPE &&
              target &&
              (target.kind !== "project" || projectId !== thread.projectId))
          )
            return rejectRepository("Invalid destination");
          const coordinator = Object.values(state.threads).find(
            (t) => t.projectId === projectId && t.role === "coordinator",
          );
          if (target?.kind !== "new") {
            if (!coordinator || coordinator.status === "archived" || isHidden(coordinator))
              return rejectRepository("Coordinator not found", "NOT_FOUND");
            if (coordinator.queuedPrompt)
              return rejectRepository("Already queued", "ALREADY_EXISTS");
            if (coordinator.status === "awaiting_permission")
              return rejectRepository("Waiting for approval", "THREAD_BUSY");
          }
          const text = chatHandoffPrompt(
            thread,
            state.timeline[thread.id].map((id) => state.items[id]),
          );
          if (!text) return rejectRepository("Send a message first.");
          prompt = {
            type: "SendPrompt",
            projectId,
            text,
            threadId: target?.kind === "new" ? target.primaryThreadId : coordinator.id,
            userMessageId: payload.userMessageId ?? nextId("msg-user"),
            turnId: payload.turnId ?? nextId("turn"),
          };
          if (state.turns[prompt.turnId] || state.items[prompt.userMessageId])
            return rejectRepository("Duplicate prompt", "ALREADY_EXISTS");
          if (thread.projectId !== CHAT_SCOPE) return handleCommand(ws, commandId, prompt);
        }
        if (
          thread.projectId !== CHAT_SCOPE &&
          Object.values(state.threads).some(
            (worker) =>
              worker.role === "worker" && worker.projectId === thread.projectId && isBusy(worker),
          )
        )
          return rejectRepository("Project worker busy", "THREAD_BUSY");
        if (!target || !["unfiled", "project", "new"].includes(target.kind))
          return rejectRepository("Invalid destination");
        const projectId = target.kind === "unfiled" ? CHAT_SCOPE : target.projectId;
        if (
          typeof projectId !== "string" ||
          !projectId ||
          projectId === thread.projectId ||
          (target.kind !== "unfiled" && projectId === CHAT_SCOPE)
        )
          return rejectRepository("Invalid destination");
        if (target.kind === "new") {
          if (
            typeof target.name !== "string" ||
            !target.name.trim() ||
            typeof target.primaryThreadId !== "string" ||
            !target.primaryThreadId ||
            state.projects[projectId] ||
            state.threads[target.primaryThreadId]
          )
            return rejectRepository("Invalid destination");
          addProject({
            ...state.projects[DEFAULT_FIXTURE.projectId],
            id: projectId,
            name: target.name.trim(),
            defaultCoordinatorEngine: thread.preferredEngine,
            createdAt: now,
            updatedAt: now,
          });
          state.threads[target.primaryThreadId] = newConversation(
            {
              id: target.primaryThreadId,
              projectId,
              role: "coordinator",
              title: "Coordinator",
              preferredEngine: thread.preferredEngine,
            },
            now,
          );
          state.timeline[target.primaryThreadId] = [];
          counters.projects_created += 1;
        }
        if (
          projectId !== CHAT_SCOPE &&
          (!state.projects[projectId] || isHidden(state.projects[projectId]))
        )
          return rejectRepository("No project", "NOT_FOUND");
        state.threads[thread.id] = {
          ...thread,
          projectId,
          revision: thread.revision + 1,
          updatedAt: now,
        };
        counters.chats_moved += 1;
        if (prompt) {
          refreshWorkspace(ws);
          return handleCommand(ws, commandId, prompt);
        }
        return refreshWorkspace(ws, commandId);
      }
      case "SetExecutionPlanHold": {
        const plan = state.executionPlans[payload.planId];
        if (!plan || plan.projectId !== payload.projectId || typeof payload.hold !== "boolean")
          return rejectRepository("Invalid plan hold");
        if (payload.hold && ["completed", "cancelled"].includes(plan.status))
          return safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_STATE",
            message: "Finished plan",
          });
        plan.hold = payload.hold;
        const nodes = state.executionPlanNodes[plan.id];
        const ops = [{ op: "plan.upserted", plan, nodes }];
        for (const row of Object.values(state.workRequests)) {
          if (row.planSummary?.planId !== plan.id) continue;
          const approval = row.closeBlockers.some((key) => key.startsWith("permission:"));
          const needsUser = ["compare", "decision", "reply", "stopped"].includes(row.statusReason);
          const running =
            nodes.some((n) => n.status === "running" || n.status === "verifying") ||
            ["coordinator", "inbox"].includes(row.statusReason);
          const reason = approval
            ? "approval"
            : needsUser
              ? row.statusReason
              : running
                ? ["coordinator", "inbox"].includes(row.statusReason)
                  ? row.statusReason
                  : "worker"
                : plan.hold
                  ? "held"
                  : "next_step";
          const derivedStatus =
            approval || needsUser || reason === "held"
              ? "waiting_on_user"
              : running
                ? "running"
                : "waiting";
          Object.assign(row.planSummary, {
            hold: plan.hold,
            draining: plan.hold && derivedStatus === "running",
          });
          Object.assign(row, { derivedStatus, statusReason: reason, subStatus: reason });
          ops.push({ op: "workRequest.upserted", workRequest: row });
        }
        const seq = broadcastDelta(ops);
        return safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
      }
      case "CloseWorkRequest":
      case "ReopenWorkRequest": {
        const row = state.workRequests[payload.workRequestId];
        if (!row || row.projectId !== payload.projectId) return rejectRepository("Unknown request");
        const close = payload.type === "CloseWorkRequest";
        if (close && !row.canClose)
          return safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_STATE",
            message: "Cannot close",
            closeBlockers: row.closeBlockers,
          });
        Object.assign(row, {
          closure: close ? { closedAt: now, closedBy: "user" } : null,
          canClose: !close,
          derivedStatus: close ? "closed" : "waiting",
          statusReason: close ? "closed" : "next_step",
          subStatus: close ? "closed" : "next_step",
          closedSinceLastUserPrompt: close,
          revision: row.revision + 1,
          updatedAt: now,
        });
        const seq = broadcastDelta([{ op: "workRequest.upserted", workRequest: row }]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }
      case "ClearQueuedThreadPrompt": {
        const thread = state.threads[payload.threadId];
        if (
          !thread ||
          thread.projectId !== payload.projectId ||
          !thread.queuedPrompt ||
          thread.queuedPrompt.id !== payload.queuedPromptId
        )
          return rejectRepository("Queue changed", "INVALID_STATE");
        state.threads[thread.id] = { ...thread, queuedPrompt: null };
        const seq = broadcastDelta([{ op: "thread.upserted", thread: state.threads[thread.id] }]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }
      case "StartChat":
      case "SendPrompt": {
        const current = state.threads[payload.threadId];
        const queued = current?.queuedPrompt;
        if (payload.type === "SendPrompt" && current?.projectId !== payload.projectId)
          return rejectRepository("Wrong project");
        if (payload.consumeQueuedPromptId) {
          if (queued?.id !== payload.consumeQueuedPromptId || hasActiveTurn(payload.threadId))
            return rejectRepository("Queue changed", "THREAD_BUSY");
          payload = {
            ...payload,
            text: queued.text,
            attachments: queued.attachments,
            targetWorkRequestId: queued.targetWorkRequestId,
          };
        } else if (queued) return rejectRepository("Already queued", "ALREADY_EXISTS");
        if (hasActiveTurn(payload.threadId) || current?.status === "queued") {
          if (
            payload.type !== "SendPrompt" ||
            payload.surfaceSubmission ||
            current.status === "awaiting_permission"
          )
            return rejectRepository("Turn in progress", "THREAD_BUSY");
          const queuedPrompt = {
            ...payload,
            id: commandId,
            phase: "waiting",
            createdAt: now,
            updatedAt: now,
          };
          state.threads[current.id] = { ...current, queuedPrompt };
          const seq = broadcastDelta([
            { op: "thread.upserted", thread: state.threads[current.id] },
          ]);
          safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
          return;
        }
        if (state.turns[payload.turnId] || state.items[payload.userMessageId])
          return rejectRepository("Turn or message already exists", "ALREADY_EXISTS");
        if (payload.type === "StartChat") {
          const projectId = payload.projectId ?? CHAT_SCOPE;
          const id = payload.threadId;
          if (
            !id ||
            state.threads[id] ||
            !payload.text?.trim() ||
            (projectId !== CHAT_SCOPE && !state.projects[projectId])
          )
            return rejectRepository("Invalid chat");
          state.threads[id] = {
            ...newConversation(
              {
                id,
                role: "chat",
                projectId,
                title: chatTitle(payload.text),
                preferredEngine: payload.engine ?? "claude",
              },
              now,
            ),
            preferredModel: payload.model ?? null,
            preferredEffort: payload.effort ?? null,
          };
          state.timeline[id] = [];
          counters.chats_started += 1;
        }
        const thread = state.threads[payload.threadId];
        const promptText = String(payload.text ?? "").trim();
        if (!thread || !promptText || thread.projectId !== (payload.projectId ?? CHAT_SCOPE)) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_PROMPT",
            message: "Valid threadId and non-empty prompt text are required.",
          });
          return;
        }
        if (
          thread.role === "worker" &&
          thread.repoId != null &&
          !workerRepository(thread.projectId, thread.repoId)
        ) {
          return rejectRepository(
            "Repository is not connected to this project. Reconnect it before continuing.",
            "NOT_FOUND",
          );
        }

        const turnId =
          typeof payload.turnId === "string" && payload.turnId.length > 0
            ? payload.turnId
            : nextId("turn");
        const userMessageId =
          typeof payload.userMessageId === "string" && payload.userMessageId.length > 0
            ? payload.userMessageId
            : nextId("msg-user");
        const assistantMessageId = nextId("msg-asst");

        const userMessage = {
          kind: "message",
          id: userMessageId,
          threadId: thread.id,
          turnId,
          role: "user",
          status: "complete",
          text: promptText,
          createdAt: now,
        };

        const assistantMessage = {
          kind: "message",
          id: assistantMessageId,
          threadId: thread.id,
          turnId,
          role: "assistant",
          status: "streaming",
          text: "",
          createdAt: now + 1,
        };

        const turn = {
          id: turnId,
          threadId: thread.id,
          engineSessionId: `sess-${thread.preferredEngine}`,
          triggerKind: "user",
          trustLevel: "trusted",
          status: "streaming",
          ordinal: nextTurnOrdinal(thread.id),
          preambleBlobSha256: null,
          startCheckpointRef:
            thread.role === "chat"
              ? null
              : `refs/anyprojects/checkpoints/${thread.id}/${turnId}-start`,
          endCheckpointRef: null,
          errorKind: null,
          errorDetail: null,
          startedAt: now,
          endedAt: null,
        };

        const updatedThread = {
          ...thread,
          queuedPrompt: null,
          status: "running",
          updatedAt: now,
        };

        state.items[userMessageId] = userMessage;
        state.items[assistantMessageId] = assistantMessage;
        ensureTimelineEntry(thread.id, userMessageId);
        ensureTimelineEntry(thread.id, assistantMessageId);
        state.turns[turnId] = turn;
        state.threads[thread.id] = updatedThread;
        counters.prompts_sent += 1;
        const updates = [];
        if (thread.role === "coordinator") {
          for (const row of Object.values(state.workRequests)) {
            if (row.projectId !== thread.projectId) continue;
            const targeted = payload.targetWorkRequestId === row.id;
            if (!targeted && !row.closedSinceLastUserPrompt) continue;
            if (targeted && row.closure)
              Object.assign(row, {
                closure: null,
                derivedStatus: "waiting",
                subStatus: "next_step",
                statusReason: "next_step",
                canClose: true,
              });
            row.closedSinceLastUserPrompt = false;
            updates.push({ op: "workRequest.upserted", workRequest: row });
          }
        }

        const seq = broadcastDelta([
          ...updates,
          { op: "message.started", item: userMessage },
          { op: "turn.upserted", turn },
          { op: "thread.upserted", thread: updatedThread },
          { op: "message.started", item: assistantMessage },
        ]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });

        const responseMarkdown = [
          `### ${thread.preferredEngine.toUpperCase()} Turn Summary`,
          "",
          `Processed prompt **${promptText.slice(0, 64)}** on \`${thread.title}\`.`,
          "",
          `- Safe link: [Workspace Anchor](${origin}/#turn-${turnId.slice(-6)})`,
          "- Sanitized XSS test: [click](javascript:alert(1)) and [blocked](JAVASCRIPT:void(0))",
          "",
          "```ts",
          `const engine = "${thread.preferredEngine}";`,
          "```",
        ].join("\n");

        const chunks = splitIntoChunks(responseMarkdown, 56);
        const turnControl = {
          turnId,
          threadId: thread.id,
          assistantMessageId,
          cancelled: false,
          timers: [],
        };
        activeTurns.set(turnId, turnControl);
        // 競合テストではタイマーを開始せず、CancelTurn で明示的に終了する。
        if (options.holdTurns) return;

        chunks.forEach((chunk, index) => {
          const timer = trackTimer(
            () => {
              if (turnControl.cancelled) {
                return;
              }
              const item = state.items[assistantMessageId];
              if (item?.kind !== "message" || item.status !== "streaming") {
                return;
              }
              state.items[assistantMessageId] = {
                ...item,
                text: item.text + chunk.text,
              };
              broadcastStream(assistantMessageId, chunk.off, chunk.text);

              if (
                thread.role !== "chat" &&
                index === 1 &&
                countPendingPermissions() < MAX_PENDING_PERMISSIONS
              ) {
                const permId = nextId("perm");
                const folder =
                  thread.role === "worker" && !thread.readOnly
                    ? projectRepositories(thread.projectId).find(
                        (r) => r.kind === "folder" && !r.sharedWrite && r.id !== thread.repoId,
                      )
                    : undefined;
                const perm = {
                  ...(folder
                    ? {
                        escalationReason: {
                          code: "unassigned_local_folder",
                          folderRepoId: folder.id,
                          folderName: folder.rootPath.split("/").at(-1),
                        },
                      }
                    : {}),
                  id: permId,
                  threadId: thread.id,
                  turnId,
                  engineGeneration: 1,
                  acpRequestId: `acp-${permId}`,
                  toolName: "fs.write",
                  toolKind: "write",
                  inputSummary: `Update verification artifact for ${thread.preferredEngine} (${turnId.slice(-6)})`,
                  status: "pending",
                  createdAt: Date.now(),
                  resolvedAt: null,
                };
                state.permissions[permId] = perm;
                counters.permissions_requested += 1;
                broadcastDelta([{ op: "permission.upserted", permission: perm }]);
              }
            },
            (index + 1) * 35,
          );
          turnControl.timers.push(timer);
        });

        const finishDelayMs = (chunks.length + 1) * 35 + 20;
        const finishTimer = trackTimer(() => {
          if (turnControl.cancelled) {
            return;
          }
          activeTurns.delete(turnId);
          const item = state.items[assistantMessageId];
          const currentThread = state.threads[thread.id];
          const currentTurn = state.turns[turnId];
          if (item?.kind !== "message" || !currentThread || !currentTurn) {
            return;
          }
          const completedAt = Date.now();
          const completedItem = { ...item, status: "complete" };
          const completedTurn = {
            ...currentTurn,
            status: "completed",
            endCheckpointRef:
              thread.role === "chat"
                ? null
                : `refs/anyprojects/checkpoints/${thread.id}/${turnId}-end`,
            endedAt: completedAt,
          };
          const settledThread = {
            ...currentThread,
            status: statusAfterTurn(currentThread),
            updatedAt: completedAt,
          };

          state.items[assistantMessageId] = completedItem;
          state.turns[turnId] = completedTurn;
          state.threads[thread.id] = settledThread;
          counters.turns_completed += 1;

          broadcastDelta([
            {
              op: "message.completed",
              id: assistantMessageId,
              len: completedItem.text.length,
            },
            { op: "turn.upserted", turn: completedTurn },
            { op: "thread.upserted", thread: settledThread },
          ]);
          const next = settledThread.queuedPrompt;
          if (next?.phase === "waiting" && settledThread.status !== "awaiting_permission")
            handleCommand(ws, nextId("auto"), {
              ...next,
              type: "SendPrompt",
              consumeQueuedPromptId: next.id,
            });
        }, finishDelayMs);
        turnControl.timers.push(finishTimer);
        return;
      }

      case "ResolvePermission": {
        const perm = state.permissions[payload.permissionId];
        if (!perm || !VALID_DECISIONS.has(payload.decision)) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_PERMISSION",
            message: "Unknown permissionId or invalid decision.",
          });
          return;
        }
        if (perm.status !== "pending") {
          safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
          return;
        }

        const resolvedPerm = {
          ...perm,
          status: payload.decision,
          resolvedAt: now,
        };
        state.permissions[perm.id] = resolvedPerm;
        counters.permissions_resolved += 1;

        const ops = [{ op: "permission.upserted", permission: resolvedPerm }];
        const thread = state.threads[perm.threadId];
        if (thread && thread.status === "awaiting_permission") {
          const remaining = Object.values(state.permissions).some(
            (p) => p.threadId === thread.id && p.status === "pending",
          );
          if (!remaining) {
            const settledStatus =
              thread.role !== "coordinator" &&
              thread.remindAt !== null &&
              thread.remindAt !== undefined
                ? "reminded"
                : "idle";
            const nextThread = { ...thread, status: settledStatus, updatedAt: now };
            state.threads[thread.id] = nextThread;
            ops.push({ op: "thread.upserted", thread: nextThread });
          }
        }

        const seq = broadcastDelta(ops);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "ResolveElicitation": {
        const elicit = state.elicitations?.[payload.elicitationId];
        const validActions = new Set(["accept", "decline", "cancel"]);
        if (!elicit || !validActions.has(payload.action)) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_ELICITATION",
            message: "Unknown elicitationId or invalid action.",
          });
          return;
        }
        if (elicit.status !== "pending") {
          safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
          return;
        }
        const statusByAction = {
          accept: "accepted",
          decline: "declined",
          cancel: "cancelled",
        };
        const resolvedElicit = {
          ...elicit,
          status: statusByAction[payload.action],
          deliveryStatus: "delivered",
          responseAction: payload.action,
          responseContent:
            payload.action === "accept" && payload.content && typeof payload.content === "object"
              ? { ...payload.content }
              : null,
          resolvedAt: now,
        };
        state.elicitations[elicit.id] = resolvedElicit;
        const ops = [{ op: "elicitation.upserted", elicitation: resolvedElicit }];
        const companionDec = state.decisions[`decision:elicit:${elicit.id}`];
        if (companionDec && companionDec.status === "pending") {
          const nextDec = {
            ...companionDec,
            status: payload.action === "decline" ? "resolved" : "superseded",
            chosenOptionId: payload.action === "decline" ? "decline" : null,
            resolvedAt: now,
          };
          state.decisions[companionDec.id] = nextDec;
          ops.push({ op: "decision.upserted", decision: nextDec });
        }
        const thread = state.threads[elicit.threadId];
        const targetProjectId = thread?.projectId ?? payload.projectId ?? CHAT_SCOPE;
        const seq = broadcastDelta(ops, targetProjectId);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "CancelTurn": {
        const thread = state.threads[payload.threadId];
        if (!thread || thread.projectId !== (payload.projectId ?? CHAT_SCOPE)) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_THREAD",
            message: "Cannot cancel turn for unknown thread.",
          });
          return;
        }

        const targetTurnId =
          typeof payload.turnId === "string" && payload.turnId.length > 0
            ? payload.turnId
            : Object.values(state.turns).find(
                (t) =>
                  t.threadId === thread.id &&
                  (t.status === "requested" ||
                    t.status === "dispatched" ||
                    t.status === "streaming"),
              )?.id;

        const ops = [];
        if (targetTurnId) {
          if (state.turns[targetTurnId]?.threadId !== thread.id)
            return rejectRepository("Unknown turn for this thread", "NOT_FOUND");
          const control = clearTurnTimers(targetTurnId);
          if (control) {
            const msg = state.items[control.assistantMessageId];
            if (msg && msg.kind === "message" && msg.status === "streaming") {
              const interrupted = { ...msg, status: "interrupted" };
              state.items[msg.id] = interrupted;
              ops.push({
                op: "message.interrupted",
                id: interrupted.id,
                text: interrupted.text,
              });
            }
          }
          const turn = state.turns[targetTurnId];
          if (turn && turn.status !== "completed" && turn.status !== "interrupted") {
            const interruptedTurn = {
              ...turn,
              status: "interrupted",
              endedAt: now,
            };
            state.turns[targetTurnId] = interruptedTurn;
            ops.push({ op: "turn.upserted", turn: interruptedTurn });
          }
          for (const perm of Object.values(state.permissions)) {
            if (perm.turnId === targetTurnId && perm.status === "pending") {
              const cancelledPerm = {
                ...perm,
                status: "cancelled",
                resolvedAt: now,
              };
              state.permissions[perm.id] = cancelledPerm;
              ops.push({ op: "permission.upserted", permission: cancelledPerm });
            }
          }
        }

        const nextThread = {
          ...thread,
          status: statusAfterTurn(thread),
          queuedPrompt: thread.queuedPrompt ? { ...thread.queuedPrompt, phase: "held" } : null,
          updatedAt: now,
        };
        state.threads[thread.id] = nextThread;
        ops.push({ op: "thread.upserted", thread: nextThread });
        counters.turns_cancelled += 1;

        const seq = broadcastDelta(ops);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "UpdateThreadPermissionMode": {
        const thread = state.threads[payload.threadId];
        if (
          !thread ||
          (thread.projectId ?? CHAT_SCOPE) !== payload.projectId ||
          thread.role === "coordinator" ||
          thread.readOnly ||
          (payload.permissionMode !== null && !isPermissionMode(payload.permissionMode))
        ) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_COMMAND",
            message: "Invalid permission mode update.",
          });
          return;
        }
        const updated = {
          ...thread,
          permissionMode: payload.permissionMode,
          revision: thread.revision + 1,
          updatedAt: now,
        };
        state.threads[thread.id] = updated;
        const seq = broadcastDelta([{ op: "thread.upserted", thread: updated }]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }
      case "SwitchEngine": {
        const thread = state.threads[payload.threadId];
        if (!thread || !VALID_ENGINES.has(payload.engine)) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_ENGINE",
            message: "Unknown threadId or unsupported engine.",
          });
          return;
        }
        const updatedThread = {
          ...thread,
          preferredEngine: payload.engine,
          preferredModel:
            payload.model === undefined
              ? thread.preferredModel
              : typeof payload.model === "string" && payload.model.trim().length > 0
                ? payload.model.trim()
                : null,
          preferredEffort:
            payload.effort === undefined
              ? thread.preferredEffort
              : typeof payload.effort === "string" && payload.effort.trim().length > 0
                ? payload.effort.trim()
                : null,
          revision: thread.revision + 1,
          updatedAt: now,
        };
        state.threads[thread.id] = updatedThread;
        counters.engine_switches += 1;

        const ops = [{ op: "thread.upserted", thread: updatedThread }];
        if (payload.engine !== thread.preferredEngine) {
          for (const suggestion of Object.values(state.failoverSuggestions)) {
            if (suggestion.threadId === thread.id && suggestion.status === "pending") {
              const dismissed = {
                ...suggestion,
                status: "dismissed",
                resolvedAt: now,
              };
              state.failoverSuggestions[suggestion.id] = dismissed;
              ops.push({ op: "failover.upserted", suggestion: dismissed });
            }
          }
        }

        const seq = broadcastDelta(ops);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "GenerateReviewGuide": {
        const { projectId, repoId, prUrl, locale } = payload;
        const key = guideKey(payload);
        if (
          subscriptionsBySocket.get(ws) !== projectId ||
          !registeredPr(projectId, payload) ||
          guides.get(key)?.attempt ||
          state.daemonStatus.phase !== "running"
        )
          return rejectRepository();
        const changed = () => {
          for (const client of subscribedClients) {
            if (subscriptionsBySocket.get(client) === projectId)
              safeSend(client, { t: "reviewGuide.changed", projectId, repoId, prUrl });
          }
        };
        counters.review_guide_generations += 1;
        const previous = guides.get(key);
        guides.set(key, {
          guide: previous?.guide ?? null,
          freshness: previous?.freshness ?? "unknown",
          outline: null,
          attempt: { id: commandId, status: "generating", error: null, startedAt: now },
        });
        changed();
        safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
        trackTimer(() => {
          const ja = locale === "ja";
          const content = {
            purpose: ja
              ? "再接続時のメッセージ重複を防ぎます。"
              : "Prevent duplicate messages after reconnecting.",
            steps: [
              {
                title: ja ? "オフセットの判定" : "Check the offset",
                reason: ja
                  ? "重複を検出する条件が変わります。"
                  : "This condition determines whether a chunk is a duplicate.",
                refs: [
                  {
                    id: "F1H1",
                    path: guidePath,
                    hunk: 1,
                    side: "old",
                    line: 181,
                    note: ja
                      ? "変更前の比較条件を確認します。"
                      : "Inspect the previous comparison.",
                  },
                ],
              },
            ],
            humanDecisions: [ja ? "欠落時に再同期するか" : "Should a gap trigger a resync?"],
            testFocus: [ja ? "再接続直後の重複送信" : "Replay the last chunk after reconnecting."],
            unreferenced: [{ path: "README.md", reason: "not_mentioned" }],
          };
          guides.set(key, {
            guide: { ...guideRevision, attemptId: commandId, generatedAt: Date.now(), content },
            freshness: "current",
            attempt: null,
            outline: null,
          });
          changed();
        }, 300);
        return;
      }
      case "CreatePullRequest": {
        const thread = state.threads[payload.threadId];
        const title = String(payload.title ?? "").trim();
        if (!thread || !title) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_PR",
            message: "Valid threadId and non-empty PR title are required.",
          });
          return;
        }
        const target = workerRepository(thread.projectId, thread.repoId);
        if (!target || target.kind === "folder") return rejectRepository();
        const gate = checkAdoptionEvidenceGate(thread, target);
        if (!gate.ok) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "EVIDENCE_GATE_BLOCKED",
            message: gate.message,
          });
          return;
        }
        counters.prs_created += 1;
        const prNumber = counters.prs_created;
        const worktree = state.worktrees[thread.id];
        const branchName = worktree?.branchName ?? `ap/${thread.id.slice(-8)}`;
        const pr = {
          threadId: thread.id,
          repoId: target.id,
          prUrl: `${origin}/#pr-${prNumber}`,
          branchName,
          title,
          createdAt: now,
        };
        const existing = state.prs[thread.id] ?? [];
        state.prs[thread.id] = [...existing, pr];

        const seq = broadcastDelta([{ op: "pr.created", pr }]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "UpdateGoalDocument": {
        const project = state.projects[payload.projectId];
        const sections = Array.isArray(payload.sections) ? payload.sections : null;
        if (!project || !sharedContext || !sections) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_GOAL_DOCUMENT",
            message: "Valid projectId and sections array are required.",
          });
          return;
        }
        const existingGoal = sharedContext.docs.goal;
        const currentVersion = existingGoal?.version ?? 0;
        if (
          typeof payload.expectedVersion === "number" &&
          payload.expectedVersion !== currentVersion
        ) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "VERSION_CONFLICT",
            message: `Goal document version mismatch (expected ${payload.expectedVersion}, actual ${currentVersion}).`,
          });
          return;
        }
        const nextDoc = {
          projectId: project.id,
          docName: "goal",
          version: currentVersion + 1,
          sections: sections.map((sec, idx) => ({
            sectionId:
              typeof sec.sectionId === "string" && sec.sectionId.trim().length > 0
                ? sec.sectionId.trim()
                : `goal-${idx + 1}`,
            heading: String(sec.heading ?? "").trim() || "Project Goal",
            body: String(sec.body ?? ""),
          })),
          updatedAt: now,
        };
        sharedContext.docs.goal = nextDoc;
        sharedContext.overallVersion += 1;
        counters.goal_updates += 1;

        const seq = broadcastDelta([
          {
            op: "context.docUpdated",
            doc: nextDoc,
            overallVersion: sharedContext.overallVersion,
          },
        ]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "AppendContextEntry": {
        const project = state.projects[payload.projectId];
        const docName = payload.docName;
        const title = String(payload.title ?? "").trim();
        const body = String(payload.body ?? "").trim();
        if (!project || !sharedContext || !VALID_ENTRY_DOCS.has(docName) || !title || !body) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_CONTEXT_ENTRY",
            message: "Valid projectId, docName, title, and body are required.",
          });
          return;
        }
        const existingDoc = sharedContext.docs[docName];
        const nextDocVersion = (existingDoc?.version ?? 0) + 1;
        sharedContext.overallVersion += 1;
        sharedContext.docs[docName] = {
          projectId: project.id,
          docName,
          version: nextDocVersion,
          sections: existingDoc?.sections ?? [],
          updatedAt: now,
        };
        const entry = {
          id:
            typeof payload.entryId === "string" && payload.entryId.length > 0
              ? payload.entryId
              : nextId("ctx-entry"),
          projectId: project.id,
          docName,
          authorRole: "user",
          sourceThreadId:
            typeof payload.sourceThreadId === "string" && payload.sourceThreadId.length > 0
              ? payload.sourceThreadId
              : null,
          title,
          body,
          versionAdded: nextDocVersion,
          createdAt: now,
        };
        sharedContext.entries.push(entry);
        counters.context_entries_appended += 1;

        const seq = broadcastDelta([
          {
            op: "context.entryAppended",
            entry,
            docVersion: nextDocVersion,
            overallVersion: sharedContext.overallVersion,
          },
        ]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "ReplaceContextSection": {
        const project = state.projects[payload.projectId];
        const docName = payload.docName;
        const sectionId = String(payload.sectionId ?? "").trim();
        const heading = String(payload.heading ?? "").trim();
        const body = String(payload.body ?? "");
        if (
          !project ||
          !sharedContext ||
          (docName !== "goal" && docName !== "architecture") ||
          !sectionId ||
          !heading ||
          typeof payload.expectedVersion !== "number"
        ) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_CONTEXT_SECTION",
            message: "Valid projectId, docName, sectionId, heading, and expectedVersion required.",
          });
          return;
        }
        const existingDoc = sharedContext.docs[docName];
        const currentVersion = existingDoc?.version ?? 0;
        if (payload.expectedVersion !== currentVersion) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "VERSION_CONFLICT",
            message: `Section version conflict on ${docName} (expected ${payload.expectedVersion}, actual ${currentVersion}).`,
          });
          return;
        }
        const existingSections = existingDoc?.sections ?? [];
        const updatedSection = { sectionId, heading, body };
        const foundIdx = existingSections.findIndex((s) => s.sectionId === sectionId);
        const nextSections =
          foundIdx >= 0
            ? existingSections.map((s, i) => (i === foundIdx ? updatedSection : s))
            : [...existingSections, updatedSection];
        const nextDoc = {
          projectId: project.id,
          docName,
          version: currentVersion + 1,
          sections: nextSections,
          updatedAt: now,
        };
        sharedContext.docs[docName] = nextDoc;
        sharedContext.overallVersion += 1;
        counters.context_sections_replaced += 1;

        const seq = broadcastDelta([
          {
            op: "context.docUpdated",
            doc: nextDoc,
            overallVersion: sharedContext.overallVersion,
          },
        ]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "ReviewContextCuration":
      case "RevertContextCuration": {
        const undo = payload.type === "RevertContextCuration";
        const latest = sharedContext?.latestAppliedCuration;
        const proposal = sharedContext?.curationProposals?.find((p) =>
          undo ? p.appliedCurationId === payload.curationId : p.id === payload.proposalId,
        );
        const ack = (seq) => safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        if (
          !proposal ||
          (undo
            ? !latest || latest.id !== payload.curationId || latest.revertedAtVersion !== null
            : proposal.status !== "pending")
        )
          return ack(state.seq);
        if (!undo && payload.decision === "reject") {
          proposal.status = "rejected";
          return ack(broadcastDelta([{ op: "context.curationProposalUpserted", proposal }]));
        }
        const arch = sharedContext.docs.architecture;
        const target = arch.sections.find((s) => s.sectionId === "mcp-socket");
        if (undo ? target?.curationId !== latest.id : target !== undefined)
          return safeSend(ws, {
            t: "command.error",
            commandId,
            code: "VERSION_CONFLICT",
            message: "Architecture changed.",
          });
        const overallVersion = ++sharedContext.overallVersion;
        const entry = sharedContext.entries.find(
          (e) => e.id === proposal.entryRetirements[0].entryId,
        );
        const record = undo
          ? { ...latest, revertedAtVersion: overallVersion }
          : {
              id: "applied-seed",
              proposalId: proposal.id,
              summary: proposal.summary,
              overallVersion,
              createdAt: Date.now(),
              revertedAtVersion: null,
              inverseOps: {
                previousEntries: [entry],
                previousSections: [{ sectionId: "mcp-socket", previous: null }],
              },
            };
        proposal.status = "accepted";
        proposal.appliedCurationId = record.id;
        const restored = undo
          ? record.inverseOps.previousEntries[0]
          : {
              ...entry,
              status: "retired",
              retiredAtVersion: overallVersion,
              retiredReason: "absorbed",
              absorbedInto: proposal.entryRetirements[0].absorbedInto,
            };
        sharedContext.entries = sharedContext.entries.map((e) =>
          e.id === entry.id ? restored : e,
        );
        sharedContext.latestAppliedCuration = record;
        sharedContext.lastRewriteVersion = overallVersion;
        const architecture = {
          ...arch,
          version: arch.version + 1,
          sections: undo
            ? arch.sections.filter((s) => s.sectionId !== "mcp-socket")
            : [
                ...arch.sections,
                ...proposal.sectionUpserts.map((s) => ({ ...s, curationId: record.id })),
              ],
        };
        sharedContext.docs.architecture = architecture;
        return ack(
          broadcastDelta([
            {
              op: "context.curated",
              change: { proposal, record, entries: [restored], architecture, overallVersion },
            },
          ]),
        );
      }

      case "ReviewContextProposal": {
        const decision = payload.decision;
        const proposalIdx =
          sharedContext?.proposals.findIndex((p) => p.id === payload.proposalId) ?? -1;
        if (proposalIdx < 0 || !VALID_PROPOSAL_DECISIONS.has(decision)) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_PROPOSAL",
            message: "Unknown proposalId or invalid decision.",
          });
          return;
        }
        const existingProposal = sharedContext.proposals[proposalIdx];
        if (existingProposal.status !== "pending") {
          safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
          return;
        }
        const nextStatus = decision === "accept" ? "accepted" : "rejected";
        const updatedProposal = {
          ...existingProposal,
          status: nextStatus,
        };
        sharedContext.proposals[proposalIdx] = updatedProposal;
        counters.context_proposals_reviewed += 1;

        const ops = [{ op: "context.proposalUpserted", proposal: updatedProposal }];
        if (decision === "accept") {
          sharedContext.overallVersion += 1;
          if (existingProposal.targetDoc === "architecture") {
            const archDoc = sharedContext.docs.architecture;
            const nextVersion = (archDoc?.version ?? 0) + 1;
            const nextArchDoc = {
              projectId: existingProposal.projectId,
              docName: "architecture",
              version: nextVersion,
              sections: [
                ...(archDoc?.sections ?? []),
                {
                  sectionId: `prop-${existingProposal.id.slice(-6)}`,
                  heading: existingProposal.title,
                  body: existingProposal.body,
                },
              ],
              updatedAt: now,
            };
            sharedContext.docs.architecture = nextArchDoc;
            ops.push({
              op: "context.docUpdated",
              doc: nextArchDoc,
              overallVersion: sharedContext.overallVersion,
            });
          } else {
            const targetDoc = existingProposal.targetDoc;
            const existingDoc = sharedContext.docs[targetDoc];
            const nextDocVersion = (existingDoc?.version ?? 0) + 1;
            sharedContext.docs[targetDoc] = {
              projectId: existingProposal.projectId,
              docName: targetDoc,
              version: nextDocVersion,
              sections: existingDoc?.sections ?? [],
              updatedAt: now,
            };
            const acceptedEntry = {
              id: nextId("ctx-entry"),
              projectId: existingProposal.projectId,
              docName: targetDoc,
              authorRole: "worker",
              sourceThreadId: existingProposal.workerThreadId,
              title: existingProposal.title,
              body: existingProposal.body,
              versionAdded: nextDocVersion,
              createdAt: now,
            };
            sharedContext.entries.push(acceptedEntry);
            ops.push({
              op: "context.entryAppended",
              entry: acceptedEntry,
              docVersion: nextDocVersion,
              overallVersion: sharedContext.overallVersion,
            });
          }
        }

        const seq = broadcastDelta(ops);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "UpdateTaskStatus": {
        const task = state.tasks[payload.taskId];
        if (!task || !VALID_TASK_STATUSES.has(payload.status)) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_TASK",
            message: "Unknown taskId or invalid task status.",
          });
          return;
        }
        const updatedTask = {
          ...task,
          status: payload.status,
          updatedAt: now,
        };
        state.tasks[task.id] = updatedTask;
        counters.task_status_updates += 1;

        const seq = broadcastDelta([{ op: "task.upserted", task: updatedTask }]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "ResumeAutonomousLoop": {
        const project = state.projects[payload.projectId];
        if (!project) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_PROJECT",
            message: "Unknown projectId for ResumeAutonomousLoop.",
          });
          return;
        }
        state.autonomousPaused = false;
        state.autonomousTurnsSinceUser = 0;
        counters.autonomous_resumes += 1;

        const seq = broadcastDelta(
          [
            {
              op: "autonomous.changed",
              paused: false,
              consecutiveTurns: 0,
              maxAutonomousTurns: project.maxAutonomousTurns,
            },
          ],
          project.id,
        );
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "BtwRequested": {
        const project = state.projects[payload.projectId];
        const coord = state.threads[payload.coordinatorThreadId];
        const fromThread =
          payload.fromThreadId !== undefined && payload.fromThreadId !== null
            ? state.threads[payload.fromThreadId]
            : null;
        const text = String(payload.text ?? "").trim();
        if (
          !project ||
          !coord ||
          coord.projectId !== project.id ||
          coord.role !== "coordinator" ||
          (payload.fromThreadId !== undefined &&
            payload.fromThreadId !== null &&
            (!fromThread || fromThread.projectId !== project.id)) ||
          !text
        ) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_BTW",
            message:
              "Valid projectId, coordinator thread in project, and text are required for /btw.",
          });
          return;
        }
        const targetRepo = workerRepository(
          project.id,
          fromThread ? fromThread.repoId : payload.repoId,
        );
        // docs/01 §2.2 の --from は Git の履歴から分岐する。通常の /btw では Workspace を選択できる。
        if (fromThread && (!targetRepo || targetRepo.kind === "folder"))
          return rejectRepository("Stacking requires a Git checkpoint");
        if (payload.repoId !== undefined && payload.repoId !== (targetRepo?.id ?? null))
          return rejectRepository();
        const workerThreadId = nextId("thread-btw");
        const chipId = nextId("btw-chip");
        const engine = VALID_ENGINES.has(payload.engine)
          ? payload.engine
          : project.defaultWorkerEngine;
        const readOnly = Boolean(payload.readOnly);
        const title = text.length > 48 ? `${text.slice(0, 48).trim()}…` : text;
        const workerThread = {
          id: workerThreadId,
          projectId: project.id,
          role: "worker",
          origin: "btw",
          repoId: targetRepo?.id ?? null,
          arenaGroupId: null,
          parentThreadId: payload.fromThreadId ?? coord.id,
          forkFromSeq: null,
          title: readOnly ? `Ask: ${title}` : `BTW: ${title}`,
          preferredEngine: engine,
          preferredModel:
            typeof payload.model === "string" && payload.model.trim().length > 0
              ? payload.model.trim()
              : null,
          preferredEffort:
            typeof payload.effort === "string" && payload.effort.trim().length > 0
              ? payload.effort.trim()
              : null,
          status: "completed",
          readOnly,
          remindAt: null,
          remindNote: null,
          finishSummary: `Completed /btw side-task (${readOnly ? "read-only" : targetRepo?.kind === "folder" ? "Local folder" : targetRepo ? "worktree" : "Workspace"}): ${title}`,
          finishNextSteps: null,
          latestCheckpointSummary: `Completed /btw on ${engine}`,
          latestCheckpointRef: null,
          conflictThreadIds: [],
          revision: 1,
          createdAt: now,
          updatedAt: now,
        };
        const chip = {
          kind: "btwChip",
          id: chipId,
          threadId: coord.id,
          workerThreadId,
          title,
          readOnly,
          engine,
          status: "completed",
        };
        const replyMsgId = nextId("msg-btw");
        const replyMsg = {
          kind: "message",
          id: replyMsgId,
          threadId: workerThreadId,
          turnId: nextId("turn-btw"),
          role: "assistant",
          status: "complete",
          text: `### /btw (${engine}${readOnly ? " · read-only" : ""})\n\nHandled side-task without waking Coordinator: **${text}**`,
          createdAt: now,
        };

        state.threads[workerThreadId] = workerThread;
        state.timeline[workerThreadId] = [replyMsgId];
        state.items[replyMsgId] = replyMsg;
        state.items[chipId] = chip;
        ensureTimelineEntry(coord.id, chipId);
        counters.btw_spawned += 1;

        const ops = [
          { op: "thread.upserted", thread: workerThread },
          { op: "message.started", item: replyMsg },
          { op: "btw.spawned", chip },
        ];
        if (!readOnly && targetRepo && targetRepo.kind !== "folder") {
          const { id: repoId, rootPath: repoRoot, defaultBaseBranch: repoBaseBranch } = targetRepo;
          const wt = {
            threadId: workerThreadId,
            repoId,
            worktreePath: `${repoRoot}/.worktrees/${workerThreadId.slice(-6)}`,
            branchName: `ap/btw-${workerThreadId.slice(-4)}`,
            baseBranch: repoBaseBranch,
            baseCommit: "a1b2c3d4e5f67890",
          };
          state.worktrees[workerThreadId] = wt;
          ops.push({ op: "worktree.created", worktree: wt });
        }

        const seq = broadcastDelta(ops);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "ForkThread": {
        const project = state.projects[payload.projectId];
        const source = state.threads[payload.sourceThreadId];
        if (!project || !source) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_FORK",
            message: "Valid projectId and sourceThreadId are required for /fork.",
          });
          return;
        }
        if (
          payload.fromSeq !== undefined &&
          (typeof payload.fromSeq !== "number" ||
            !Number.isInteger(payload.fromSeq) ||
            payload.fromSeq !== state.seq ||
            !source.latestCheckpointRef)
        ) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_STATE",
            message: `Historical or non-current fromSeq fork (${String(payload.fromSeq)}) is not supported without a matching checkpoint in the Bombadil harness.`,
          });
          return;
        }
        const turn = state.turns[payload.fromTurnId];
        if (
          source.projectId !== project.id ||
          source.role === "chat" ||
          (payload.fromTurnId !== undefined &&
            (turn?.threadId !== source.id ||
              !terminalSeqs.has(turn.id) ||
              payload.fromSeq !== undefined))
        ) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_STATE",
            message: "Invalid fork source",
          });
          return;
        }
        const forkId = nextId("thread-fork");
        const engine = VALID_ENGINES.has(payload.engine) ? payload.engine : source.preferredEngine;
        const title =
          typeof payload.title === "string" && payload.title.trim().length > 0
            ? payload.title.trim()
            : `Fork: ${source.title}`;
        const targetForkRepo = workerRepository(project.id, source.repoId);
        if (source.repoId && !targetForkRepo) return rejectRepository();
        const forkedThread = {
          repoId: targetForkRepo?.id ?? null,
          id: forkId,
          projectId: project.id,
          role: "worker",
          origin: "fork",
          arenaGroupId: null,
          parentThreadId: source.id,
          forkFromSeq: terminalSeqs.get(payload.fromTurnId) ?? payload.fromSeq ?? state.seq,
          title,
          preferredEngine: engine,
          preferredModel: null,
          preferredEffort: null,
          status: "idle",
          remindAt: null,
          remindNote: null,
          finishSummary: null,
          finishNextSteps: null,
          latestCheckpointSummary: `Forked from ${source.title}`,
          latestCheckpointRef: turn
            ? (turn.endCheckpointRef ?? turn.startCheckpointRef)
            : source.latestCheckpointRef,
          conflictThreadIds: [],
          revision: 1,
          createdAt: now,
          updatedAt: now,
        };
        state.threads[forkId] = forkedThread;
        state.timeline[forkId] = [];
        const ops = [{ op: "thread.upserted", thread: forkedThread }];
        if (targetForkRepo && targetForkRepo.kind !== "folder") {
          const wt = {
            threadId: forkId,
            repoId: targetForkRepo.id,
            worktreePath: `${targetForkRepo.rootPath}/.worktrees/${forkId.slice(-6)}`,
            branchName: `ap/fork-${forkId.slice(-4)}`,
            baseBranch: targetForkRepo.defaultBaseBranch,
            baseCommit: "a1b2c3d4e5f67890",
          };
          state.worktrees[forkId] = wt;
          ops.push({ op: "worktree.created", worktree: wt });
        }
        counters.threads_forked += 1;
        const seq = broadcastDelta(ops);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "StartArena": {
        const project = state.projects[payload.projectId];
        const rawEngines = Array.isArray(payload.engines) ? payload.engines : null;
        const allValidEngines =
          rawEngines?.every((e) => typeof e === "string" && VALID_ENGINES.has(e)) ?? false;
        const engines = allValidEngines && rawEngines ? rawEngines : [];
        const uniqueEngines = new Set(engines);
        const prompt = String(payload.prompt ?? "").trim();
        const resolvedSourceThread =
          typeof payload.sourceThreadId === "string" && payload.sourceThreadId.length > 0
            ? state.threads[payload.sourceThreadId]
            : Object.values(state.threads).find(
                (t) => t.projectId === payload.projectId && t.role === "coordinator",
              );
        if (
          !project ||
          !resolvedSourceThread ||
          resolvedSourceThread.projectId !== project.id ||
          !allValidEngines ||
          uniqueEngines.size !== engines.length ||
          engines.length < 2 ||
          engines.length > 4 ||
          !prompt
        ) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_ARENA",
            message:
              "StartArena requires valid projectId, matching source thread, 2-4 distinct valid engines, and prompt.",
          });
          return;
        }
        const arenaId = nextId("arena");
        const title =
          typeof payload.title === "string" && payload.title.trim().length > 0
            ? payload.title.trim()
            : `Arena — ${prompt.slice(0, 32)}`;
        const workerThreadIds = [];
        const ops = [];
        const repositories = projectRepositories(project.id);
        if (
          payload.repoId === undefined &&
          resolvedSourceThread.repoId != null &&
          !repositories.some((repo) => repo.id === resolvedSourceThread.repoId)
        )
          return rejectRepository();
        const gitRepos = repositories.filter((r) => r.kind !== "folder");
        const targetArenaRepo =
          payload.repoId === undefined
            ? (gitRepos.find((r) => r.id === resolvedSourceThread.repoId) ??
              gitRepos.find((r) => r.isPrimary) ??
              gitRepos[0])
            : workerRepository(project.id, payload.repoId);
        if (
          targetArenaRepo?.kind === "folder" ||
          (!targetArenaRepo &&
            (payload.repoId != null || payload.fromSeq !== undefined || payload.baseBranch))
        )
          return rejectRepository();
        if (
          payload.fromSeq !== undefined &&
          workerRepository(project.id, resolvedSourceThread.repoId)?.id !== targetArenaRepo?.id
        )
          return rejectRepository("Historical comparisons must use the source repository");
        const arenaRepoId = targetArenaRepo?.id ?? null;
        const arenaRepoRoot = targetArenaRepo?.rootPath;
        const rawPayloadBaseBranch =
          typeof payload.baseBranch === "string"
            ? payload.baseBranch.trim().replace(/^refs\/heads\//i, "")
            : "";
        const explicitArenaBaseBranch =
          rawPayloadBaseBranch.length > 0 && !rawPayloadBaseBranch.startsWith("-")
            ? rawPayloadBaseBranch
            : "";
        const arenaBaseBranch =
          explicitArenaBaseBranch || targetArenaRepo?.defaultBaseBranch || "main";
        for (const eng of engines) {
          const wid = nextId(`thread-arena-${eng}`);
          workerThreadIds.push(wid);
          const workerThread = {
            id: wid,
            projectId: project.id,
            role: "worker",
            origin: "arena",
            requiresWorktree: !!targetArenaRepo,
            repoId: arenaRepoId,
            arenaGroupId: arenaId,
            parentThreadId: resolvedSourceThread.id,
            forkFromSeq: state.seq,
            title: `${title} (${eng})`,
            preferredEngine: eng,
            preferredModel: null,
            preferredEffort: null,
            status: "completed",
            remindAt: null,
            remindNote: null,
            finishSummary: `${eng} candidate implementation for: ${prompt.slice(0, 64)}`,
            finishNextSteps: null,
            latestCheckpointSummary: !targetArenaRepo
              ? null
              : `Completed candidate patch on ${eng}`,
            latestCheckpointRef: !targetArenaRepo
              ? null
              : `refs/anyprojects/checkpoints/${wid}/end`,
            conflictThreadIds: [],
            revision: 1,
            createdAt: now,
            updatedAt: now,
          };
          const wt = {
            threadId: wid,
            repoId: arenaRepoId,
            worktreePath: `${arenaRepoRoot}/.worktrees/${wid.slice(-6)}`,
            branchName: `ap/arena-${eng}-${wid.slice(-4)}`,
            baseBranch: arenaBaseBranch,
            baseCommit: targetArenaRepo ? "a1b2c3d4e5f67890" : "",
          };
          state.threads[wid] = workerThread;
          state.timeline[wid] = [];
          if (targetArenaRepo) state.worktrees[wid] = wt;
          const turn = completedArenaTurn(workerThread);
          state.turns[turn.id] = turn;
          ops.push({ op: "thread.upserted", thread: workerThread });
          ops.push({ op: "turn.upserted", turn });
          if (targetArenaRepo) ops.push({ op: "worktree.created", worktree: wt });
        }
        const arena = {
          id: arenaId,
          repoId: arenaRepoId,
          projectId: project.id,
          title,
          prompt,
          baseCommit: targetArenaRepo ? "a1b2c3d4e5f67890" : "",
          contextVersion: sharedContext.overallVersion,
          sourceThreadId: resolvedSourceThread.id,
          sourceSeq: state.seq,
          engines,
          workerThreadIds,
          status: "ready",
          winnerThreadId: null,
          createdAt: now,
          updatedAt: now,
        };
        state.arenas[arenaId] = arena;
        ops.push({ op: "arena.upserted", arena });
        counters.arenas_started += 1;

        const seq = broadcastDelta(ops);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "AdoptArenaWinner": {
        const arena = state.arenas[payload.arenaGroupId];
        if (isHidden(arena)) return rejectRepository("Restore this item before continuing.");
        if (!arena?.workerThreadIds.includes(payload.winnerThreadId)) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_ARENA_ADOPT",
            message: "Unknown arenaGroupId or winnerThreadId.",
          });
          return;
        }
        if (arena.status === "adopted" || arena.status === "discarded") {
          safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
          return;
        }
        const winnerHasActiveTurn =
          [...activeTurns.values()].some(
            (entry) => entry.threadId === payload.winnerThreadId && !entry.cancelled,
          ) ||
          Object.values(state.turns).some(
            (t) =>
              t.threadId === payload.winnerThreadId &&
              (t.status === "requested" || t.status === "dispatched" || t.status === "streaming"),
          );
        if (winnerHasActiveTurn) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_STATE",
            message: "Cannot adopt Arena winner while its turn is still active.",
          });
          return;
        }
        const winnerThread = state.threads[payload.winnerThreadId];
        const winnerRepo = winnerThread
          ? workerRepository(winnerThread.projectId, winnerThread.repoId)
          : undefined;
        const arenaGate =
          arena.repoId === null
            ? {
                ok:
                  winnerThread?.status === "completed" &&
                  winnerThread.repoId === null &&
                  payload.strategy !== "pr",
                message: "Select a completed result",
              }
            : checkAdoptionEvidenceGate(winnerThread, winnerRepo);
        if (!arenaGate.ok) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "EVIDENCE_GATE_BLOCKED",
            message: arenaGate.message,
          });
          return;
        }
        const updatedArena = {
          ...arena,
          status: "adopted",
          winnerThreadId: payload.winnerThreadId,
          updatedAt: now,
        };
        state.arenas[arena.id] = updatedArena;
        const ops = [{ op: "arena.upserted", arena: updatedArena }];
        for (const wid of arena.workerThreadIds) {
          if (wid === payload.winnerThreadId) {
            continue;
          }
          cancelActiveTurnsForThread(wid, ops, now);
          const loser = state.threads[wid];
          if (loser) {
            const archived = { ...loser, status: "archived", updatedAt: now };
            state.threads[wid] = archived;
            ops.push({ op: "thread.upserted", thread: archived });
          }
          const loserWt = state.worktrees[wid];
          if (loserWt) {
            delete state.worktrees[wid];
            ops.push({ op: "worktree.removed", threadId: wid, repoId: loserWt.repoId });
          }
        }
        if (payload.strategy === "pr") {
          counters.prs_created += 1;
          const wt = state.worktrees[payload.winnerThreadId];
          const pr = {
            threadId: payload.winnerThreadId,
            repoId: wt?.repoId ?? DEFAULT_FIXTURE.repoId,
            prUrl: `${origin}/#pr-${counters.prs_created}`,
            branchName: wt?.branchName ?? `ap/arena-winner`,
            title: payload.prTitle ?? `Adopt ${arena.title}`,
            createdAt: now,
          };
          state.prs[payload.winnerThreadId] = [...(state.prs[payload.winnerThreadId] ?? []), pr];
          ops.push({ op: "pr.created", pr });
        }
        counters.arenas_adopted += 1;

        const seq = broadcastDelta(ops);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "ArchiveWorkers": {
        const ids = Array.isArray(payload.threadIds) ? payload.threadIds : [];
        const ops = [];
        for (const id of ids) {
          const th = state.threads[id];
          if (
            th &&
            th.projectId === payload.projectId &&
            th.role === "worker" &&
            th.status !== "archived" &&
            th.status !== "running" &&
            th.status !== "awaiting_permission" &&
            th.status !== "queued"
          ) {
            th.status = "archived";
            th.updatedAt = Date.now();
            ops.push({ op: "thread.upserted", thread: { ...th } });
          }
        }
        const seq = ops.length > 0 ? broadcastDelta(ops) : state.seq;
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "DiscardArena": {
        const arena = state.arenas[payload.arenaGroupId];
        if (isHidden(arena)) return rejectRepository("Restore this item before continuing.");
        if (!arena) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_ARENA",
            message: "Unknown arenaGroupId.",
          });
          return;
        }
        if (arena.status === "adopted" || arena.status === "discarded") {
          safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
          return;
        }
        const discarded = {
          ...arena,
          status: "discarded",
          updatedAt: now,
        };
        state.arenas[arena.id] = discarded;
        const ops = [{ op: "arena.upserted", arena: discarded }];
        for (const wid of arena.workerThreadIds) {
          cancelActiveTurnsForThread(wid, ops, now);
          const worker = state.threads[wid];
          if (worker) {
            const archived = { ...worker, status: "archived", updatedAt: now };
            state.threads[wid] = archived;
            ops.push({ op: "thread.upserted", thread: archived });
          }
          const discardedWt = state.worktrees[wid];
          if (discardedWt) {
            delete state.worktrees[wid];
            ops.push({ op: "worktree.removed", threadId: wid, repoId: discardedWt.repoId });
          }
        }
        counters.arenas_discarded += 1;

        const seq = broadcastDelta(ops);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "ScheduleReminder": {
        const thread = state.threads[payload.threadId];
        if (!thread || typeof payload.remindAt !== "number") {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_REMINDER",
            message: "Valid threadId and remindAt timestamp are required.",
          });
          return;
        }
        const hasActiveTurnForThread = [...activeTurns.values()].some(
          (entry) => entry.threadId === thread.id && !entry.cancelled,
        );
        const reminded = {
          ...thread,
          status:
            thread.role === "coordinator" ||
            thread.status === "running" ||
            thread.status === "awaiting_permission" ||
            thread.status === "queued" ||
            hasActiveTurnForThread
              ? thread.status
              : "reminded",
          remindAt: payload.remindAt,
          remindNote:
            typeof payload.note === "string" && payload.note.trim().length > 0
              ? payload.note.trim()
              : null,
          updatedAt: now,
        };
        state.threads[thread.id] = reminded;
        counters.reminders_scheduled += 1;

        const seq = broadcastDelta([{ op: "thread.upserted", thread: reminded }]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "CancelReminder": {
        const thread = state.threads[payload.threadId];
        if (!thread) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_REMINDER",
            message: "Unknown threadId for CancelReminder.",
          });
          return;
        }
        const woke = {
          ...thread,
          status: thread.status === "reminded" ? "idle" : thread.status,
          remindAt: null,
          remindNote: null,
          updatedAt: now,
        };
        state.threads[thread.id] = woke;
        counters.reminders_cancelled += 1;

        const seq = broadcastDelta([{ op: "thread.upserted", thread: woke }]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "AcceptFailover": {
        const suggestion = state.failoverSuggestions[payload.suggestionId];
        if (!suggestion) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_FAILOVER",
            message: "Unknown failover suggestionId.",
          });
          return;
        }
        if (suggestion.status !== "pending") {
          safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
          return;
        }
        const targetEngine = VALID_ENGINES.has(payload.targetEngine)
          ? payload.targetEngine
          : suggestion.suggestedEngine;
        if (
          !targetEngine ||
          !VALID_ENGINES.has(targetEngine) ||
          targetEngine === suggestion.failedEngine ||
          (state.engineCircuits[targetEngine]?.state ?? "closed") !== "closed"
        ) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_FAILOVER",
            message: `Failover target engine ${String(targetEngine)} is not eligible or its circuit is not closed.`,
          });
          return;
        }
        const thread = state.threads[suggestion.threadId];
        if (
          !thread ||
          thread.status === "archived" ||
          thread.preferredEngine !== suggestion.failedEngine
        ) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_STATE",
            message:
              !thread || thread.status === "archived"
                ? "Cannot accept failover for unavailable or archived thread."
                : "Failover suggestion no longer matches thread's current engine.",
          });
          return;
        }
        const hasActiveThreadTurn =
          [...activeTurns.values()].some(
            (entry) => entry.threadId === thread.id && !entry.cancelled,
          ) ||
          Object.values(state.turns).some(
            (t) =>
              t.threadId === thread.id &&
              (t.status === "requested" || t.status === "dispatched" || t.status === "streaming"),
          );
        const accepted = {
          ...suggestion,
          status: "accepted",
          resolvedAt: now,
        };
        state.failoverSuggestions[suggestion.id] = accepted;
        const ops = [{ op: "failover.upserted", suggestion: accepted }];
        if (thread && targetEngine && VALID_ENGINES.has(targetEngine)) {
          const switched = {
            ...thread,
            preferredEngine: targetEngine,
            revision: thread.revision + 1,
            updatedAt: now,
          };
          state.threads[thread.id] = switched;
          ops.push({ op: "thread.upserted", thread: switched });

          if (!hasActiveThreadTurn) {
            const handoverTurnId = nextId("turn-handover");
            const handoverUserId = nextId("msg-user");
            const handoverAsstId = nextId("msg-asst");
            const handoverText = `Failover accepted: switching from ${suggestion.failedEngine} to ${targetEngine}. Continue from the current worktree and latest checkpoint.`;
            const asstText = `Resumed thread on ${targetEngine} via failover handover.`;

            const handoverTurn = {
              id: handoverTurnId,
              threadId: thread.id,
              engineSessionId: `sess-${targetEngine}`,
              triggerKind: "handover",
              trustLevel: "trusted",
              status: "completed",
              ordinal: nextTurnOrdinal(thread.id),
              preambleBlobSha256: null,
              startCheckpointRef: `refs/anyprojects/checkpoints/${thread.id}/${handoverTurnId}-start`,
              endCheckpointRef: `refs/anyprojects/checkpoints/${thread.id}/${handoverTurnId}-end`,
              errorKind: null,
              errorDetail: null,
              startedAt: now,
              endedAt: now + 5,
            };
            const handoverUserMsg = {
              kind: "message",
              id: handoverUserId,
              threadId: thread.id,
              turnId: handoverTurnId,
              role: "user",
              status: "complete",
              text: handoverText,
              createdAt: now,
            };
            const handoverAsstMsg = {
              kind: "message",
              id: handoverAsstId,
              threadId: thread.id,
              turnId: handoverTurnId,
              role: "assistant",
              status: "complete",
              text: asstText,
              createdAt: now + 1,
            };
            state.turns[handoverTurnId] = handoverTurn;
            state.items[handoverUserId] = handoverUserMsg;
            state.items[handoverAsstId] = handoverAsstMsg;
            ensureTimelineEntry(thread.id, handoverUserId);
            ensureTimelineEntry(thread.id, handoverAsstId);
            counters.turns_completed += 1;

            ops.push(
              { op: "message.started", item: handoverUserMsg },
              { op: "message.started", item: handoverAsstMsg },
              { op: "message.completed", id: handoverAsstId, len: asstText.length },
              { op: "turn.upserted", turn: handoverTurn },
            );
          }
        }
        counters.failovers_accepted += 1;

        const seq = broadcastDelta(ops);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "DismissFailover": {
        const suggestion = state.failoverSuggestions[payload.suggestionId];
        if (!suggestion) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_FAILOVER",
            message: "Unknown failover suggestionId.",
          });
          return;
        }
        if (suggestion.status !== "pending") {
          safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
          return;
        }
        const dismissed = {
          ...suggestion,
          status: "dismissed",
          resolvedAt: now,
        };
        state.failoverSuggestions[suggestion.id] = dismissed;
        counters.failovers_dismissed += 1;

        const seq = broadcastDelta([{ op: "failover.upserted", suggestion: dismissed }]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "UpdateProjectSettings": {
        if (payload.permissionMode !== undefined && !isPermissionMode(payload.permissionMode)) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_COMMAND",
            message: "Invalid project permission mode.",
          });
          return;
        }
        const project = state.projects[payload.projectId];
        if (!project) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_PROJECT",
            message: "Unknown projectId for UpdateProjectSettings.",
          });
          return;
        }
        if (
          payload.worktreeSetupScript !== undefined &&
          payload.worktreeSetupScript !== null &&
          typeof payload.worktreeSetupScript !== "string"
        ) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_SETTINGS",
            message: "worktreeSetupScript must be a string or null.",
          });
          return;
        }
        const patch = payload.engineAccountOverrides;
        if (
          patch !== undefined &&
          (!isEngineAccountOverridesPatch(patch) ||
            Object.entries(patch).some(
              ([engine, id]) =>
                id &&
                !state.engineUsage.accounts[engine]?.accounts.some((account) => account.id === id),
            ))
        ) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_INPUT",
            message: "Invalid engineAccountOverrides",
          });
          return;
        }
        const { engineAccountOverrides: current, ...base } = project;
        const engineAccountOverrides = mergeEngineAccountOverrides(current, patch ?? {});
        const updatedProject = {
          ...base,
          ...(engineAccountOverrides ? { engineAccountOverrides } : {}),
          ...(payload.permissionMode !== undefined
            ? { permissionMode: payload.permissionMode }
            : {}),
          ...(typeof payload.autoFailoverEnabled === "boolean"
            ? { autoFailoverEnabled: payload.autoFailoverEnabled }
            : {}),
          ...(Array.isArray(payload.worktreeCopyPaths)
            ? { worktreeCopyPaths: payload.worktreeCopyPaths }
            : {}),
          ...(payload.worktreeSetupScript !== undefined
            ? { worktreeSetupScript: payload.worktreeSetupScript }
            : {}),
          ...(typeof payload.maxConcurrentWorkers === "number"
            ? { maxConcurrentWorkers: payload.maxConcurrentWorkers }
            : {}),
          ...(typeof payload.maxAutonomousTurns === "number"
            ? { maxAutonomousTurns: payload.maxAutonomousTurns }
            : {}),
          ...(payload.slotRouteOverrides
            ? {
                slotRouteOverrides: parseSlotRouteOverrides({
                  ...project.slotRouteOverrides,
                  ...payload.slotRouteOverrides,
                }),
              }
            : {}),
          ...(payload.routingPreset === "balanced" ||
          payload.routingPreset === "speed" ||
          payload.routingPreset === "quality"
            ? { routingPreset: payload.routingPreset }
            : {}),
          ...(typeof payload.requireIndependentReview === "boolean"
            ? { requireIndependentReview: payload.requireIndependentReview }
            : {}),
          ...(typeof payload.autoRepairEnabled === "boolean"
            ? { autoRepairEnabled: payload.autoRepairEnabled }
            : {}),
          ...(payload.maxRepairAttempts === 1 ||
          payload.maxRepairAttempts === 2 ||
          payload.maxRepairAttempts === 3
            ? { maxRepairAttempts: payload.maxRepairAttempts }
            : {}),
          updatedAt: now,
        };
        state.projects[project.id] = updatedProject;
        counters.project_settings_updated += 1;

        const seq = broadcastDelta([{ op: "project.upserted", project: updatedProject }]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "BatchResolvePermissions": {
        if (!Array.isArray(payload.permissionIds) || !VALID_DECISIONS.has(payload.decision)) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_PERMISSION",
            message: "BatchResolvePermissions requires permissionIds array and valid decision.",
          });
          return;
        }
        const ops = resolvePermissionsBatch(payload.permissionIds, payload.decision, now);
        if (ops.length === 0) {
          safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
          return;
        }
        counters.permissions_resolved += ops.filter(
          (entry) => entry.op === "permission.upserted",
        ).length;
        counters.permissions_batch_resolved += 1;
        const seq = broadcastDelta(ops);
        broadcastSystemEvent({
          type: "DaemonDrainChanged",
          status: syncDaemonStatusSnapshot(),
          at: now,
        });
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "CreateSubscription": {
        const project = state.projects[payload.projectId];
        if (!project) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_PROJECT",
            message: "Unknown projectId for CreateSubscription.",
          });
          return;
        }
        const name = String(payload.name ?? "").trim();
        const configErr = validateSubscriptionConfig(payload.config);
        if (!name || configErr) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_SUBSCRIPTION",
            message: configErr ?? "Subscription name is required.",
          });
          return;
        }
        const subscriptionId =
          typeof payload.subscriptionId === "string" && payload.subscriptionId.length > 0
            ? payload.subscriptionId
            : nextId("sub");
        const record = {
          id: subscriptionId,
          projectId: project.id,
          name,
          source: payload.config.source,
          config: payload.config,
          cursorStateJson: null,
          enabled: typeof payload.enabled === "boolean" ? payload.enabled : true,
          trustLevel: resolveSubscriptionTrustLevel(payload.config),
          lastTriggeredAt: null,
          lastError: null,
          createdAt: now,
          updatedAt: now,
        };
        state.subscriptions[subscriptionId] = record;
        counters.subscriptions_created += 1;
        const seq = broadcastDelta([{ op: "subscription.upserted", subscription: record }]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "UpdateSubscription": {
        const existing = state.subscriptions[payload.subscriptionId];
        if (!existing || existing.projectId !== payload.projectId) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_SUBSCRIPTION",
            message: "Unknown subscriptionId.",
          });
          return;
        }
        if (payload.config !== undefined) {
          if (payload.config.source !== existing.source) {
            safeSend(ws, {
              t: "command.error",
              commandId,
              code: "INVALID_SUBSCRIPTION",
              message: "Subscription source cannot change.",
            });
            return;
          }
          const configErr = validateSubscriptionConfig(payload.config);
          if (configErr) {
            safeSend(ws, {
              t: "command.error",
              commandId,
              code: "INVALID_SUBSCRIPTION",
              message: configErr,
            });
            return;
          }
        }
        const nextConfig = payload.config ?? existing.config;
        const updated = {
          ...existing,
          ...(typeof payload.name === "string" && payload.name.trim().length > 0
            ? { name: payload.name.trim() }
            : {}),
          config: nextConfig,
          trustLevel: resolveSubscriptionTrustLevel(nextConfig),
          ...(typeof payload.enabled === "boolean" ? { enabled: payload.enabled } : {}),
          updatedAt: now,
        };
        state.subscriptions[existing.id] = updated;
        counters.subscriptions_updated += 1;
        const seq = broadcastDelta([{ op: "subscription.upserted", subscription: updated }]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "PruneStoppedPrWatch":
      case "DeleteSubscription": {
        const existing = state.subscriptions[payload.subscriptionId];
        if (!existing || existing.projectId !== payload.projectId) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_SUBSCRIPTION",
            message: "Unknown subscriptionId.",
          });
          return;
        }
        if (
          payload.type === "PruneStoppedPrWatch" &&
          (existing.enabled || existing.source !== "github_pr" || !existing.config.oneShot)
        )
          return rejectRepository("Expected a stopped one-shot PR watch");
        delete state.subscriptions[existing.id];
        counters.subscriptions_deleted += 1;
        const seq = broadcastDelta(
          [{ op: "subscription.removed", subscriptionId: existing.id }],
          existing.projectId,
        );
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "TriggerSubscriptionPoll": {
        const existing = state.subscriptions[payload.subscriptionId];
        if (!existing || existing.projectId !== payload.projectId) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_SUBSCRIPTION",
            message: "Unknown subscriptionId.",
          });
          return;
        }
        const updated = {
          ...existing,
          lastTriggeredAt: now,
          lastError: null,
          updatedAt: now,
        };
        state.subscriptions[existing.id] = updated;
        counters.subscription_polls += 1;
        const seq = broadcastDelta([{ op: "subscription.upserted", subscription: updated }]);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "IssueDeviceToken": {
        const deviceName = String(payload.deviceName ?? "").trim();
        if (!deviceName) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_DEVICE",
            message: "deviceName is required.",
          });
          return;
        }
        const scope = VALID_REMOTE_SCOPES.has(payload.scope) ? payload.scope : "supervisor";
        const ttlMs =
          payload.ttlMs === null
            ? null
            : typeof payload.ttlMs === "number" && payload.ttlMs > 0
              ? payload.ttlMs
              : DEFAULT_DEVICE_TOKEN_TTL_MS;
        const token = `apd_${crypto.randomBytes(24).toString("base64url")}`;
        const deviceId = nextId("device");
        const device = {
          id: deviceId,
          deviceName,
          scope,
          tokenPrefix: token.slice(0, DEVICE_TOKEN_PREFIX_LENGTH),
          createdAt: now,
          expiresAt: ttlMs === null ? null : now + ttlMs,
          lastUsedAt: null,
          revokedAt: null,
        };
        state.pairedDevices[deviceId] = device;
        state.deviceTokens[token] = deviceId;
        counters.device_tokens_issued += 1;
        safeSend(ws, {
          t: "device.tokenIssued",
          commandId,
          issued: { device, token },
        });
        safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
        broadcastSystemEvent({ type: "DeviceTokenIssued", device, at: now });
        return;
      }

      case "RevokeDeviceToken": {
        const existing = state.pairedDevices[payload.deviceId];
        if (!existing) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_DEVICE",
            message: "Unknown deviceId.",
          });
          return;
        }
        const revoked = existing.revokedAt !== null ? existing : { ...existing, revokedAt: now };
        state.pairedDevices[existing.id] = revoked;
        counters.device_tokens_revoked += 1;
        for (const client of wss.clients) {
          const ctx = clientAuthContexts.get(client);
          if (ctx?.mode === "remote" && ctx.deviceId === existing.id) {
            try {
              client.close(4403, "Device token revoked");
            } catch {
              // ignore close error
            }
          }
        }
        safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
        broadcastSystemEvent({ type: "DeviceTokenRevoked", device: revoked, at: now });
        return;
      }

      case "ConfigureTailscaleServe": {
        const enabled = Boolean(payload.enabled);
        const nextStatus = {
          ...state.tailscaleStatus,
          serveActive: enabled,
          serveUrl: enabled ? `https://${DEFAULT_FIXTURE.tailscaleDnsName}` : null,
        };
        state.tailscaleStatus = nextStatus;
        counters.tailscale_serve_toggles += 1;
        safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
        broadcastSystemEvent({ type: "TailscaleStatusUpdated", status: nextStatus, at: now });
        return;
      }

      case "IssueMobilePairingTicket": {
        const MAX_PAIRING_TTL_MS = 5 * 60 * 1000;
        const scope = VALID_REMOTE_SCOPES.has(payload.scope) ? payload.scope : "supervisor";
        let ttlMs = MAX_PAIRING_TTL_MS;
        if (payload.ttlMs !== undefined) {
          if (
            typeof payload.ttlMs !== "number" ||
            !Number.isFinite(payload.ttlMs) ||
            payload.ttlMs <= 0 ||
            payload.ttlMs > MAX_PAIRING_TTL_MS
          ) {
            safeSend(ws, {
              t: "command.error",
              commandId,
              code: "INVALID_STATE",
              message: `ttlMs must be a positive finite number no greater than ${MAX_PAIRING_TTL_MS}`,
            });
            return;
          }
          ttlMs = payload.ttlMs;
        }
        const suggestedDeviceName =
          typeof payload.suggestedDeviceName === "string" && payload.suggestedDeviceName.trim()
            ? payload.suggestedDeviceName.trim()
            : "Mobile Companion";
        const qrPayload = {
          v: 1,
          hostId: state.companionStatus.hostId,
          hostName: state.companionStatus.hostName,
          hostPubKey: state.companionStatus.hostPublicKeyBase64Url,
          ticketId: nextId("tkt"),
          ticketSecret: crypto.randomBytes(24).toString("base64url"),
          expiresAt: now + ttlMs,
          suggestedDeviceName,
          scope,
          routes: state.companionStatus.activeRoutes,
        };
        counters.mobile_pairing_tickets_issued += 1;
        safeSend(ws, {
          t: "mobile.pairingTicketIssued",
          commandId,
          qrPayload,
        });
        safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
        return;
      }

      case "ConfigureCompanionTransports": {
        const prev = state.companionConfig;
        const lanEnabled =
          typeof payload.lanEnabled === "boolean" ? payload.lanEnabled : prev.lanEnabled;
        const tailscaleEnabled =
          typeof payload.tailscaleEnabled === "boolean"
            ? payload.tailscaleEnabled
            : prev.tailscaleEnabled;
        const cloudflaredEnabled =
          typeof payload.cloudflaredEnabled === "boolean"
            ? payload.cloudflaredEnabled
            : prev.cloudflaredEnabled;
        const cloudflaredMode =
          payload.cloudflaredMode && typeof payload.cloudflaredMode === "object"
            ? payload.cloudflaredMode.kind === "named"
              ? {
                  kind: "named",
                  auth:
                    payload.cloudflaredMode.auth?.kind === "name"
                      ? { kind: "name", name: String(payload.cloudflaredMode.auth.name ?? "") }
                      : {
                          kind: "token",
                          token: String(payload.cloudflaredMode.auth?.token ?? ""),
                        },
                  publicHostname: String(payload.cloudflaredMode.publicHostname ?? ""),
                  ...(typeof payload.cloudflaredMode.tunnelPort === "number"
                    ? { tunnelPort: payload.cloudflaredMode.tunnelPort }
                    : {}),
                }
              : { kind: "quick" }
            : prev.cloudflaredMode;
        const sleepPolicy =
          payload.sleepPolicy === "ac_only" ||
          payload.sleepPolicy === "always" ||
          payload.sleepPolicy === "off"
            ? payload.sleepPolicy
            : prev.sleepPolicy;

        const lanPort = lanEnabled ? 39810 : null;
        const cloudflaredPublicUrl = cloudflaredEnabled
          ? cloudflaredMode.kind === "named" && cloudflaredMode.publicHostname
            ? `wss://${cloudflaredMode.publicHostname}/ws`
            : "wss://harness-tunnel.trycloudflare.com/ws"
          : null;
        const activeRoutes = [];
        if (lanEnabled) {
          activeRoutes.push({
            kind: "lan",
            wsUrl: `ws://127.0.0.1:${lanPort}/ws`,
            label: "LAN Wi-Fi",
          });
        }
        if (tailscaleEnabled) {
          activeRoutes.push({
            kind: "tailscale",
            wsUrl: `wss://${DEFAULT_FIXTURE.tailscaleDnsName}/ws`,
            label: "Tailscale",
          });
        }
        if (cloudflaredEnabled && cloudflaredPublicUrl) {
          activeRoutes.push({
            kind: "cloudflared",
            wsUrl: cloudflaredPublicUrl,
            label: "Cloudflare Tunnel",
          });
        }
        const anyRemote = lanEnabled || tailscaleEnabled || cloudflaredEnabled;
        const nextCompanion = {
          ...prev,
          lanEnabled,
          lanPort,
          mdnsActive: lanEnabled,
          tailscaleEnabled,
          cloudflaredEnabled,
          cloudflaredMode,
          cloudflaredRunning: cloudflaredEnabled,
          cloudflaredPublicUrl,
          sleepPolicy,
          caffeinateActive: anyRemote && sleepPolicy !== "off",
          activeRoutes,
        };
        state.companionConfig = nextCompanion;
        const publicCompanion =
          nextCompanion.cloudflaredMode?.kind === "named" &&
          nextCompanion.cloudflaredMode.auth?.kind === "token"
            ? {
                ...nextCompanion,
                cloudflaredMode: {
                  ...nextCompanion.cloudflaredMode,
                  auth: { kind: "token", token: "" },
                },
              }
            : nextCompanion;
        state.companionStatus = publicCompanion;
        counters.companion_transports_configured += 1;
        safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
        broadcastSystemEvent({
          type: "CompanionTransportStatusUpdated",
          status: publicCompanion,
          at: now,
        });
        broadcastSystemEvent({
          type: "CompanionRoutesUpdated",
          hostId: publicCompanion.hostId,
          routes: publicCompanion.activeRoutes,
          at: now,
        });
        return;
      }

      case "RegisterPushSubscription": {
        if (
          (payload.platform !== "ios" && payload.platform !== "android") ||
          typeof payload.pushToken !== "string" ||
          payload.pushToken.trim().length === 0
        ) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_INPUT",
            message: "platform and pushToken are required.",
          });
          return;
        }
        const key = authContext.mode === "remote" ? authContext.deviceId : "local";
        state.pushSubscriptions[key] = {
          deviceId: key,
          platform: payload.platform,
          pushToken: payload.pushToken,
          privacyMode: payload.privacyMode === "redacted" ? "redacted" : "summary",
          filter: payload.filter ?? null,
          updatedAt: now,
        };
        counters.push_subscriptions_registered += 1;
        safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
        return;
      }

      case "UnregisterPushSubscription": {
        const key = authContext.mode === "remote" ? authContext.deviceId : "local";
        delete state.pushSubscriptions[key];
        counters.push_subscriptions_unregistered += 1;
        safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
        return;
      }

      case "BeginDaemonDrain": {
        state.daemonStatus = {
          ...syncDaemonStatusSnapshot(),
          phase: "draining",
          drainReason:
            typeof payload.reason === "string" && payload.reason.trim().length > 0
              ? payload.reason.trim()
              : "update",
          drainStartedAt: state.daemonStatus.drainStartedAt ?? now,
          ...(typeof payload.pendingUpdateVersion === "string"
            ? { pendingUpdateVersion: payload.pendingUpdateVersion }
            : {}),
        };
        counters.drains_begun += 1;
        safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
        broadcastSystemEvent({ type: "DaemonDrainChanged", status: state.daemonStatus, at: now });
        return;
      }

      case "CancelDaemonDrain": {
        const {
          drainReason: _r,
          drainStartedAt: _s,
          pendingUpdateVersion: _v,
          ...rest
        } = syncDaemonStatusSnapshot();
        state.daemonStatus = { ...rest, phase: "running" };
        counters.drains_cancelled += 1;
        safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
        broadcastSystemEvent({ type: "DaemonDrainChanged", status: state.daemonStatus, at: now });
        return;
      }

      case "ForceInterruptAndDrain": {
        const ops = [];
        const interruptedThreadIds = new Set();
        for (const entry of [...activeTurns.values()]) {
          interruptedThreadIds.add(entry.threadId);
        }
        for (const threadId of interruptedThreadIds) {
          cancelActiveTurnsForThread(threadId, ops, now);
          const thread = state.threads[threadId];
          if (thread) {
            const nextThread = { ...thread, status: "idle", updatedAt: now };
            state.threads[threadId] = nextThread;
            ops.push({ op: "thread.upserted", thread: nextThread });
          }
        }
        const seq = ops.length > 0 ? broadcastDelta(ops) : state.seq;
        state.daemonStatus = {
          ...syncDaemonStatusSnapshot(),
          phase: "draining",
          drainReason:
            typeof payload.reason === "string" && payload.reason.trim().length > 0
              ? payload.reason.trim()
              : "force_interrupt",
          drainStartedAt: state.daemonStatus.drainStartedAt ?? now,
        };
        counters.drains_forced += 1;
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        broadcastSystemEvent({ type: "DaemonDrainChanged", status: state.daemonStatus, at: now });
        return;
      }

      case "UpdateRepositoryVerificationSpec": {
        const project = state.projects[payload.projectId];
        if (!project) {
          return rejectRepository("Unknown projectId for UpdateRepositoryVerificationSpec.");
        }
        const repo = workerRepository(project.id, payload.repoId);
        if (!repo || repo.kind === "folder") {
          return rejectRepository("Repository not found in project.");
        }
        const commands = Array.isArray(payload.commands) ? payload.commands : [];
        const surfaceGlobs = Array.isArray(payload.surfaceGlobs)
          ? payload.surfaceGlobs
          : [...DEFAULT_VERIFICATION_SURFACE_GLOBS];
        const testGlobs = Array.isArray(payload.testGlobs)
          ? payload.testGlobs
          : [...DEFAULT_TEST_FILE_GLOBS];
        const specHash = computeVerificationSpecHash({
          commands,
          surfaceGlobs,
          testGlobs,
        });
        const spec = {
          repoId: repo.id,
          projectId: project.id,
          commands,
          surfaceGlobs,
          testGlobs,
          specHash,
          updatedAt: now,
        };
        state.verificationSpecs[repo.id] = spec;
        counters.verification_specs_updated += 1;
        const seq = broadcastDelta([{ op: "verificationSpec.upserted", spec }], project.id);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      case "RunVerification": {
        const thread = state.threads[payload.threadId];
        if (!thread || thread.projectId !== payload.projectId) {
          return rejectRepository("Unknown threadId for RunVerification.", "NOT_FOUND");
        }
        const repo = workerRepository(thread.projectId, payload.repoId ?? thread.repoId);
        if (!repo || repo.kind === "folder") {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "UNVERIFIABLE_WORKSPACE",
            message: "Non-Git workspaces cannot run verification.",
          });
          return;
        }
        const spec = state.verificationSpecs[repo.id];
        if (!spec || spec.commands.length === 0) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "VERIFICATION_UNCONFIGURED",
            message: "No verification commands configured for this repository.",
          });
          return;
        }
        const runId = nextId("vrun");
        const checkpointRef =
          thread.latestCheckpointRef ?? `refs/anyprojects/checkpoints/${thread.id}/manual-${runId}`;
        const runningRun = {
          id: runId,
          projectId: thread.projectId,
          repoId: repo.id,
          threadId: thread.id,
          turnId: null,
          checkpointRef,
          baseRef: payload.baseTarget === "remote" ? "refs/remotes/origin/main" : "refs/heads/main",
          baseTarget: payload.baseTarget ?? "local",
          baseSha: "a1b2c3d4e5f67890",
          headTreeHash: `head-${thread.id.slice(-6)}-${runId.slice(-4)}`,
          mergedTreeHash: null,
          verifiedCommitSha: null,
          specHash: spec.specHash,
          requestedScope: "full_adoptable",
          adoptable: false,
          executedCommandIds: [],
          status: "running",
          failureKind: null,
          exitCode: null,
          failedCommandId: null,
          errorKind: null,
          logBlobSha256: null,
          logDigest: null,
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          conflictingFiles: [],
          sandboxMode: "os_sandbox",
          envFingerprint: "darwin-arm64",
          startedAt: now,
          endedAt: null,
        };
        state.verificationRuns[runId] = runningRun;
        counters.verifications_run += 1;
        const seq = broadcastDelta(
          [{ op: "verificationRun.upserted", run: runningRun }],
          thread.projectId,
        );
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });

        trackTimer(() => {
          const completedAt = Date.now();
          const passedRun = {
            ...runningRun,
            mergedTreeHash: `merged-${thread.id.slice(-6)}-${runId.slice(-4)}`,
            verifiedCommitSha: `verified-${thread.id.slice(-6)}-${runId.slice(-4)}`,
            adoptable: true,
            executedCommandIds: spec.commands.map((c) => c.id),
            status: "passed",
            logDigest: `digest-${runId}`,
            endedAt: completedAt,
          };
          state.verificationRuns[runId] = passedRun;
          broadcastDelta([{ op: "verificationRun.upserted", run: passedRun }], thread.projectId);
        }, 40);
        return;
      }

      case "RunWorkspaceVerification": {
        const thread = state.threads[payload.threadId];
        if (!thread || thread.projectId !== payload.projectId) {
          return rejectRepository("Unknown threadId for RunWorkspaceVerification.", "NOT_FOUND");
        }
        if (thread.repoId !== null) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_STATE",
            message: "RunWorkspaceVerification is only for Non-Git workspaces.",
          });
          return;
        }
        const commands = Array.isArray(payload.commands) ? payload.commands : [];
        if (commands.length === 0) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_COMMAND",
            message: "RunWorkspaceVerification requires at least one command.",
          });
          return;
        }
        const runId =
          typeof payload.runId === "string" && payload.runId ? payload.runId : nextId("ws-run");
        const manifestSha256 = computeWorkspaceManifestHash([
          {
            path: "notes/plan.md",
            sha256: "b".repeat(64),
            size: 312,
            executable: false,
          },
        ]);
        const runningRun = {
          id: runId,
          projectId: thread.projectId,
          threadId: thread.id,
          turnId: null,
          manifestSha256,
          fileCount: 1,
          totalBytes: 312,
          commands,
          executedCommandIds: [],
          status: "running",
          exitCode: null,
          failedCommandId: null,
          logBlobSha256: null,
          logDigest: null,
          sandboxMode: "os_sandbox",
          startedAt: now,
          endedAt: null,
        };
        state.workspaceVerificationRuns[runId] = runningRun;
        counters.workspace_verifications_run += 1;
        const seq = broadcastDelta(
          [{ op: "workspaceVerificationRun.upserted", run: runningRun }],
          thread.projectId,
        );
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });

        trackTimer(() => {
          const completedAt = Date.now();
          const passedRun = {
            ...runningRun,
            executedCommandIds: commands.map((c) => c.id),
            status: "passed",
            exitCode: 0,
            logDigest: `digest-${runId}`,
            endedAt: completedAt,
          };
          state.workspaceVerificationRuns[runId] = passedRun;
          broadcastDelta(
            [{ op: "workspaceVerificationRun.upserted", run: passedRun }],
            thread.projectId,
          );
        }, 40);
        return;
      }

      case "ResolveDecision": {
        const decision = state.decisions[payload.decisionId];
        if (!decision) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_DECISION",
            message: "Unknown decisionId.",
          });
          return;
        }
        if (decision.status !== "pending") {
          if (decision.reason === "elicitation") {
            safeSend(ws, { t: "command.ack", commandId, seq: state.seq, ok: true });
            return;
          }
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "DECISION_ALREADY_RESOLVED",
            message: `Decision is already ${decision.status}.`,
          });
          return;
        }
        const chosenOption = decision.options.find((opt) => opt.id === payload.optionId);
        if (!chosenOption) {
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: "INVALID_OPTION",
            message: "Unknown optionId for decision.",
          });
          return;
        }
        const linkedRun =
          state.verificationRuns[decision.sourceRefId] ??
          (decision.evidence?.verificationRunId
            ? state.verificationRuns[decision.evidence.verificationRunId]
            : undefined);
        const serverDerivedSandboxMode =
          linkedRun?.sandboxMode ??
          (decision.kind === "permission" && decision.riskLevel === "critical"
            ? "human_approved_unsandboxed"
            : null);
        const hasCustomNote =
          typeof payload.responseNote === "string" && payload.responseNote.trim().length > 0;
        const recordToDecisionsDoc = payload.recordToDecisionsDoc === true;
        const linkedPlan =
          decision.kind === "plan_approval"
            ? state.executionPlans[decision.sourceRefId]
            : undefined;
        const hasExtraCommands = Boolean(
          linkedPlan?.permissionEnvelope?.extraAllowedCommands?.length ||
            (Array.isArray(payload.extraAllowedCommands) &&
              payload.extraAllowedCommands.length > 0),
        );
        const authCheck = authorizeDecisionResolution({
          scope: authContext.mode === "local" ? "local" : authContext.scope,
          kind: decision.kind,
          decisionReason: decision.reason ?? null,
          serverDerivedSandboxMode,
          hasCustomNote,
          recordToDecisionsDoc,
          hasExtraCommands,
        });
        if (!authCheck.allowed) {
          counters.remote_scope_rejections += 1;
          safeSend(ws, {
            t: "command.error",
            commandId,
            code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
            message: authCheck.reason,
          });
          return;
        }
        if (
          decision.kind === "adopt" &&
          (chosenOption.action === "merge_local" ||
            chosenOption.action === "create_pr" ||
            chosenOption.id === "create_pr" ||
            chosenOption.id === "merge_local")
        ) {
          const thread = decision.threadId ? state.threads[decision.threadId] : undefined;
          const repo = thread ? workerRepository(thread.projectId, thread.repoId) : undefined;
          const gate = checkAdoptionEvidenceGate(thread, repo);
          if (!gate.ok) {
            safeSend(ws, {
              t: "command.error",
              commandId,
              code: "EVIDENCE_GATE_BLOCKED",
              message: gate.message,
            });
            return;
          }
        }
        const resolved = {
          ...decision,
          status: "resolved",
          chosenOptionId: chosenOption.id,
          responseNote: hasCustomNote ? payload.responseNote.trim() : null,
          resolvedAt: now,
        };
        state.decisions[decision.id] = resolved;
        counters.decisions_resolved += 1;
        const decOps = [{ op: "decision.upserted", decision: resolved }];
        if (decision.reason === "elicitation") {
          const linkedElicit = state.elicitations?.[decision.sourceRefId];
          if (linkedElicit && linkedElicit.status === "pending") {
            const declinedElicit = {
              ...linkedElicit,
              status: "declined",
              deliveryStatus: "delivered",
              responseAction: "decline",
              responseContent: null,
              resolvedAt: now,
            };
            state.elicitations[linkedElicit.id] = declinedElicit;
            decOps.push({ op: "elicitation.upserted", elicitation: declinedElicit });
          }
        }
        const seq = broadcastDelta(decOps, decision.projectId ?? CHAT_SCOPE);
        safeSend(ws, { t: "command.ack", commandId, seq, ok: true });
        return;
      }

      default: {
        safeSend(ws, {
          t: "command.error",
          commandId,
          code: "UNSUPPORTED_COMMAND",
          message: `Unsupported command type: ${payload.type}`,
        });
      }
    }
  }

  const wss = new WebSocketServer({ noServer: true });

  wss.on("connection", (ws, req) => {
    counters.ws_connections += 1;
    const reqUrl = new URL(req?.url ?? "/", origin);
    const tokenParam = reqUrl.searchParams.get("token");
    const localTokenParam = reqUrl.searchParams.get(LOCAL_WS_TOKEN_QUERY_PARAM);
    const localTokenHeader = req?.headers?.[LOCAL_WS_TOKEN_HEADER];
    const suppliedLocalToken =
      typeof localTokenHeader === "string" && localTokenHeader.length > 0
        ? localTokenHeader
        : localTokenParam;
    const authHeader = req?.headers?.authorization ?? "";
    const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
    const suppliedToken = tokenParam ?? bearerToken;
    const hostHeader = parseHostHeaderHostname(req?.headers?.host);
    const isRemoteClassification =
      reqUrl.searchParams.get("client") === "mobile" ||
      hasRemoteProxyHeaders(req?.headers) ||
      (hostHeader !== null && !LOOPBACK_HOSTNAMES.has(hostHeader)) ||
      suppliedToken !== null;

    let authContext = LOCAL_AUTH_CONTEXT;
    if (isRemoteClassification) {
      const deviceId = suppliedToken ? state.deviceTokens[suppliedToken] : undefined;
      const device = deviceId ? state.pairedDevices[deviceId] : undefined;
      if (!device || !isPairedDeviceActive(device, Date.now())) {
        counters.remote_auth_rejections += 1;
        ws.close(4401, "Remote authentication required");
        return;
      }
      const updated = { ...device, lastUsedAt: Date.now() };
      state.pairedDevices[device.id] = updated;
      authContext = {
        mode: "remote",
        scope: device.scope,
        deviceId: device.id,
        deviceName: device.deviceName,
      };
    } else if (!timingSafeStringMatch(suppliedLocalToken, localWsToken)) {
      counters.remote_auth_rejections += 1;
      ws.close(4401, "Remote authentication required");
      return;
    }
    clientAuthContexts.set(ws, authContext);
    groupConversations.set(ws, {
      requestId: null,
      activeTurnId: "studio-turn",
      failNextPrompt: true,
      latestTurn: { status: "streaming", errorKind: null },
      messages: [
        { id: "studio-user", role: "user", text: "Release planning", status: "complete" },
        { id: "studio-reply", role: "assistant", text: "…", status: "streaming" },
      ],
    });

    let projectId;
    let login = null;
    ws.on("message", (raw) => {
      try {
        const text = typeof raw === "string" ? raw : raw.toString("utf8");
        const frame = JSON.parse(text);
        if (!frame || typeof frame !== "object" || typeof frame.t !== "string") {
          counters.ws_errors += 1;
          return;
        }
        if (
          authContext.scope === "supervisor" &&
          (frame.t === "requestGroupDispatchReceipt" ||
            frame.t === "requestGroupDetails" ||
            (frame.t === "command" &&
              ["ReleaseProjectIntake", "CancelProjectIntakeReservation"].includes(
                frame.payload?.type,
              )))
        )
          counters.supervisor_group_requests += 1;
        if (frame.t === "requestGroupDispatchReceipt") {
          const reply = { t: "groupDispatchReceipt", requestId: frame.requestId };
          if (authContext.scope === "supervisor") {
            safeSend(ws, { ...reply, ok: false, code: "REMOTE_SCOPE_FORBIDDEN" });
            return;
          }
          const record = state.dispatchReceipts.get(frame.request?.dispatchId);
          if (record && !isDeepStrictEqual(record.request, frame.request))
            safeSend(ws, { ...reply, ok: false, code: "DISPATCH_ID_CONFLICT" });
          else safeSend(ws, { ...reply, ok: true, deliveries: record?.deliveries ?? null });
          return;
        }
        if (frame.t === "requestGroupDetails") {
          if (authContext.scope === "supervisor") return;
          if (frame.coordinator === true) {
            const view = groupConversations.get(ws);
            if (frame.id === state.group.id) {
              view.requestId = frame.requestId;
              sendGroupConversation(ws, view);
            } else if (!frame.id && frame.requestId === view.requestId) view.requestId = null;
            return;
          }
          if (!frame.id) return;
          const doc = {
            repoGroupId: "studio",
            version: 1,
            lastRewriteVersion: 0,
            sections: [],
            updatedAt: Date.now(),
          };
          const p = state.projects[frame.id];
          safeSend(ws, {
            t: "groupDetails",
            requestId: frame.requestId,
            details: {
              closeProposals: ["proj-studio"],
              workers: 0,
              architecture: { ...doc, docName: "architecture" },
              ...(frame.discoveries ? { discoveries: { ...doc, docName: "discoveries" } } : {}),
              ...(p
                ? {
                    project: {
                      id: p.id,
                      repoGroupId: p.repoGroupId ?? null,
                      subscriptions: [],
                      decisions: [],
                      blockers: {
                        threads: 1,
                        intakes: 0,
                        heldIntakes: Object.values(state.intakes).filter(
                          (i) => i.projectId === p.id && i.holdStatus === "held",
                        ).length,
                        dependentReservations: Object.values(state.intakes).filter(
                          (i) =>
                            i.holdStatus === "held" &&
                            i.afterIntakeIds.some(
                              (id) =>
                                state.intakes[id]?.projectId === p.id &&
                                !state.intakes[id]?.settledOutcome,
                            ),
                        ).length,
                        workRequests: 0,
                        decisions: 0,
                        permissions: 0,
                        elicitations: 0,
                        verifications: 0,
                        plans: 0,
                        openArenas: 0,
                        prWatches: 0,
                      },
                    },
                  }
                : {}),
            },
          });
          return;
        }
        if (frame.t === "subscribe") {
          const snapshot = buildSnapshot(frame.projectId, clientAuthContexts.get(ws));
          const reply =
            typeof frame.requestId === "string" &&
            frame.requestId.length > 0 &&
            frame.requestId.length <= 128
              ? { ...snapshot, requestId: frame.requestId }
              : snapshot;
          if (projectId !== snapshot.state.projectId) clearPreview(ws);
          projectId = snapshot.state.projectId;
          counters.ws_subscribes += 1;
          subscribedClients.add(ws);
          subscriptionsBySocket.set(ws, projectId);
          safeSend(ws, reply);
          sendSpaceCatalog(
            ws,
            Object.values(snapshot.state.threadSummaries),
            Object.values(snapshot.state.projects),
          );
          return;
        }
        if (
          frame.t === "requestRepositoryDirectory" ||
          frame.t === "requestPickRepositoryDirectories"
        ) {
          if (
            !subscribedClients.has(ws) ||
            (authContext.mode !== "local" && authContext.scope !== "full")
          )
            return;
          const requestId = frame.requestId;
          if (frame.t === "requestPickRepositoryDirectories") {
            safeSend(ws, {
              t: "repositoryDirectoryPickResult",
              requestId,
              supported: false,
              cancelled: true,
              paths: [],
            });
          } else {
            const path = frame.path || "/fixtures";
            safeSend(ws, {
              t: "repositoryDirectory",
              requestId,
              directory: {
                path,
                parent: path === "/fixtures" ? null : "/fixtures",
                isRepository: !isLocalFolderPath(path),
                folders:
                  path === "/fixtures"
                    ? ["docs", "app"].map((name) => ({ name, path: `/fixtures/${name}` }))
                    : [],
              },
            });
          }
          return;
        }
        if (frame.t === "requestModelCatalog") {
          if (
            !subscribedClients.has(ws) ||
            (authContext.mode !== "local" && authContext.scope !== "full")
          )
            return;
          if (
            frame.threadId &&
            (isHidden(state.threads[frame.threadId]) ||
              state.threads[frame.threadId]?.projectId !== subscriptionsBySocket.get(ws))
          )
            return;
          if (!VALID_ENGINES.has(frame.engine)) return;
          const catalog = options.modelCatalog ?? {
            codex: {
              models: [
                { id: "test-pro", label: "Test Pro", efforts: ["low", "high"] },
                { id: "test-mini", label: "Test Mini" },
              ],
            },
            antigravity: {
              models: [
                { id: "gemini-4-neon-high", label: "Gemini Neon (High)" },
                { id: "test-neon-high", label: "Test Neon (High)" },
                { id: "test-neon-low", label: "Test Neon (Low)" },
              ],
            },
            grok: { models: [{ id: "test-fast", label: "Test Fast" }] },
          };
          safeSend(ws, {
            t: "modelCatalog",
            requestId: frame.requestId,
            catalog: { [frame.engine]: catalog[frame.engine] },
          });
          return;
        }
        if (frame.t === "requestCommandCatalog") {
          if (
            !subscribedClients.has(ws) ||
            (authContext.mode !== "local" && authContext.scope !== "full")
          )
            return;
          if (
            frame.threadId &&
            (isHidden(state.threads[frame.threadId]) ||
              state.threads[frame.threadId]?.projectId !== subscriptionsBySocket.get(ws))
          )
            return;
          if (!VALID_ENGINES.has(frame.engine)) return;
          const isCodex = frame.engine === "codex";
          const commandCatalog = options.commandCatalog ?? {
            [frame.engine]: {
              commands: [
                {
                  name: isCodex ? "$create-pr" : "create-pr",
                  trigger: isCodex ? "$create-pr" : "/create-pr",
                  kind: "skill",
                  source: "user",
                  description: "Create a pull request from the current branch",
                },
                {
                  name: "compact",
                  trigger: "/compact",
                  kind: "command",
                  source: "builtin",
                  description: "Summarize conversation history to free context window",
                },
                {
                  name: "review",
                  trigger: "/review",
                  kind: "command",
                  source: "builtin",
                  description: "Review pending changes",
                },
              ],
            },
          };
          safeSend(ws, {
            t: "commandCatalog",
            requestId: frame.requestId,
            catalog: { [frame.engine]: commandCatalog[frame.engine] },
          });
          return;
        }
        if (frame.t === "releaseArenaPreview") {
          if (previews.get(ws)?.requestId === frame.requestId) clearPreview(ws);
          return;
        }
        if (frame.t === "requestArenaPreview" && authContext.mode === "local") {
          clearPreview(ws);
          const { arenaId, requestId } = frame;
          const arena = state.arenas[arenaId];
          const candidates =
            arena?.projectId === subscriptionsBySocket.get(ws) &&
            arenaId === DEFAULT_FIXTURE.seedArenaId &&
            arena?.status === "ready"
              ? [DEFAULT_FIXTURE.seedArenaClaudeId, DEFAULT_FIXTURE.seedArenaCodexId].map(
                  (threadId) => ({ threadId, worktreePath: path.join(SAMPLE_DIR, threadId) }),
                )
              : [];
          const session = new ArenaPreviewSession(requestId, arenaId, candidates);
          previews.set(ws, session);
          void session.start().then((results) => {
            if (previews.get(ws) !== session) return;
            safeSend(ws, {
              t: "arenaPreview",
              arenaId,
              requestId,
              previews: results.map((result) => ({
                ...result,
                modifiedAt: state.threads[result.threadId].updatedAt,
              })),
            });
          });
          return;
        }
        if (frame.t === "requestBody") {
          counters.ws_body_requests += 1;
          const item = state.items[frame.mid];
          if (item?.kind === "message" && canReadMessage(ws, item)) {
            safeSend(ws, { t: "body", mid: item.id, text: item.text });
          }
          return;
        }
        if (frame.t === "privileged.request") return handlePrivileged(ws, frame);
        if (frame.t === "engineAuth.request") {
          const reply = { t: "engineAuth.result", requestId: frame.requestId, ok: true };
          if (authContext.mode !== "local") {
            safeSend(ws, { ...reply, ok: false, failure: "forbidden" });
            return;
          }
          if (!isEngineAuthAction(frame.action)) {
            safeSend(ws, { ...reply, ok: false, failure: "unsupported" });
            return;
          }
          const { kind, engine } = frame.action;
          if (kind.endsWith("_account")) {
            const { accountId, label } = frame.action;
            const usage = state.engineUsage;
            const group = usage.accounts[engine];
            const fail = (failure) => safeSend(ws, { ...reply, ok: false, failure });
            if (!group.supportsMultiple) return fail("unsupported");
            if (login?.engine === engine) return fail("in_progress");
            const target = group.accounts.find((a) => a.id === accountId);
            if (kind === "create_account") {
              if (group.accounts.length >= ENGINE_ACCOUNT_LIMIT)
                return fail("account_limit_reached");
              const id = crypto.randomUUID();
              group.accounts.push({
                id,
                label,
                isDefault: false,
                profilePath: `engine-accounts/${engine}/${id}`,
                authState: "login_required",
              });
              group.activeAccountId = id;
            } else if (!target) return fail("account_not_found");
            else if (kind === "rename_account") target.label = label;
            else if (kind === "select_account") group.activeAccountId = accountId;
            else {
              group.accounts = group.accounts.filter((a) => a.id !== accountId);
              if (group.activeAccountId === accountId) group.activeAccountId = "default";
            }
            const active = group.accounts.find((a) => a.id === group.activeAccountId);
            Object.assign(usage.auth[engine], {
              profilePath: active.profilePath,
              state: active.authState,
            });
            usage.updatedAt = Date.now();
            broadcastSystemEvent({ type: "EngineUsageUpdated", usage, at: usage.updatedAt });
            safeSend(ws, reply);
            return;
          }
          if (kind === "start")
            login = {
              sessionId: "fixture",
              engine,
              state: ENGINE_LOGIN[engine] === "input" ? "awaiting_input" : "awaiting_browser",
              purpose: "engine_login",
              hostName: "Test host",
              requestedBy: "local",
              startedAt: Date.now(),
              expiresAt: Date.now() + 600000,
              authorizationUrl: loginUrls[engine],
              ...(engine === "codex" ? { userCode: "DEMO-1234" } : {}),
            };
          if (kind === "submit" && login?.state !== "awaiting_input") {
            safeSend(ws, { ...reply, ok: false, failure: "input_unavailable" });
            return;
          }
          if (login && (kind === "submit" || kind === "cancel")) {
            const { authorizationUrl: _url, userCode: _code, ...view } = login;
            login = null;
            safeSend(ws, {
              ...reply,
              session: {
                ...view,
                state: kind === "submit" ? "succeeded" : "cancelled",
                verified: kind === "submit",
              },
            });
          } else safeSend(ws, { ...reply, session: login });
          return;
        }
        if (frame.t === "requestEngineBinaryUpdate") {
          const binaries = state.engineUsage.binaries;
          const error =
            !subscriptionsBySocket.has(ws) ||
            (authContext.mode !== "local" && authContext.scope !== "full")
              ? "forbidden"
              : state.safeMode.active
                ? "safe_mode"
                : frame.engine !== undefined && !Object.hasOwn(binaries, frame.engine)
                  ? "unsupported"
                  : undefined;
          safeSend(ws, {
            t: "engineBinaryUpdateResult",
            requestId: frame.requestId,
            ok: !error,
            error,
          });
          if (error) return;
          const targets = (
            frame.engine ? [binaries[frame.engine]] : Object.values(binaries)
          ).filter((item) => !item.updating && item.selfUpdateSupported);
          const publish = () =>
            broadcastSystemEvent({
              type: "EngineUsageUpdated",
              usage: state.engineUsage,
              at: Date.now(),
            });
          for (const item of targets) item.updating = true;
          publish();
          setTimeout(() => {
            for (const item of targets) {
              item.updating = false;
              item.lastCheckedAt = Date.now();
            }
            publish();
          }, 600).unref();
          return;
        }
        if (frame.t === "requestEngineUsage") {
          safeSend(ws, {
            t: "engineUsage",
            requestId: typeof frame.requestId === "string" ? frame.requestId : "usage",
            usage: state.engineUsage,
          });
          return;
        }
        if (frame.t === "requestRoutingOutcomes") {
          const { requestId, projectId } = frame;
          const subscribed = subscriptionsBySocket.get(ws) === projectId;
          const project = state.projects[projectId];
          safeSend(ws, {
            t: "routingOutcomes",
            requestId,
            projectId,
            summary:
              subscribed && project && !isHidden(project) ? routingOutcomes(projectId) : null,
          });
          return;
        }
        if (frame.t === "requestProjectInstructions") {
          const { requestId } = frame;
          if (authContext.mode !== "local" && authContext.scope !== "full") {
            counters.remote_scope_rejections += 1;
            safeSend(ws, {
              t: "projectInstructions",
              requestId,
              ok: false,
              code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
            });
            return;
          }
          const subscribed = subscriptionsBySocket.get(ws);
          const project = state.projects[frame.projectId];
          if (subscribed !== frame.projectId || !project || isHidden(project)) {
            safeSend(ws, { t: "projectInstructions", requestId, ok: false, code: "NOT_FOUND" });
            return;
          }
          safeSend(ws, {
            t: "projectInstructions",
            requestId,
            ok: true,
            projectId: frame.projectId,
            repositories: Object.values(state.repositories)
              .filter((repo) => repo.projectId === frame.projectId)
              .map((repo) => ({
                repoId: repo.id,
                available: true,
                files: [
                  { path: "AGENTS.md", byteSize: 2048 },
                  { path: "CLAUDE.md", byteSize: 640 },
                  { path: ".gemini/GEMINI.md", byteSize: 320 },
                ],
                skills: [{ root: ".agents/skills", names: ["release-check", "ui-review"] }],
                skillsTruncated: false,
              })),
          });
          return;
        }
        if (frame.t === "requestVerificationCatalog") {
          const { requestId, threadId } = frame;
          safeSend(ws, {
            t: "verificationCatalog",
            requestId,
            catalog: {
              repoId: frame.repoId ?? DEFAULT_FIXTURE.repoId,
              threadId,
              source: threadId ? "worker" : "main",
              hasHarness: true,
              tla: [
                {
                  id: "sample",
                  title: "Turn lifecycle",
                  states: 2,
                  steps: 1,
                  invariants: ["AtMostOnce"],
                  chartPath: "verification/tla/sample/out/chart.mmd",
                  reportPath: "verification/tla/sample/out/report.md",
                },
              ],
              lean: [],
              ui: [],
              boundaries: [],
            },
          });
          return;
        }
        if (frame.t === "requestVerificationArtifact") {
          const { requestId, path } = frame;
          safeSend(ws, {
            t: "verificationArtifact",
            requestId,
            path,
            content: path.endsWith("chart.mmd")
              ? '---\ntitle: "Turn lifecycle"\n---\nstateDiagram-v2\ns0: Ready\ns1: Complete\n[*] --> s0\ns0 --> s1: Finish\nclass s1 teal'
              : "# Turn lifecycle\n\n## Rules that hold\nAtMostOnce",
          });
          return;
        }
        if (frame.t === "requestReviewGuide" || frame.t === "requestReviewGuideFile") {
          const { requestId, repoId, prUrl, path } = frame;
          const allowed = registeredPr(subscriptionsBySocket.get(ws), frame);
          const result = allowed
            ? (guides.get(guideKey(frame)) ?? {
                guide: null,
                attempt: null,
                outline: null,
                freshness: "unknown",
              })
            : null;
          if (frame.t === "requestReviewGuideFile") {
            if (result?.guide && path === guidePath) counters.review_guide_patches += 1;
            safeSend(ws, {
              t: "reviewGuideFile",
              requestId,
              repoId,
              prUrl,
              path,
              result:
                result?.guide && path === guidePath
                  ? { ...guideRevision, patch: guidePatch, truncated: false }
                  : null,
            });
          } else {
            if (result) counters.review_guide_reads += 1;
            if (frame.refresh && result?.guide) result.freshness = "stale";
            safeSend(ws, { t: "reviewGuide", requestId, repoId, prUrl, result });
          }
          return;
        }
        if (frame.t === "requestDiff") {
          counters.ws_diff_requests += 1;
          const targetThreadId =
            typeof frame.threadId === "string" && frame.threadId.length > 0
              ? frame.threadId
              : DEFAULT_FIXTURE.coordinatorThreadId;
          safeSend(ws, {
            t: "diff",
            ...(typeof frame.requestId === "string" ? { requestId: frame.requestId } : {}),
            diff: {
              ...buildDeterministicDiff(targetThreadId),
              scope: frame.scope ?? "all",
              availableScopes:
                targetThreadId === DEFAULT_FIXTURE.workerThreadId
                  ? ["all", "latest_turn", "since_last_review"]
                  : ["all"],
              ...(frame.scope === "latest_turn" && targetThreadId === DEFAULT_FIXTURE.workerThreadId
                ? {
                    files: [
                      {
                        path: "src/auth.ts",
                        status: "added",
                        binary: false,
                        additions: 200,
                        deletions: 0,
                        patch: [
                          "@@ -0,0 +1,200 @@",
                          ...Array.from({ length: 200 }, (_, i) => `+// token example ${i + 1}`),
                        ].join("\n"),
                      },
                    ],
                  }
                : {}),
              ...(frame.scope === "since_last_review" ? { files: [] } : {}),
            },
          });
          return;
        }
        if (frame.t === "clientPresence") {
          return;
        }
        if (frame.t === "media.issueTicket") {
          const requestId = String(frame.requestId ?? nextId("media-req"));
          const target = frame.target;
          if (!target || typeof target !== "object" || target.kind !== "artifact") {
            safeSend(ws, {
              t: "mediaError",
              requestId,
              code: "INVALID_REQUEST",
              message: "Unsupported media ticket target",
            });
            return;
          }
          const artifact = state.mediaArtifacts[target.artifactId];
          if (!artifact) {
            safeSend(ws, {
              t: "mediaError",
              requestId,
              code: "NOT_FOUND",
              message: "Media artifact not found",
            });
            return;
          }
          if (artifact.availability === "evicted") {
            safeSend(ws, {
              t: "mediaError",
              requestId,
              code: "EVICTED",
              message: "Media artifact evicted",
            });
            return;
          }
          const artProject = artifact.projectId ? state.projects[artifact.projectId] : null;
          const artThread = state.threads[artifact.threadId];
          if (isHidden(artProject) || isHidden(artThread)) {
            safeSend(ws, {
              t: "mediaError",
              requestId,
              code: "HIDDEN",
              message: "Media artifact belongs to a hidden project or thread",
            });
            return;
          }
          const expiresAt = Date.now() + MEDIA_TICKET_TTL_MS;
          const ticket = signMediaTicket({
            kind: authContext.mode === "remote" ? "remote" : "local",
            ...(authContext.mode === "remote" ? { deviceId: authContext.deviceId } : {}),
            bootEpoch: state.epoch,
            targetKind: "artifact",
            targetId: artifact.id,
            exp: expiresAt,
          });
          const reqHostHeader = req?.headers?.host;
          const baseHttpOrigin =
            typeof reqHostHeader === "string" && reqHostHeader.length > 0
              ? `http://${reqHostHeader}`
              : origin;
          const url = `${baseHttpOrigin}/media/${encodeURIComponent(artifact.id)}?ticket=${encodeURIComponent(ticket)}`;
          counters.media_tickets_issued += 1;
          safeSend(ws, {
            t: "mediaTicket",
            requestId,
            url,
            expiresAt,
          });
          return;
        }
        if (frame.t === "media.listHistory") {
          const requestId = String(frame.requestId ?? nextId("media-hist"));
          const threadId = typeof frame.threadId === "string" ? frame.threadId : "";
          const beforeCreatedAt =
            typeof frame.beforeCreatedAt === "number" ? frame.beforeCreatedAt : Infinity;
          const limit =
            typeof frame.limit === "number" && frame.limit > 0 ? Math.min(frame.limit, 100) : 50;
          const items = Object.values(state.mediaArtifacts)
            .filter((a) => a.threadId === threadId && a.createdAt < beforeCreatedAt)
            .sort((a, b) => b.createdAt - a.createdAt);
          safeSend(ws, {
            t: "mediaHistory",
            requestId,
            artifacts: items.slice(0, limit),
            hasMore: items.length > limit,
          });
          return;
        }
        if (frame.t === "command") {
          handleCommand(ws, String(frame.commandId ?? nextId("cmd")), frame.payload);
          return;
        }
      } catch (err) {
        counters.ws_errors += 1;
        console.error("[harness-server] malformed WS message:", err);
      }
    });

    ws.on("close", () => {
      clearPreview(ws);
      subscribedClients.delete(ws);
    });

    ws.on("error", () => {
      counters.ws_errors += 1;
      clearPreview(ws);
      subscribedClients.delete(ws);
    });
  });

  const server = http.createServer((req, res) => {
    counters.http_requests += 1;
    try {
      const method = (req.method ?? "GET").toUpperCase();
      let url;
      try {
        url = new URL(req.url ?? "/", origin);
      } catch {
        counters.http_errors += 1;
        sendJson(res, 400, { ok: false, error: "Malformed request URL" });
        return;
      }

      let pathname;
      try {
        pathname = decodeURIComponent(url.pathname);
      } catch {
        counters.http_errors += 1;
        sendJson(res, 400, { ok: false, error: "Malformed URL encoding" });
        return;
      }

      if (pathname === "/__harness/health") {
        sendJson(res, 200, {
          ok: true,
          origin,
          wsUrl,
          counters: { ...counters },
        });
        return;
      }

      if (method !== "GET" && method !== "HEAD") {
        sendJson(res, 405, { ok: false, error: "Method Not Allowed" });
        return;
      }

      if (pathname === "/api/space/avatars") {
        sendJson(res, 200, { ok: true, assets: [], slots: {}, variants: {} });
        return;
      }

      if (pathname.startsWith("/media/")) {
        const targetId = pathname.slice("/media/".length);
        if (!targetId || targetId.includes("/")) {
          counters.media_http_rejected += 1;
          sendJson(res, 404, { ok: false, error: "Media target not found" });
          return;
        }
        const ticketToken = url.searchParams.get("ticket");
        const ticket = verifyMediaTicket(ticketToken);
        if (!ticket) {
          counters.media_http_rejected += 1;
          sendJson(res, 401, { ok: false, error: "Invalid or missing media ticket" });
          return;
        }
        if (
          typeof ticket.exp !== "number" ||
          Date.now() > ticket.exp ||
          ticket.bootEpoch !== state.epoch ||
          ticket.targetId !== targetId
        ) {
          counters.media_http_rejected += 1;
          sendJson(res, 403, { ok: false, error: "Expired or mismatched media ticket" });
          return;
        }
        const mediaHostHeader = parseHostHeaderHostname(req.headers.host);
        if (ticket.kind === "local") {
          const isDirectLocalHttp =
            !hasRemoteProxyHeaders(req.headers) &&
            url.searchParams.get("client") !== "mobile" &&
            (mediaHostHeader === null || LOOPBACK_HOSTNAMES.has(mediaHostHeader));
          if (!isDirectLocalHttp) {
            counters.media_http_rejected += 1;
            sendJson(res, 403, {
              ok: false,
              error: "Local media ticket rejected for proxied request",
            });
            return;
          }
        } else if (ticket.kind === "remote") {
          const device = ticket.deviceId ? state.pairedDevices[ticket.deviceId] : undefined;
          if (!device || !isPairedDeviceActive(device, Date.now())) {
            counters.media_http_rejected += 1;
            sendJson(res, 401, { ok: false, error: "Revoked or expired remote device" });
            return;
          }
        } else {
          counters.media_http_rejected += 1;
          sendJson(res, 403, { ok: false, error: "Invalid media ticket principal" });
          return;
        }

        const artifact = state.mediaArtifacts[targetId];
        if (!artifact) {
          counters.media_http_rejected += 1;
          sendJson(res, 404, { ok: false, error: "Media artifact not found" });
          return;
        }
        if (artifact.availability === "evicted") {
          counters.media_http_rejected += 1;
          sendJson(res, 410, { ok: false, error: "Media artifact evicted" });
          return;
        }
        const artProject = artifact.projectId ? state.projects[artifact.projectId] : null;
        const artThread = state.threads[artifact.threadId];
        if (isHidden(artProject) || isHidden(artThread)) {
          counters.media_http_rejected += 1;
          sendJson(res, 403, { ok: false, error: "Media artifact is hidden" });
          return;
        }

        const body = TINY_PNG_BYTES;
        const total = body.length;
        const commonHeaders = {
          "accept-ranges": "bytes",
          "cache-control": "private, no-store",
          "content-security-policy":
            "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
          "content-type": artifact.mimeType,
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
        };

        const rangeHeader = req.headers.range;
        if (typeof rangeHeader === "string" && rangeHeader.trim().length > 0) {
          const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
          if (!match || (match[1] === "" && match[2] === "")) {
            res.writeHead(416, {
              ...commonHeaders,
              "content-range": `bytes */${total}`,
            });
            res.end();
            return;
          }
          let start;
          let end;
          if (match[1] === "") {
            const suffixLen = Number.parseInt(match[2], 10);
            if (!Number.isFinite(suffixLen) || suffixLen <= 0 || total === 0) {
              res.writeHead(416, { ...commonHeaders, "content-range": `bytes */${total}` });
              res.end();
              return;
            }
            start = Math.max(0, total - suffixLen);
            end = total - 1;
          } else {
            start = Number.parseInt(match[1], 10);
            end = match[2] === "" ? total - 1 : Math.min(Number.parseInt(match[2], 10), total - 1);
          }
          if (
            !Number.isFinite(start) ||
            !Number.isFinite(end) ||
            start < 0 ||
            start > end ||
            start >= total
          ) {
            res.writeHead(416, {
              ...commonHeaders,
              "content-range": `bytes */${total}`,
            });
            res.end();
            return;
          }
          const slice = body.subarray(start, end + 1);
          counters.media_http_served += 1;
          res.writeHead(206, {
            ...commonHeaders,
            "content-length": slice.length,
            "content-range": `bytes ${start}-${end}/${total}`,
          });
          if (method === "HEAD") {
            res.end();
            return;
          }
          res.end(slice);
          return;
        }

        counters.media_http_served += 1;
        res.writeHead(200, {
          ...commonHeaders,
          "content-length": total,
        });
        if (method === "HEAD") {
          res.end();
          return;
        }
        res.end(body);
        return;
      }

      if (pathname.startsWith("/assets/")) {
        const assetPath = resolveSafeFilePath(distDir, pathname);
        if (!assetPath || !fs.existsSync(assetPath) || !fs.statSync(assetPath).isFile()) {
          counters.http_404s += 1;
          sendJson(res, 404, { ok: false, error: "Asset not found" });
          return;
        }
        counters.http_assets_served += 1;
        serveStaticFile(res, method, assetPath);
        return;
      }

      if (pathname === "/favicon.ico") {
        const iconPath = resolveSafeFilePath(distDir, pathname);
        if (iconPath && fs.existsSync(iconPath) && fs.statSync(iconPath).isFile()) {
          counters.http_assets_served += 1;
          serveStaticFile(res, method, iconPath);
          return;
        }
        res.writeHead(204);
        res.end();
        return;
      }

      const hostHeader = parseHostHeaderHostname(req.headers.host);
      const isDirectLoopbackHtmlRequest =
        !hasRemoteProxyHeaders(req.headers) &&
        url.searchParams.get("client") !== "mobile" &&
        !url.searchParams.has("token") &&
        (hostHeader === null || LOOPBACK_HOSTNAMES.has(hostHeader));

      const exactPath = pathname === "/" ? null : resolveSafeFilePath(distDir, pathname);
      if (exactPath && fs.existsSync(exactPath) && fs.statSync(exactPath).isFile()) {
        counters.http_assets_served += 1;
        serveStaticFile(res, method, exactPath, isDirectLoopbackHtmlRequest ? localWsToken : null);
        return;
      }

      const indexPath = path.join(distDir, "index.html");
      if (!fs.existsSync(indexPath)) {
        counters.http_errors += 1;
        sendJson(res, 503, {
          ok: false,
          error: "Built web bundle not ready yet (index.html missing)",
        });
        return;
      }

      counters.http_spa_fallbacks += 1;
      serveStaticFile(res, method, indexPath, isDirectLoopbackHtmlRequest ? localWsToken : null);
    } catch (err) {
      counters.http_errors += 1;
      console.error("[harness-server] HTTP handler error:", err);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: "Internal harness error" });
      } else {
        res.end();
      }
    }
  });

  server.on("upgrade", (req, socket, head) => {
    try {
      const url = new URL(req.url ?? "/", origin);
      if (url.pathname !== "/ws") {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    } catch (err) {
      counters.ws_errors += 1;
      console.error("[harness-server] WS upgrade error:", err);
      try {
        socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        socket.destroy();
      } catch {
        // socket already destroyed
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Harness server failed to bind a TCP port");
  }

  origin = `http://${host}:${address.port}`;
  baseWsUrl = `ws://${host}:${address.port}/ws`;
  wsUrl = `${baseWsUrl}?${LOCAL_WS_TOKEN_QUERY_PARAM}=${encodeURIComponent(localWsToken)}`;
  state = createInitialState(origin);

  let closed = false;

  async function close() {
    if (closed) {
      return { ...counters };
    }
    closed = true;

    for (const handle of activeTimers) {
      clearTimeout(handle);
    }
    activeTimers.clear();
    activeTurns.clear();

    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // ignore close errors
      }
    }
    subscribedClients.clear();

    await new Promise((resolve) => {
      wss.close(() => resolve());
    });

    await new Promise((resolve) => {
      server.close(() => resolve());
    });

    return { ...counters };
  }

  return {
    origin,
    baseWsUrl,
    wsUrl,
    localWsToken,
    port: address.port,
    getCounters: () => ({ ...counters }),
    // 画面幅・言語ごとに同じ予約と権限から始める。接続中の再購読では初期化しない。
    resetFixtures() {
      for (const handle of activeTimers) clearTimeout(handle);
      activeTimers.clear();
      activeTurns.clear();
      state = createInitialState(origin);
      terminalSeqs.clear();
      for (const id of Object.keys(state.turns)) terminalSeqs.set(id, state.seq);
    },
    setDistDir: (nextDistDir) => {
      distDir = path.resolve(nextDistDir);
    },
    close,
  };
}

const isDirectRun =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const args = process.argv.slice(2);
  let distDir = path.join(process.cwd(), "apps/web/dist");
  let port = 43199;

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--dist" && args[i + 1]) {
      distDir = args[i + 1];
      i += 1;
    } else if (args[i] === "--port" && args[i + 1]) {
      port = Number.parseInt(args[i + 1], 10);
      i += 1;
    }
  }

  const harness = await startHarnessServer({ distDir, port });
  console.log(
    `[harness-server] listening on ${harness.origin} (ws: ${harness.wsUrl}, dist: ${path.resolve(distDir)})`,
  );

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    const summary = await harness.close();
    console.log(`[harness-server] shutdown (${signal}) counters:`, JSON.stringify(summary));
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.on("SIGHUP", () => {
    void shutdown("SIGHUP");
  });
}
