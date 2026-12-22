import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import type { Readable } from "node:stream";
import {
  CHAT_SCOPE,
  isAbsolutePreviewPath,
  isHidden,
  MEDIA_TICKET_TTL_MS,
  type MediaArtifact,
  type MediaErrorCode,
  type MediaTicketTarget,
  type RemoteAuthContext,
} from "@anyprojects/contracts";

import type { OrchestratorState } from "../orchestrator/state-machine.js";

// アーカイブ済み Worker の成果物のみ閲覧可能。作業ツリーや差分には適用しない。
export function isMediaTargetHidden(
  state: OrchestratorState,
  kind: MediaTicketTarget["kind"],
  projectId: string | null,
  threadId: string,
): boolean {
  const thread = state.threads[threadId];
  if (
    isHidden(thread) &&
    !(
      kind === "artifact" &&
      thread?.role === "worker" &&
      thread.library?.status === "archived" &&
      thread.projectId === projectId &&
      state.projects[thread.projectId]
    )
  ) {
    return true;
  }
  if (thread && isHidden(state.projects[thread.projectId])) {
    return true;
  }
  if (projectId !== null && projectId !== CHAT_SCOPE && isHidden(state.projects[projectId])) {
    return true;
  }
  return false;
}

export type MediaTicketPrincipal =
  | { readonly kind: "local"; readonly bootEpoch: string }
  | { readonly kind: "remote"; readonly deviceId: string };

export interface MediaTicketClaims {
  readonly v: 1;
  readonly principal: MediaTicketPrincipal;
  readonly targetKind: MediaTicketTarget["kind"];
  readonly targetId: string;
  readonly sha256: string;
  readonly fileVersion?: string;
  readonly preferMp4: boolean;
  readonly exp: number;
  readonly threadId?: string;
  readonly repoId?: string | null;
  readonly projectId?: string;
  readonly path?: string;
}

export interface MediaTicketSignInput {
  readonly principal: MediaTicketPrincipal;
  readonly target: MediaTicketTarget;
  readonly sha256: string;
  readonly fileVersion?: string;
  readonly threadId?: string;
  readonly nowMs?: number;
  readonly ttlMs?: number;
}

export type MediaTicketVerifyResult =
  | { readonly ok: true; readonly claims: MediaTicketClaims }
  | { readonly ok: false; readonly reason: "malformed" | "invalid_signature" | "expired" };

export interface MediaResolvedTarget {
  readonly ok: true;
  readonly filePath?: string;
  readonly fd?: number;
  readonly openHandle?: () => Promise<FileHandle>;
  readonly openReadStream?: (range?: { readonly start: number; readonly end: number }) => Readable;
  readonly readRange?: (offset: number, length: number) => Promise<Uint8Array>;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly fileVersion?: string;
  readonly projectId: string | null;
  readonly threadId: string;
  readonly transcoded?: boolean;
  readonly transcodeStatus?: "native" | "transcoded" | "transcode_unavailable";
  readonly retain: () => () => void;
}

export type MediaResolveResult =
  | MediaResolvedTarget
  | {
      readonly ok: false;
      readonly code: MediaErrorCode;
      readonly message: string;
    };

export interface MediaHistoryPage {
  readonly artifacts: readonly MediaArtifact[];
  readonly hasMore: boolean;
}

/**
 * Dependency-injection backend interface used by `WsGateway` for both direct HTTP `/media/:targetId`
 * delivery and E2EE 32 KiB chunk streaming (`MediaCasStore` + `DiffBlobRegistry` + `MediaTranscoder`,
 * or unit-test stubs).
 */
export interface MediaGatewayBackend {
  resolveTarget(
    authContext: RemoteAuthContext,
    target: MediaTicketTarget,
    options?: { readonly preferMp4?: boolean; readonly fileVersion?: string },
  ): Promise<MediaResolveResult> | MediaResolveResult;
  listHistory?(
    threadId: string,
    beforeCreatedAt?: number,
    limit?: number,
  ):
    | Promise<MediaHistoryPage | readonly MediaArtifact[]>
    | MediaHistoryPage
    | readonly MediaArtifact[];
  isHiddenTarget?(projectId: string | null, threadId: string): Promise<boolean> | boolean;
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const SHA256_BYTES = 32;

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function parsePrincipal(value: unknown): MediaTicketPrincipal | null {
  if (!isPlainObject(value)) {
    return null;
  }
  if (value["kind"] === "local" && isNonEmptyString(value["bootEpoch"])) {
    return { kind: "local", bootEpoch: value["bootEpoch"] };
  }
  if (value["kind"] === "remote" && isNonEmptyString(value["deviceId"])) {
    return { kind: "remote", deviceId: value["deviceId"] };
  }
  return null;
}

function parseClaims(raw: unknown): MediaTicketClaims | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  if (raw["v"] !== 1) {
    return null;
  }
  const principal = parsePrincipal(raw["principal"]);
  if (!principal) {
    return null;
  }
  const targetKind = raw["targetKind"];
  if (targetKind !== "project_file" && targetKind !== "artifact" && targetKind !== "diff_blob") {
    return null;
  }
  const targetId = raw["targetId"];
  const sha256 = raw["sha256"];
  const preferMp4 = raw["preferMp4"];
  const exp = raw["exp"];
  if (
    !isNonEmptyString(targetId) ||
    !isNonEmptyString(sha256) ||
    typeof preferMp4 !== "boolean" ||
    typeof exp !== "number" ||
    !Number.isFinite(exp)
  ) {
    return null;
  }
  const threadId = raw["threadId"];
  const repoId = raw["repoId"];
  const path = raw["path"];
  const projectId = raw["projectId"];
  const fileVersion = raw["fileVersion"];
  if (
    fileVersion !== undefined &&
    (!isNonEmptyString(fileVersion) || !/^[a-f0-9]{64}$/.test(fileVersion))
  )
    return null;
  if (
    targetKind === "project_file" &&
    (!isNonEmptyString(projectId) ||
      !isNonEmptyString(path) ||
      !isAbsolutePreviewPath(path) ||
      targetId !== getMediaTicketTargetId({ kind: "project_file", projectId, path }))
  )
    return null;
  if (
    (threadId !== undefined && !isNonEmptyString(threadId)) ||
    (repoId !== undefined && repoId !== null && typeof repoId !== "string") ||
    (path !== undefined && typeof path !== "string")
  ) {
    return null;
  }
  if (targetKind === "diff_blob" && !isNonEmptyString(threadId)) {
    return null;
  }
  return {
    v: 1,
    principal,
    targetKind,
    targetId,
    sha256,
    preferMp4,
    exp,
    ...(threadId !== undefined ? { threadId } : {}),
    ...(repoId !== undefined ? { repoId } : {}),
    ...(fileVersion !== undefined ? { fileVersion } : {}),
    ...(isNonEmptyString(projectId) ? { projectId } : {}),
    ...(path !== undefined ? { path } : {}),
  };
}

/** Resolves the `targetId` string bound into URL paths and HMAC ticket claims. */
export function getMediaTicketTargetId(target: MediaTicketTarget): string {
  if (target.kind === "project_file")
    return createHash("sha256")
      .update(JSON.stringify([target.projectId, target.path]))
      .digest("hex");
  return target.kind === "artifact" ? target.artifactId : target.blobOid;
}

/** Reconstructs the `MediaTicketTarget` from verified HMAC ticket claims. */
export function reconstructMediaTicketTarget(claims: MediaTicketClaims): MediaTicketTarget {
  if (claims.targetKind === "project_file")
    return {
      kind: "project_file",
      projectId: claims.projectId ?? "",
      path: claims.path ?? "",
      ...(claims.preferMp4 ? { preferMp4: true } : {}),
    };
  if (claims.targetKind === "artifact") {
    return {
      kind: "artifact",
      artifactId: claims.targetId,
      ...(claims.preferMp4 ? { preferMp4: true } : {}),
    };
  }
  return {
    kind: "diff_blob",
    threadId: claims.threadId ?? "",
    blobOid: claims.targetId,
    ...(claims.repoId !== undefined ? { repoId: claims.repoId } : {}),
    ...(claims.path !== undefined ? { path: claims.path } : {}),
  };
}

/**
 * Per-boot 256-bit HMAC-SHA256 media ticket signer and constant-time verifier.
 * Binds `principal`, `targetKind`, `targetId`, `sha256`, `preferMp4`, and `exp`.
 */
export class MediaTicketSigner {
  private readonly secret: Buffer;
  private readonly defaultTtlMs: number;
  private readonly now: () => number;

  constructor(options?: {
    readonly secret?: Buffer;
    readonly defaultTtlMs?: number;
    readonly now?: () => number;
  }) {
    if (options?.secret !== undefined) {
      if (options.secret.length < 32) {
        throw new Error("MediaTicketSigner secret must be at least 32 bytes");
      }
      this.secret = Buffer.from(options.secret);
    } else {
      this.secret = randomBytes(32);
    }
    this.defaultTtlMs = options?.defaultTtlMs ?? MEDIA_TICKET_TTL_MS;
    this.now = options?.now ?? Date.now;
  }

  sign(input: MediaTicketSignInput): { readonly token: string; readonly expiresAt: number } {
    const nowMs = input.nowMs ?? this.now();
    const ttlMs = input.ttlMs ?? this.defaultTtlMs;
    const expiresAt = nowMs + ttlMs;
    const targetId = getMediaTicketTargetId(input.target);
    const threadId = input.target.kind === "diff_blob" ? input.target.threadId : input.threadId;
    const claims: MediaTicketClaims = {
      v: 1,
      principal: input.principal,
      targetKind: input.target.kind,
      targetId,
      sha256: input.sha256,
      ...(input.fileVersion ? { fileVersion: input.fileVersion } : {}),
      ...(input.target.kind === "project_file"
        ? { projectId: input.target.projectId, path: input.target.path }
        : {}),
      preferMp4: input.target.kind !== "diff_blob" ? Boolean(input.target.preferMp4) : false,
      exp: expiresAt,
      ...(threadId !== undefined && threadId.length > 0 ? { threadId } : {}),
      ...(input.target.kind === "diff_blob" && input.target.repoId !== undefined
        ? { repoId: input.target.repoId }
        : {}),
      ...(input.target.kind === "diff_blob" && input.target.path !== undefined
        ? { path: input.target.path }
        : {}),
    };
    const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
    const sig = createHmac("sha256", this.secret).update(payloadB64).digest();
    return {
      token: `${payloadB64}.${sig.toString("base64url")}`,
      expiresAt,
    };
  }

  verify(token: string, nowMs = this.now()): MediaTicketVerifyResult {
    const dotIdx = token.indexOf(".");
    if (dotIdx <= 0 || dotIdx !== token.lastIndexOf(".")) {
      return { ok: false, reason: "malformed" };
    }
    const payloadB64 = token.slice(0, dotIdx);
    const sigB64 = token.slice(dotIdx + 1);
    if (!BASE64URL_RE.test(payloadB64) || !BASE64URL_RE.test(sigB64)) {
      return { ok: false, reason: "malformed" };
    }
    const sigBuf = Buffer.from(sigB64, "base64url");
    if (sigBuf.length !== SHA256_BYTES) {
      return { ok: false, reason: "invalid_signature" };
    }
    const expectedSig = createHmac("sha256", this.secret).update(payloadB64).digest();
    if (sigBuf.length !== expectedSig.length || !timingSafeEqual(sigBuf, expectedSig)) {
      return { ok: false, reason: "invalid_signature" };
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    } catch {
      return { ok: false, reason: "malformed" };
    }
    const claims = parseClaims(parsedJson);
    if (!claims) {
      return { ok: false, reason: "malformed" };
    }
    if (nowMs >= claims.exp) {
      return { ok: false, reason: "expired" };
    }
    return { ok: true, claims };
  }
}
