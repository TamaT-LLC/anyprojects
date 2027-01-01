import type { EngineId } from "./contracts.js";
import type { SessionRuntime } from "./runtime.js";
import type { ActiveTurnContext, SessionHandle } from "./types.js";

export function currentProfile(runtime: SessionRuntime, handle: SessionHandle) {
  return runtime.profileGenerations.get(handle.client) === runtime.profileGeneration(handle.engine);
}

export function clearIdleTimer(runtime: SessionRuntime): void {
  clearTimeout(runtime.idleTimer);
  runtime.idleTimer = undefined;
}

export async function recycleIdleSessions(
  runtime: SessionRuntime,
  engine: EngineId,
): Promise<void> {
  const disposals = [];
  // 排他中は新たに requested になったターンもまだセッションを使っていない。
  const candidates = runtime.authChanges.has(engine)
    ? runtime.sessions.values()
    : idleSessions(runtime);
  for (const handle of candidates) {
    if (handle.engine !== engine) continue;
    runtime.sessions.delete(handle.threadId);
    disposals.push(trackSessionDisposal(runtime, handle));
  }
  await Promise.all(disposals);
}

function idleSessions(runtime: SessionRuntime): SessionHandle[] {
  const pendingThreads = new Set<string>();
  for (const route of runtime.pendingPermissions.values()) {
    pendingThreads.add(route.threadId);
    pendingThreads.add(route.sessionHandle.threadId);
  }
  const idle: SessionHandle[] = [];
  for (const [id, handle] of runtime.sessions) {
    if (
      runtime.activeTurns.has(id) ||
      runtime.commandQueue.hasActiveTurnForThread(id) ||
      pendingThreads.has(id) ||
      runtime.deferredWorkerNudges.has(id)
    )
      continue;
    idle.push(handle);
  }
  return idle;
}

export function refreshIdleSessions(runtime: SessionRuntime): void {
  clearIdleTimer(runtime);
  if (runtime.shuttingDown || !runtime.sessions.size) return;
  const now = runtime.now();
  const state = runtime.commandQueue.getState();
  const idle = idleSessions(runtime);
  idle.sort((a, b) => a.lastActiveAt - b.lastActiveAt);
  let next = Infinity;
  for (const [index, handle] of idle.entries()) {
    const id = handle.threadId;
    const ttl =
      state.threads[id]?.role === "worker"
        ? runtime.workerIdleSessionTtlMs
        : runtime.interactiveIdleSessionTtlMs;
    const remaining = ttl - (now - handle.lastActiveAt);
    if (index < idle.length - runtime.maxIdleSessions || remaining <= 0) {
      runtime.sessions.delete(id);
      void trackSessionDisposal(runtime, handle);
    } else {
      next = Math.min(next, remaining);
    }
  }
  if (Number.isFinite(next)) {
    runtime.idleTimer = setTimeout(
      () => refreshIdleSessions(runtime),
      Math.min(next, 2147483647),
    ).unref();
  }
}

export async function closeAllSessions(runtime: SessionRuntime): Promise<void> {
  clearIdleTimer(runtime);
  const handles = [...runtime.sessions.values()];
  runtime.sessions.clear();
  for (const deferred of runtime.deferredSessionDisposals.values()) {
    handles.push(...deferred);
  }
  runtime.deferredSessionDisposals.clear();

  await Promise.allSettled([
    ...handles.map((handle) => trackSessionDisposal(runtime, handle)),
    ...runtime.disposingSessionByThread.values(),
  ]);
}

export async function waitForSessionDisposal(
  runtime: SessionRuntime,
  threadId: string,
): Promise<void> {
  // 待機中に別の世代の破棄が始まった場合も、最後の終了まで待つ。
  while (runtime.disposingSessionByThread.has(threadId)) {
    await runtime.disposingSessionByThread.get(threadId);
  }
}

export function trackSessionDisposal(
  runtime: SessionRuntime,
  handle: SessionHandle,
): Promise<void> {
  const { threadId } = handle;
  if (!runtime.sessions.has(threadId) || runtime.sessions.get(threadId) === handle)
    runtime.activeTurns.get(threadId)?.abortReadiness?.("session_switched");
  const previous = runtime.disposingSessionByThread.get(threadId);
  const pending = runtime.disposingSessionsByEngine.get(handle.engine) ?? new Set<Promise<void>>();
  runtime.disposingSessionsByEngine.set(handle.engine, pending);
  const stop = disposeSessionHandle(runtime, handle).finally(() => {
    pending.delete(stop);
    if (!pending.size) runtime.disposingSessionsByEngine.delete(handle.engine);
  });
  pending.add(stop);
  const disposal = Promise.allSettled([previous, stop]).then(() => {
    if (runtime.disposingSessionByThread.get(threadId) === disposal) {
      runtime.disposingSessionByThread.delete(threadId);
    }
  });
  runtime.disposingSessionByThread.set(threadId, disposal);
  return disposal;
}

/**
 * ターンの途中で信頼できなくなったセッションを破棄する。`sessions` からの除外と破棄の追跡を
 * 同期的に行い、後続のターンや Worktree の削除が必ず停止を待つようにする。
 */
export function discardTurnSession(
  runtime: SessionRuntime,
  turnCtx: ActiveTurnContext,
  session: SessionHandle,
): Promise<void> {
  const { threadId, turnId } = turnCtx;
  turnCtx.folderWait.abort();
  void session.client.cancel().catch(() => undefined);
  if (runtime.sessions.get(threadId) === session) {
    runtime.sessions.delete(threadId);
  }
  const remaining = runtime.deferredSessionDisposals
    .get(turnId)
    ?.filter((handle) => handle !== session);
  if (remaining?.length) {
    runtime.deferredSessionDisposals.set(turnId, remaining);
  } else {
    runtime.deferredSessionDisposals.delete(turnId);
  }
  if (!runtime.shuttingDown) {
    try {
      // Mark the discarded session crashed so the next turn starts a fresh session/new
      // with deterministic crash_recovery rehydration instead of reloading a wedged session.
      runtime.mainDb.markEngineSessionCrashedIfActive(session.engineSessionId);
    } catch {
      // ignore if DB closed
    }
  }
  return trackSessionDisposal(runtime, session);
}

async function disposeSessionHandle(runtime: SessionRuntime, handle: SessionHandle): Promise<void> {
  if (handle.capabilityToken) {
    runtime.udsMcpServer?.revokeToken(handle.capabilityToken);
    handle.capabilityToken = null;
  }
  if (handle.unsubscribeEvents) {
    handle.unsubscribeEvents();
    handle.unsubscribeEvents = null;
  }
  if (handle.unsubscribeExit) {
    handle.unsubscribeExit();
    handle.unsubscribeExit = null;
  }
  try {
    // When managed by process-shim, leave SIGKILL escalation to shimmed.stop()
    // so the entire process group (-pgid) is terminated without orphaning descendants.
    await handle.client.close({ timeoutMs: 2_000, escalateSigkill: !handle.shimmed });
  } catch {
    // ignore
  }
  try {
    if (handle.shimmed) {
      try {
        await handle.shimmed.stop(2_000);
      } catch {
        // ignore
      }
      try {
        runtime.mainDb.deleteProcess(handle.shimmed.pid);
      } catch {
        // DB may already be closing or process row absent
      }
    }
  } finally {
    handle.binary?.release();
    if (handle.capabilityToken) {
      runtime.udsMcpServer?.revokeToken(handle.capabilityToken);
    }
  }
}
