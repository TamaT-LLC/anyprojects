import { lstat, opendir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  CHAT_SCOPE,
  chatHandoffPrompt,
  type HandoffChatToCoordinatorCommand,
  isHidden,
} from "@anyprojects/contracts";
import { assertSafeSegment } from "../../git/worktree.js";
import {
  assertChatFinished,
  findPrimaryCoordinatorThread,
  OrchestratorError,
} from "../../orchestrator/state-machine.js";
import type { ChatHandoff } from "../../runtime/command-queue.js";
import { hiddenThread } from "./auth.js";
import type { GatewayState } from "./gateway-state.js";
import { randomUUID } from "./platform.js";

export function getHandoffReceipt(gateway: GatewayState, commandId: string) {
  const receipt = gateway.mainDb.getCommandReceipt(commandId);
  if (receipt && receipt.commandType !== "SendPrompt")
    throw new OrchestratorError("ALREADY_EXISTS", "Command ID already used");
  return receipt;
}

async function dataDirPaths(dataDir: string | undefined) {
  if (!dataDir) return [];
  const configured = dataDir.replace(/[\\/]+$/u, "") || dataDir;
  const absolute = resolve(dataDir);
  const canonical = await realpath(dataDir).catch(() => absolute);
  // /var と /private/var のように一方が他方の末尾に一致する場合は長い方から伏せる。
  return [...new Set([configured, absolute, canonical])].sort((a, b) => b.length - a.length);
}

async function workspaceFiles(root: string | undefined, id: string) {
  if (!root) return [];
  try {
    let path = root;
    for (const segment of ["chats", id, "workspace"]) {
      assertSafeSegment("workspace", segment);
      path = join(path, segment);
      if (!(await lstat(path)).isDirectory()) return [];
    }
    const files: string[] = [];
    for await (const entry of await opendir(path)) {
      if (entry.name.startsWith(".") || !(entry.isFile() || entry.isDirectory())) continue;
      files.push(entry.name.replace(/\p{C}/gu, " "));
      if (files.length === 20) break;
    }
    return files.sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    // OS のエラーメッセージにはホスト上の絶対パスが含まれる。
    throw new OrchestratorError("INVALID_STATE", "Unable to inspect Chat workspace.");
  }
}

function preflight(gateway: GatewayState, payload: HandoffChatToCoordinatorCommand) {
  const queue = gateway.commandQueue;
  const state = queue.getState();
  const chat = state.threads[payload.threadId];
  if (
    chat?.role !== "chat" ||
    chat.status === "archived" ||
    chat.projectId !== payload.projectId ||
    hiddenThread(gateway, chat.id)
  )
    throw new OrchestratorError("NOT_FOUND", "Chat not found");
  if (payload.expectedRevision !== undefined && chat.revision !== payload.expectedRevision)
    throw new OrchestratorError("VERSION_CONFLICT", "Chat changed. Try again.");
  assertChatFinished(state, chat);
  if (
    queue.hasPrivilegedLockForThread(chat.id) ||
    queue.hasPendingSyncElicitationForThread(chat.id)
  )
    throw new OrchestratorError("THREAD_BUSY", "Resolve pending requests in this Chat first.");
  if (
    (payload.turnId && state.turns[payload.turnId]) ||
    (payload.userMessageId && state.messages[payload.userMessageId])
  )
    throw new OrchestratorError("ALREADY_EXISTS", "Duplicate prompt");
  const projectId = payload.destination?.projectId ?? chat.projectId;
  if (payload.destination?.kind === "new") {
    if (state.projects[projectId] || state.threads[payload.destination.primaryThreadId])
      throw new OrchestratorError("ALREADY_EXISTS", "Project or Coordinator already exists");
    return { chat, projectId, threadId: payload.destination.primaryThreadId };
  }
  const project = state.projects[projectId];
  const coordinator = findPrimaryCoordinatorThread(state, projectId);
  if (
    !project ||
    isHidden(project) ||
    !coordinator ||
    isHidden(coordinator) ||
    coordinator.status === "archived"
  )
    throw new OrchestratorError("NOT_FOUND", "Coordinator not found");
  if (coordinator.queuedPrompt)
    throw new OrchestratorError("ALREADY_EXISTS", "Coordinator already has a queued message.");
  if (
    coordinator.status === "awaiting_permission" ||
    queue.hasPendingSyncElicitationForThread(coordinator.id)
  )
    throw new OrchestratorError("THREAD_BUSY", "Coordinator is waiting for a response.");
  return { chat, projectId, threadId: coordinator.id };
}

export async function handoffChat(
  gateway: GatewayState,
  commandId: string,
  payload: HandoffChatToCoordinatorCommand,
) {
  const { chat, projectId, threadId } = preflight(gateway, payload);
  const [files, paths] = await Promise.all([
    workspaceFiles(gateway.dataDir, chat.id),
    dataDirPaths(gateway.dataDir),
  ]);
  const receipt = getHandoffReceipt(gateway, commandId);
  if (receipt) return receipt.resultSeq;
  const validate = () => {
    const latest = preflight(gateway, payload);
    if (latest.chat.revision !== chat.revision || latest.threadId !== threadId)
      throw new OrchestratorError("VERSION_CONFLICT", "Chat or Coordinator changed. Try again.");
  };
  validate();
  const prompt = chatHandoffPrompt(chat, gateway.mainDb.listMessagesForThread(chat.id), files);
  if (!prompt)
    throw new OrchestratorError(
      "INVALID_STATE",
      "Send a message in this chat before handing it off to Coordinator.",
    );
  let text = prompt;
  for (const path of paths) text = text.replaceAll(path, "[data]");
  const send = {
    type: "SendPrompt" as const,
    projectId,
    threadId,
    text,
    userMessageId: payload.userMessageId ?? randomUUID(),
    ...(payload.turnId ? { turnId: payload.turnId } : {}),
  };
  gateway.commandAdmissionGuard?.call(gateway.owner, send);
  const handoff: ChatHandoff = {
    validate,
    ...(chat.projectId === CHAT_SCOPE && payload.destination
      ? {
          move: {
            type: "MoveChat",
            projectId: CHAT_SCOPE,
            threadId: chat.id,
            expectedRevision: chat.revision,
            destination: payload.destination,
          },
        }
      : {}),
  };
  const result = gateway.coordinatorPromptHandler
    ? await gateway.coordinatorPromptHandler.call(gateway.owner, commandId, send, handoff)
    : await gateway.commandQueue.enqueueClientCommand(commandId, send, handoff);
  return result.seq;
}
