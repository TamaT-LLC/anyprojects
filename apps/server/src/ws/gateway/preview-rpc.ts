import { runWithConcurrency } from "../../git/checkpoint.js";
import { readArtifact, scanCatalog, verificationRoot } from "../../verification/catalog.js";
import {
  instructionRepositories,
  scanProjectInstructions,
} from "../../verification/repo-instructions.js";
import {
  ArenaPreviewSession,
  buildInlineArenaPreviews,
  previewCandidates,
} from "../arena-preview.js";
import { readDirectFilePreview } from "../direct-file-preview.js";
import { isAllowedSharedFilePath } from "../shared-file-store.js";
import { isClientStillAuthorized, resolveActiveRemoteContext } from "./auth.js";
import { releasePreview } from "./client-index.js";
import type { ClientSubscriptionState } from "./client-state.js";
import type { GatewayState } from "./gateway-state.js";
import { MAX_OPEN_MEDIA_TRANSFERS_PER_CLIENT } from "./media-access.js";
import { dirname, homedir, readdir, resolve, stat, WebSocket } from "./platform.js";
import {
  CHAT_SCOPE,
  type ClientFrame,
  type FilePreviewResult,
  isHidden,
  isReservedScope,
  type ServerFrame,
} from "./protocol.js";

const DIR_NAME_COLLATOR = new Intl.Collator();

export async function listDirectory(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  parsed: Extract<ClientFrame, { t: "requestRepositoryDirectory" }>,
) {
  const path = resolve(homedir(), parsed.path);
  const entries = await readdir(path, { withFileTypes: true }).catch(() => null);
  let isRepository = false;
  const folders: { name: string; path: string }[] = [];
  if (entries !== null) {
    const symlinks: Array<{ readonly name: string; readonly target: string }> = [];
    for (const entry of entries) {
      const name = entry.name;
      if (name === ".git") {
        isRepository = true;
        continue;
      }
      if (name.charCodeAt(0) === 46 /* '.' */) {
        continue;
      }
      if (entry.isDirectory()) {
        folders.push({ name, path: resolve(path, name) });
      } else if (entry.isSymbolicLink()) {
        symlinks.push({ name, target: resolve(path, name) });
      }
    }
    if (symlinks.length > 0) {
      await runWithConcurrency(symlinks, 8, async (link) => {
        if ((await stat(link.target).catch(() => null))?.isDirectory()) {
          folders.push({ name: link.name, path: link.target });
        }
      });
    }
    folders.sort((a, b) => DIR_NAME_COLLATOR.compare(a.name, b.name));
  }
  gateway.hooks.sendFrame(client.ws, {
    t: "repositoryDirectory",
    requestId: parsed.requestId,
    directory: entries
      ? {
          path,
          parent: dirname(path) === path ? null : dirname(path),
          isRepository,
          folders,
        }
      : null,
  });
}

export async function handlePickRepositoryDirectories(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  parsed: Extract<ClientFrame, { t: "requestPickRepositoryDirectories" }>,
) {
  if (client.authContext.mode !== "local") {
    gateway.hooks.sendFrame(client.ws, {
      t: "repositoryDirectoryPickResult",
      requestId: parsed.requestId,
      supported: false,
      cancelled: true,
      paths: [],
    });
    return;
  }
  if (gateway.pickingNativeDirectories) {
    gateway.hooks.sendFrame(client.ws, {
      t: "repositoryDirectoryPickResult",
      requestId: parsed.requestId,
      supported: false,
      cancelled: true,
      paths: [],
      reason: "busy",
    });
    return;
  }
  gateway.pickingNativeDirectories = true;
  try {
    const result = await gateway.pickNativeDirectoriesHandler.call(gateway.owner, {
      ...(parsed.defaultPath !== undefined ? { defaultPath: parsed.defaultPath } : {}),
      ...(parsed.multiple !== undefined ? { multiple: parsed.multiple } : {}),
    });
    gateway.hooks.sendFrame(client.ws, {
      t: "repositoryDirectoryPickResult",
      requestId: parsed.requestId,
      supported: result.supported,
      cancelled: result.cancelled,
      paths: result.paths,
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
    });
  } catch {
    gateway.hooks.sendFrame(client.ws, {
      t: "repositoryDirectoryPickResult",
      requestId: parsed.requestId,
      supported: false,
      cancelled: true,
      paths: [],
      reason: "error",
    });
  } finally {
    gateway.pickingNativeDirectories = false;
  }
}

function notifyFilePreviewRevoked(gateway: GatewayState, deviceId: string, id: string): void {
  for (const target of gateway.clientsByDeviceId.get(deviceId) ?? []) {
    if (target.deliveryTransport === "e2ee")
      gateway.hooks.sendFrame(target.ws, { t: "filePreview.revoked", id });
  }
}

export function handleFilePreview(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  frame: Extract<ClientFrame, { t: "filePreview.request" }>,
): void {
  const respond = (result: FilePreviewResult) =>
    gateway.hooks.sendFrame(client.ws, {
      t: "filePreview.result",
      requestId: frame.requestId,
      result,
    });
  const unavailable = () => respond({ kind: "unavailable" });
  const { action } = frame;
  const projectId = client.projectId;
  const state = gateway.commandQueue.getState();
  const project = state.projects[projectId];
  const ctx = client.authContext;
  const canReadRemote = () =>
    ctx.mode === "remote" &&
    client.deliveryTransport === "e2ee" &&
    ctx.scope === "full" &&
    client.foreground &&
    resolveActiveRemoteContext(gateway, ctx.deviceId)?.scope === "full";
  if (action.kind === "open") {
    const allowed = () => {
      const current = gateway.commandQueue.getState().projects[projectId];
      return (
        client.subscribed &&
        client.projectId === projectId &&
        action.projectId === projectId &&
        (projectId === CHAT_SCOPE || (Boolean(current) && !isHidden(current))) &&
        (ctx.mode === "local" ? client.deliveryTransport === "local" : canReadRemote())
      );
    };
    const forbidden = { kind: "unavailable", reason: "forbidden" } as const;
    if (!allowed()) return void respond(forbidden);
    if (client.pendingFilePreviews >= MAX_OPEN_MEDIA_TRANSFERS_PER_CLIENT)
      return void unavailable();
    client.pendingFilePreviews++;
    void readDirectFilePreview(state, action, gateway.dataDir, gateway.mainDb)
      .finally(() => {
        client.pendingFilePreviews--;
      })
      .then(
        (result) => respond(allowed() ? result : forbidden),
        () => respond(forbidden),
      );
    return;
  }
  if (
    !client.subscribed ||
    !project ||
    projectId === CHAT_SCOPE ||
    isHidden(project) ||
    ("projectId" in action && action.projectId !== projectId)
  ) {
    unavailable();
    return;
  }

  const roots = [
    ...Object.values(state.repositories)
      .filter((repo) => repo.projectId === projectId)
      .map((repo) => repo.rootPath),
    ...Object.values(state.worktrees)
      .filter((worktree) => {
        const thread = state.threads[worktree.threadId];
        return (
          thread?.projectId === projectId &&
          !isHidden(thread) &&
          state.repositories[worktree.repoId]?.projectId === projectId
        );
      })
      .map((worktree) => worktree.worktreePath),
  ];

  if (ctx.mode === "remote") {
    if (!canReadRemote()) {
      unavailable();
      return;
    }
    const files = gateway.sharedFiles
      .list(projectId, ctx.deviceId)
      .filter((file) => isAllowedSharedFilePath(file.path, roots));
    if (action.kind === "list") {
      respond({ kind: "list", files });
    } else if (action.kind === "read" && files.some((file) => file.id === action.id)) {
      const file = gateway.sharedFiles.read(action.id, projectId, ctx.deviceId);
      if (!file) unavailable();
      else respond({ kind: "read", file });
    } else {
      unavailable();
    }
    return;
  }

  if (client.deliveryTransport !== "local") {
    unavailable();
    return;
  }
  switch (action.kind) {
    case "list":
      respond({ kind: "list", files: gateway.sharedFiles.list(projectId) });
      break;
    case "share": {
      const device = gateway.mainDb.getDeviceToken(action.deviceId);
      if (
        device?.authMethod !== "e2ee_key" ||
        resolveActiveRemoteContext(gateway, action.deviceId)?.scope !== "full" ||
        !isAllowedSharedFilePath(action.path, roots)
      ) {
        unavailable();
        return;
      }
      const shared = gateway.sharedFiles.share(action);
      if (!shared) unavailable();
      else if (shared === "limit") respond({ kind: "limit" });
      else {
        if (shared.replacedId)
          notifyFilePreviewRevoked(gateway, action.deviceId, shared.replacedId);
        respond({ kind: "share", file: shared.file });
      }
      break;
    }
    case "revoke": {
      const revoked = gateway.sharedFiles.revoke(action.id, projectId);
      if (!revoked) {
        unavailable();
        return;
      }
      notifyFilePreviewRevoked(gateway, revoked.deviceId, revoked.id);
      respond({ kind: "revoked" });
      break;
    }
    case "read":
      unavailable();
      break;
  }
}

export async function handleVerification(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  frame: Extract<ClientFrame, { t: "requestVerificationCatalog" | "requestVerificationArtifact" }>,
) {
  const { projectId } = client;
  if (!client.subscribed || projectId === CHAT_SCOPE) return;
  const resolve = () => verificationRoot(gateway.commandQueue.getState(), projectId, frame);
  const target = await resolve();
  const { requestId } = frame;
  const respond = async (response: ServerFrame) => {
    const current = await resolve();
    if (
      client.subscribed &&
      client.projectId === projectId &&
      client.ws.readyState === WebSocket.OPEN &&
      current?.root === target?.root &&
      current?.repoId === target?.repoId
    )
      gateway.hooks.sendFrame(client.ws, response);
  };
  if (frame.t === "requestVerificationCatalog" && target) {
    const catalog = await scanCatalog(target).catch(() => null);
    if (catalog) {
      await respond({ t: "verificationCatalog", requestId, catalog });
      return;
    }
  }
  const path = frame.t === "requestVerificationArtifact" ? frame.path : "";
  const content = target && path ? await readArtifact(target.root, path).catch(() => null) : null;
  await respond({
    t: "verificationArtifact",
    requestId,
    path,
    content,
    ...(content === null && { error: "Verification unavailable" }),
  });
}

export async function handleProjectInstructions(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  { requestId, projectId }: Extract<ClientFrame, { t: "requestProjectInstructions" }>,
) {
  const lookup = () =>
    !isReservedScope(projectId) &&
    client.subscribed &&
    client.projectId === projectId &&
    gateway.clients.has(client.ws) &&
    isClientStillAuthorized(gateway, client)
      ? instructionRepositories(gateway.commandQueue.getState(), projectId)
      : null;
  const repositories = lookup();
  if (repositories && client.scanningInstructions) {
    gateway.hooks.sendFrame(client.ws, {
      t: "projectInstructions",
      requestId,
      ok: false,
      code: "BUSY",
    });
    return;
  }
  if (repositories) {
    client.scanningInstructions = true;
    const results = await scanProjectInstructions(repositories, gateway.dataDir)
      .catch(() => null)
      .finally(() => {
        client.scanningInstructions = false;
      });
    // 走査中の購読変更、ゴミ箱への移動、接続解除、端末失効も反映する。
    const current = lookup();
    if (results && current) {
      const unchanged = (repoId: string) => {
        const rootPath = repositories.find((repo) => repo.id === repoId)?.rootPath;
        return current.some((repo) => repo.id === repoId && repo.rootPath === rootPath);
      };
      gateway.hooks.sendFrame(client.ws, {
        t: "projectInstructions",
        requestId,
        ok: true,
        projectId,
        repositories: results.filter(({ repoId }) => unchanged(repoId)),
      });
      return;
    }
  }
  if (gateway.clients.has(client.ws) && isClientStillAuthorized(gateway, client))
    gateway.hooks.sendFrame(client.ws, {
      t: "projectInstructions",
      requestId,
      ok: false,
      code: "NOT_FOUND",
    });
}

export async function handlePreview(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  { arenaId, requestId }: Extract<ClientFrame, { t: "requestArenaPreview" }>,
): Promise<void> {
  if (!client.subscribed) return;
  releasePreview(gateway, client);
  const candidates = previewCandidates(
    gateway.commandQueue.getState(),
    client.projectId,
    arenaId,
    gateway.dataDir,
  );
  const session = new ArenaPreviewSession(requestId, arenaId, candidates);
  client.preview = session;
  gateway.previewClients.add(client);
  const previews = await (client.authContext.mode === "remote"
    ? buildInlineArenaPreviews(candidates, () => client.preview !== session)
    : session.start()
  ).catch(() => {
    session.close();
    return [];
  });
  if (client.preview !== session || client.ws.readyState !== WebSocket.OPEN) return;
  gateway.hooks.sendFrame(client.ws, { t: "arenaPreview", arenaId, requestId, previews });
}
