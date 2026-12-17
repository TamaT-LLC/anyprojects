import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClientFrame,
  DEFAULT_DECISION_ON_IDLE,
  DEFAULT_PUSH_SUBSCRIPTION_FILTER,
  type Decision,
  EMPTY_TEST_DELTA_SUMMARY,
  type ExecutionPlan,
  isPairedDeviceActive,
  LOCAL_WS_TOKEN_HEADER,
  LOCAL_WS_TOKEN_PREFIX,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
  type ServerFrame,
  type VerificationRun,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { DevicePairingService, toPairedDeviceRecord } from "../src/remote/pairing.js";
import {
  isLockScreenQuickApprovalBlocked,
  PushNotificationDispatcher,
  type PushRelayPayload,
} from "../src/remote/push-dispatcher.js";
import { CommandQueue, type ExecutedCommandResult } from "../src/runtime/command-queue.js";
import { DesktopNotificationHub } from "../src/runtime/control-socket.js";
import { WsGateway } from "../src/ws/gateway.js";
import {
  generateEphemeralLocalWsToken,
  LOCAL_WS_TOKEN_FILE_NAME,
  loadOrCreateLocalWsToken,
} from "../src/ws/local-token.js";
import {
  authenticateConnection,
  classifyConnection,
  type RemoteAuthenticator,
  WS_CLOSE_REMOTE_AUTH_REQUIRED,
  WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON,
} from "../src/ws/remote-auth.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTempDir(prefix = "ap-p7-auth-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function expectWsRejected(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ readonly code: number; readonly reason: string }> {
  const ws = new WebSocket(url, { headers });
  const closed = await new Promise<{ readonly code: number; readonly reason: string }>(
    (resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for WS close")), 5_000);
      ws.once("close", (code, reason) => {
        clearTimeout(timer);
        resolve({ code, reason: reason.toString("utf8") });
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    },
  );
  expect(closed).toEqual({
    code: WS_CLOSE_REMOTE_AUTH_REQUIRED,
    reason: WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON,
  });
  return closed;
}

async function connectWs(url: string, headers: Record<string, string> = {}) {
  const ws = new WebSocket(url, { headers });
  const frames: ServerFrame[] = [];
  const waiters: Array<() => void> = [];
  ws.on("message", (raw) => {
    frames.push(JSON.parse(raw.toString("utf8")) as ServerFrame);
    for (const wake of waiters.splice(0)) {
      wake();
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return {
    ws,
    frames,
    send(frame: ClientFrame) {
      ws.send(JSON.stringify(frame));
    },
    async waitFor(predicate: (f: ServerFrame) => boolean, timeoutMs = 5_000): Promise<ServerFrame> {
      const hit = frames.find(predicate);
      if (hit) return hit;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`Timed out waiting for WS frame: ${JSON.stringify(frames)}`)),
            Math.max(1, deadline - Date.now()),
          );
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
        const next = frames.find(predicate);
        if (next) return next;
      }
      throw new Error("Timed out waiting for WS frame");
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close();
      });
    },
  };
}

async function httpGet(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ readonly statusCode: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: "127.0.0.1", port, path, method: "GET", headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function makeDummyResult(commandId: string, seq = 42): ExecutedCommandResult {
  return {
    commandId,
    command: {
      type: "CancelReminder",
      projectId: "proj-1",
      threadId: "thread-1",
    },
    source: "external",
    duplicate: false,
    prevSeq: seq - 1,
    seq,
    events: [],
    outboxEffects: [],
    ops: [],
    state: {} as ExecutedCommandResult["state"],
  };
}

describe("Phase 7 local WS token auth, proxy non-escalation, ResolveDecision scope, and push risk blocking", () => {
  it("creates <dataDir>/local-ws.token with apl_ prefix and 0600 permissions and reuses it across loads", async () => {
    const dir = makeTempDir();
    const token1 = await loadOrCreateLocalWsToken(dir);
    expect(token1.startsWith(LOCAL_WS_TOKEN_PREFIX)).toBe(true);
    expect(token1.length).toBeGreaterThan(20);

    const tokenPath = join(dir, LOCAL_WS_TOKEN_FILE_NAME);
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(tokenPath, "utf8").trim()).toBe(token1);

    const token2 = await loadOrCreateLocalWsToken(dir);
    expect(token2).toBe(token1);

    // Corrupted/invalid token file is replaced cleanly
    writeFileSync(tokenPath, "invalid_prefix_token\n", { mode: 0o644 });
    const token3 = await loadOrCreateLocalWsToken(dir);
    expect(token3.startsWith(LOCAL_WS_TOKEN_PREFIX)).toBe(true);
    expect(token3).not.toBe(token1);
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);

    const ephemeral = generateEphemeralLocalWsToken();
    expect(ephemeral.startsWith(LOCAL_WS_TOKEN_PREFIX)).toBe(true);
  });

  it("enforces Step 1 proxy/remote priority over localToken and rejects missing/wrong localToken with 4401", async () => {
    const dir = makeTempDir();
    const localToken = await loadOrCreateLocalWsToken(dir);
    const mainDb = new MainDb(join(dir, "main.db"));
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    const pairing = new DevicePairingService({ store: mainDb });
    const remoteAuthenticator: RemoteAuthenticator = {
      authenticate: (token) => pairing.authenticateToken(token),
      isDeviceActive: (id) => {
        const row = mainDb.getDeviceToken(id);
        return !!row && isPairedDeviceActive(toPairedDeviceRecord(row), Date.now());
      },
    };
    const gateway = new WsGateway({
      epoch: "epoch-p7",
      mainDb,
      commandQueue,
      port: 0,
      localWsToken: localToken,
      remoteAuthenticator,
    });
    const { port, baseWsUrl, wsUrl } = await gateway.start();
    cleanups.push(async () => {
      await gateway.close();
      mainDb.close();
    });

    // 1. Missing or wrong localToken on loopback -> 4401 & HTTP 401
    await expectWsRejected(baseWsUrl);
    await expectWsRejected(`${baseWsUrl}?localToken=apl_wrong_token_value_123456`);
    await expectWsRejected(baseWsUrl, { [LOCAL_WS_TOKEN_HEADER]: "apl_wrong_token_value_123456" });
    expect((await httpGet(port, "/health")).statusCode).toBe(401);

    // 2. Valid localToken via header or query -> local authContext
    const headerClient = await connectWs(baseWsUrl, { [LOCAL_WS_TOKEN_HEADER]: localToken });
    cleanups.push(() => headerClient.close());
    headerClient.send({ t: "subscribe", projectId: "", liveThreads: [] });
    const snapHeader = await headerClient.waitFor((f) => f.t === "snapshot");
    expect(snapHeader.t === "snapshot" && snapHeader.state.authContext).toEqual({
      mode: "local",
      scope: "local",
    });

    const queryClient = await connectWs(wsUrl);
    cleanups.push(() => queryClient.close());
    queryClient.send({ t: "subscribe", projectId: "", liveThreads: [] });
    const snapQuery = await queryClient.waitFor((f) => f.t === "snapshot");
    expect(snapQuery.t === "snapshot" && snapQuery.state.authContext).toEqual({
      mode: "local",
      scope: "local",
    });

    // 3. Proxy/Remote indicators + valid localToken MUST NEVER escalate to local!
    for (const headers of [
      { "Tailscale-User-Login": "alice@ts.net", [LOCAL_WS_TOKEN_HEADER]: localToken },
      { "X-Forwarded-For": "100.64.0.9", [LOCAL_WS_TOKEN_HEADER]: localToken },
      { Forwarded: "for=100.64.0.9", [LOCAL_WS_TOKEN_HEADER]: localToken },
      { "X-Real-Ip": "100.64.0.9", [LOCAL_WS_TOKEN_HEADER]: localToken },
      { Host: "mac.tailnet.ts.net", [LOCAL_WS_TOKEN_HEADER]: localToken },
      { "x-anyprojects-remote": "1", [LOCAL_WS_TOKEN_HEADER]: localToken },
    ] as const) {
      await expectWsRejected(wsUrl, headers);
      expect((await httpGet(port, "/health", headers)).statusCode).toBe(401);
    }

    await expectWsRejected(`${wsUrl}&client=mobile`);

    // Direct unit check on non-loopback peer even with valid localToken
    const nonLoopbackClass = classifyConnection({
      url: `/ws?localToken=${encodeURIComponent(localToken)}`,
      headers: { host: "127.0.0.1:43120", [LOCAL_WS_TOKEN_HEADER]: localToken },
      socket: { remoteAddress: "192.168.1.25" },
    });
    expect(nonLoopbackClass.kind).toBe("remote");
    expect(authenticateConnection(nonLoopbackClass, remoteAuthenticator, localToken).ok).toBe(
      false,
    );

    // 4. Loopback with BOTH apd_ device token and valid localToken -> stays remote!
    const issuedSup = pairing.issueToken({ deviceName: "Phone", scope: "supervisor" });
    const bothClient = await connectWs(`${wsUrl}&token=${encodeURIComponent(issuedSup.token)}`, {
      "Tailscale-User-Login": "alice@ts.net",
      [LOCAL_WS_TOKEN_HEADER]: localToken,
    });
    cleanups.push(() => bothClient.close());
    bothClient.send({ t: "subscribe", projectId: "", liveThreads: [] });
    const remoteSnap = await bothClient.waitFor((f) => f.t === "snapshot");
    expect(remoteSnap.t === "snapshot" && remoteSnap.state.authContext).toMatchObject({
      mode: "remote",
      scope: "supervisor",
      deviceId: issuedSup.device.id,
    });
  });

  it("enforces server-derived ResolveDecision scope authorization and routes adopt resolutions", async () => {
    const dir = makeTempDir();
    const mainDb = new MainDb(join(dir, "main.db"));
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    const pairing = new DevicePairingService({ store: mainDb });
    const remoteAuthenticator: RemoteAuthenticator = {
      authenticate: (token) => pairing.authenticateToken(token),
      isDeviceActive: (id) => {
        const row = mainDb.getDeviceToken(id);
        return !!row && isPairedDeviceActive(toPairedDeviceRecord(row), Date.now());
      },
    };

    const projectId = "proj-p7";
    await commandQueue.enqueue({
      source: "external",
      command: {
        type: "CreateProject",
        projectId,
        primaryThreadId: "coord-1",
        name: "Phase7 Auth",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      },
    });

    const decisions = new Map<string, Decision>();
    const runs = new Map<string, VerificationRun>();
    const plans = new Map<string, ExecutionPlan>();

    const baseRun: VerificationRun = {
      id: "run-unsandboxed",
      projectId,
      repoId: "repo-1",
      threadId: "worker-1",
      turnId: "turn-1",
      checkpointRef: "refs/anyprojects/checkpoints/worker-1/turn-1",
      baseRef: "refs/heads/main",
      baseSha: "aaa",
      headTreeHash: "bbb",
      mergedTreeHash: "ccc",
      verifiedCommitSha: null,
      specHash: "spec-1",
      requestedScope: "full_adoptable",
      adoptable: false,
      executedCommandIds: [],
      status: "awaiting_approval",
      failureKind: null,
      exitCode: null,
      failedCommandId: null,
      errorKind: null,
      logBlobSha256: null,
      logDigest: null,
      testDelta: EMPTY_TEST_DELTA_SUMMARY,
      conflictingFiles: [],
      sandboxMode: "human_approved_unsandboxed",
      envFingerprint: null,
      startedAt: 10,
      endedAt: null,
    };
    runs.set("run-unsandboxed", baseRun);
    runs.set("run-sandboxed", {
      ...baseRun,
      id: "run-sandboxed",
      sandboxMode: "os_sandbox",
    });

    plans.set("plan-extra", {
      id: "plan-extra",
      projectId,
      coordinatorThreadId: "coord-1",
      title: "Extra cmd plan",
      goal: "Test",
      template: "parallel_implement",
      status: "awaiting_approval",
      permissionEnvelope: {
        allowedRepoIds: ["repo-1"],
        allowWorktreeMutations: true,
        allowedVerificationSpecHashes: { "repo-1": "spec-1" },
        extraAllowedCommands: [{ executable: "pnpm", argsPrefix: ["test"] }],
      },
      revision: 1,
      createdAt: 10,
      updatedAt: 10,
    });

    const baseDecision: Decision = {
      id: "dec-unsandboxed",
      projectId,
      threadId: "worker-1",
      kind: "permission",
      status: "pending",
      trustLevel: "trusted",
      sourceRefId: "run-unsandboxed",
      riskLevel: "critical",
      question: "Allow unsandboxed verification?",
      options: [
        { id: "approve", label: "Approve", riskLevel: "critical" },
        { id: "deny", label: "Deny", riskLevel: "low" },
      ],
      recommendedOptionId: null,
      evidence: { verificationRunId: "run-unsandboxed" },
      blockingScope: {
        blockedThreadIds: ["worker-1"],
        blockedNodeIds: [],
        continuingCount: 0,
        impactSummary: "1 worker blocked",
      },
      defaultOnIdle: DEFAULT_DECISION_ON_IDLE,
      chosenOptionId: null,
      responseNote: null,
      createdAt: 20,
      resolvedAt: null,
    };
    decisions.set("dec-unsandboxed", baseDecision);

    decisions.set("dec-question", {
      ...baseDecision,
      id: "dec-question",
      kind: "question",
      sourceRefId: "worker-1",
      riskLevel: "low",
      question: "Pick serialization format?",
      options: [
        { id: "json", label: "JSON", riskLevel: "low" },
        { id: "cbor", label: "CBOR", riskLevel: "low" },
      ],
      evidence: null,
    });

    decisions.set("dec-plan-extra", {
      ...baseDecision,
      id: "dec-plan-extra",
      kind: "plan_approval",
      sourceRefId: "plan-extra",
      riskLevel: "high",
      question: "Approve plan with extra commands?",
      options: [{ id: "approve", label: "Approve", riskLevel: "high" }],
      evidence: null,
    });

    decisions.set("dec-adopt", {
      ...baseDecision,
      id: "dec-adopt",
      kind: "adopt",
      sourceRefId: "run-sandboxed",
      riskLevel: "low",
      question: "Adopt verified work?",
      options: [
        { id: "merge_local", label: "Merge", riskLevel: "low", action: "merge_local" },
        { id: "create_pr", label: "Create PR", riskLevel: "low", action: "create_pr" },
      ],
      evidence: { verificationRunId: "run-sandboxed" },
    });

    // Attach Phase 7 DB reader methods to mainDb instance (matching db-orch MainDb contract)
    Object.assign(mainDb, {
      getDecision: (id: string) => decisions.get(id) ?? null,
      getVerificationRun: (id: string) => runs.get(id) ?? null,
      getExecutionPlan: (id: string) => plans.get(id) ?? null,
    });

    const adoptWorktreeSpy = vi.fn(async (cmdId: string) => makeDummyResult(cmdId, 100));
    const createPrSpy = vi.fn(async (cmdId: string) => makeDummyResult(cmdId, 101));
    const runVerifySpy = vi.fn(async (cmdId: string) => makeDummyResult(cmdId, 102));
    const updateSpecSpy = vi.fn(async (cmdId: string) => makeDummyResult(cmdId, 103));
    const releaseDecisionSpy = vi.fn();
    const reserveDecisionSpy = vi
      .spyOn(commandQueue, "reserveDecisionOperation")
      .mockResolvedValue({ release: releaseDecisionSpy });

    const gateway = new WsGateway({
      epoch: "epoch-p7-dec",
      mainDb,
      commandQueue,
      port: 0,
      remoteAuthenticator,
      adoptWorktree: adoptWorktreeSpy,
      createPullRequest: createPrSpy,
      runVerification: runVerifySpy,
      updateRepositoryVerificationSpec: updateSpecSpy,
    });
    const { baseWsUrl, wsUrl } = await gateway.start();
    cleanups.push(async () => {
      await gateway.close();
      mainDb.close();
    });

    const supToken = pairing.issueToken({ deviceName: "Sup Phone", scope: "supervisor" });
    const fullToken = pairing.issueToken({ deviceName: "Full Laptop", scope: "full" });

    const supWs = await connectWs(`${baseWsUrl}?token=${encodeURIComponent(supToken.token)}`, {
      "x-anyprojects-remote": "1",
    });
    const fullWs = await connectWs(`${baseWsUrl}?token=${encodeURIComponent(fullToken.token)}`, {
      "x-anyprojects-remote": "1",
    });
    const localWs = await connectWs(wsUrl);
    cleanups.push(
      () => supWs.close(),
      () => fullWs.close(),
      () => localWs.close(),
    );

    // 1. Supervisor cannot invoke UpdateRepositoryVerificationSpec or RunVerification
    supWs.send({
      t: "command",
      commandId: "cmd-sup-spec",
      payload: { type: "UpdateRepositoryVerificationSpec", projectId, commands: [] },
    });
    expect(
      await supWs.waitFor((f) => f.t === "command.error" && f.commandId === "cmd-sup-spec"),
    ).toMatchObject({
      code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
    });

    supWs.send({
      t: "command",
      commandId: "cmd-sup-runv",
      payload: { type: "RunVerification", projectId, threadId: "worker-1" },
    });
    expect(
      await supWs.waitFor((f) => f.t === "command.error" && f.commandId === "cmd-sup-runv"),
    ).toMatchObject({
      code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
    });

    // 2. Supervisor ResolveDecision rejections BEFORE calling CommandQueue
    const supervisorForbiddenPayloads: Array<{
      readonly id: string;
      readonly payload: Extract<ClientFrame, { t: "command" }>["payload"];
    }> = [
      {
        id: "sup-unsandboxed",
        payload: {
          type: "ResolveDecision",
          projectId,
          decisionId: "dec-unsandboxed",
          optionId: "approve",
        },
      },
      {
        id: "sup-question-note",
        payload: {
          type: "ResolveDecision",
          projectId,
          decisionId: "dec-question",
          optionId: "json",
          responseNote: "Also rewrite auth.ts",
        },
      },
      {
        id: "sup-question-doc",
        payload: {
          type: "ResolveDecision",
          projectId,
          decisionId: "dec-question",
          optionId: "json",
          recordToDecisionsDoc: true,
        },
      },
      {
        id: "sup-plan-extra",
        payload: {
          type: "ResolveDecision",
          projectId,
          decisionId: "dec-plan-extra",
          optionId: "approve",
        },
      },
      {
        id: "sup-adopt",
        payload: {
          type: "ResolveDecision",
          projectId,
          decisionId: "dec-adopt",
          optionId: "merge_local",
        },
      },
    ];

    for (const testCase of supervisorForbiddenPayloads) {
      supWs.send({ t: "command", commandId: testCase.id, payload: testCase.payload });
      const err = await supWs.waitFor(
        (f) => f.t === "command.error" && f.commandId === testCase.id,
      );
      expect(err).toMatchObject({
        t: "command.error",
        commandId: testCase.id,
        code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
      });
    }
    expect(adoptWorktreeSpy).not.toHaveBeenCalled();

    // 2b. Unknown optionId and already-resolved decision are rejected BEFORE any Git handler runs
    fullWs.send({
      t: "command",
      commandId: "full-bad-opt",
      payload: {
        type: "ResolveDecision",
        projectId,
        decisionId: "dec-adopt",
        optionId: "does_not_exist",
      },
    });
    expect(
      await fullWs.waitFor((f) => f.t === "command.error" && f.commandId === "full-bad-opt"),
    ).toMatchObject({ code: "INVALID_STATE" });
    expect(adoptWorktreeSpy).not.toHaveBeenCalled();

    decisions.set("dec-adopt-done", {
      ...baseDecision,
      id: "dec-adopt-done",
      kind: "adopt",
      status: "resolved",
      sourceRefId: "run-sandboxed",
      options: [{ id: "merge_local", label: "Merge", riskLevel: "low", action: "merge_local" }],
    });
    fullWs.send({
      t: "command",
      commandId: "full-done-dec",
      payload: {
        type: "ResolveDecision",
        projectId,
        decisionId: "dec-adopt-done",
        optionId: "merge_local",
      },
    });
    expect(
      await fullWs.waitFor((f) => f.t === "command.error" && f.commandId === "full-done-dec"),
    ).toMatchObject({ code: "INVALID_STATE" });
    expect(adoptWorktreeSpy).not.toHaveBeenCalled();

    // 3. Full scope can resolve `adopt` -> routes to adoptWorktree & createPullRequest handlers
    fullWs.send({
      t: "command",
      commandId: "full-merge",
      payload: {
        type: "ResolveDecision",
        projectId,
        decisionId: "dec-adopt",
        optionId: "merge_local",
      },
    });
    expect(
      await fullWs.waitFor((f) => f.t === "command.ack" && f.commandId === "full-merge"),
    ).toMatchObject({
      t: "command.ack",
      ok: true,
    });
    expect(adoptWorktreeSpy).toHaveBeenCalledTimes(1);

    localWs.send({
      t: "command",
      commandId: "local-pr",
      payload: {
        type: "ResolveDecision",
        projectId,
        decisionId: "dec-adopt",
        optionId: "create_pr",
        responseNote: "Verified implementation PR",
      },
    });
    expect(
      await localWs.waitFor((f) => f.t === "command.ack" && f.commandId === "local-pr"),
    ).toMatchObject({
      t: "command.ack",
      ok: true,
    });
    expect(reserveDecisionSpy).toHaveBeenCalledWith(
      projectId,
      "dec-adopt",
      "create_pr",
      "worker-1",
    );
    expect(releaseDecisionSpy).toHaveBeenCalledTimes(1);
    expect(createPrSpy).toHaveBeenCalledWith(
      "local-pr",
      {
        type: "CreatePullRequest",
        projectId,
        threadId: "worker-1",
        title: "Verified implementation PR",
        body: "",
      },
      {
        decisionId: "dec-adopt",
        optionId: "create_pr",
        responseNote: "Verified implementation PR",
      },
    );

    // 3b. Idempotent replay of ResolveDecision for translated RecordPullRequestCreated receipt succeeds
    const resolvedAdopt = decisions.get("dec-adopt");
    if (resolvedAdopt) {
      decisions.set("dec-adopt", {
        ...resolvedAdopt,
        status: "resolved",
        chosenOptionId: "create_pr",
      });
    }
    vi.spyOn(mainDb, "getCommandReceipt").mockImplementation((cmdId: string) =>
      cmdId === "local-pr-replay"
        ? {
            commandId: "local-pr-replay",
            commandType: "RecordPullRequestCreated",
            resultSeq: 101,
            targetKey: null,
            createdAt: 100,
          }
        : null,
    );
    const prCallsBeforeReplay = createPrSpy.mock.calls.length;
    localWs.send({
      t: "command",
      commandId: "local-pr-replay",
      payload: {
        type: "ResolveDecision",
        projectId,
        decisionId: "dec-adopt",
        optionId: "create_pr",
      },
    });
    expect(
      await localWs.waitFor((f) => f.t === "command.ack" && f.commandId === "local-pr-replay"),
    ).toMatchObject({ t: "command.ack", ok: true });
    expect(createPrSpy.mock.calls.length).toBe(prCallsBeforeReplay);

    // 3c. Idempotent replay of Arena PR ResolveDecision restores strategy: "pr" for receipt matching
    const arenaId = "arena-replay-1";
    const origGetState = commandQueue.getState.bind(commandQueue);
    vi.spyOn(commandQueue, "getState").mockImplementation(() => ({
      ...origGetState(),
      arenas: {
        ...origGetState().arenas,
        [arenaId]: {
          id: arenaId,
          projectId,
          title: "Arena PR Replay",
          prompt: "Compare",
          baseCommit: "aaa",
          contextVersion: 1,
          sourceThreadId: "coord-1",
          sourceSeq: 1,
          engines: ["codex"],
          workerThreadIds: ["worker-1"],
          status: "adopted",
          winnerThreadId: "worker-1",
          createdAt: 10,
          updatedAt: 20,
        },
      },
    }));
    decisions.set("dec-arena-pr", {
      ...baseDecision,
      id: "dec-arena-pr",
      kind: "adopt",
      status: "resolved",
      sourceRefId: arenaId,
      threadId: "worker-1",
      chosenOptionId: "create_pr",
      options: [{ id: "create_pr", label: "Create PR", riskLevel: "low", action: "create_pr" }],
    });
    vi.spyOn(mainDb, "getCommandReceipt").mockImplementation((cmdId: string) =>
      cmdId === "arena-pr-replay"
        ? {
            commandId: "arena-pr-replay",
            commandType: "FinalizeArenaAdoption",
            resultSeq: 105,
            targetKey: `${projectId}:${arenaId}:worker-1:pr`,
            createdAt: 100,
          }
        : null,
    );
    const enqueueReplaySpy = vi.spyOn(commandQueue, "enqueue");
    // Ensure CommandQueue's internal state also sees the adopted arena during doesReceiptMatchReservedCommand
    (
      origGetState().arenas as Record<
        string,
        ReturnType<typeof commandQueue.getState>["arenas"][string]
      >
    )[arenaId] = {
      id: arenaId,
      projectId,
      title: "Arena PR Replay",
      prompt: "Compare",
      baseCommit: "aaa",
      contextVersion: 1,
      sourceThreadId: "coord-1",
      sourceSeq: 1,
      engines: ["codex"],
      workerThreadIds: ["worker-1"],
      status: "adopted",
      winnerThreadId: "worker-1",
      createdAt: 10,
      updatedAt: 20,
    };
    localWs.send({
      t: "command",
      commandId: "arena-pr-replay",
      payload: {
        type: "ResolveDecision",
        projectId,
        decisionId: "dec-arena-pr",
        optionId: "create_pr",
      },
    });
    expect(
      await localWs.waitFor((f) => f.t === "command.ack" && f.commandId === "arena-pr-replay"),
    ).toMatchObject({ t: "command.ack", ok: true });
    expect(enqueueReplaySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        commandId: "arena-pr-replay",
        command: expect.objectContaining({
          type: "FinalizeArenaAdoption",
          arenaGroupId: arenaId,
          winnerThreadId: "worker-1",
          strategy: "pr",
        }),
      }),
    );

    // 4. Full/Local can invoke RunVerification and UpdateRepositoryVerificationSpec
    fullWs.send({
      t: "command",
      commandId: "full-spec",
      payload: { type: "UpdateRepositoryVerificationSpec", projectId, commands: [] },
    });
    expect(
      await fullWs.waitFor((f) => f.t === "command.ack" && f.commandId === "full-spec"),
    ).toMatchObject({
      t: "command.ack",
      ok: true,
    });
    expect(updateSpecSpy).toHaveBeenCalledTimes(1);

    localWs.send({
      t: "command",
      commandId: "local-runv",
      payload: { type: "RunVerification", projectId, threadId: "worker-1", baseTarget: "remote" },
    });
    expect(
      await localWs.waitFor((f) => f.t === "command.ack" && f.commandId === "local-runv"),
    ).toMatchObject({
      t: "command.ack",
      ok: true,
    });
    expect(runVerifySpy).toHaveBeenCalledTimes(1);
  });

  it("propagates decision_requested / verification_ready and blocks lock-screen quick approval for high/critical/untrusted/interactive events", async () => {
    const mainDb = new MainDb(":memory:");
    const pairing = new DevicePairingService({ store: mainDb });
    const hub = new DesktopNotificationHub();

    const kp = await globalThis.crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const pub = Buffer.from(
      await globalThis.crypto.subtle.exportKey("spki", kp.publicKey),
    ).toString("base64url");
    const devSummary = pairing.registerE2eeDevice({
      deviceName: "Summary iPhone",
      scope: "supervisor",
      publicKeySpkiBase64Url: pub,
    });
    const devRedacted = pairing.registerE2eeDevice({
      deviceName: "Redacted Android",
      scope: "full",
      publicKeySpkiBase64Url: pub,
    });

    const subscriptions = [
      {
        deviceId: devSummary.device.id,
        platform: "ios" as const,
        pushToken: "tok-sum",
        privacyMode: "summary" as const,
        filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
        appVersion: null,
        relayUrl: null,
        updatedAt: 100,
        routeHintKeyHex: null,
      },
      {
        deviceId: devRedacted.device.id,
        platform: "android" as const,
        pushToken: "tok-red",
        privacyMode: "redacted" as const,
        filter: {
          ...DEFAULT_PUSH_SUBSCRIPTION_FILTER,
          verificationReady: false,
        },
        appVersion: null,
        relayUrl: null,
        updatedAt: 100,
        routeHintKeyHex: null,
      },
    ];

    const delivered: PushRelayPayload[] = [];
    const dispatcher = new PushNotificationDispatcher({
      hostId: "host-p7",
      notificationHub: hub,
      listActiveSubscriptions: () => subscriptions,
      deleteSubscription: (id, tok) => mainDb.deletePushSubscription(id, tok),
      isDeviceForeground: () => false,
      getActiveRoutes: () => [],
      relayUrl: "https://relay.example.com",
      fetchFn: async (_url, init) => {
        delivered.push(JSON.parse(String(init?.body)) as PushRelayPayload);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });
    cleanups.push(async () => {
      dispatcher.close();
      mainDb.close();
    });

    expect(
      isLockScreenQuickApprovalBlocked({
        kind: "decision_requested",
        trustLevel: "trusted",
        riskLevel: "high",
      }),
    ).toBe(true);
    expect(
      isLockScreenQuickApprovalBlocked({
        kind: "decision_requested",
        trustLevel: "trusted",
        riskLevel: "critical",
      }),
    ).toBe(true);
    expect(
      isLockScreenQuickApprovalBlocked({
        kind: "permission_requested",
        trustLevel: "trusted",
        riskLevel: "low",
        requiresInteractiveReview: true,
      }),
    ).toBe(true);
    expect(
      isLockScreenQuickApprovalBlocked({
        kind: "decision_requested",
        trustLevel: "trusted",
        riskLevel: "low",
        requiresInteractiveReview: false,
      }),
    ).toBe(false);

    // 1. Critical decision_requested blocks lock-screen quick approval in BOTH summary & redacted modes
    hub.publish({
      kind: "decision_requested",
      projectId: "proj-p7",
      threadId: "thread-1",
      decisionId: "dec-crit-1",
      verificationRunId: "run-crit-1",
      trustLevel: "trusted",
      riskLevel: "critical",
      requiresInteractiveReview: true,
      title: "Unsandboxed verification approval required",
      body: "Secret command details",
    });
    await dispatcher.flush();

    expect(delivered).toHaveLength(2);
    const sumCrit = delivered.find((d) => d.pushToken === "tok-sum");
    const redCrit = delivered.find((d) => d.pushToken === "tok-red");
    expect(sumCrit).toMatchObject({
      kind: "decision_requested",
      decisionId: "dec-crit-1",
      verificationRunId: "run-crit-1",
      riskLevel: "critical",
      requiresInteractiveReview: true,
      allowLockScreenApproval: false,
    });
    expect(redCrit).toMatchObject({
      kind: "decision_requested",
      privacyMode: "redacted",
      title: "Decision required",
      projectId: null,
      riskLevel: "critical",
      requiresInteractiveReview: true,
      allowLockScreenApproval: false,
    });
    expect(redCrit?.decisionId).toBeUndefined();

    // 2. Low-risk trusted decision_requested permits lock-screen quick approval
    delivered.length = 0;
    hub.publish({
      kind: "decision_requested",
      projectId: "proj-p7",
      decisionId: "dec-low-1",
      trustLevel: "trusted",
      riskLevel: "low",
      title: "Choose response option",
      body: "Option A or B",
    });
    await dispatcher.flush();
    expect(delivered.find((d) => d.pushToken === "tok-sum")).toMatchObject({
      kind: "decision_requested",
      riskLevel: "low",
      allowLockScreenApproval: true,
    });

    // 3. verification_ready respects verificationReady filter
    delivered.length = 0;
    hub.publish({
      kind: "verification_ready",
      projectId: "proj-p7",
      threadId: "thread-1",
      verificationRunId: "run-ok-1",
      title: "Verification passed",
      body: "Ready to adopt",
    });
    await dispatcher.flush();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      pushToken: "tok-sum",
      kind: "verification_ready",
      verificationRunId: "run-ok-1",
    });
  });
});
