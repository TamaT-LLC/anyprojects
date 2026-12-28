import { describe, expect, it } from "vitest";
import type { ClientCommandPayload, Command } from "./commands.js";
import { CHAT_SCOPE, type DiffFileEntry } from "./domain.js";
import type {
  DomainEvent,
  MediaArtifactsEvictedEvent,
  MediaArtifactsRecordedEvent,
} from "./events.js";
import {
  computeVerificationSpecHash,
  type RepositoryVerificationSpec,
  type VerificationRun,
  type WorkspaceVerificationRun,
} from "./evidence.js";
import {
  ALLOWED_MEDIA_MIME_TYPES,
  canAutoLoadMediaArtifact,
  classifyMediaMimeType,
  DEFAULT_MEDIA_CAS_QUOTA_BYTES,
  DEFAULT_VERIFICATION_ARTIFACT_GLOBS,
  type DeliveryTransport,
  MAX_ARTIFACTS_PER_SOURCE,
  MAX_AUDIO_ARTIFACT_BYTES,
  MAX_E2EE_MEDIA_CHUNK_BYTES,
  MAX_IMAGE_ARTIFACT_BYTES,
  MAX_IMAGE_PIXELS,
  MAX_MOBILE_IMAGE_CACHE_BYTES,
  MAX_MOBILE_VIDEO_BYTES,
  MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE,
  MAX_SOURCE_TOTAL_ARTIFACT_BYTES,
  MAX_VIDEO_ARTIFACT_BYTES,
  MEDIA_TICKET_TTL_MS,
  type MediaArtifact,
  type MediaDeliveryMode,
  type MediaErrorCode,
  type MediaSourceRef,
  type MediaTicketTarget,
  MIN_MEDIA_FREE_DISK_BYTES,
  maxBytesForMediaKind,
} from "./media.js";
import type {
  ClientFrame,
  ProjectionOp,
  ServerFrame,
  WorkspaceProjectionSnapshot,
} from "./protocol.js";
import {
  isClientFrameAllowedForAuthContext,
  LOCAL_AUTH_CONTEXT,
  type RemoteAuthContext,
} from "./remote.js";

describe("Phase 9 Media Artifact contracts", () => {
  it("exposes exact quota, size, chunk, and glob constants", () => {
    expect(MAX_IMAGE_ARTIFACT_BYTES).toBe(15 * 1024 * 1024);
    expect(MAX_AUDIO_ARTIFACT_BYTES).toBe(100 * 1024 * 1024);
    expect(MAX_VIDEO_ARTIFACT_BYTES).toBe(100 * 1024 * 1024);
    expect(MAX_IMAGE_PIXELS).toBe(64_000_000);
    expect(MAX_ARTIFACTS_PER_SOURCE).toBe(20);
    expect(MAX_SOURCE_TOTAL_ARTIFACT_BYTES).toBe(250 * 1024 * 1024);
    expect(DEFAULT_MEDIA_CAS_QUOTA_BYTES).toBe(5 * 1024 * 1024 * 1024);
    expect(MIN_MEDIA_FREE_DISK_BYTES).toBe(2 * 1024 * 1024 * 1024);
    expect(MEDIA_TICKET_TTL_MS).toBe(5 * 60 * 1_000);
    expect(MAX_E2EE_MEDIA_CHUNK_BYTES).toBe(32 * 1024);
    expect(MAX_MOBILE_VIDEO_BYTES).toBe(48 * 1024 * 1024);
    expect(MAX_MOBILE_IMAGE_CACHE_BYTES).toBe(32 * 1024 * 1024);
    expect(MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE).toBe(50);
    expect(DEFAULT_VERIFICATION_ARTIFACT_GLOBS).toEqual([
      "test-results/**/*.{png,jpg,jpeg,webp,gif,avif,mp4,webm,mov}",
      "playwright-report/data/**/*.{png,jpg,jpeg,webp,mp4,webm}",
      "artifacts/**/*.{png,jpg,jpeg,webp,mp4,webm}",
    ]);
  });

  it("classifies allowed MIME types, excludes SVG in v1, and maps per-kind byte limits", () => {
    expect(ALLOWED_MEDIA_MIME_TYPES).toHaveLength(16);
    expect(ALLOWED_MEDIA_MIME_TYPES).not.toContain("image/svg+xml");

    expect(classifyMediaMimeType("image/png")).toBe("image");
    expect(classifyMediaMimeType("IMAGE/JPEG")).toBe("image");
    expect(classifyMediaMimeType("image/webp; charset=utf-8")).toBe("image");
    expect(classifyMediaMimeType("image/gif")).toBe("image");
    expect(classifyMediaMimeType("image/avif")).toBe("image");

    expect(classifyMediaMimeType("video/mp4")).toBe("video");
    expect(classifyMediaMimeType("video/webm")).toBe("video");
    expect(classifyMediaMimeType("video/quicktime")).toBe("video");

    expect(classifyMediaMimeType("audio/mpeg")).toBe("audio");
    expect(classifyMediaMimeType("audio/wav")).toBe("audio");
    expect(classifyMediaMimeType("audio/ogg")).toBe("audio");
    expect(classifyMediaMimeType("audio/mp4")).toBe("audio");
    expect(classifyMediaMimeType("audio/flac")).toBe("audio");
    expect(classifyMediaMimeType("audio/aac")).toBe("audio");
    expect(classifyMediaMimeType("audio/aiff")).toBe("audio");
    expect(classifyMediaMimeType("audio/webm")).toBe("audio");

    expect(classifyMediaMimeType("image/svg+xml")).toBeNull();
    expect(classifyMediaMimeType("application/octet-stream")).toBeNull();
    expect(classifyMediaMimeType("")).toBeNull();

    expect(maxBytesForMediaKind("image")).toBe(MAX_IMAGE_ARTIFACT_BYTES);
    expect(maxBytesForMediaKind("audio")).toBe(MAX_AUDIO_ARTIFACT_BYTES);
    expect(maxBytesForMediaKind("video")).toBe(MAX_VIDEO_ARTIFACT_BYTES);
  });

  it("enforces INV-MED-003 via canAutoLoadMediaArtifact", () => {
    expect(canAutoLoadMediaArtifact({ trustLevel: "trusted", availability: "available" })).toBe(
      true,
    );
    expect(canAutoLoadMediaArtifact({ trustLevel: "trusted", availability: "evicted" })).toBe(
      false,
    );

    expect(canAutoLoadMediaArtifact({ trustLevel: "untrusted", availability: "available" })).toBe(
      false,
    );
    expect(
      canAutoLoadMediaArtifact(
        { trustLevel: "untrusted", availability: "available" },
        new Set(["art-1"]),
      ),
    ).toBe(false);
    expect(
      canAutoLoadMediaArtifact(
        { trustLevel: "untrusted", availability: "available" },
        new Set(["art-1"]),
        "art-2",
      ),
    ).toBe(false);
    expect(
      canAutoLoadMediaArtifact(
        { trustLevel: "untrusted", availability: "available" },
        new Set(["art-1"]),
        "art-1",
      ),
    ).toBe(true);
    expect(
      canAutoLoadMediaArtifact(
        { trustLevel: "untrusted", availability: "evicted" },
        new Set(["art-1"]),
        "art-1",
      ),
    ).toBe(false);
  });

  it("preserves exact VerificationSpec hash when artifactGlobs is omitted and changes hash when specified", () => {
    const baseSpec = {
      commands: [{ id: "test", label: "pnpm test", executable: "pnpm", args: ["test"] }],
      surfaceGlobs: ["package.json"],
      testGlobs: ["**/*.test.ts"],
    };

    const legacyHash = computeVerificationSpecHash(baseSpec);
    const sameWithoutGlobs: Parameters<typeof computeVerificationSpecHash>[0] = {
      ...baseSpec,
    };
    const sameHash = computeVerificationSpecHash(sameWithoutGlobs);
    const withArtifactGlobsHash = computeVerificationSpecHash({
      ...baseSpec,
      artifactGlobs: DEFAULT_VERIFICATION_ARTIFACT_GLOBS,
    });

    expect(sameHash).toBe(legacyHash);
    expect(withArtifactGlobsHash).not.toBe(legacyHash);
    expect(withArtifactGlobsHash).toHaveLength(64);
  });

  it("allows media.* frames across local, supervisor, and full auth contexts", () => {
    const supervisorCtx: RemoteAuthContext = {
      mode: "remote",
      scope: "supervisor",
      deviceId: "dev-sup",
      deviceName: "iPhone Supervisor",
    };
    const fullCtx: RemoteAuthContext = {
      mode: "remote",
      scope: "full",
      deviceId: "dev-full",
      deviceName: "iPad Full",
    };

    const target: MediaTicketTarget = { kind: "artifact", artifactId: "art-1" };
    const diffTarget: MediaTicketTarget = {
      kind: "diff_blob",
      threadId: "th-1",
      repoId: "repo-1",
      blobOid: "abc123",
      path: "shot.png",
    };
    const frames: readonly ClientFrame[] = [
      { t: "media.issueTicket", requestId: "r1", target },
      { t: "media.issueTicket", requestId: "r2", target: diffTarget },
      { t: "media.open", requestId: "r3", artifactId: "art-1", preferMp4: true },
      { t: "media.readChunk", requestId: "r4", transferId: "tr-1", offset: 0, length: 32_768 },
      { t: "media.close", transferId: "tr-1" },
      {
        t: "media.listHistory",
        requestId: "r5",
        threadId: "th-1",
        beforeCreatedAt: 999,
        limit: 25,
      },
    ];

    for (const frame of frames) {
      expect(isClientFrameAllowedForAuthContext(frame, LOCAL_AUTH_CONTEXT)).toBe(true);
      expect(isClientFrameAllowedForAuthContext(frame, supervisorCtx)).toBe(true);
      expect(isClientFrameAllowedForAuthContext(frame, fullCtx)).toBe(true);
    }
  });

  it("typechecks extended Phase 9 domain, command, event, and protocol shapes", () => {
    const source: MediaSourceRef = { kind: "repository_verification", runId: "run-1" };
    const artifact: MediaArtifact = {
      id: "art-1",
      projectId: "proj-1",
      repoId: "repo-1",
      threadId: "th-1",
      source,
      kind: "image",
      relativePath: "test-results/failure.png",
      label: "Failure screenshot",
      mimeType: "image/png",
      byteLength: 2048,
      sha256: "a".repeat(64),
      width: 1280,
      height: 720,
      trustLevel: "trusted",
      availability: "available",
      createdAt: 1_000,
    };
    const transport: DeliveryTransport = "e2ee";
    const deliveryMode: MediaDeliveryMode = transport === "e2ee" ? "e2ee_chunk" : "direct_http";
    const errCode: MediaErrorCode = "FORBIDDEN";
    expect(deliveryMode).toBe("e2ee_chunk");
    expect(errCode).toBe("FORBIDDEN");

    const diffFile: DiffFileEntry = {
      path: "docs/diagram.png",
      status: "modified",
      additions: 0,
      deletions: 0,
      binary: true,
      oldBlobOid: "1".repeat(40),
      newBlobOid: "2".repeat(40),
      patch: "",
    };
    expect(diffFile.newBlobOid).toBe("2".repeat(40));

    const spec: RepositoryVerificationSpec = {
      repoId: "repo-1",
      projectId: "proj-1",
      commands: [],
      surfaceGlobs: [],
      testGlobs: [],
      artifactGlobs: DEFAULT_VERIFICATION_ARTIFACT_GLOBS,
      specHash: "b".repeat(64),
      updatedAt: 1_000,
    };
    expect(spec.artifactGlobs).toHaveLength(3);

    const clientCmd: ClientCommandPayload = {
      type: "UpdateRepositoryVerificationSpec",
      projectId: "proj-1",
      commands: [],
      artifactGlobs: ["artifacts/**/*.png"],
    };
    expect(clientCmd.type).toBe("UpdateRepositoryVerificationSpec");

    const recordCmd: Command = {
      type: "RecordMediaArtifacts",
      projectId: CHAT_SCOPE,
      threadId: "chat-1",
      artifacts: [{ ...artifact, projectId: null }],
    };
    const evictCmd: Command = {
      type: "EvictMediaArtifacts",
      projectId: "proj-1",
      artifactIds: [artifact.id],
      evictedAt: 2_000,
      reason: "quota",
    };
    expect(recordCmd.type).toBe("RecordMediaArtifacts");
    expect(evictCmd.type).toBe("EvictMediaArtifacts");

    const recEvent: MediaArtifactsRecordedEvent = {
      eventId: "ev-1",
      projectId: CHAT_SCOPE,
      repoId: null,
      aggregateKind: "media",
      aggregateId: "chat-1",
      eventType: "MediaArtifactsRecorded",
      eventVersion: 1,
      commandId: "cmd-1",
      createdAt: 1_000,
      payload: {
        projectId: null,
        threadId: "chat-1",
        artifacts: [{ ...artifact, projectId: null }],
      },
    };
    const evictEvent: MediaArtifactsEvictedEvent = {
      eventId: "ev-2",
      projectId: "proj-1",
      repoId: null,
      aggregateKind: "media",
      aggregateId: artifact.id,
      eventType: "MediaArtifactsEvicted",
      eventVersion: 1,
      commandId: "cmd-2",
      createdAt: 2_000,
      payload: {
        projectId: "proj-1",
        artifactIds: [artifact.id],
        evictedAt: 2_000,
        reason: "retention",
      },
    };
    const events: DomainEvent[] = [recEvent, evictEvent];
    expect(events).toHaveLength(2);

    const ops: ProjectionOp[] = [
      {
        op: "mediaArtifact.recorded",
        projectId: "proj-1",
        threadId: "th-1",
        artifacts: [artifact],
      },
      {
        op: "mediaArtifact.evicted",
        projectId: "proj-1",
        artifactIds: [artifact.id],
        evictedAt: 2_000,
        reason: "quota",
      },
    ];
    expect(ops).toHaveLength(2);

    const frames: ServerFrame[] = [
      {
        t: "mediaTicket",
        requestId: "r1",
        url: "http://127.0.0.1:9999/media/art-1",
        expiresAt: 5_000,
      },
      {
        t: "mediaOpened",
        requestId: "r2",
        transferId: "tr-1",
        mimeType: "video/mp4",
        totalBytes: 4096,
        sha256: "c".repeat(64),
      },
      {
        t: "mediaChunk",
        requestId: "r3",
        transferId: "tr-1",
        offset: 0,
        dataBase64Url: "AAAA",
        eof: true,
      },
      {
        t: "mediaHistory",
        requestId: "r4",
        threadId: "th-1",
        artifacts: [artifact],
        hasMore: false,
      },
      { t: "mediaError", requestId: "r5", code: "EVICTED", message: "Artifact evicted" },
    ];
    expect(frames).toHaveLength(5);

    const snapshot: Partial<WorkspaceProjectionSnapshot> = {
      mediaArtifacts: { [artifact.id]: artifact },
      mediaDeliveryMode: "direct_http",
    };
    expect(snapshot.mediaDeliveryMode).toBe("direct_http");

    const runWarnings: Pick<VerificationRun, "harvestWarnings"> &
      Pick<WorkspaceVerificationRun, "harvestWarnings"> = {
      harvestWarnings: ["Skipped SVG file"],
    };
    expect(runWarnings.harvestWarnings).toEqual(["Skipped SVG file"]);
  });
});
