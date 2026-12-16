import type { TrustLevel } from "./domain.js";
import type { EngineId } from "./engines.js";
import type { ModelFamily, ReviewIndependence, RoutingSlot } from "./routing.js";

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
  readonly specHash: string;
  readonly updatedAt: number;
}

export type VerificationSpecHashInput = Pick<
  RepositoryVerificationSpec,
  "commands" | "surfaceGlobs" | "testGlobs"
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
  readonly verificationSurfaceTouched: boolean;
  readonly touchedSurfacePaths: readonly string[];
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
  readonly startedAt: number;
  readonly endedAt: number | null;
}

export type ReviewVerdictKind = "approve" | "request_changes" | "comment";

export type ReviewFindingSeverity = "info" | "warning" | "error" | "critical";

export interface ReviewFinding {
  readonly severity: ReviewFindingSeverity | string;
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

export interface DecisionEvidenceRef {
  readonly verificationRunId?: string | null;
  readonly reviewVerdictId?: string | null;
  readonly baseSha?: string | null;
  readonly headTreeHash?: string | null;
  readonly mergedTreeHash?: string | null;
  readonly filesChanged?: number | null;
  readonly insertions?: number | null;
  readonly deletions?: number | null;
  readonly summary?: string | null;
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
  readonly id: string;
  readonly projectId: string;
  readonly coordinatorThreadId: string;
  readonly title: string;
  readonly goal: string;
  readonly template: ExecutionPlanTemplate;
  readonly status: ExecutionPlanStatus;
  readonly permissionEnvelope: PermissionEnvelope;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ExecutionPlanNode {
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
}

export interface RoutingOutcome {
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
  };
  return sha256Hex(canonicalJsonStringify(normalized));
}
