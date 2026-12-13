import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkerRoute } from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { GitWorktreeService } from "../src/git/worktree.js";
import { UdsMcpServer } from "../src/mcp/uds-mcp-server.js";
import { CommandQueue } from "../src/runtime/command-queue.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

afterEach(() => {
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
      expect(visual.routing.engine).toBe("antigravity");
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
  it("routes via MCP spawn_worker, rejects raw engine/model, enforces multi-gen separation & auto-binds baseBranch", async () => {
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

      // Dispatch & fail implThreadId with quality error then retry -> escalates to implement_hard!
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
            errorKind: "UnknownEngineError",
            errorDetail: "Tests failed",
          },
        });
      }
      const retryRes = await callTool("spawn_worker", {
        taskTitle: "Retry Feature",
        prompt: "Fix test failure",
        role: "implement",
        retryOf: implThreadId,
      });
      expect(retryRes.isError).toBe(false);
      const retryRouting = retryRes.payload["routing"] as {
        slot?: string;
        slotReason?: string;
      };
      expect(retryRouting.slot).toBe("implement_hard");
      expect(retryRouting.slotReason).toBe("retry_quality_escalation");
    } finally {
      await mcp.close();
      db.close();
    }
  });
});
