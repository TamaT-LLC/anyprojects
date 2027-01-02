import type { TrustLevel } from "./domain.js";
import type { EngineId } from "./engines.js";
import type { PermissionEscalationReason } from "./permission-escalation.js";
import type {
  ModelFamily,
  ReviewIndependence,
  RoutingSlot,
  RoutingUpdatePatch,
} from "./routing.js";

/**
 * Phase 7 / 7.5 Evidence Plane, Unified Decision Queue, and Static Execution Plan contracts
 * (docs/05-evidence-and-decision-plane-spec.md).
 *
 * Strictly browser-pure: zero `node:*` imports and zero module-evaluation side effects so
 * `apps/web/vite.config.ts` tree-shaking and browser/mobile bundles remain isomorphic.
 */

export type VerificationNetworkMode = "none" | "loopback" | "full";

export type PlanNodeStage = "contract" | "implement" | "audit";

export type VerificationCommandStage = Exclude<PlanNodeStage, "audit">;

export const DEFAULT_VERIFICATION_NETWORK_MODE: VerificationNetworkMode = "loopback";
export const DEFAULT_VERIFICATION_COMMAND_TIMEOUT_MS = 120_000;
export const MAX_VERIFICATION_COMMAND_TIMEOUT_MS = 600_000;
export const DEFAULT_VERIFICATION_COMMAND_STAGES: readonly VerificationCommandStage[] =
  Object.freeze(["implement"] as const);

export interface VerificationCommandSpec {
  readonly id: string;
  readonly label: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly stages?: readonly VerificationCommandStage[];
  readonly networkMode?: VerificationNetworkMode;
  readonly timeoutMs?: number;
  readonly envAllowlist?: readonly string[];
}

export const DEFAULT_VERIFICATION_SURFACE_GLOBS: readonly string[] = Object.freeze([
  "**/package.json",
  "pnpm-lock.yaml",
  "**/package-lock.json",
  "**/yarn.lock",
  "pnpm-workspace.yaml",
  "**/.npmrc",
  "**/.pnpmfile.cjs",
  "**/tsconfig*.json",
  "**/biome.json*",
  "**/.oxlintrc.json",
  "**/vitest.config.*",
  "**/vitest.workspace.*",
  "**/vite.config.*",
  "**/jest.config.*",
  "**/test-setup.*",
  "**/setupTests.*",
  "**/pyproject.toml",
  "**/pytest.ini",
  "**/setup.cfg",
  "**/tox.ini",
  "**/conftest.py",
  "**/Cargo.toml",
  "**/Cargo.lock",
  "**/.cargo/**",
  "**/build.rs",
  "**/go.mod",
  "**/go.sum",
  "**/pom.xml",
  "**/build.gradle*",
  "**/settings.gradle*",
  "**/gradle.properties",
  "**/Makefile",
  "**/Justfile",
  ".github/**",
  "**/scripts/**",
  "**/tools/**",
] as const);

export const DEFAULT_TEST_FILE_GLOBS: readonly string[] = Object.freeze([
  "**/*.test.*",
  "**/*.spec.*",
  "**/*_test.*",
  "**/test_*.py",
  "**/*Test.java",
  "**/*Tests.java",
  "**/*Test.kt",
  "**/test/**",
  "**/tests/**",
  "**/__tests__/**",
] as const);

export interface RepositoryVerificationSpec {
  readonly repoId: string;
  readonly projectId: string;
  readonly commands: readonly VerificationCommandSpec[];
  readonly surfaceGlobs: readonly string[];
  readonly testGlobs: readonly string[];
  readonly artifactGlobs?: readonly string[];
  readonly specHash: string;
  readonly updatedAt: number;
}

export type VerificationSpecHashInput = Pick<
  RepositoryVerificationSpec,
  "commands" | "surfaceGlobs" | "testGlobs" | "artifactGlobs"
>;

export type VerificationRequestedScope = "contract_partial" | "full_adoptable";

export type VerificationRunStatus =
  | "queued"
  | "awaiting_approval"
  | "running"
  | "passed"
  | "failed"
  | "rejected"
  | "unmergeable"
  | "error"
  | "interrupted";

export type VerificationFailureKind =
  | "command_exit"
  | "timeout"
  | "signal"
  | "locked_tests_touched";

export type VerificationSandboxMode = "os_sandbox" | "human_approved_unsandboxed";

export interface TestDeltaSummary {
  readonly outOfScopePaths?: readonly string[];
  readonly verificationSurfaceTouched: boolean;
  readonly touchedSurfacePaths: readonly string[];
  readonly touchedTestPaths?: readonly string[];
  readonly upstreamLockedTestsTouched: boolean;
  readonly testFilesAdded: number;
  readonly testFilesModified: number;
  readonly testFilesDeleted: number;
  readonly skipMarkersAdded: number;
  readonly skipMarkersRemoved: number;
}

export const EMPTY_TEST_DELTA_SUMMARY: TestDeltaSummary = Object.freeze({
  verificationSurfaceTouched: false,
  touchedSurfacePaths: Object.freeze([] as const),
  upstreamLockedTestsTouched: false,
  testFilesAdded: 0,
  testFilesModified: 0,
  testFilesDeleted: 0,
  skipMarkersAdded: 0,
  skipMarkersRemoved: 0,
});

export type ProofMode = "standard" | "red_green";

export interface RedGreenProof {
  readonly required: boolean;
  readonly satisfied: boolean;
  readonly reproCommandIds: readonly string[];
  readonly reproTestPaths: readonly string[];
  readonly baseSha: string | null;
  readonly redTreeHash: string | null;
  readonly mergedTreeHash: string | null;
  readonly redExitCode: number | null;
  readonly greenExitCode: number | null;
  readonly failureReason?: string | null;
}

export interface VerificationRun {
  readonly id: string;
  readonly projectId: string;
  readonly repoId: string;
  readonly threadId: string;
  readonly turnId: string | null;
  readonly checkpointRef: string;
  readonly baseRef: string | null;
  readonly baseTarget?: "local" | "remote";
  readonly baseSha: string | null;
  readonly headTreeHash: string | null;
  readonly mergedTreeHash: string | null;
  readonly verifiedCommitSha: string | null;
  readonly specHash: string;
  readonly requestedScope: VerificationRequestedScope;
  readonly adoptable: boolean;
  readonly executedCommandIds: readonly string[];
  readonly status: VerificationRunStatus;
  readonly failureKind: VerificationFailureKind | null;
  readonly exitCode: number | null;
  readonly failedCommandId: string | null;
  readonly errorKind: string | null;
  readonly logBlobSha256: string | null;
  readonly logDigest: string | null;
  readonly testDelta: TestDeltaSummary;
  readonly conflictingFiles: readonly string[];
  readonly sandboxMode: VerificationSandboxMode | null;
  readonly envFingerprint: string | null;
  readonly redGreenProof?: RedGreenProof | null;
  readonly harvestWarnings?: readonly string[];
  readonly startedAt: number;
  readonly endedAt: number | null;
}

export type ReviewVerdictKind = "approve" | "request_changes" | "comment";

export type ReviewFindingSeverity = "info" | "warning" | "error" | "critical";

export interface ReviewFinding {
  readonly severity: ReviewFindingSeverity;
  readonly file?: string | null;
  readonly line?: number | null;
  readonly message: string;
  readonly suggestion?: string | null;
}

export interface ReviewVerdict {
  readonly id: string;
  readonly projectId: string;
  readonly repoId: string | null;
  readonly reviewerThreadId: string;
  readonly targetThreadId: string;
  readonly targetTreeHash: string;
  readonly verdict: ReviewVerdictKind;
  readonly independence: ReviewIndependence;
  readonly reviewerFamily: ModelFamily;
  readonly summary: string;
  readonly findings: readonly ReviewFinding[];
  readonly createdAt: number;
}

export type DecisionKind =
  | "plan_approval"
  | "permission"
  | "question"
  | "adopt"
  | "repair_exhausted"
  | "failover"
  | "context_proposal";

export type DecisionStatus = "pending" | "resolved" | "superseded" | "expired";

export type DecisionRiskLevel = "low" | "medium" | "high" | "critical";

export type DecisionDefaultOnIdle = "hold_blocked_continue_others";

export const DEFAULT_DECISION_ON_IDLE: DecisionDefaultOnIdle = "hold_blocked_continue_others";

export interface DecisionOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly consequenceSummary?: string;
  readonly riskLevel: DecisionRiskLevel;
  readonly action?: string;
}

/** 通常の Worker 採用でベースに反映したコミットと、採用したツリーの検証記録。 */
export interface VerifiedAdoption {
  readonly repoId: string;
  readonly verificationRunId: string;
  readonly adoptedCommit: string;
}

export interface DecisionEvidenceRef {
  readonly expectedSubscription?: string;
  readonly proposedChange?: import("./commands.js").ProposedChange;
  readonly sources?: readonly {
    subscriptionId: string;
    sourceKind: string;
    refId: string;
    excerpt: string;
  }[];
  /** この質問が扱った Worker の停止通知。別の停止には回答を引き継がない。 */
  readonly blockedInboxItemIds?: readonly string[];
  readonly verificationRunId?: string | null;
  readonly reviewVerdictId?: string | null;
  readonly baseSha?: string | null;
  readonly headTreeHash?: string | null;
  readonly mergedTreeHash?: string | null;
  readonly filesChanged?: number | null;
  readonly insertions?: number | null;
  readonly deletions?: number | null;
  readonly summary?: string | null;
  readonly planPatch?: ExecutionPlanPendingPatch | null;
  /** `reason: "routing_update_proposal"` の Decision が適用する変更案。 */
  readonly routingPatch?: RoutingUpdatePatch | null;
  readonly adoptedCommitsByRepoId?: Readonly<Record<string, string>> | null;
  readonly verifiedAdoption?: VerifiedAdoption;
  /** `kind: "permission"` の Decision が承認を求めた理由。 */
  readonly escalationReason?: PermissionEscalationReason | null;
}

export interface DecisionBlockingScope {
  readonly blockedThreadIds: readonly string[];
  readonly blockedNodeIds: readonly string[];
  readonly continuingCount: number;
  readonly impactSummary: string;
}

export interface Decision {
  readonly id: string;
  readonly projectId: string | null;
  readonly threadId: string | null;
  readonly kind: DecisionKind;
  readonly status: DecisionStatus;
  readonly trustLevel: TrustLevel;
  readonly sourceRefId: string;
  readonly riskLevel?: DecisionRiskLevel;
  readonly reason?: string | null;
  readonly question: string;
  readonly options: readonly DecisionOption[];
  readonly recommendedOptionId: string | null;
  readonly evidence: DecisionEvidenceRef | null;
  readonly blockingScope: DecisionBlockingScope;
  readonly defaultOnIdle: DecisionDefaultOnIdle;
  readonly chosenOptionId: string | null;
  readonly responseNote: string | null;
  readonly createdAt: number;
  readonly resolvedAt: number | null;
}

export const MAX_PLAN_NODES = 8;
export const MAX_SYNTHESIZED_AUDITS = 6;
export const MAX_TOTAL_PLAN_NODES = MAX_PLAN_NODES + MAX_SYNTHESIZED_AUDITS;
export const MAX_PLAN_DEPTH = 3;

export type ExecutionPlanTemplate = "custom" | "parallel_implement" | "contract_separated";

export type ExecutionPlanStatus =
  | "awaiting_approval"
  | "running"
  | "blocked"
  | "completed"
  | "cancelled";

export type ExecutionPlanNodeStatus =
  | "pending"
  | "ready"
  | "running"
  | "verifying"
  | "verified"
  | "blocked"
  | "failed"
  | "cancelled";

export interface ExtraAllowedCommandRule {
  readonly executable: string;
  readonly argsPrefix: readonly string[];
}

export interface PermissionEnvelope {
  readonly allowedRepoIds: readonly string[];
  readonly allowWorktreeMutations: boolean;
  /** Map from `repoId` to the approved `RepositoryVerificationSpec.specHash`. */
  readonly allowedVerificationSpecHashes: Readonly<Record<string, string>>;
  readonly extraAllowedCommands: readonly ExtraAllowedCommandRule[];
}

export interface ExecutionPlan {
  readonly hold?: boolean;
  readonly id: string;
  readonly projectId: string;
  readonly coordinatorThreadId: string;
  readonly title: string;
  readonly goal: string;
  readonly template: ExecutionPlanTemplate;
  readonly status: ExecutionPlanStatus;
  readonly permissionEnvelope: PermissionEnvelope;
  readonly revision: number;
  readonly planVersion?: 1 | 2;
  readonly linkedPrUrlsByRepoId?: Readonly<Record<string, string>>;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ExecutionPlanNode {
  /** 保留または空き枠待ちの機械修復だけが持つ。レビュー差し戻しとは独立。 */
  readonly pendingRepairRunId?: string | null;
  readonly synthesizedForNodeId?: string | null;
  readonly maxReviewRounds?: number | null;
  readonly reviewRepairRemaining?: number | null;
  readonly rejectedHeadTreeHashes?: readonly string[];
  readonly planId: string;
  readonly nodeId: string;
  readonly stage: PlanNodeStage;
  readonly title: string;
  readonly prompt: string;
  readonly repoId: string;
  readonly dependsOn: readonly string[];
  readonly scopeHints: readonly string[];
  readonly lockUpstreamTests: boolean;
  readonly lockedTestPaths: readonly string[];
  readonly requestedSlot: RoutingSlot | null;
  readonly assignedThreadId: string | null;
  readonly status: ExecutionPlanNodeStatus;
  readonly verifiedRunId: string | null;
  readonly proofMode?: ProofMode;
  readonly reproCommandIds?: readonly string[];
}

export function summarizeExecutionPlan(
  plan: ExecutionPlan,
  nodes: readonly ExecutionPlanNode[],
  inFlight: boolean,
) {
  const audits = nodes.filter((n) => n.synthesizedForNodeId != null && n.status !== "cancelled");
  const hold = plan.hold === true;
  return {
    planId: plan.id,
    status: plan.status,
    hold,
    draining: hold && plan.status === "running" && inFlight,
    approvedShards: audits.filter((n) => n.status === "verified").length,
    totalShards: audits.length,
    usedReviewRounds: Math.max(
      0,
      ...audits.map(
        (n) => (n.maxReviewRounds ?? 0) - (n.reviewRepairRemaining ?? n.maxReviewRounds ?? 0),
      ),
    ),
    maxReviewRounds: Math.max(0, ...audits.map((n) => n.maxReviewRounds ?? 0)),
  } as const;
}

export interface ExecutionPlanPendingPatchNode {
  readonly review?: { readonly maxRounds?: number } | null;
  readonly nodeId: string;
  readonly stage: PlanNodeStage;
  readonly title: string;
  readonly prompt: string;
  readonly repoId?: string | null;
  readonly dependsOn?: readonly string[];
  readonly scopeHints?: readonly string[];
  readonly lockUpstreamTests?: boolean;
  readonly requestedSlot?: RoutingSlot | null;
  readonly proofMode?: ProofMode;
  readonly reproCommandIds?: readonly string[];
}

export interface ExecutionPlanPendingPatch {
  readonly baseRevision: number;
  readonly reason: string;
  readonly addNodes: readonly ExecutionPlanPendingPatchNode[];
  readonly cancelNodeIds: readonly string[];
}

export type IntegrationTrainStatus =
  | "queued"
  | "running"
  | "passed"
  | "failed"
  | "unmergeable"
  | "error"
  | "interrupted"
  | "adopted"
  | "cancelled";

export interface IntegrationTrainMember {
  readonly threadId: string;
  readonly checkpointRef: string;
  readonly headTreeHash?: string | null;
  readonly verificationRunId?: string | null;
  readonly nodeId?: string | null;
  readonly baseSha?: string | null;
}

export interface IntegrationTrain {
  readonly id: string;
  readonly projectId: string;
  readonly repoId: string;
  readonly planId: string | null;
  readonly targetNodeId: string | null;
  readonly members: readonly IntegrationTrainMember[];
  readonly baseTarget?: "local" | "remote";
  readonly baseRef: string | null;
  readonly baseSha: string | null;
  readonly combinedTreeHash: string | null;
  readonly verifiedCommitSha: string | null;
  readonly verificationRunId: string | null;
  readonly specHash: string;
  readonly adoptable: boolean;
  readonly conflictingThreadId: string | null;
  readonly conflictingFiles: readonly string[];
  readonly prUrl: string | null;
  readonly adoptedCommit: string | null;
  readonly status: IntegrationTrainStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface WorkspaceManifestEntry {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly executable: boolean;
}

export type WorkspaceVerificationStatus = Exclude<VerificationRunStatus, "unmergeable">;

export interface WorkspaceVerificationRun {
  readonly id: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string | null;
  readonly manifestSha256: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly commands: readonly VerificationCommandSpec[];
  readonly executedCommandIds: readonly string[];
  readonly status: WorkspaceVerificationStatus;
  readonly exitCode: number | null;
  readonly failedCommandId: string | null;
  readonly logBlobSha256: string | null;
  readonly logDigest: string | null;
  readonly sandboxMode: VerificationSandboxMode | null;
  readonly harvestWarnings?: readonly string[];
  readonly startedAt: number;
  readonly endedAt: number | null;
}

export interface ExecutionPlanFourPointSummary {
  readonly planId: string;
  readonly title: string;
  readonly status: ExecutionPlanStatus;
  readonly goal: string;
  readonly progressLabel: string;
  readonly verifiedCount: number;
  readonly totalCount: number;
  readonly activeStages: readonly PlanNodeStage[];
  readonly blockersLabel: string;
  readonly isBlocked: boolean;
  readonly blockedNodeIds: readonly string[];
  readonly nextDecisionId: string | null;
  readonly nextDecisionQuestion: string | null;
}

export interface RoutingOutcome {
  readonly source?: "verification" | "review";
  readonly firstPassReviewed?: boolean | null;
  readonly finalReviewVerdict?: "approve" | "request_changes" | null;
  readonly targetTreeHash?: string | null;
  readonly reviewCycle?: {
    readonly number: number;
    readonly taskTurnId: string | null;
    readonly turnId: string | null;
    readonly rejectedTrees: readonly string[];
  };
  readonly id: string;
  readonly projectId: string;
  readonly repoId: string | null;
  readonly threadId: string;
  readonly slot: RoutingSlot | string;
  readonly profileId: string;
  readonly engine: EngineId;
  readonly family: ModelFamily;
  readonly firstPassVerified: boolean | null;
  readonly repairAttempts: number;
  readonly finalVerified: boolean | null;
  readonly adopted: boolean;
  readonly arenaGroupId: string | null;
  readonly recordedAt: number;
  /** 実際に応答したモデル。わからなければ `null`、v24 より前の記録では省略される。 */
  readonly actualModel?: string | null;
  readonly actualEffort?: string | null;
  /** 記録時点までに、この Worker のレビューで `request_changes` が出た回数。省略時は 0。 */
  readonly reviewRejectCount?: number;
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Deterministic key-sorted canonical JSON serialization for hashing.
 * Matches `JSON.stringify` semantics for arrays, primitives, and omitted `undefined` fields.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? "null" : serialized;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const item: unknown = value[i];
      parts.push(item === undefined ? "null" : canonicalJsonStringify(item));
    }
    return `[${parts.join(",")}]`;
  }
  const obj = value as Readonly<Record<string, unknown>>;
  const keys = Object.keys(obj).sort(compareCodeUnits);
  const parts: string[] = [];
  for (const key of keys) {
    const fieldValue = obj[key];
    if (fieldValue === undefined) {
      continue;
    }
    parts.push(`${JSON.stringify(key)}:${canonicalJsonStringify(fieldValue)}`);
  }
  return `{${parts.join(",")}}`;
}

function encodeUtf8Bytes(value: string): Uint8Array {
  const len = value.length;
  const out: number[] = [];
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x7f) {
      out.push(code);
    } else if (code <= 0x7ff) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < len ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + (((code - 0xd800) << 10) | (next - 0xdc00));
        out.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f),
        );
        i += 1;
      } else {
        out.push(0xef, 0xbf, 0xbd);
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out.push(0xef, 0xbf, 0xbd);
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(out);
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/** Pure TypeScript FIPS 180-4 SHA-256 hex digest (zero Node or Web Crypto dependencies). */
export function sha256Hex(input: string): string {
  const bytes = encodeUtf8Bytes(input);
  const byteLen = bytes.length;
  const bitLen = byteLen * 8;
  const paddedLen = Math.ceil((byteLen + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[byteLen] = 0x80;

  const bitLenHigh = Math.floor(bitLen / 0x100000000);
  const bitLenLow = bitLen >>> 0;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHigh, false);
  view.setUint32(paddedLen - 4, bitLenLow, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15] ?? 0;
      const w2 = w[i - 2] ?? 0;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return (
    h0.toString(16).padStart(8, "0") +
    h1.toString(16).padStart(8, "0") +
    h2.toString(16).padStart(8, "0") +
    h3.toString(16).padStart(8, "0") +
    h4.toString(16).padStart(8, "0") +
    h5.toString(16).padStart(8, "0") +
    h6.toString(16).padStart(8, "0") +
    h7.toString(16).padStart(8, "0")
  );
}

/**
 * Computes the deterministic SHA-256 hex digest of a repository verification spec
 * (`commands`, `surfaceGlobs`, `testGlobs`) using key-sorted canonical JSON.
 */
export function computeVerificationSpecHash(spec: VerificationSpecHashInput): string {
  const normalized: VerificationSpecHashInput = {
    commands: spec.commands.map((cmd) => ({
      id: cmd.id,
      label: cmd.label,
      executable: cmd.executable,
      args: cmd.args,
      ...(cmd.stages !== undefined ? { stages: cmd.stages } : {}),
      ...(cmd.networkMode !== undefined ? { networkMode: cmd.networkMode } : {}),
      ...(cmd.timeoutMs !== undefined ? { timeoutMs: cmd.timeoutMs } : {}),
      ...(cmd.envAllowlist !== undefined ? { envAllowlist: cmd.envAllowlist } : {}),
    })),
    surfaceGlobs: spec.surfaceGlobs,
    testGlobs: spec.testGlobs,
    ...(spec.artifactGlobs !== undefined ? { artifactGlobs: spec.artifactGlobs } : {}),
  };
  return sha256Hex(canonicalJsonStringify(normalized));
}

/**
 * Computes a deterministic SHA-256 hex digest over Non-Git workspace manifest entries
 * sorted by relative `path` and serialized with `canonicalJsonStringify`.
 */
export function computeWorkspaceManifestHash(entries: readonly WorkspaceManifestEntry[]): string {
  const normalized = [...entries]
    .sort((a, b) => compareCodeUnits(a.path, b.path))
    .map((entry) => ({
      path: entry.path,
      sha256: entry.sha256,
      size: entry.size,
      executable: Boolean(entry.executable),
    }));
  return sha256Hex(canonicalJsonStringify(normalized));
}

const PLAN_STAGE_ORDER: readonly PlanNodeStage[] = ["contract", "implement", "audit"] as const;

const PLAN_DECISION_PRIORITY: Readonly<Record<DecisionKind, number>> = {
  plan_approval: 0,
  permission: 1,
  repair_exhausted: 2,
  question: 3,
  failover: 4,
  adopt: 5,
  context_proposal: 6,
};

/**
 * Pure 4-point ExecutionPlan summary derivation (Goal, Progress, Blockers, Next Decision)
 * per docs/05 §5.4 and AC-753.
 */
export function deriveExecutionPlanFourPointSummary(
  plan: ExecutionPlan,
  nodes: readonly ExecutionPlanNode[],
  pendingDecisions: readonly Decision[],
): ExecutionPlanFourPointSummary {
  const totalCount = nodes.length;
  let verifiedCount = 0;
  const activeStageSet = new Set<PlanNodeStage>();
  const nodeIdSet = new Set<string>();
  const nodeThreadIds = new Set<string>();
  const blockedNodeIdSet = new Set<string>();

  for (const node of nodes) {
    nodeIdSet.add(node.nodeId);
    if (node.assignedThreadId) {
      nodeThreadIds.add(node.assignedThreadId);
    }
    if (node.status === "verified") {
      verifiedCount += 1;
    } else if (
      node.status === "running" ||
      node.status === "verifying" ||
      node.status === "ready"
    ) {
      activeStageSet.add(node.stage);
    } else if (node.status === "blocked" || node.status === "failed") {
      blockedNodeIdSet.add(node.nodeId);
    }
  }

  const activeStages = PLAN_STAGE_ORDER.filter((stage) => activeStageSet.has(stage));

  const relevantPending = pendingDecisions
    .filter((decision) => {
      if (decision.status !== "pending") {
        return false;
      }
      if (decision.sourceRefId === plan.id) {
        return true;
      }
      if (decision.threadId !== null && nodeThreadIds.has(decision.threadId)) {
        return true;
      }
      if (decision.blockingScope.blockedNodeIds.some((nodeId) => nodeIdSet.has(nodeId))) {
        return true;
      }
      return decision.blockingScope.blockedThreadIds.some((threadId) =>
        nodeThreadIds.has(threadId),
      );
    })
    .sort((a, b) => {
      const priorityDiff = PLAN_DECISION_PRIORITY[a.kind] - PLAN_DECISION_PRIORITY[b.kind];
      if (priorityDiff !== 0) {
        return priorityDiff;
      }
      if (a.createdAt !== b.createdAt) {
        return a.createdAt - b.createdAt;
      }
      return compareCodeUnits(a.id, b.id);
    });

  for (const decision of relevantPending) {
    for (const nodeId of decision.blockingScope.blockedNodeIds) {
      if (nodeIdSet.has(nodeId)) {
        const node = nodes.find((n) => n.nodeId === nodeId);
        if (node && node.status !== "verified" && node.status !== "cancelled") {
          blockedNodeIdSet.add(nodeId);
        }
      }
    }
  }

  const blockedNodeIds = nodes
    .map((node) => node.nodeId)
    .filter((nodeId) => blockedNodeIdSet.has(nodeId));

  const nextDecision = relevantPending[0] ?? null;
  const isBlocked =
    plan.status === "blocked" || plan.status === "awaiting_approval" || blockedNodeIds.length > 0;

  let progressLabel: string;
  if (activeStages.length > 0) {
    progressLabel = `${activeStages.join(" + ")} · Verified ${verifiedCount} / ${totalCount}`;
  } else if (plan.status === "completed") {
    progressLabel = `Completed · Verified ${verifiedCount} / ${totalCount}`;
  } else if (plan.status === "cancelled") {
    progressLabel = `Cancelled · Verified ${verifiedCount} / ${totalCount}`;
  } else if (plan.status === "awaiting_approval") {
    progressLabel = `Awaiting approval · Verified ${verifiedCount} / ${totalCount}`;
  } else {
    progressLabel = `Verified ${verifiedCount} / ${totalCount}`;
  }

  let blockersLabel: string;
  if (plan.status === "awaiting_approval") {
    blockersLabel = nextDecision?.question ?? "Awaiting plan approval";
  } else if (plan.status === "blocked" || blockedNodeIds.length > 0) {
    if (nextDecision) {
      blockersLabel = nextDecision.reason ?? nextDecision.question;
    } else if (blockedNodeIds.length > 0) {
      blockersLabel = `Blocked nodes: ${blockedNodeIds.join(", ")}`;
    } else {
      blockersLabel = "Blocked awaiting intervention";
    }
  } else if (plan.status === "completed") {
    blockersLabel = "Completed";
  } else if (plan.status === "cancelled") {
    blockersLabel = "Cancelled";
  } else if (nextDecision) {
    blockersLabel = nextDecision.blockingScope.impactSummary || nextDecision.question;
  } else {
    blockersLabel = "Running autonomously (no blockers)";
  }

  return {
    planId: plan.id,
    title: plan.title,
    status: plan.status,
    goal: plan.goal,
    progressLabel,
    verifiedCount,
    totalCount,
    activeStages,
    blockersLabel,
    isBlocked,
    blockedNodeIds,
    nextDecisionId: nextDecision?.id ?? null,
    nextDecisionQuestion: nextDecision?.question ?? null,
  };
}
