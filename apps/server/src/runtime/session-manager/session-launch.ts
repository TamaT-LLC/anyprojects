import {
  type AcpProcessSpawner,
  AcpSessionClient,
  AuthExpiredError,
  type EngineSpawnOptions,
  type McpServerStdioConfig,
} from "@anyprojects/acp-adapters";
import {
  ANYPROJECTS_MCP_SERVER_NAME,
  getServerInstructionsForRole,
  getToolsForRole,
  type McpCatalogRole,
  PROCESS_SCOPE_ENV,
  resolveMcpBridgeLaunchSpec,
  type ShimmedProcess,
  spawnWithShim,
} from "@anyprojects/mcp-bridge";
import type { EngineSessionRow } from "../../db/main-db.js";
import {
  buildReadOnlyBtwRoleContract,
  buildRoleContract,
  type RehydrationReason,
} from "../../prompt/composer.js";
import type { BinaryLease } from "../engine-binary-resolver.js";
import { engineLaunch } from "../engine-launch.js";
import type { Target } from "../mcp-readiness.js";
import { resolvedModel } from "../model-catalog.js";
import {
  CHAT_SCOPE,
  type EngineCaps,
  type EngineId,
  isHidden,
  shouldAdvertiseFormElicitation,
  type Thread,
  type ThreadRole,
} from "./contracts.js";
import { join } from "./filesystem.js";
import { allowsImmediateMcpInput } from "./permission-policy.js";
import type { SessionRuntime } from "./runtime.js";
import {
  applyInitialSessionConfig,
  binaryStartupFailure,
  resetsRuntimeOverrides,
  resolveAppliedRuntimeConfig,
} from "./session-config.js";
import {
  currentProfile,
  refreshIdleSessions,
  trackSessionDisposal,
  waitForSessionDisposal,
} from "./session-pool.js";
import type { SessionHandle } from "./types.js";

export function sessionAccountId(session: SessionHandle | EngineSessionRow) {
  return "accountId" in session && typeof session.accountId === "string"
    ? session.accountId
    : undefined;
}

function projectAccount(runtime: SessionRuntime, thread: Thread, engine: EngineId) {
  const pin =
    thread.projectId === CHAT_SCOPE
      ? undefined
      : runtime.commandQueue.getState().projects[thread.projectId]?.engineAccountOverrides?.[
          engine
        ];
  return runtime.accounts?.effectiveId(engine, pin) ?? "default";
}

export function recycleChangedAccount(runtime: SessionRuntime, threadId: string) {
  const handle = runtime.sessions.get(threadId);
  const thread = runtime.commandQueue.getState().threads[threadId];
  if (
    !handle ||
    !thread ||
    sessionAccountId(handle) === projectAccount(runtime, thread, handle.engine) ||
    runtime.activeTurns.has(threadId) ||
    runtime.commandQueue.hasActiveTurnForThread(threadId) ||
    runtime.deferredWorkerNudges.has(threadId)
  )
    return;
  for (const route of runtime.pendingPermissions.values()) {
    if (route.threadId === threadId || route.sessionHandle === handle) return;
  }
  runtime.sessions.delete(threadId);
  void trackSessionDisposal(runtime, handle);
}

// 新規作成と高速 fork の両方で、セッションと実際の起動先を同じトランザクションに保存する。
function createAccountSession(runtime: SessionRuntime, accountId: string, input: EngineSessionRow) {
  const db = runtime.mainDb;
  return db.writer.transaction(() => {
    db.supersedeActiveEngineSessions(input.threadId, "superseded");
    const row = db.createEngineSession(input);
    if (accountId !== "default")
      db.writer
        .prepare("UPDATE engine_sessions SET account_id=? WHERE id=?")
        .run(accountId, row.id);
    return { ...row, accountId };
  })();
}

export async function ensureSession(
  runtime: SessionRuntime,
  thread: Thread,
  cwd: string,
  turnId: string,
): Promise<SessionHandle> {
  const engine = thread.preferredEngine;
  let binary = await runtime.binaryResolver?.resolveForSession(engine, { cwd });
  for (;;) {
    let startupFailure = false;
    try {
      const session = await ensureSessionAttempt(runtime, thread, cwd, turnId, binary, () => {
        startupFailure = true;
      });
      if (session.binary !== binary) binary?.release();
      return session;
    } catch (error) {
      binary?.release();
      if (
        !runtime.binaryResolver ||
        !binary ||
        !startupFailure ||
        (engine !== "claude" && engine !== "codex") ||
        (binary.source !== "local_cli" && binary.source !== "managed") ||
        runtime.shuttingDown ||
        runtime.activeTurns.get(thread.id)?.cancelled ||
        runtime.commandQueue.getState().turns[turnId]?.status !== "requested"
      )
        throw error;
      await runtime.binaryResolver.quarantine(binary).catch(() => undefined);
      const fallback = await runtime.binaryResolver.resolveForSession(engine, {
        bundledOnly: true,
        cwd,
      });
      if (fallback.source !== "bundled") {
        fallback.release();
        throw error;
      }
      // 次の失敗時は source が bundled のため、上の条件で必ず終了する。
      binary = fallback;
    }
  }
}

async function ensureSessionAttempt(
  runtime: SessionRuntime,
  thread: Thread,
  cwd: string,
  turnId: string,
  binary: BinaryLease | undefined,
  onBinaryFailure: () => void,
): Promise<SessionHandle> {
  await waitForSessionDisposal(runtime, thread.id);
  // 取消後、初期化中に所属が変わった古いセッションを登録し直さない。
  const assertCurrentTurn = () => {
    const state = runtime.commandQueue.getState();
    const turn = state.turns[turnId];
    if (
      turn?.status !== "requested" ||
      runtime.shuttingDown ||
      runtime.activeTurns.get(thread.id)?.cancelled ||
      isHidden(state.projects[thread.projectId]) ||
      isHidden(state.threads[thread.id]) ||
      state.threads[thread.id]?.projectId !== thread.projectId
    )
      throw new Error("Thread changed during session startup");
  };
  assertCurrentTurn();
  const threadId = thread.id;
  const engine = thread.preferredEngine;
  const accountId = projectAccount(runtime, thread, engine);
  const desiredModel = thread.preferredModel;
  const desiredEffort = thread.preferredEffort;

  let explicitRehydrationReason: RehydrationReason | null = null;
  let explicitPreviousEngine: EngineId | null = null;

  const existing = runtime.sessions.get(threadId);
  if (existing && !existing.client.isClosed()) {
    existing.lastActiveAt = runtime.now();
    if (
      existing.engine === engine &&
      currentProfile(runtime, existing) &&
      sessionAccountId(existing) === accountId &&
      existing.cwd === cwd &&
      existing.binary?.generationKey === binary?.generationKey
    ) {
      const configChanged =
        (existing.automaticModel ? null : existing.model) !== desiredModel ||
        existing.effort !== desiredEffort;
      const modelPersistencePending = existing.persistedModel !== existing.model;
      if (!configChanged) {
        if (modelPersistencePending) {
          runtime.mainDb.updateEngineSessionSync(existing.engineSessionId, {
            model: existing.model,
          });
          existing.persistedModel = existing.model;
        }
        return existing;
      }

      // セッションの初期化中に届いた変更も、ここで同じ条件で処理する。
      if (
        existing.client.getModelSwitchMode() === "runtime" &&
        !resetsRuntimeOverrides(existing, desiredModel, desiredEffort)
      ) {
        const switchRes = await existing.client.setModelAndEffort({
          model: desiredModel,
          effort: desiredEffort,
          timeoutMs: runtime.initTimeoutMs,
        });
        assertCurrentTurn();
        if (switchRes.applied && !switchRes.requiresRespawn) {
          const appliedConfig = resolveAppliedRuntimeConfig(
            switchRes,
            desiredModel,
            desiredEffort,
            existing.model,
            existing.effort,
          );
          if (desiredModel && appliedConfig.model === desiredModel) existing.automaticModel = false;
          existing.model = appliedConfig.model;
          existing.effort = appliedConfig.effort;
          if (existing.persistedModel !== appliedConfig.model) {
            runtime.mainDb.updateEngineSessionSync(existing.engineSessionId, {
              model: appliedConfig.model,
            });
            existing.persistedModel = appliedConfig.model;
          }
          return existing;
        }
      }

      // Grok (`spawn-arg`) or runtime adapter returning requiresRespawn -> supersede & respawn + Rehydration
      explicitRehydrationReason = "model_respawn";
      explicitPreviousEngine = existing.engine;
      runtime.sessions.delete(threadId);
      runtime.mainDb.updateEngineSessionStatus(existing.engineSessionId, "superseded");
      await trackSessionDisposal(runtime, existing);
    } else {
      explicitRehydrationReason = existing.engine === engine ? "model_respawn" : "engine_switch";
      explicitPreviousEngine = existing.engine;
      runtime.sessions.delete(threadId);
      runtime.mainDb.updateEngineSessionStatus(existing.engineSessionId, "superseded");
      await trackSessionDisposal(runtime, existing);
    }
  } else if (existing) {
    runtime.sessions.delete(threadId);
    await trackSessionDisposal(runtime, existing);
  }

  const latestDbSession = runtime.mainDb.getLatestEngineSession(threadId);
  const canTryLoadSession =
    explicitRehydrationReason === null &&
    latestDbSession !== null &&
    latestDbSession.status === "active" &&
    latestDbSession.engine === engine &&
    sessionAccountId(latestDbSession) === accountId &&
    latestDbSession.acpSessionId !== null;

  const revision = runtime.profileGeneration(engine);
  let targets: readonly Target[] = [];
  const profile =
    engine === "antigravity"
      ? await runtime.antigravityMcp?.prepareAntigravityMcpProfileForSpawn((value) => {
          targets = value;
        })
      : undefined;
  if (engine === "antigravity" && revision !== runtime.antigravityMcp?.generation)
    throw new Error("Antigravity profile changed");
  const spawnOptions: EngineSpawnOptions = {
    ...(profile ? { geminiDir: profile.geminiDir } : {}),
    ...(desiredModel ? { model: desiredModel } : {}),
    ...(desiredEffort ? { effort: desiredEffort } : {}),
  };

  const stateForRole = runtime.commandQueue.getState();
  const planNodeForRole =
    thread.planId && thread.planNodeId
      ? stateForRole.executionPlanNodes[thread.planId]?.find((n) => n.nodeId === thread.planNodeId)
      : undefined;
  const workerIntentRole =
    thread.role === "worker" &&
    (thread.routing?.slot === "review" || planNodeForRole?.stage === "audit")
      ? ("review" as const)
      : thread.role === "worker" && thread.routing?.slot === "explore"
        ? ("explore" as const)
        : undefined;
  const catalogRole =
    thread.projectId === CHAT_SCOPE
      ? Object.values(stateForRole.repoGroups ?? {}).some((g) => g.coordinatorThreadId === threadId)
        ? "group_coordinator"
        : "unfiled_chat"
      : (workerIntentRole ?? thread.role);
  const { client, getShimmed } = createAcpClient(
    runtime,
    catalogRole,
    threadId,
    thread.role,
    engine,
    accountId,
    cwd,
    spawnOptions,
    binary,
    thread.readOnly === true,
  );
  if (targets.length) runtime.startupTargets.set(client, targets);
  // 未所属 Chat にもブリッジを注入し、UDS 側で専用の許可リストを照合する。
  let mcpServers: readonly McpServerStdioConfig[] | undefined;
  let capabilityToken: string | null = null;
  let shimmedRef: ShimmedProcess | null = null;
  let phase: "initialize" | "new" | undefined;
  try {
    if (runtime.udsMcpServer && (thread.projectId !== CHAT_SCOPE || thread.role === "chat")) {
      assertCurrentTurn();
      const grant = runtime.udsMcpServer.issueCapabilityToken({
        projectId: thread.projectId,
        threadId,
        role: thread.role,
        ...(workerIntentRole !== undefined ? { workerIntentRole } : {}),
        trustLevel: "trusted",
        turnId: null,
      });
      capabilityToken = grant.token;
      const spec = resolveMcpBridgeLaunchSpec({
        controlSockPath: runtime.udsMcpServer.sockPath,
        capabilityToken: grant.token,
      });
      mcpServers = [
        {
          name: spec.name,
          command: spec.command,
          args: spec.args,
          env: spec.env,
        },
      ];
    }

    if (profile)
      mcpServers = mcpServers?.filter(
        (server) =>
          server.name === ANYPROJECTS_MCP_SERVER_NAME ||
          !profile.materializedServerNames.includes(server.name),
      );
    const clientCapabilities =
      catalogRole !== "group_coordinator" && shouldAdvertiseFormElicitation(thread)
        ? { elicitation: { form: {} } }
        : {};
    phase = "initialize";
    const initRes = await client.initialize({
      timeoutMs: runtime.initTimeoutMs,
      clientCapabilities,
    });
    if (
      binary &&
      (engine === "claude" || engine === "codex") &&
      initRes.rawResult["protocolVersion"] !== 1
    )
      throw new Error("Invalid ACP initialize response");
    phase = undefined;
    shimmedRef = getShimmed();
    const caps = initRes.caps;
    const roleContractAppend =
      catalogRole === "group_coordinator"
        ? getServerInstructionsForRole(catalogRole)
        : thread.readOnly === true
          ? buildReadOnlyBtwRoleContract(runtime.contractVersion)
          : buildRoleContract(
              thread.role,
              runtime.contractVersion,
              thread.repoId &&
                runtime.commandQueue.getState().repositories[thread.repoId]?.kind === "folder"
                ? "folder"
                : thread.repoId === null,
              runtime.udsMcpServer?.privilegedCommandsEnabled(capabilityToken),
            );

    const systemPromptAppend = caps.systemPrompt === "append" ? roleContractAppend : null;

    // Attempt session/load when resuming a still-active same-engine session after daemon restart
    if (canTryLoadSession && latestDbSession && caps.load && latestDbSession.acpSessionId) {
      let loadRes: Awaited<ReturnType<AcpSessionClient["loadSession"]>> | undefined;
      try {
        loadRes = await client.loadSession({
          sessionId: latestDbSession.acpSessionId,
          cwd,
          ...(mcpServers !== undefined ? { mcpServers } : {}),
          systemPromptAppend,
          timeoutMs: runtime.initTimeoutMs,
        });
      } catch (error) {
        if (error instanceof AuthExpiredError && error.confirmedByRpc) throw error;
        // キャンセルや所属変更は、保存済みセッションの期限切れを意味しない。
        assertCurrentTurn();
        runtime.mainDb.updateEngineSessionStatus(latestDbSession.id, "expired");
        explicitRehydrationReason = "session_load_failed";
        explicitPreviousEngine = latestDbSession.engine;
      }
      if (loadRes) {
        assertCurrentTurn();
        let persistedDbRow = latestDbSession;
        if (loadRes.sessionId !== latestDbSession.acpSessionId) {
          runtime.mainDb.updateEngineSessionSync(latestDbSession.id, {
            acpSessionId: loadRes.sessionId,
          });
          persistedDbRow = { ...latestDbSession, acpSessionId: loadRes.sessionId };
        }

        const sessionDefaultModel =
          desiredModel === null && !persistedDbRow.model
            ? resolvedModel(client.getModelOptions().currentModel)
            : null;
        const {
          model: appliedModel,
          effort: appliedEffort,
          automaticDefault,
        } = await applyInitialSessionConfig(
          client,
          caps.modelSwitch,
          desiredModel,
          desiredEffort,
          runtime.initTimeoutMs,
          persistedDbRow.model ?? null,
        );
        if (caps.modelSwitch === "runtime") {
          if (appliedModel !== (persistedDbRow.model ?? null)) {
            try {
              runtime.mainDb.updateEngineSessionSync(persistedDbRow.id, {
                model: appliedModel,
              });
              persistedDbRow = { ...persistedDbRow, model: appliedModel };
            } catch {
              // Keep persistedDbRow.model untouched so SessionHandle.persistedModel !== SessionHandle.model
              // retries persistence on the next turn without wrongly expiring the loaded session.
            }
          }
        }

        assertCurrentTurn();
        const isUninjectedFork =
          thread.origin === "fork" &&
          thread.parentThreadId !== null &&
          !runtime.mainDb
            .listEngineSessions(threadId)
            .some((s) => s.contractVersionInjected !== null);
        const hasPriorHistoryForUninjected =
          isUninjectedFork ||
          (persistedDbRow.contractVersionInjected === null &&
            (persistedDbRow.generation > 1 ||
              runtime.mainDb
                .listMessagesForThread(threadId)
                .some(
                  (m) => m.turnId !== turnId && (m.ordinal ?? 0) >= (thread.chatContextStart ?? 0),
                )));
        return registerSessionHandle(runtime, {
          accountId,
          catalogRole,
          binary,
          sessionDefaultModel: sessionDefaultModel ?? automaticDefault,
          automaticModel:
            engine === "antigravity" && desiredModel === null && appliedModel !== null,
          threadId,
          engine,
          model: appliedModel,
          effort: appliedEffort,
          cwd,
          client,
          caps,
          shimmed: shimmedRef,
          dbRow: persistedDbRow,
          needsRehydration: hasPriorHistoryForUninjected,
          rehydrationReason: hasPriorHistoryForUninjected
            ? isUninjectedFork
              ? "fork"
              : "crash_recovery"
            : null,
          needsParentHistory: isUninjectedFork,
          previousEngine: null,
          capabilityToken,
        });
      }
    }

    // Phase 4 `/fork` fast path: same engine & `caps.fork` & `caps.load` on initial forked session
    const isInitialFork =
      thread.origin === "fork" &&
      thread.parentThreadId !== null &&
      latestDbSession === null &&
      explicitRehydrationReason === null;
    if (isInitialFork && thread.parentThreadId) {
      const parentSession = runtime.mainDb.getLatestEngineSession(thread.parentThreadId);
      const state = runtime.commandQueue.getState();
      const parent = state.threads[thread.parentThreadId];
      const canFastFork =
        parent?.projectId === thread.projectId &&
        parent.role !== "chat" &&
        (runtime.commandQueue.getRepositoryForThread(parent, state)?.id ?? null) ===
          thread.repoId &&
        parentSession !== null &&
        parentSession.status === "active" &&
        parentSession.contractVersionInjected !== null &&
        parentSession.engine === engine &&
        sessionAccountId(parentSession) === accountId &&
        parentSession.acpSessionId !== null &&
        (thread.forkFromSeq === null ||
          (parentSession.syncedThroughSeq <= thread.forkFromSeq &&
            !runtime.activeTurns.has(thread.parentThreadId) &&
            !runtime.mainDb.hasThreadActivityAfterSeq(
              thread.projectId,
              thread.parentThreadId,
              thread.forkFromSeq,
            ))) &&
        caps.fork &&
        caps.load;
      if (canFastFork && parentSession.acpSessionId) {
        try {
          const loadRes = await client.loadSession({
            sessionId: parentSession.acpSessionId,
            cwd,
            ...(mcpServers !== undefined ? { mcpServers } : {}),
            systemPromptAppend,
            _meta: {
              fork: true,
              forkFromSessionId: parentSession.acpSessionId,
              ...(thread.forkFromSeq !== null ? { forkFromSeq: thread.forkFromSeq } : {}),
            },
            timeoutMs: runtime.initTimeoutMs,
          });
          if (
            loadRes.returnedSessionId === null ||
            loadRes.returnedSessionId === parentSession.acpSessionId
          ) {
            throw new Error(
              `Fast fork requires agent to return a child sessionId distinct from ${parentSession.acpSessionId}`,
            );
          }
          const sessionDefaultModel =
            desiredModel === null && !parentSession.model
              ? resolvedModel(client.getModelOptions().currentModel)
              : null;
          const {
            model: appliedModel,
            effort: appliedEffort,
            automaticDefault,
          } = await applyInitialSessionConfig(
            client,
            caps.modelSwitch,
            desiredModel,
            desiredEffort,
            runtime.initTimeoutMs,
          );
          assertCurrentTurn();
          const generation = runtime.mainDb.getNextEngineSessionGeneration(threadId);
          const engineSessionId = runtime.nextId();
          const dbRow = createAccountSession(runtime, accountId, {
            id: engineSessionId,
            threadId,
            engine,
            model: appliedModel,
            acpSessionId: loadRes.returnedSessionId,
            generation,
            syncedThroughSeq:
              thread.forkFromSeq === null
                ? parentSession.syncedThroughSeq
                : Math.min(parentSession.syncedThroughSeq, thread.forkFromSeq),
            contractVersionInjected: runtime.contractVersion,
            contextVersionInjected: parentSession.contextVersionInjected,
            cliVersion: caps.agentVersion || "unknown",
            status: "active",
            createdAt: runtime.now(),
          });
          return registerSessionHandle(runtime, {
            accountId,
            catalogRole,
            binary,
            sessionDefaultModel: sessionDefaultModel ?? automaticDefault,
            automaticModel:
              engine === "antigravity" && desiredModel === null && appliedModel !== null,
            threadId,
            engine,
            model: appliedModel,
            effort: appliedEffort,
            cwd,
            client,
            caps,
            shimmed: shimmedRef,
            dbRow,
            needsRehydration: false,
            rehydrationReason: null,
            needsParentHistory: false,
            previousEngine: parentSession.engine,
            capabilityToken,
          });
        } catch (error) {
          if (error instanceof AuthExpiredError && error.confirmedByRpc) throw error;
          assertCurrentTurn();
          // Fast fork unsupported or expired -> fall back to deterministic Rehydration (`reason: "fork"`)
          explicitRehydrationReason = "fork";
          explicitPreviousEngine = parentSession.engine;
        }
      } else {
        // Cross-engine `/fork` or engine without `caps.fork` (e.g., Grok) -> deterministic Rehydration
        explicitRehydrationReason = "fork";
        explicitPreviousEngine = parentSession?.engine ?? null;
      }
    }

    // Mandatory primary path: create next generation and inject Rehydration Packet whenever prior session/history exists
    const generation = runtime.mainDb.getNextEngineSessionGeneration(threadId);
    const engineSessionId = runtime.nextId();

    assertCurrentTurn();
    phase = "new";
    const newSessRes = await client.newSession({
      cwd,
      ...(mcpServers !== undefined ? { mcpServers } : {}),
      systemPromptAppend,
      timeoutMs: runtime.initTimeoutMs,
    });
    phase = undefined;
    if (revision === runtime.profileGeneration(engine))
      runtime.engineAuth?.record(engine, "session_new", revision, accountId);

    const sessionDefaultModel =
      desiredModel === null ? resolvedModel(client.getModelOptions().currentModel) : null;
    const {
      model: appliedModel,
      effort: appliedEffort,
      automaticDefault,
    } = await applyInitialSessionConfig(
      client,
      caps.modelSwitch,
      desiredModel,
      desiredEffort,
      runtime.initTimeoutMs,
    );

    assertCurrentTurn();
    const isUninjectedFork =
      thread.origin === "fork" &&
      thread.parentThreadId !== null &&
      !runtime.mainDb.listEngineSessions(threadId).some((s) => s.contractVersionInjected !== null);
    const hasPriorSessionOrHistory =
      latestDbSession !== null ||
      explicitRehydrationReason === "fork" ||
      isUninjectedFork ||
      runtime.mainDb.hasMultipleMessagesForThread(threadId);
    const rehydrationReason: RehydrationReason | null =
      explicitRehydrationReason ??
      (isUninjectedFork
        ? "fork"
        : latestDbSession !== null
          ? latestDbSession.engine !== engine
            ? "engine_switch"
            : latestDbSession.status === "crashed"
              ? "crash_recovery"
              : latestDbSession.status === "expired"
                ? "session_expired"
                : "model_respawn"
          : hasPriorSessionOrHistory
            ? "crash_recovery"
            : null);

    const previousEngine = explicitPreviousEngine ?? latestDbSession?.engine ?? null;

    const dbRow = createAccountSession(runtime, accountId, {
      id: engineSessionId,
      threadId,
      engine,
      model: appliedModel,
      acpSessionId: newSessRes.sessionId,
      generation,
      syncedThroughSeq: latestDbSession?.syncedThroughSeq ?? 0,
      contractVersionInjected: null,
      contextVersionInjected: null,
      cliVersion: caps.agentVersion || "unknown",
      status: "active",
      createdAt: runtime.now(),
    });

    return registerSessionHandle(runtime, {
      accountId,
      catalogRole,
      binary,
      sessionDefaultModel: sessionDefaultModel ?? automaticDefault,
      automaticModel: engine === "antigravity" && desiredModel === null && appliedModel !== null,
      threadId,
      engine,
      model: appliedModel,
      effort: appliedEffort,
      cwd,
      client,
      caps,
      shimmed: shimmedRef,
      dbRow,
      needsRehydration: hasPriorSessionOrHistory,
      rehydrationReason,
      needsParentHistory: isUninjectedFork || explicitRehydrationReason === "fork",
      previousEngine,
      capabilityToken,
    });
  } catch (err) {
    shimmedRef = shimmedRef ?? getShimmed();
    try {
      await client.close({ timeoutMs: 2_000, escalateSigkill: !shimmedRef });
    } catch {
      // ignore
    }
    if (shimmedRef) {
      try {
        await shimmedRef.stop(2_000);
      } catch {
        // ignore
      }
      runtime.mainDb.deleteProcess(shimmedRef.pid);
    }
    if (capabilityToken) {
      runtime.udsMcpServer?.revokeToken(capabilityToken);
    }
    if (phase && binaryStartupFailure(err, phase === "initialize", client.getStderr()))
      onBinaryFailure();
    throw err;
  }
}

function createAcpClient(
  runtime: SessionRuntime,
  catalogRole: McpCatalogRole,
  threadId: string,
  role: ThreadRole,
  engine: EngineId,
  accountId: string,
  cwd: string,
  spawnOptions: EngineSpawnOptions,
  binary: BinaryLease | undefined,
  readOnly = false,
): { readonly client: AcpSessionClient; readonly getShimmed: () => ShimmedProcess | null } {
  let shimmedRef: ShimmedProcess | null = null;
  const spawner: AcpProcessSpawner = runtime.createSpawnerOverride
    ? runtime.createSpawnerOverride(threadId, engine)
    : (spec, env, spawnCwd) => {
        const shimmed = spawnWithShim({
          command: spec.command,
          args: spec.args,
          cwd: spawnCwd,
          env,
          threadId,
          ...(runtime.shimPath !== undefined ? { shimPath: runtime.shimPath } : {}),
        });
        shimmedRef = shimmed;
        runtime.mainDb.recordProcess({
          pid: shimmed.pid,
          pgid: shimmed.pgid,
          startTime: shimmed.startTime,
          threadId,
          engine,
          recordedAt: runtime.now(),
        });
        void shimmed.exited.then(() => {
          if (!runtime.shuttingDown) {
            runtime.mainDb.deleteProcess(shimmed.pid);
          }
        });
        return shimmed.child;
      };

  // Layer 1 role profile env hints (Coordinator and read-only `/btw` are strictly read-only)
  const baseEnv = { ...runtime.binaryResolver?.env, ...runtime.extraEnv };
  const launch = engineLaunch(
    engine,
    runtime.accounts?.resolveProfile(engine, baseEnv, accountId).env ?? baseEnv,
    binary,
    spawnOptions,
  );
  const roleEnv: NodeJS.ProcessEnv = {
    ...launch.env,
    [PROCESS_SCOPE_ENV]: runtime.processScope,
    ANYPROJECTS_ROLE: role,
    ...(role === "coordinator" || readOnly ? { ANYPROJECTS_READ_ONLY: "1" } : {}),
  };

  const dynamicSpec = runtime.engineSpecFactory?.(engine, spawnOptions);
  let specOverride = dynamicSpec ?? runtime.engineSpecs[engine];
  if (
    !specOverride &&
    binary?.source === "unresolved" &&
    (engine === "antigravity" || engine === "grok")
  )
    throw new Error("Engine CLI not installed");
  if (!specOverride && binary?.commandOverride) specOverride = launch.acp;
  const generation = runtime.profileGeneration(engine);
  const current = () => generation === runtime.profileGeneration(engine);
  const client = new AcpSessionClient({
    engine,
    cwd,
    spawner: (spec, env, spawnCwd) => {
      // spawnStagger の待機中に PATH 上のリンクが差し替わっていないか再検査する。
      binary?.assertCurrent?.();
      const targets = runtime.startupTargets.get(client);
      if (targets)
        runtime.startupTargets.set(
          client,
          targets.map((target) => ({
            ...target,
            path: target.path ?? env.PATH,
            pathExt: target.pathExt ?? env.PATHEXT,
          })),
        );
      return spawner(spec, env, spawnCwd);
    },
    spawnOptions,
    spawnStagger: runtime.spawnStagger,
    defaultRequestTimeoutMs: runtime.initTimeoutMs,
    autoAllowMcpServers: [ANYPROJECTS_MCP_SERVER_NAME],
    allowsMcpInput: (input, kind, name) =>
      allowsImmediateMcpInput(
        input,
        kind,
        cwd,
        join(runtime.dataDir, "secrets"),
        runtime.wsGateway.attachments?.root,
        name,
      ),
    ...(engine === "antigravity"
      ? {
          antigravityBuiltin: {
            tools: new Set(getToolsForRole(catalogRole).map((tool) => tool.name)),
          },
        }
      : {}),
    ...(specOverride !== undefined ? { spec: specOverride } : {}),
    env: roleEnv,
    onRpcAuthRequired: () => {
      if (current()) runtime.engineAuth?.record(engine, "rpc_auth_required", generation, accountId);
    },
    onEvent: (event) => {
      if (!current() || (runtime.accounts && accountId !== runtime.accounts.activeId(engine)))
        return;
      if (event.type === "QuotaStatusUpdated") {
        runtime.engineUsageService?.recordLiveQuotaPools(event.engine, event.pools, "acp_quota");
      } else if (event.type === "PlanTierDetected") {
        runtime.engineUsageService?.recordPlanLabel(event.engine, event.planLabel);
      }
    },
  });

  if (generation !== undefined) runtime.profileGenerations.set(client, generation);
  return { client, getShimmed: () => shimmedRef };
}

function registerSessionHandle(
  runtime: SessionRuntime,
  params: {
    readonly accountId: string;
    readonly catalogRole: McpCatalogRole;
    readonly binary: BinaryLease | undefined;
    readonly sessionDefaultModel: string | null;
    readonly automaticModel: boolean;
    readonly threadId: string;
    readonly engine: EngineId;
    readonly model: string | null;
    readonly effort: string | null;
    readonly cwd: string;
    readonly client: AcpSessionClient;
    readonly caps: EngineCaps;
    readonly shimmed: ShimmedProcess | null;
    readonly dbRow: EngineSessionRow;
    readonly needsRehydration: boolean;
    readonly rehydrationReason: RehydrationReason | null;
    readonly needsParentHistory: boolean;
    readonly previousEngine: EngineId | null;
    readonly capabilityToken: string | null;
  },
): SessionHandle {
  const {
    threadId,
    engine,
    model,
    effort,
    cwd,
    client,
    caps,
    shimmed,
    dbRow,
    needsRehydration,
    rehydrationReason,
    needsParentHistory,
    previousEngine,
    capabilityToken,
  } = params;

  const priorTurnsOnSession = runtime.mainDb.countTurnsForEngineSession(dbRow.id);

  const handle: SessionHandle & { readonly accountId: string } = {
    accountId: params.accountId,
    catalogRole: params.catalogRole,
    binary: params.binary,
    lastContextHygieneHintVersion: null,
    lastActiveAt: runtime.now(),
    automaticModel: params.automaticModel,
    sessionDefaultModel: params.sessionDefaultModel,
    threadId,
    engine,
    model,
    persistedModel: dbRow.model ?? null,
    effort,
    cwd,
    client,
    engineSessionId: dbRow.id,
    generation: dbRow.generation,
    caps,
    shimmed,
    initialized: true,
    acpSessionId: dbRow.acpSessionId,
    syncedThroughSeq: dbRow.syncedThroughSeq,
    contractVersionInjected: dbRow.contractVersionInjected,
    contextVersionInjected: dbRow.contextVersionInjected,
    turnsSinceContractInjection: priorTurnsOnSession,
    needsRehydration,
    rehydrationReason,
    needsParentHistory,
    previousEngine,
    unsubscribeEvents: null,
    unsubscribeExit: null,
    capabilityToken,
  };

  handle.unsubscribeEvents = client.onEvent((event) => {
    handle.lastActiveAt = runtime.now();
    if (event.type === "ElicitationCancelled" || event.type === "PermissionCancelled") {
      const turnCtx = runtime.activeTurns.get(threadId);
      if (turnCtx && turnCtx.sessionHandle === handle) {
        turnCtx.eventChain = turnCtx.eventChain
          .then(() => runtime.events.handleAcpCancellationEvent(handle, event))
          .catch(() => undefined);
      } else {
        void runtime.events.handleAcpCancellationEvent(handle, event).catch(() => undefined);
      }
      return;
    }
    const turnCtx = runtime.activeTurns.get(threadId);
    if (
      !turnCtx ||
      (event.type !== "TurnEnded" && (turnCtx.cancelled || turnCtx.finished)) ||
      turnCtx.sessionHandle !== handle ||
      runtime.shuttingDown
    ) {
      if (event.type === "ElicitationRequested") {
        handle.client.resolveElicitation(event.requestId, { action: "cancel" });
      }
      return;
    }
    turnCtx.eventChain = turnCtx.eventChain
      .then(() => runtime.events.handleAcpEvent(turnCtx, handle, event))
      .catch(() => undefined);
  });

  handle.unsubscribeExit = client.onExit(() => {
    if (runtime.sessions.get(threadId) === handle)
      runtime.activeTurns.get(threadId)?.abortReadiness?.("process_exited");
    if (shimmed) void shimmed.exited.then(() => handle.binary?.release());
    else handle.binary?.release();
    if (handle.capabilityToken) {
      runtime.udsMcpServer?.revokeToken(handle.capabilityToken);
    }
    if (runtime.sessions.get(threadId) === handle) {
      runtime.sessions.delete(threadId);
      refreshIdleSessions(runtime);
    }
    if (!runtime.shuttingDown) {
      try {
        runtime.mainDb.markEngineSessionCrashedIfActive(dbRow.id);
      } catch {
        // ignore if DB closed
      }
    }
  });

  runtime.sessions.set(threadId, handle);
  return handle;
}
