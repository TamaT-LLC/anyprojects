import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_HIGH_RISK_GLOBS,
  findMatchingHighRiskGlob,
  isAvailabilityErrorKind,
  resolveWorkerRoute,
  retryFailureKind,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { GitWorktreeService } from "../src/git/worktree.js";
import { UdsMcpServer } from "../src/mcp/uds-mcp-server.js";
import { decide, OrchestratorError } from "../src/orchestrator/state-machine.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import {
  type AnyProjectsServerHandle,
  detectInstalledEngines,
  startAnyProjectsServer,
} from "../src/server.js";

const tempDirs: string[] = [];
const activeServers: AnyProjectsServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSilentMockAcp(dir: string): string {
  const scriptPath = join(dir, "mock-silent-acp.mjs");
  const script = `
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-silent", version: "1.0.0" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "silent-" + process.pid } });
    return;
  }
  if(msg.method==="session/set_config_option"||msg.method==="session/set_model"||msg.method==="session/set_mode"){
 send({jsonrpc:"2.0",id:msg.id,result:{configOptions:[]}});return;
 }
 if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

function createTempGitRepo(baseDir: string): string {
  const repoPath = join(baseDir, "repo");
  execFileSync("git", ["init", "-b", "main", repoPath]);
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Routing Test"]);
  execFileSync("git", ["-C", repoPath, "config", "user.email", "routing@anyprojects.local"]);
  writeFileSync(join(repoPath, "README.md"), "routing test\n", "utf8");
  execFileSync("git", ["-C", repoPath, "add", "."]);
  execFileSync("git", ["-C", repoPath, "commit", "-m", "init"]);
  return repoPath;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      await srv.shutdown();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Deterministic worker routing policy & resolveWorkerRoute()", () => {
  it("routes presets, high-risk targetPaths, visual workClass, and explore/review readOnly flags deterministically", () => {
    const standard = resolveWorkerRoute({
      role: "implement",
      defaultWorkerEngine: "claude",
      preset: "balanced",
    });
    expect(standard.ok).toBe(true);
    if (standard.ok) {
      expect(standard.readOnly).toBe(false);
      expect(standard.routing.slot).toBe("implement");
      expect(standard.routing.engine).toBe("claude");
      expect(standard.routing.profileId).toBe("impl-claude-high");
    }

    const highRiskPath = resolveWorkerRoute({
      role: "implement",
      targetPaths: ["src/db/migrations/001_init.sql"],
      defaultWorkerEngine: "codex",
      preset: "balanced",
    });
    expect(highRiskPath.ok).toBe(true);
    if (highRiskPath.ok) {
      expect(highRiskPath.routing.slot).toBe("implement_hard");
      expect(highRiskPath.routing.slotReason).toBe("path_rule:**/migrations/**");
      expect(highRiskPath.routing.engine).toBe("codex");
      expect(highRiskPath.routing.effort).toBe("xhigh");
    }

    const visual = resolveWorkerRoute({
      role: "implement",
      workClass: "visual",
      workClassReason: "Sidebar visual layout adjustment",
      defaultWorkerEngine: "codex",
      preset: "balanced",
    });
    expect(visual.ok).toBe(true);
    if (visual.ok) {
      expect(visual.routing.slot).toBe("visual");
      expect(visual.routing.engine).toBe("codex");
      expect(visual.readOnly).toBe(false);
    }

    const explore = resolveWorkerRoute({
      role: "explore",
      defaultWorkerEngine: "claude",
      preset: "balanced",
    });
    expect(explore.ok).toBe(true);
    if (explore.ok) {
      expect(explore.readOnly).toBe(true);
      expect(explore.routing.slot).toBe("explore");
      expect(explore.routing.engine).toBe("grok");
    }
  });

  it("handles circuit breaker open fallback, half-open deprioritization, and NO_ROUTE failure", () => {
    const fallback = resolveWorkerRoute({
      role: "implement",
      defaultWorkerEngine: "codex",
      preset: "balanced",
      nowMs: 1_000,
      engineCircuits: {
        codex: {
          engine: "codex",
          state: "open",
          consecutiveQuotaErrors: 1,
          openedAt: 500,
          cooldownUntil: 60_000,
          lastError: "quota",
        },
        claude: {
          engine: "claude",
          state: "half_open",
          consecutiveQuotaErrors: 1,
          openedAt: 400,
          cooldownUntil: 900,
          lastError: "quota",
        },
      },
    });
    expect(fallback.ok).toBe(true);
    if (fallback.ok) {
      // Skips open codex, prefers closed grok ahead of half_open claude
      expect(fallback.routing.engine).toBe("grok");
      expect(fallback.routing.skipped).toEqual([
        {
          profileId: "impl-codex-high",
          engine: "codex",
          family: "openai",
          reason: "breaker_open",
          retryAt: 60_000,
        },
      ]);
    }

    const allBlocked = resolveWorkerRoute({
      role: "explore",
      defaultWorkerEngine: "claude",
      installedEngines: {
        claude: false,
        codex: false,
        antigravity: false,
        grok: false,
      },
    });
    expect(allBlocked.ok).toBe(false);
    if (!allBlocked.ok) {
      expect(allBlocked.code).toBe("NO_ROUTE");
      expect(allBlocked.skipped).toHaveLength(4);
    }
  });

  it("enforces retry escalation distinction (quality escalates, availability preserves slot, implement_hard exhausts)", () => {
    const qualityRetry = resolveWorkerRoute({
      role: "implement",
      defaultWorkerEngine: "codex",
      retryOf: { threadId: "w-1", heldSlot: "implement", failureKind: "quality" },
    });
    expect(qualityRetry.ok).toBe(true);
    if (qualityRetry.ok) {
      expect(qualityRetry.routing.slot).toBe("implement_hard");
      expect(qualityRetry.routing.slotReason).toBe("retry_quality_escalation");
    }

    const availRetry = resolveWorkerRoute({
      role: "implement",
      defaultWorkerEngine: "codex",
      retryOf: { threadId: "w-1", heldSlot: "implement", failureKind: "availability" },
    });
    expect(availRetry.ok).toBe(true);
    if (availRetry.ok) {
      expect(availRetry.routing.slot).toBe("implement");
    }

    expect(isAvailabilityErrorKind("LocalFolderUnavailableError")).toBe(false);
    for (const heldSlot of ["implement", "implement_hard"] as const) {
      expect(
        resolveWorkerRoute({
          role: "implement",
          defaultWorkerEngine: "codex",
          retryOf: {
            threadId: "folder",
            heldSlot,
            failureKind: retryFailureKind("LocalFolderUnavailableError"),
          },
        }),
      ).toMatchObject({ ok: true, routing: { slot: heldSlot } });
    }
    const exhausted = resolveWorkerRoute({
      role: "implement",
      defaultWorkerEngine: "codex",
      retryOf: { threadId: "w-2", heldSlot: "implement_hard", failureKind: "quality" },
    });
    expect(exhausted.ok).toBe(false);
    if (!exhausted.ok) {
      expect(exhausted.code).toBe("ESCALATION_EXHAUSTED");
    }
  });

  it("validates explicit profile strictly without silent fallback and enforces review separation", () => {
    const invalid = resolveWorkerRoute({
      role: "implement",
      defaultWorkerEngine: "codex",
      profileId: "nonexistent-model",
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.code).toBe("INVALID_PROFILE");
      expect(invalid.validProfiles).toContain("impl-codex-high");
    }

    const explicitBlocked = resolveWorkerRoute({
      role: "implement",
      defaultWorkerEngine: "codex",
      profileId: "impl-claude-high",
      installedEngines: { claude: false },
    });
    expect(explicitBlocked.ok).toBe(false);
    if (!explicitBlocked.ok) {
      expect(explicitBlocked.code).toBe("NO_ROUTE");
    }

    const reviewNoIndependent = resolveWorkerRoute({
      role: "review",
      defaultWorkerEngine: "codex",
      authorFamilies: ["anthropic", "openai", "google", "xai"],
      requireIndependentReview: true,
    });
    expect(reviewNoIndependent.ok).toBe(false);
    if (!reviewNoIndependent.ok) {
      expect(reviewNoIndependent.code).toBe("NO_INDEPENDENT_REVIEWER");
    }

    const reviewDegraded = resolveWorkerRoute({
      role: "review",
      defaultWorkerEngine: "codex",
      authorFamilies: ["anthropic", "openai", "google", "xai"],
      requireIndependentReview: false,
    });
    expect(reviewDegraded.ok).toBe(true);
    if (reviewDegraded.ok) {
      expect(reviewDegraded.routing.independence).toBe("degraded");
      expect(reviewDegraded.readOnly).toBe(true);
    }
  });
});

describe("MCP spawn_worker deterministic routing integration & event replay", () => {
  it.each([
    { errorKind: "UnknownEngineError", slot: "implement_hard", reason: "retry_quality_escalation" },
    { errorKind: "LocalFolderUnavailableError", slot: "implement", reason: "workClass:standard" },
    { errorKind: "TimeoutError", slot: "implement", reason: "workClass:standard" },
  ])("routes spawn_worker, separates reviewers and retries $errorKind", async (scenario) => {
    const baseDir = makeTempDir("anyprojects-routing-");
    const repoPath = createTempGitRepo(baseDir);
    const db = new MainDb(join(baseDir, "main.db"));
    const sink = new EventSink(db);
    const queue = new CommandQueue({ mainDb: db, eventSink: sink });
    const gitWorktree = new GitWorktreeService();
    let seqId = 0;

    const mcp = new UdsMcpServer({
      sockPath: join(baseDir, "control.sock"),
      mainDb: db,
      commandQueue: queue,
      gitWorktree,
      nextId: () => `id-${++seqId}`,
      now: () => 1_700_000_000_000 + seqId * 10,
    });

    try {
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "proj-r",
          repoId: "repo-r",
          primaryThreadId: "coord-r",
          name: "Routing Project",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "SendPrompt",
          projectId: "proj-r",
          threadId: "coord-r",
          turnId: "coord-turn-1",
          userMessageId: "coord-msg-1",
          text: "Orchestrate feature + review",
        },
      });

      const grant = mcp.issueCapabilityToken({
        projectId: "proj-r",
        threadId: "coord-r",
        role: "coordinator",
        trustLevel: "trusted",
        turnId: "coord-turn-1",
      });

      const callTool = async (name: string, args: Record<string, unknown>) => {
        const res = await mcp.handleRequest({
          id: 1,
          token: grant.token,
          method: "tools/call",
          params: { name, arguments: args },
        });
        const resultObj = res.result as {
          isError?: boolean;
          content?: Array<{ text?: string }>;
        };
        const payload = JSON.parse(resultObj.content?.[0]?.text ?? "{}") as Record<string, unknown>;
        return { isError: Boolean(resultObj.isError), payload };
      };

      // Reject raw engine/model
      const rawRejected = await callTool("spawn_worker", {
        taskTitle: "Bad Override",
        prompt: "Should reject",
        engine: "claude",
      });
      expect(rawRejected.isError).toBe(true);
      expect(String(rawRejected.payload["message"])).toContain("removed from spawn_worker");

      // Require workClassReason for non-standard workClass
      const missingReason = await callTool("spawn_worker", {
        taskTitle: "Critical change",
        prompt: "Migrate",
        role: "implement",
        workClass: "high_repair_cost",
      });
      expect(missingReason.isError).toBe(true);
      expect(String(missingReason.payload["message"])).toContain("workClassReason");

      // Spawn standard implementer -> defaults to codex (openai)
      const implRes = await callTool("spawn_worker", {
        taskTitle: "Implement Feature",
        prompt: "Write code",
        role: "implement",
      });
      expect(implRes.isError).toBe(false);
      const implThreadId = String(implRes.payload["workerThreadId"]);
      expect(implRes.payload["readOnly"]).toBe(false);

      // Simulate worker engine session with claude (anthropic) AND codex (openai) in history,
      // plus attached worktree branch `ap/feature-x` for auto-binding by baseBranch.
      db.createEngineSession({
        id: "es-impl-1",
        threadId: implThreadId,
        engine: "claude",
        acpSessionId: "acp-claude-1",
        generation: 1,
        syncedThroughSeq: 1,
        contractVersionInjected: 1,
        contextVersionInjected: 0,
        cliVersion: "1.0.0",
        status: "superseded",
        createdAt: 1000,
      });
      db.createEngineSession({
        id: "es-impl-2",
        threadId: implThreadId,
        engine: "codex",
        acpSessionId: "acp-codex-2",
        generation: 2,
        syncedThroughSeq: 2,
        contractVersionInjected: 1,
        contextVersionInjected: 0,
        cliVersion: "1.0.0",
        status: "active",
        createdAt: 2000,
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "RecordWorktreeCreated",
          projectId: "proj-r",
          worktree: {
            threadId: implThreadId,
            repoId: "repo-r",
            worktreePath: join(baseDir, "wt-feature"),
            branchName: "ap/feature-x",
            baseBranch: "main",
            baseCommit: "abc123",
          },
        },
      });

      // 実際の失敗ターンから MCP が再試行の系譜を判定し、品質エラーだけを昇格させる。
      const implTurn = Object.values(queue.getState().turns).find(
        (t) => t.threadId === implThreadId,
      );
      expect(implTurn).toBeDefined();
      if (implTurn) {
        await queue.enqueue({
          source: "runtime",
          command: {
            type: "DispatchTurn",
            projectId: "proj-r",
            threadId: implThreadId,
            turnId: implTurn.id,
            engineSessionId: "es-impl-2",
          },
        });
        await queue.enqueue({
          source: "runtime",
          command: {
            type: "FailTurn",
            projectId: "proj-r",
            threadId: implThreadId,
            turnId: implTurn.id,
            errorKind: scenario.errorKind,
            errorDetail: scenario.errorKind,
          },
        });
      }
      execFileSync("git", [
        "-C",
        repoPath,
        "worktree",
        "add",
        "--detach",
        join(baseDir, "wt-feature"),
        "HEAD",
      ]);
      // Spawn reviewer omitting reviewOf, passing baseBranch="ap/feature-x" -> auto-binds to implThreadId,
      // sees BOTH anthropic + openai in author history, so selects antigravity (google) readOnly=true!
      const reviewRes = await callTool("spawn_worker", {
        taskTitle: "Review Feature",
        prompt: "Review PR",
        role: "review",
        baseBranch: "ap/feature-x",
      });
      expect(reviewRes.isError).toBe(false);
      expect(reviewRes.payload["readOnly"]).toBe(true);
      const reviewThreadId = String(reviewRes.payload["workerThreadId"]);
      const reviewThread = queue.getState().threads[reviewThreadId];
      expect(reviewThread?.readOnly).toBe(true);
      expect(reviewThread?.requiresDetachedWorktree).toBe(true);
      expect(reviewThread?.preferredEngine).toBe("antigravity");
      expect(reviewThread?.routing?.independence).toBe("independent");
      expect(reviewThread?.routing?.reviewOfThreadId).toBe(implThreadId);
      expect(reviewThread?.routing?.skipped.map((s) => s.reason)).toEqual([
        "separation_conflict",
        "separation_conflict",
      ]);

      // Manual SwitchEngine onto author's engine marks independence="degraded"
      await queue.enqueue({
        source: "external",
        command: {
          type: "SwitchEngine",
          projectId: "proj-r",
          threadId: reviewThreadId,
          engine: "claude",
        },
      });
      const switchedReview = queue.getState().threads[reviewThreadId];
      expect(switchedReview?.routing?.independence).toBe("degraded");

      // Reload from MainDb (replay check) preserves persisted routing metadata cleanly
      const reloadedSnap = db.readWorkspaceSnapshot("proj-r");
      expect(reloadedSnap.state.threads[reviewThreadId]?.routing?.independence).toBe("degraded");
      expect(reloadedSnap.state.threads[reviewThreadId]?.routing?.reviewOfThreadId).toBe(
        implThreadId,
      );

      const retryRes = await callTool("spawn_worker", {
        taskTitle: "Retry Feature",
        prompt: "Retry the implementation",
        role: "implement",
        retryOf: implThreadId,
      });
      expect(retryRes.isError).toBe(false);
      expect(retryRes.payload["routing"]).toMatchObject({
        retryOfThreadId: implThreadId,
        slot: scenario.slot,
        slotReason: scenario.reason,
      });
    } finally {
      await mcp.close();
      db.close();
    }
  });

  it("covers CodeRabbit routing edge cases: dir globs, retry heldSlot vs promoted slot, own-property profiles, session models, dedup ordering, family history, and failover sync", async () => {
    // 1. Directory targetPaths match trailing /** rules while avoiding partial prefix collisions
    expect(findMatchingHighRiskGlob(["src/auth"], DEFAULT_HIGH_RISK_GLOBS)).toBe("**/auth/**");
    expect(findMatchingHighRiskGlob(["src/auth/"], DEFAULT_HIGH_RISK_GLOBS)).toBe("**/auth/**");
    expect(findMatchingHighRiskGlob(["./src/db/migrations"], DEFAULT_HIGH_RISK_GLOBS)).toBe(
      "**/migrations/**",
    );
    expect(findMatchingHighRiskGlob(["src/authentication.ts"], DEFAULT_HIGH_RISK_GLOBS)).toBeNull();
    expect(findMatchingHighRiskGlob(["src/schema.ts"], DEFAULT_HIGH_RISK_GLOBS)).toBe(
      "**/schema.*",
    );
    expect(findMatchingHighRiskGlob(["src/schema.ts/extra"], ["**/schema.ts"])).toBeNull();

    // 2. Implement worker quality failure retrying with high-risk targetPaths is NOT blocked as ESCALATION_EXHAUSTED
    const retryFromImplementWithHighRiskPath = resolveWorkerRoute({
      role: "implement",
      targetPaths: ["src/db/migrations/002.sql"],
      retryOf: {
        threadId: "prev-impl",
        heldSlot: "implement",
        failureKind: "quality",
      },
      defaultWorkerEngine: "codex",
      preset: "balanced",
    });
    expect(retryFromImplementWithHighRiskPath.ok).toBe(true);
    if (retryFromImplementWithHighRiskPath.ok) {
      expect(retryFromImplementWithHighRiskPath.routing.slot).toBe("implement_hard");
    }

    const retryFromHard = resolveWorkerRoute({
      role: "implement",
      retryOf: {
        threadId: "prev-hard",
        heldSlot: "implement_hard",
        failureKind: "quality",
      },
      defaultWorkerEngine: "codex",
      preset: "balanced",
    });
    expect(retryFromHard.ok).toBe(false);
    if (!retryFromHard.ok) {
      expect(retryFromHard.code).toBe("ESCALATION_EXHAUSTED");
    }

    // 3. Inherited Object.prototype keys are rejected as INVALID_PROFILE
    for (const badProfile of ["toString", "constructor", "valueOf"]) {
      const invalidRes = resolveWorkerRoute({
        role: "implement",
        profileId: badProfile,
        defaultWorkerEngine: "codex",
        preset: "balanced",
      });
      expect(invalidRes.ok).toBe(false);
      if (!invalidRes.ok) {
        expect(invalidRes.code).toBe("INVALID_PROFILE");
      }
    }

    // 4-8. Integration checks against MainDb + CommandQueue + UdsMcpServer
    const baseDir = makeTempDir("anyprojects-routing-cr-");
    const repoPath = createTempGitRepo(baseDir);
    const db = new MainDb(join(baseDir, "routing-cr.db"));
    const eventSink = new EventSink(db);
    const gitWorktree = new GitWorktreeService();
    const queue = new CommandQueue({ mainDb: db, eventSink });
    const mcp = new UdsMcpServer({
      sockPath: join(baseDir, "mcp-cr.sock"),
      commandQueue: queue,
      mainDb: db,
      gitWorktree,
      installedEngines: () => ({
        claude: true,
        codex: true,
        antigravity: true,
        grok: true,
      }),
    });

    try {
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "proj-cr",
          repoId: "repo-cr",
          primaryThreadId: "coord-cr",
          name: "CodeRabbit Routing",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "UpdateProjectSettings",
          projectId: "proj-cr",
          requireIndependentReview: false,
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateThread",
          projectId: "proj-cr",
          threadId: "coord-cr-turn-host",
          title: "Turn Host",
          role: "worker",
          origin: "spawned",
          preferredEngine: "claude",
          createWorktree: false,
        },
      });
      const grant = mcp.issueCapabilityToken({
        projectId: "proj-cr",
        threadId: "coord-cr",
        role: "coordinator",
        trustLevel: "trusted",
        turnId: "turn-cr-1",
      });
      const callTool = async (name: string, args: Record<string, unknown>) => {
        const res = await mcp.handleRequest({
          id: 1,
          token: grant.token,
          method: "tools/call",
          params: { name, arguments: args },
        });
        const resultObj = res.result as {
          isError?: boolean;
          content?: Array<{ text?: string }>;
        };
        const payload = JSON.parse(resultObj.content?.[0]?.text ?? "{}") as Record<string, unknown>;
        return { isError: Boolean(resultObj.isError), payload };
      };

      // Author worker starts on codex (openai)
      const authorSpawn = await callTool("spawn_worker", {
        taskTitle: "Author Task",
        prompt: "Build endpoint",
        role: "implement",
      });
      expect(authorSpawn.isError).toBe(false);
      const authorId = String(authorSpawn.payload["workerThreadId"]);

      // 5. Dedup BEFORE resolveWorkerRoute: open all circuit breakers and re-send identical request
      for (const eng of ["claude", "codex", "antigravity", "grok"] as const) {
        await queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: authorId,
            engine: eng,
            errorDetail: "Quota open",
            suggestionId: `sugg-open-${eng}`,
            cooldownMs: 300_000,
          },
        });
      }
      const dedupRes = await callTool("spawn_worker", {
        taskTitle: "Author Task",
        prompt: "Build endpoint",
        role: "implement",
      });
      expect(dedupRes.isError).toBe(false);
      expect(dedupRes.payload["deduplicated"]).toBe(true);
      expect(dedupRes.payload["workerThreadId"]).toBe(authorId);

      // Verify proj-cr2 creation without requireIndependentReview on CreateProjectCommand
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "proj-cr2",
          repoId: "repo-cr2",
          primaryThreadId: "coord-cr2",
          name: "Clean Circuits",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
    } finally {
      await mcp.close();
      db.close();
    }
  });

  it("tracks session model, same-engine SwitchEngine, author family history, and failover independence", async () => {
    const baseDir = makeTempDir("anyprojects-routing-hist-");
    const repoPath = createTempGitRepo(baseDir);
    const db = new MainDb(join(baseDir, "hist.db"));
    const eventSink = new EventSink(db);
    const queue = new CommandQueue({ mainDb: db, eventSink });
    const mcp = new UdsMcpServer({
      sockPath: join(baseDir, "mcp-hist.sock"),
      commandQueue: queue,
      mainDb: db,
      gitWorktree: new GitWorktreeService(),
      installedEngines: () => ({
        claude: true,
        codex: true,
        antigravity: true,
        grok: true,
      }),
    });

    try {
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "proj-h",
          repoId: "repo-h",
          primaryThreadId: "coord-h",
          name: "History Project",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "UpdateProjectSettings",
          projectId: "proj-h",
          autoFailoverEnabled: true,
          requireIndependentReview: false,
        },
      });

      const trustedGrant = mcp.issueCapabilityToken({
        projectId: "proj-h",
        threadId: "coord-h",
        role: "coordinator",
        trustLevel: "trusted",
        turnId: "turn-h-1",
      });
      const callTrusted = async (args: Record<string, unknown>) => {
        const res = await mcp.handleRequest({
          id: 1,
          token: trustedGrant.token,
          method: "tools/call",
          params: { name: "spawn_worker", arguments: args },
        });
        const resultObj = res.result as {
          isError?: boolean;
          content?: Array<{ text?: string }>;
        };
        return {
          isError: Boolean(resultObj.isError),
          payload: JSON.parse(resultObj.content?.[0]?.text ?? "{}") as Record<string, unknown>,
        };
      };

      // Author starts on openai (codex), plus ran an antigravity session using a Claude model (anthropic)
      const authorRes = await callTrusted({
        taskTitle: "Author Worker",
        prompt: "Implement feature",
        role: "implement",
      });
      expect(authorRes.isError).toBe(false);
      const authorId = String(authorRes.payload["workerThreadId"]);

      db.createEngineSession({
        id: "es-agy-claude",
        threadId: authorId,
        engine: "antigravity",
        model: "claude-sonnet-4-6",
        acpSessionId: "acp-agy-claude",
        generation: 1,
        syncedThroughSeq: 1,
        contractVersionInjected: 1,
        contextVersionInjected: 0,
        cliVersion: "1.0.0",
        status: "superseded",
        createdAt: 1000,
      });
      expect(db.listEngineSessions(authorId)[0]?.model).toBe("claude-sonnet-4-6");

      const settle = async (threadId: string) => {
        const turnId = queue.getActiveTurnsForThread(threadId)[0]?.id;
        if (!turnId) throw new Error("ターンなし");
        const args = { threadId, projectId: "proj-h", turnId };
        await queue.enqueue({
          source: "runtime",
          command: { type: "DispatchTurn", ...args, engineSessionId: null },
        });
        await queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteTurn",
            ...args,
            endCheckpointRef: execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
              encoding: "utf8",
            }).trim(),
          },
        });
      };
      await settle(authorId);
      // Reviewer spawned for authorId: authorFamilies includes BOTH openai AND anthropic (via session.model!),
      // so antigravity (google) is chosen instead of claude-high!
      const reviewRes = await callTrusted({
        taskTitle: "Review Author",
        prompt: "Review code",
        role: "review",
        reviewOf: authorId,
      });
      expect(reviewRes.isError).toBe(false);
      const reviewId = String(reviewRes.payload["workerThreadId"]);
      expect(queue.getState().threads[reviewId]?.preferredEngine).toBe("antigravity");
      expect(queue.getState().threads[reviewId]?.routing?.independence).toBe("independent");

      // Same-engine SwitchEngine changing model from gemini to claude-sonnet-4-6 updates routing.model, family, and independence!
      await queue.enqueue({
        source: "external",
        command: {
          type: "SwitchEngine",
          projectId: "proj-h",
          threadId: reviewId,
          engine: "antigravity",
          model: "claude-sonnet-4-6",
          effort: "high",
        },
      });
      const sameEngineSwitched = queue.getState().threads[reviewId];
      expect(sameEngineSwitched?.routing?.model).toBe("claude-sonnet-4-6");
      expect(sameEngineSwitched?.routing?.effort).toBe("high");
      expect(sameEngineSwitched?.routing?.family).toBe("anthropic");
      expect(sameEngineSwitched?.routing?.independence).toBe("degraded");

      // Switch reviewer to grok (xai) -> independent
      await queue.enqueue({
        source: "external",
        command: {
          type: "SwitchEngine",
          projectId: "proj-h",
          threadId: reviewId,
          engine: "grok",
        },
      });
      expect(queue.getState().threads[reviewId]?.routing?.independence).toBe("independent");

      // Author switches to google, then back to openai -> reviewer then switches to antigravity (google) -> MUST be degraded!
      await queue.enqueue({
        source: "external",
        command: {
          type: "SwitchEngine",
          projectId: "proj-h",
          threadId: authorId,
          engine: "antigravity",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "SwitchEngine",
          projectId: "proj-h",
          threadId: authorId,
          engine: "codex",
        },
      });
      expect(queue.getState().threads[authorId]?.usedFamilies).toContain("google");

      await queue.enqueue({
        source: "external",
        command: {
          type: "SwitchEngine",
          projectId: "proj-h",
          threadId: reviewId,
          engine: "antigravity",
        },
      });
      expect(queue.getState().threads[reviewId]?.routing?.independence).toBe("degraded");
      const persistedAfterHistory = db.readWorkspaceSnapshot("proj-h").state.threads[reviewId];
      expect(persistedAfterHistory?.routing?.independence).toBe("degraded");
      expect(queue.getState().threads[authorId]?.usedFamilies).toEqual(
        persistedAfterHistory
          ? db.readWorkspaceSnapshot("proj-h").state.threads[authorId]?.usedFamilies
          : [],
      );

      // Failover paths (AcceptFailover & auto-failover): switch review back to claude? No, switch review to grok? Wait: let's test fresh review on xai failing over to openai (author's family) via AcceptFailover
      await queue.enqueue({
        source: "external",
        command: {
          type: "UpdateProjectSettings",
          projectId: "proj-h",
          autoFailoverEnabled: false,
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "SwitchEngine",
          projectId: "proj-h",
          threadId: reviewId,
          engine: "grok",
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "RecordQuotaFailure",
          projectId: "proj-h",
          threadId: reviewId,
          engine: "grok",
          errorDetail: "grok 429",
          suggestionId: "sugg-accept-failover",
          cooldownMs: 60_000,
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "AcceptFailover",
          projectId: "proj-h",
          suggestionId: "sugg-accept-failover",
          targetEngine: "codex",
        },
      });
      expect(queue.getState().threads[reviewId]?.routing?.engine).toBe("codex");
      expect(queue.getState().threads[reviewId]?.routing?.family).toBe("openai");
      expect(queue.getState().threads[reviewId]?.routing?.independence).toBe("degraded");

      // Test auto-failover updating independence when failing over to non-author (or author) engine
      const author2 = await callTrusted({
        taskTitle: "Author2",
        prompt: "Only codex",
        role: "implement",
      });
      const author2Id = String(author2.payload["workerThreadId"]);
      await settle(author2Id);
      const review2 = await callTrusted({
        taskTitle: "Review2",
        prompt: "Review author2",
        role: "review",
        reviewOf: author2Id,
      });
      const review2Id = String(review2.payload["workerThreadId"]);
      await queue.enqueue({
        source: "external",
        command: {
          type: "SwitchEngine",
          projectId: "proj-h",
          threadId: review2Id,
          engine: "grok",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "UpdateProjectSettings",
          projectId: "proj-h",
          autoFailoverEnabled: true,
        },
      });
      // claude (1st in ENGINE_PRIORITY_ORDER) is independent of author2 (openai only) -> auto-failover picks claude -> independent
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "RecordQuotaFailure",
          projectId: "proj-h",
          threadId: review2Id,
          engine: "grok",
          errorDetail: "grok auto 429",
          suggestionId: "sugg-auto-failover",
          cooldownMs: 60_000,
        },
      });
      expect(queue.getState().threads[review2Id]?.preferredEngine).toBe("claude");
      expect(queue.getState().threads[review2Id]?.routing?.engine).toBe("claude");
      expect(queue.getState().threads[review2Id]?.routing?.family).toBe("anthropic");
      expect(queue.getState().threads[review2Id]?.routing?.independence).toBe("independent");
    } finally {
      await mcp.close();
      db.close();
    }
  });

  it("creates detached read-only worktree without running worktreeSetupScript on approved untrusted review worker", async () => {
    const baseDir = makeTempDir("anyprojects-routing-untrusted-");
    const repoPath = createTempGitRepo(baseDir);
    const setupMarker = join(baseDir, "setup-ran.txt");
    const acpScript = writeSilentMockAcp(baseDir);

    const server = await startAnyProjectsServer({
      dataDir: join(baseDir, "data"),
      port: 0,
      enableControlSocket: true,
      scanThreadMarkersOnStartup: false,
      engineSpecs: {
        claude: { engine: "claude", command: process.execPath, args: [acpScript] },
        codex: { engine: "codex", command: process.execPath, args: [acpScript] },
        antigravity: { engine: "antigravity", command: process.execPath, args: [acpScript] },
        grok: { engine: "grok", command: process.execPath, args: [acpScript] },
      },
    });
    activeServers.push(server);

    const udsMcpServer = server.udsMcpServer;
    expect(udsMcpServer).not.toBeNull();
    if (!udsMcpServer) {
      throw new Error("Expected server.udsMcpServer");
    }

    await server.commandQueue.enqueue({
      source: "external",
      command: {
        type: "CreateProject",
        projectId: "proj-u",
        repoId: "repo-u",
        primaryThreadId: "coord-u",
        name: "Untrusted Review Project",
        rootPath: repoPath,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      },
    });
    await server.commandQueue.enqueue({
      source: "external",
      command: {
        type: "UpdateProjectSettings",
        projectId: "proj-u",
        worktreeSetupScript: `touch ${setupMarker}`,
        requireIndependentReview: false,
      },
    });
    await server.commandQueue.enqueue({
      source: "external",
      command: {
        type: "SendPrompt",
        projectId: "proj-u",
        threadId: "coord-u",
        turnId: "turn-u-coord",
        userMessageId: "msg-u-coord",
        text: "untrusted webhook prompt",
        triggerKind: "subscription",
        trustLevel: "untrusted",
      },
    });

    const untrustedGrant = udsMcpServer.issueCapabilityToken({
      projectId: "proj-u",
      threadId: "coord-u",
      role: "coordinator",
      trustLevel: "untrusted",
      turnId: "turn-u-coord",
    });
    const pendingReviewRes = await udsMcpServer.handleRequest({
      id: 2,
      token: untrustedGrant.token,
      method: "tools/call",
      params: {
        name: "spawn_worker",
        arguments: {
          newWorkRequestTitle: "Approved Detached Review",
          taskTitle: "Approved Detached Review",
          prompt: "Verify detached worktree",
          role: "review",
        },
      },
    });
    const resultObj = pendingReviewRes.result as {
      isError?: boolean;
      content?: Array<{ text?: string }>;
    };
    expect(Boolean(resultObj?.isError)).toBe(false);
    const pendingPayload = JSON.parse(resultObj?.content?.[0]?.text ?? "{}") as Record<
      string,
      unknown
    >;
    const pendingWorkerId = String(pendingPayload["workerThreadId"]);
    const permissionId = String(pendingPayload["permissionId"]);
    expect(pendingPayload["status"]).toBe("awaiting_permission");

    await server.commandQueue.enqueue({
      source: "external",
      command: {
        type: "ResolvePermission",
        projectId: "proj-u",
        permissionId,
        decision: "approved",
      },
    });

    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !server.commandQueue.getState().worktrees[pendingWorkerId]) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const approvedWt = server.commandQueue.getState().worktrees[pendingWorkerId];
    expect(approvedWt).toBeDefined();
    expect(approvedWt?.branchName).toBeNull();
    expect(existsSync(setupMarker)).toBe(false);
    const branches = execFileSync("git", ["-C", repoPath, "branch", "--list", "ap/*"], {
      encoding: "utf8",
    }).trim();
    expect(branches).toBe("");
  }, 15_000);

  it("handles second-round CodeRabbit fixes: unknown-author independence=null, tied startedAt turn ordinal, intent-aware dedup, committed author recheck, and server installedEngines", async () => {
    // Finding #9: unknown-author review has independence: null rather than "independent"
    const unknownAuthorReview = resolveWorkerRoute({
      role: "review",
      authorFamilies: [],
      defaultWorkerEngine: "codex",
      requireIndependentReview: true,
    });
    expect(unknownAuthorReview.ok).toBe(true);
    if (unknownAuthorReview.ok) {
      expect(unknownAuthorReview.routing.independence).toBeNull();
    }
    const knownAuthorReview = resolveWorkerRoute({
      role: "review",
      authorFamilies: ["openai"],
      defaultWorkerEngine: "codex",
      requireIndependentReview: true,
    });
    expect(knownAuthorReview.ok).toBe(true);
    if (knownAuthorReview.ok) {
      expect(knownAuthorReview.routing.independence).toBe("independent");
    }

    // Setup server with non-executable codex binary & executable claude binary (Finding #5)
    const baseDir = makeTempDir("anyprojects-routing-r2-");
    const repoPath = createTempGitRepo(baseDir);
    const acpScript = writeSilentMockAcp(baseDir);
    const server = await startAnyProjectsServer({
      dataDir: join(baseDir, "data"),
      port: 0,
      enableWorkerFinishNudge: false,
      enableControlSocket: true,
      scanThreadMarkersOnStartup: false,
      engineSpecs: {
        claude: { engine: "claude", command: process.execPath, args: [acpScript] },
        codex: { engine: "codex", command: join(baseDir, "missing-codex-bin"), args: [] },
        antigravity: { engine: "antigravity", command: process.execPath, args: [acpScript] },
        grok: { engine: "grok", command: process.execPath, args: [acpScript] },
      },
    });
    activeServers.push(server);

    const mcp = server.udsMcpServer;
    expect(mcp).not.toBeNull();
    if (!mcp) {
      throw new Error("Expected server.udsMcpServer");
    }
    const { commandQueue: queue } = server;

    await queue.enqueue({
      source: "external",
      command: {
        type: "CreateProject",
        projectId: "proj-r2",
        repoId: "repo-r2",
        primaryThreadId: "coord-r2",
        name: "Round 2 Project",
        rootPath: repoPath,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      },
    });

    const grant = mcp.issueCapabilityToken({
      projectId: "proj-r2",
      threadId: "coord-r2",
      role: "coordinator",
      trustLevel: "trusted",
      turnId: "turn-r2-1",
    });
    const callTool = async (args: Record<string, unknown>) => {
      const res = await mcp.handleRequest({
        id: 1,
        token: grant.token,
        method: "tools/call",
        params: { name: "spawn_worker", arguments: args },
      });
      const resultObj = res.result as {
        isError?: boolean;
        content?: Array<{ text?: string }>;
      };
      return {
        isError: Boolean(resultObj.isError),
        payload: JSON.parse(resultObj.content?.[0]?.text ?? "{}") as Record<string, unknown>,
      };
    };

    // Finding #5: balanced default codex is missing on disk, so detectInstalledEngines skips codex and picks claude
    const implRes = await callTool({
      taskTitle: "Shared Prompt Title",
      prompt: "Shared body text",
      role: "implement",
    });
    expect(implRes.isError).toBe(false);
    expect(implRes.payload["readOnly"]).toBe(false);
    const implId = String(implRes.payload["workerThreadId"]);
    expect(queue.getState().threads[implId]?.preferredEngine).toBe("claude");
    expect(
      queue
        .getState()
        .threads[implId]?.routing?.skipped.some(
          (s) => s.engine === "codex" && s.reason === "not_installed",
        ),
    ).toBe(true);

    await vi.waitFor(() => expect(queue.hasActiveTurnForThread(implId)).toBe(false), {
      timeout: 10000,
    });
    // Findings #2 & #3: reusing taskTitle + prompt in same turn with DIFFERENT role ("review") does NOT dedup onto writable implId,
    // and resending identical review request returns deduplicated=true & readOnly=true even with all circuits open.
    const reviewRes = await callTool({
      taskTitle: "Shared Prompt Title",
      prompt: "Shared body text",
      role: "review",
      reviewOf: implId,
    });
    expect(reviewRes.isError).toBe(false);
    const reviewId = String(reviewRes.payload["workerThreadId"]);
    expect(reviewId).not.toBe(implId);
    expect(reviewRes.payload["readOnly"]).toBe(true);

    for (const eng of ["claude", "codex", "antigravity", "grok"] as const) {
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "RecordQuotaFailure",
          projectId: "proj-r2",
          threadId: implId,
          engine: eng,
          errorDetail: "quota open",
          suggestionId: `sugg-r2-open-${eng}`,
          cooldownMs: 300_000,
        },
      });
    }
    const reviewDedup = await callTool({
      taskTitle: "Shared Prompt Title",
      prompt: "Shared body text",
      role: "review",
      reviewOf: implId,
    });
    expect(reviewDedup.isError).toBe(false);
    expect(reviewDedup.payload["deduplicated"]).toBe(true);
    expect(reviewDedup.payload["workerThreadId"]).toBe(reviewId);
    expect(reviewDedup.payload["readOnly"]).toBe(true);

    // Clear circuits by expiring via a clean project on same MCP/queue? No: test Finding #1 & #4 directly on isolated DB/state
    const tieDir = makeTempDir("anyprojects-routing-tie-");
    const tieDb = new MainDb(join(tieDir, "tie.db"));
    const tieSink = new EventSink(tieDb);
    const sharedNow = 1_700_000_000_000;
    const tieQueue = new CommandQueue({ mainDb: tieDb, eventSink: tieSink, now: () => sharedNow });
    const tieMcp = new UdsMcpServer({
      sockPath: join(tieDir, "tie.sock"),
      commandQueue: tieQueue,
      mainDb: tieDb,
      gitWorktree: new GitWorktreeService(),
      installedEngines: () => ({
        claude: true,
        codex: true,
        antigravity: true,
        grok: true,
      }),
    });
    try {
      await tieQueue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "proj-tie",
          repoId: "repo-tie",
          primaryThreadId: "coord-tie",
          name: "Tie Project",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await tieQueue.enqueue({
        source: "external",
        command: {
          type: "CreateThread",
          projectId: "proj-tie",
          threadId: "w-tie",
          title: "Tie Worker",
          role: "worker",
          origin: "spawned",
          preferredEngine: "codex",
          createWorktree: false,
        },
      });
      // Seed engine_session so DispatchTurn succeeds, and two turns with IDENTICAL startedAt (ordinal 1=quality fail, ordinal 2=availability fail)
      tieDb.createEngineSession({
        id: "es-tie-1",
        threadId: "w-tie",
        engine: "codex",
        acpSessionId: "acp-tie-1",
        generation: 1,
        syncedThroughSeq: 1,
        contractVersionInjected: 1,
        contextVersionInjected: 0,
        cliVersion: "1.0.0",
        status: "active",
        createdAt: 1000,
      });
      for (const [turnId, msgId, errKind] of [
        ["turn-q", "msg-q", "UnknownEngineError"],
        ["turn-a", "msg-a", "quota_exceeded"],
      ] as const) {
        await tieQueue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-tie",
            threadId: "w-tie",
            turnId,
            userMessageId: msgId,
            text: turnId,
          },
        });
        await tieQueue.enqueue({
          source: "runtime",
          command: {
            type: "DispatchTurn",
            projectId: "proj-tie",
            threadId: "w-tie",
            turnId,
            engineSessionId: "es-tie-1",
          },
        });
        await tieQueue.enqueue({
          source: "runtime",
          command: {
            type: "FailTurn",
            projectId: "proj-tie",
            threadId: "w-tie",
            turnId,
            errorKind: errKind,
            errorDetail: errKind,
          },
        });
      }
      const tieGrant = tieMcp.issueCapabilityToken({
        projectId: "proj-tie",
        threadId: "coord-tie",
        role: "coordinator",
        trustLevel: "trusted",
        turnId: "turn-tie-coord",
      });
      const retryTieRes = await tieMcp.handleRequest({
        id: 1,
        token: tieGrant.token,
        method: "tools/call",
        params: {
          name: "spawn_worker",
          arguments: {
            taskTitle: "Retry Tie",
            prompt: "Retry after quota_exceeded with same startedAt",
            role: "implement",
            retryOf: "w-tie",
          },
        },
      });
      const retryTiePayload = JSON.parse(
        (retryTieRes.result as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "{}",
      ) as Record<string, unknown>;
      const retryRouting = retryTiePayload["routing"] as { slot?: string };
      expect(retryRouting.slot).toBe("implement");

      // Finding #4: SpawnWorkerFromMcp rejects stale review routing if author thread gained that family in committed state
      await tieQueue.enqueue({
        source: "external",
        command: {
          type: "SwitchEngine",
          projectId: "proj-tie",
          threadId: "w-tie",
          engine: "claude",
        },
      });
      let staleError: unknown;
      try {
        decide(
          tieQueue.getState(),
          {
            type: "SpawnWorkerFromMcp",
            projectId: "proj-tie",
            coordinatorThreadId: "coord-tie",
            coordinatorTurnId: "turn-tie-coord",
            callerRole: "coordinator",
            trustLevel: "trusted",
            workerThreadId: "w-stale-rev",
            taskId: "task-stale-rev",
            initialTurnId: "turn-stale-rev",
            initialUserMessageId: "msg-stale-rev",
            taskTitle: "Stale Review",
            prompt: "Review",
            promptHash: "hash-stale",
            engine: "claude",
            readOnly: true,
            requiresDetachedWorktree: true,
            routing: {
              slot: "review",
              slotReason: "role:review",
              preset: "balanced",
              policyHash: "0123456701234567",
              profileId: "review-claude-high",
              engine: "claude",
              model: null,
              effort: "high",
              family: "anthropic",
              reviewOfThreadId: "w-tie",
              reviewAuthorFamilies: ["openai"],
              independence: "independent",
              skipped: [],
            },
          },
          { now: 2000, commandId: "cmd-stale", nextId: () => "id-stale" },
        );
      } catch (err) {
        staleError = err;
      }
      expect(staleError).toBeInstanceOf(OrchestratorError);
      expect((staleError as OrchestratorError).code).toBe("STALE_REVIEW_AUTHOR_HISTORY");

      // Finding #3 (r3): degraded review routing is also rejected if requireIndependentReview became true before commit
      let degradedPolicyError: unknown;
      try {
        decide(
          tieQueue.getState(),
          {
            type: "SpawnWorkerFromMcp",
            projectId: "proj-tie",
            coordinatorThreadId: "coord-tie",
            coordinatorTurnId: "turn-tie-coord",
            callerRole: "coordinator",
            trustLevel: "trusted",
            workerThreadId: "w-stale-deg",
            taskId: "task-stale-deg",
            initialTurnId: "turn-stale-deg",
            initialUserMessageId: "msg-stale-deg",
            taskTitle: "Degraded Review Under Strict Policy",
            prompt: "Review",
            promptHash: "hash-deg",
            engine: "claude",
            readOnly: true,
            requiresDetachedWorktree: true,
            routing: {
              slot: "review",
              slotReason: "role:review",
              preset: "balanced",
              policyHash: "0123456701234567",
              profileId: "review-claude-high",
              engine: "claude",
              model: null,
              effort: "high",
              family: "anthropic",
              reviewOfThreadId: "w-tie",
              reviewAuthorFamilies: ["openai", "anthropic"],
              independence: "degraded",
              skipped: [],
            },
          },
          { now: 2001, commandId: "cmd-deg", nextId: () => "id-deg" },
        );
      } catch (err) {
        degradedPolicyError = err;
      }
      expect(degradedPolicyError).toBeInstanceOf(OrchestratorError);
      expect((degradedPolicyError as OrchestratorError).code).toBe("STALE_REVIEW_AUTHOR_HISTORY");

      // Finding #6 (r3): detectInstalledEngines rejects searchable directories as executables
      const detectedWithDir = detectInstalledEngines({
        engineSpecs: {
          codex: { engine: "codex", command: tieDir, args: [] },
          claude: { engine: "claude", command: process.execPath, args: [] },
        },
      });
      expect(detectedWithDir.codex).toBe(false);
      expect(detectedWithDir.claude).toBe(true);

      // Finding #2 (r3): omitted reviewOf dedup stays stable even if auto-bind target appears before retry
      const callTieTool = async (args: Record<string, unknown>) => {
        const res = await tieMcp.handleRequest({
          id: 2,
          token: tieGrant.token,
          method: "tools/call",
          params: { name: "spawn_worker", arguments: args },
        });
        const resultObj = res.result as {
          isError?: boolean;
          content?: Array<{ text?: string }>;
        };
        return {
          isError: Boolean(resultObj.isError),
          payload: JSON.parse(resultObj.content?.[0]?.text ?? "{}") as Record<string, unknown>,
        };
      };
      const autoBindFirst = await callTieTool({
        taskTitle: "Auto-bind Review Dedup",
        prompt: "Review branch feature-z",
        role: "review",
        baseBranch: "ap/feature-z",
      });
      expect(autoBindFirst.isError).toBe(false);
      const firstAutoWorkerId = String(autoBindFirst.payload["workerThreadId"]);
      await tieQueue.enqueue({
        source: "runtime",
        command: {
          type: "RecordWorktreeCreated",
          projectId: "proj-tie",
          worktree: {
            threadId: "w-tie",
            repoId: "repo-tie",
            worktreePath: join(baseDir, "wt-feature-z"),
            branchName: "ap/feature-z",
            baseBranch: "main",
            baseCommit: "def456",
          },
        },
      });
      const autoBindRetry = await callTieTool({
        taskTitle: "Auto-bind Review Dedup",
        prompt: "Review branch feature-z",
        role: "review",
        baseBranch: "ap/feature-z",
      });
      expect(autoBindRetry.isError).toBe(false);
      expect(autoBindRetry.payload["deduplicated"]).toBe(true);
      expect(autoBindRetry.payload["workerThreadId"]).toBe(firstAutoWorkerId);
    } finally {
      await tieMcp.close();
      tieDb.close();
    }
  }, 15_000);

  it("handles runtime model rejection and retries DB persistence on updateEngineSessionSync failure", async () => {
    const baseDir = makeTempDir("anyprojects-routing-model-persist-");
    const repoPath = createTempGitRepo(baseDir);
    const rejectModelScript = join(baseDir, "mock-runtime-reject.mjs");
    writeFileSync(
      rejectModelScript,
      `
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-runtime", version: "1.0.0" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "rt-sess-" + process.pid } });
    return;
  }
  if (msg.method === "session/set_model" || msg.method === "session/set_config_option") {
    if (
      msg.params?.modelId === "rejected-model" ||
      msg.params?.model === "rejected-model" ||
      msg.params?.value === "rejected-model"
    ) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unsupported model" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );

    const server = await startAnyProjectsServer({
      dataDir: join(baseDir, "data"),
      port: 0,
      enableControlSocket: false,
      scanThreadMarkersOnStartup: false,
      engineSpecs: {
        claude: { engine: "claude", command: process.execPath, args: [rejectModelScript] },
        codex: { engine: "codex", command: process.execPath, args: [rejectModelScript] },
        antigravity: {
          engine: "antigravity",
          command: process.execPath,
          args: [rejectModelScript],
        },
        grok: { engine: "grok", command: process.execPath, args: [rejectModelScript] },
      },
    });
    activeServers.push(server);

    await server.commandQueue.enqueue({
      source: "external",
      command: {
        type: "CreateProject",
        projectId: "proj-mp",
        repoId: "repo-mp",
        primaryThreadId: "coord-mp",
        name: "Model Persist",
        rootPath: repoPath,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "claude",
      },
    });

    // Finding #7: new runtime session rejects "rejected-model" -> DB must store null, NOT "rejected-model"
    await server.commandQueue.enqueue({
      source: "external",
      command: {
        type: "SwitchEngine",
        projectId: "proj-mp",
        threadId: "coord-mp",
        engine: "claude",
        model: "rejected-model",
      },
    });
    await server.commandQueue.enqueue({
      source: "external",
      command: {
        type: "SendPrompt",
        projectId: "proj-mp",
        threadId: "coord-mp",
        turnId: "t-mp-1",
        userMessageId: "m-mp-1",
        text: "turn 1",
      },
    });
    const waitTurnSettled = async (turnId: string) => {
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        const st = server.commandQueue.getState().turns[turnId]?.status;
        if (st === "completed" || st === "failed" || st === "interrupted") {
          return st;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`Timed out waiting for turn ${turnId}`);
    };
    expect(await waitTurnSettled("t-mp-1")).toBe("completed");
    expect(server.mainDb.getLatestEngineSession("coord-mp")?.model).toBeNull();

    // Finding #6: runtime model switch succeeds on ACP, updateEngineSessionSync throws once for model update -> retry same model persists it!
    const origUpdateSync = server.mainDb.updateEngineSessionSync.bind(server.mainDb);
    let threwModelSyncOnce = false;
    vi.spyOn(server.mainDb, "updateEngineSessionSync").mockImplementation((id, update) => {
      if (!threwModelSyncOnce && update.model === "claude-sonnet-4-6") {
        threwModelSyncOnce = true;
        throw new Error("Transient DB error saving model");
      }
      origUpdateSync(id, update);
    });

    await server.commandQueue.enqueue({
      source: "external",
      command: {
        type: "SwitchEngine",
        projectId: "proj-mp",
        threadId: "coord-mp",
        engine: "claude",
        model: "claude-sonnet-4-6",
      },
    });
    await server.commandQueue.enqueue({
      source: "external",
      command: {
        type: "SendPrompt",
        projectId: "proj-mp",
        threadId: "coord-mp",
        turnId: "t-mp-2",
        userMessageId: "m-mp-2",
        text: "turn 2 fails DB save",
      },
    });
    expect(await waitTurnSettled("t-mp-2")).toBe("failed");
    expect(threwModelSyncOnce).toBe(true);
    expect(server.mainDb.getLatestEngineSession("coord-mp")?.model).toBeNull();

    // Retry with same model -> session handle retries DB update and completes!
    await server.commandQueue.enqueue({
      source: "external",
      command: {
        type: "SendPrompt",
        projectId: "proj-mp",
        threadId: "coord-mp",
        turnId: "t-mp-3",
        userMessageId: "m-mp-3",
        text: "turn 3 retries DB save",
      },
    });
    expect(await waitTurnSettled("t-mp-3")).toBe("completed");
    expect(server.mainDb.getLatestEngineSession("coord-mp")?.model).toBe("claude-sonnet-4-6");

    // Effort-only switch (model: null, effort: "high") on reused runtime session must preserve existing model
    await server.commandQueue.enqueue({
      source: "external",
      command: {
        type: "SwitchEngine",
        projectId: "proj-mp",
        threadId: "coord-mp",
        engine: "claude",
        model: null,
        effort: "high",
      },
    });
    await server.commandQueue.enqueue({
      source: "external",
      command: {
        type: "SendPrompt",
        projectId: "proj-mp",
        threadId: "coord-mp",
        turnId: "t-mp-4",
        userMessageId: "m-mp-4",
        text: "turn 4 effort-only switch preserves model",
      },
    });
    expect(await waitTurnSettled("t-mp-4")).toBe("completed");
    expect(server.mainDb.getLatestEngineSession("coord-mp")?.model).toBe("claude-sonnet-4-6");
  }, 15_000);

  it("preserves fallbackModel when desiredModel is null during effort-only switch", async () => {
    const { resolveAppliedRuntimeConfig } = await import("../src/runtime/session-manager.js");

    expect(
      resolveAppliedRuntimeConfig(
        { applied: true, requiresRespawn: false, appliedEffort: true },
        null,
        "high",
        "claude-sonnet-4-6",
        null,
      ),
    ).toEqual({ model: "claude-sonnet-4-6", effort: "high" });

    expect(
      resolveAppliedRuntimeConfig(
        { applied: true, requiresRespawn: false, appliedModel: true },
        "claude-opus-4-1",
        null,
        "claude-sonnet-4-6",
        "medium",
      ),
    ).toEqual({ model: "claude-opus-4-1", effort: "medium" });

    expect(
      resolveAppliedRuntimeConfig(
        { applied: false, requiresRespawn: true, appliedModel: true, appliedEffort: false },
        "claude-opus-4-1",
        "high",
        "claude-sonnet-4-6",
        "medium",
      ),
    ).toEqual({ model: "claude-opus-4-1", effort: "medium" });

    expect(
      resolveAppliedRuntimeConfig(
        { applied: false, requiresRespawn: true, appliedModel: false, appliedEffort: false },
        "claude-opus-4-1",
        "high",
        "claude-sonnet-4-6",
        "medium",
      ),
    ).toEqual({ model: "claude-sonnet-4-6", effort: "medium" });

    expect(
      resolveAppliedRuntimeConfig(
        { applied: true, requiresRespawn: true },
        "claude-opus-4-1",
        "high",
        "claude-sonnet-4-6",
        "medium",
      ),
    ).toEqual({ model: "claude-sonnet-4-6", effort: "medium" });
  });
});
