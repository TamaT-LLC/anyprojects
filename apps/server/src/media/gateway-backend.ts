import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import {
  CHAT_SCOPE,
  isHidden,
  MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE,
  type MediaArtifact,
  type MediaTicketTarget,
  type RemoteAuthContext,
} from "@anyprojects/contracts";
import type { MainDb } from "../db/main-db.js";
import type { OrchestratorState } from "../orchestrator/state-machine.js";
import { type ProjectMediaFile, readProjectFile } from "../ws/direct-file-preview.js";
import {
  isMediaTargetHidden,
  type MediaGatewayBackend,
  type MediaHistoryPage,
  type MediaResolveResult,
} from "../ws/media-ticket.js";
import type { MediaCasStore } from "./cas-store.js";
import type { DiffBlobRegistry } from "./diff-blobs.js";
import type { MediaTranscoder } from "./transcoder.js";

export interface MediaGatewayBackendDeps {
  readonly dataDir?: string;
  readonly mainDb: Pick<MainDb, "getMediaArtifactById" | "listMediaArtifactsByThread">;
  readonly casStore: MediaCasStore;
  readonly transcoder: MediaTranscoder;
  readonly diffBlobRegistry: DiffBlobRegistry;
  readonly getState: () => OrchestratorState;
}

async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => {
      hash.update(chunk);
    });
    stream.on("error", rejectPromise);
    stream.on("end", resolvePromise);
  });
  return hash.digest("hex");
}

function retainProjectFile(file: ProjectMediaFile) {
  let refs = 0;
  return () => {
    refs++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--refs === 0) void file.close().catch(() => undefined);
    };
  };
}

async function copyVerifiedInput(file: ProjectMediaFile, size: number, path: string) {
  const output = await open(path, "wx", 0o600);
  try {
    const step = 256 * 1024;
    for (let offset = 0; offset < size; offset += step) {
      await output.writeFile(await file.readRange(offset, Math.min(step, size - offset)));
    }
  } finally {
    await output.close();
  }
}

/**
 * Concrete `MediaGatewayBackend` wiring `MainDb`, `MediaCasStore`, `MediaTranscoder`,
 * and `DiffBlobRegistry` for `WsGateway` Direct HTTP `/media/:targetId` and E2EE chunk delivery.
 */
export function createMediaGatewayBackend(deps: MediaGatewayBackendDeps): MediaGatewayBackend {
  const { mainDb, casStore, transcoder, diffBlobRegistry, getState } = deps;
  const transcodedShaCache = new Map<
    string,
    { readonly byteLength: number; readonly sha256: string }
  >();

  const isHiddenTarget = (projectId: string | null, threadId: string) =>
    isMediaTargetHidden(getState(), "artifact", projectId, threadId);

  const resolveTranscodedSha256 = async (
    sourceSha256: string,
    cachePath: string,
    byteLength: number,
  ): Promise<string> => {
    const cached = transcodedShaCache.get(sourceSha256);
    if (cached && cached.byteLength === byteLength) {
      return cached.sha256;
    }
    const sha256 = await computeFileSha256(cachePath);
    if (transcodedShaCache.size >= 512) {
      const oldest = transcodedShaCache.keys().next().value;
      if (oldest !== undefined) {
        transcodedShaCache.delete(oldest);
      }
    }
    transcodedShaCache.set(sourceSha256, { byteLength, sha256 });
    return sha256;
  };

  async function resolveMedia(
    artifact: MediaArtifact,
    preferMp4?: boolean,
    file?: ProjectMediaFile,
  ): Promise<MediaResolveResult> {
    const casPath = casStore.getCasPath(artifact.sha256);
    const retain = file ? retainProjectFile(file) : () => casStore.retainStream(artifact.sha256);
    const source = file ? { readRange: file.readRange } : { filePath: casPath };
    if (preferMp4 && artifact.mimeType === "video/webm") {
      const transcodeRes = await transcoder.transcodeWebmToMp4({
        sha256: artifact.sha256,
        ...(file
          ? {
              writeVerifiedInput: (path: string) =>
                copyVerifiedInput(file, artifact.byteLength, path),
            }
          : { inputPath: casPath }),
      });
      if (transcodeRes.ok) {
        const transcodedSha256 = await resolveTranscodedSha256(
          artifact.sha256,
          transcodeRes.cachePath,
          transcodeRes.byteLength,
        );
        return {
          ok: true,
          filePath: transcodeRes.cachePath,
          mimeType: "video/mp4",
          byteLength: transcodeRes.byteLength,
          sha256: transcodedSha256,
          projectId: artifact.projectId,
          threadId: artifact.threadId,
          transcoded: true,
          transcodeStatus: "transcoded",
          retain,
        };
      }
      if (transcodeRes.reason === "transcode_unavailable") {
        return {
          ok: true,
          ...source,
          mimeType: artifact.mimeType,
          byteLength: artifact.byteLength,
          sha256: artifact.sha256,
          projectId: artifact.projectId,
          threadId: artifact.threadId,
          transcoded: false,
          transcodeStatus: "transcode_unavailable",
          retain,
        };
      }
      if (transcodeRes.reason === "transfer_busy") {
        return { ok: false, code: "TRANSFER_BUSY", message: transcodeRes.message };
      }
      if (transcodeRes.reason === "too_large") {
        return { ok: false, code: "TOO_LARGE", message: transcodeRes.message };
      }
      return { ok: false, code: "INTERNAL", message: transcodeRes.message };
    }

    return {
      ok: true,
      ...source,
      mimeType: artifact.mimeType,
      byteLength: artifact.byteLength,
      sha256: artifact.sha256,
      projectId: artifact.projectId,
      threadId: artifact.threadId,
      transcoded: false,
      transcodeStatus: "native",
      retain,
    };
  }
  return {
    isHiddenTarget,

    listHistory(
      threadId: string,
      beforeCreatedAt?: number,
      limit = MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE,
    ): MediaHistoryPage {
      const cappedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
      const rows = mainDb.listMediaArtifactsByThread(threadId, beforeCreatedAt, cappedLimit + 1);
      const hasMore = rows.length > cappedLimit;
      return {
        artifacts: hasMore ? rows.slice(0, cappedLimit) : rows,
        hasMore,
      };
    },

    async resolveTarget(
      authContext: RemoteAuthContext,
      target: MediaTicketTarget,
      options?: { readonly preferMp4?: boolean; readonly fileVersion?: string },
    ): Promise<MediaResolveResult> {
      if (target.kind === "project_file") {
        const forbidden = {
          ok: false,
          code: "FORBIDDEN",
          message: "Project file access denied",
        } as const;
        const state = getState();
        if (
          (authContext.mode !== "local" && authContext.scope !== "full") ||
          (target.projectId !== CHAT_SCOPE && !Object.hasOwn(state.projects, target.projectId))
        )
          return forbidden;
        if (target.projectId !== CHAT_SCOPE && isHidden(state.projects[target.projectId]))
          return { ok: false, code: "HIDDEN", message: "Project is hidden" };
        const result = await readProjectFile(
          state,
          { kind: "open", projectId: target.projectId, path: target.path },
          deps.dataDir,
          "delivery",
          options?.fileVersion,
        );
        if (result.kind !== "media" || !result.file) return forbidden;
        const { file, artifact } = result;
        let handedOff = false;
        try {
          const resolved = await resolveMedia(
            artifact,
            options?.preferMp4 ?? target.preferMp4,
            file,
          );
          if (!resolved.ok) return resolved;
          await file.assertCurrent();
          handedOff = true;
          return { ...resolved, fileVersion: file.version };
        } catch {
          return forbidden;
        } finally {
          if (!handedOff) await file.close();
        }
      }
      if (target.kind === "artifact") {
        const artifact = mainDb.getMediaArtifactById(target.artifactId);
        if (!artifact) {
          return {
            ok: false,
            code: "NOT_FOUND",
            message: `Media artifact ${target.artifactId} not found`,
          };
        }
        if (isHiddenTarget(artifact.projectId, artifact.threadId)) {
          return {
            ok: false,
            code: "HIDDEN",
            message: "Media artifact is archived or trashed",
          };
        }
        if (artifact.availability === "evicted") {
          return {
            ok: false,
            code: "EVICTED",
            message: "Media artifact has been evicted due to storage quota or retention",
          };
        }

        const casPath = casStore.getCasPath(artifact.sha256);
        const releaseTempStream = casStore.retainStream(artifact.sha256);
        try {
          const st = await stat(casPath).catch(() => null);
          if (!st?.isFile()) {
            return {
              ok: false,
              code: "EVICTED",
              message: "Media artifact bytes are no longer available on disk",
            };
          }

          return await resolveMedia(artifact, options?.preferMp4 ?? target.preferMp4);
        } finally {
          releaseTempStream();
        }
      }

      const cap = diffBlobRegistry.resolveCapability({
        threadId: target.threadId,
        ...(target.repoId !== undefined ? { repoId: target.repoId } : {}),
        blobOid: target.blobOid,
      });
      if (!cap) {
        return {
          ok: false,
          code: "NOT_FOUND",
          message: `Diff blob capability for ${target.blobOid} not found or expired`,
        };
      }
      const threadProjectId = getState().threads[cap.threadId]?.projectId ?? null;
      if (isMediaTargetHidden(getState(), "diff_blob", threadProjectId, cap.threadId)) {
        return {
          ok: false,
          code: "HIDDEN",
          message: "Diff target thread or project is hidden",
        };
      }

      const mat = await diffBlobRegistry.materializeBlob(
        cap.repoPath,
        cap.blobOid,
        target.path ?? cap.path,
      );
      if (!mat.ok) {
        return {
          ok: false,
          code: mat.errorCode,
          message: mat.message,
        };
      }
      return {
        ok: true,
        filePath: mat.value.filePath,
        mimeType: mat.value.mimeType,
        byteLength: mat.value.byteLength,
        sha256: mat.value.sha256,
        projectId: threadProjectId,
        threadId: cap.threadId,
        transcoded: false,
        transcodeStatus: "native",
        retain: mat.value.retain,
      };
    },
  };
}
