import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as contracts from "@anyprojects/contracts";
import { isCommandAllowedForRemoteScope, REMOTE_COMMAND_ACCESS } from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { GitWorktreeService } from "../src/git/worktree.js";
import { UdsMcpServer } from "../src/mcp/uds-mcp-server.js";
import {
  applyEventToState,
  createEmptyOrchestratorState,
  decide,
  isWorkerThreadAdopted,
} from "../src/orchestrator/state-machine.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { type AnyProjectsServerHandle, startAnyProjectsServer } from "../src/server.js";

const tempDirs: string[] = [];
const activeServers: AnyProjectsServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTempGitRepo(baseDir: string): {
  repoPath: string;
  baseSha: string;
  headSha: string;
} {
  const repoPath = join(baseDir, "repo");
  execFileSync("git", ["init", "-b", "main", repoPath]);
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", repoPath, "config", "user.email", "test@anyprojects.local"]);
  writeFileSync(join(repoPath, "hello.txt"), "one\n");
  execFileSync("git", ["-C", repoPath, "add", "."]);
  execFileSync("git", ["-C", repoPath, "commit", "-m", "initial"]);
  const baseSha = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  writeFileSync(join(repoPath, "hello.txt"), "one\ntwo\n");
  execFileSync("git", ["-C", repoPath, "add", "."]);
  execFileSync("git", ["-C", repoPath, "commit", "-m", "second"]);
  const headSha = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  return { repoPath, baseSha, headSha };
}

function writeSplitToolMockAcpScript(dir: string): string {
  const scriptPath = join(dir, "mock-ux-acp.mjs");
  const script = `
import { createInterface } from "node:readline";
import {writeFileSync} from "node:fs";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
function sendUpdate(sessionId, update) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true,promptCapabilities:{image:true,embeddedContext:true} } } });
    return;
  }
  if (req.method === "session/new") {
    send({ jsonrpc: "2.0", id: req.id, result: { sessionId: "sess-ux-1" } });
    return;
  }
  if (req.method === "session/prompt") {
    const text = req.params?.prompt?.[0]?.text ?? "";
    if(req.params.prompt.some(b=>b.type==="image")){
      writeFileSync(new URL("./received.json",import.meta.url),JSON.stringify(req.params.prompt));
      const path=decodeURIComponent(new URL(req.params.prompt.find(b=>b.type==="resource").resource.uri).pathname);
      send({jsonrpc:"2.0",id:778,method:"session/request_permission",params:{
        sessionId:"sess-ux-1",
        toolCall:{toolCallId:"tc-staged",name:"Edit",title:"Edit attachment",kind:"edit",rawInput:{path}},
        options:[{optionId:"allow",kind:"allow_once",name:"Allow"},{optionId:"deny",kind:"reject_once",name:"Deny"}]
      }});
    }
    if (text.includes("FAIL_STREAM")) {
      sendUpdate("sess-ux-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial before fail" } });
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "boom" } });
      }, 20);
      return;
    }
    if (text.includes("CANCEL_AFTER_DENIAL")) {
      const toolCall = {toolCallId:"cancel-denied", name:"external", title:"external", kind:"other"};
      sendUpdate("sess-ux-1", {sessionUpdate:"tool_call", ...toolCall, status:"pending"});
      send({jsonrpc:"2.0", id:820, method:"session/request_permission", params:{
        sessionId:"sess-ux-1", toolCall,
        options:[{optionId:"allow",kind:"allow_once",name:"Allow"},{optionId:"deny",kind:"reject_once",name:"Deny"}]
      }});
      sendUpdate("sess-ux-1", {sessionUpdate:"tool_call", toolCallId:"cancel-neutral", name:"read", kind:"read", status:"in_progress"});
      return;
    }
    if (text.includes("KIND_CHANGE")) {
      const update = (toolCallId, status, fields = {}) => sendUpdate("sess-ux-1", {
        sessionUpdate:"tool_call_update", toolCallId, status, ...fields
      });
      update("direct-progress", "in_progress");
      update("direct-progress", "failed");
      sendUpdate("sess-ux-1", {sessionUpdate:"tool_call", toolCallId:"conflict", name:"lookup",
        kind:"other", status:"in_progress", _meta:{mcpServer:"alpha"}});
      update("conflict", "failed", {_meta:{mcpServer:"beta"}});
      for (const [id,toolCallId] of [[831,"fast-retry"],[833,"fast-cancel"]]) {
        const tool = {toolCallId,name:"mcp__anyprojects__inspect_worker",kind:"read",title:"inspect"};
        const options = [{optionId:"allow",kind:"allow_once",name:"Allow"},{optionId:"deny",kind:"reject_once",name:"Deny"}];
        const request = (id,rawInput,options) => send({jsonrpc:"2.0", id, method:"session/request_permission",
          params:{sessionId:"sess-ux-1",toolCall:{...tool,rawInput},options}});
        request(id,{path:${JSON.stringify(join(dir, "data", "secrets", "private"))}},options);
        request(id+1,{path:"safe.txt"},toolCallId==="fast-retry"?options:[options[0],options[0]]);
        update(toolCallId,"failed");
      }
      const unnamed = {title:"curl -H 'Authorization: Bearer secret' /Users/me/file",kind:"other"};
      for (const toolCallId of ["forced-deny","forced-neutral","retry"]) {
        sendUpdate("sess-ux-1", {sessionUpdate:"tool_call",toolCallId,...unnamed,status:"pending"});
      }
      for (const [id,toolCallId,kind] of [[810,"forced-deny","other"],[811,"retry","other"],[812,"retry","read"]]) {
        send({jsonrpc:"2.0",id,method:"session/request_permission",params:{
          sessionId:"sess-ux-1",toolCall:{...unnamed,toolCallId,kind},
          options:[{optionId:"allow",kind:"allow_once",name:"Allow"},{optionId:"deny",kind:"reject_once",name:"Deny"}]
        }});
      }
      sendUpdate("sess-ux-1",{sessionUpdate:"tool_call_update",toolCallId:"retry",status:"failed"});
      for(const [id,kind,path] of [[801,"other",null],[802,"read",${JSON.stringify(join(dir, "data", "secrets", "file"))}],[803,"read",${JSON.stringify(join(dir, "data", "attachments", "private"))}]]){
        const toolCall={toolCallId:"deny-"+id,name:"external",title:"external",kind,rawInput:path?{path}:{}};
        send({jsonrpc:"2.0",id,method:"session/request_permission",params:{sessionId:"sess-ux-1",toolCall,options:[{optionId:"allow",kind:"allow_once",name:"Allow"},{optionId:"deny",kind:"reject_once",name:"Deny"}]}});
        sendUpdate("sess-ux-1",{sessionUpdate:"tool_call",...toolCall,status:"cancelled"});
      }
      sendUpdate("sess-ux-1", {
        sessionUpdate: "tool_call",
        toolCallId: "tc-kind",
        name: "mystery_tool",
        title: "Terminal",
        kind: "other",
        status: "in_progress",
        rawInput: {},
      });
      // Placeholder summary + kind change (must NOT be dropped when completed)
      sendUpdate("sess-ux-1", {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-kind",
        title: "Terminal",
        kind: "execute",
        status: "in_progress",
        rawInput: {},
      });
      sendUpdate("sess-ux-1", {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-kind",
        status: "completed",
        rawInput: { command: "echo hi" },
        rawOutput: "hi",
      });
      sendUpdate("sess-ux-1", {
        sessionUpdate: "tool_call", toolCallId: "tc-failed", status: "failed",
        rawOutput: {stderr: "denied token=sensitive", stdout: "x".repeat(70000)},
      });
      sendUpdate("sess-ux-1", {
        sessionUpdate: "tool_call", toolCallId: "tc-cancelled", status: "cancelled",
        content: [{type:"content", content: {type:"text", text:"user cancelled"}}],
      });
      sendUpdate("sess-ux-1", {
        sessionUpdate: "tool_call", toolCallId: "tc-short", status: "failed",
        rawOutput: {error: {message: "no such file"}},
      });
      sendUpdate("sess-ux-1", {
        sessionUpdate: "tool_call", toolCallId: "tc-progress", status: "in_progress",
      });
      for (let i = 1; i <= 8; i++) {
        sendUpdate("sess-ux-1", {
          sessionUpdate: "tool_call_update", toolCallId: "tc-progress", status: "in_progress",
          rawOutput: {stdout: "progress".repeat(1024 * i)},
        });
      }
      sendUpdate("sess-ux-1", {
        sessionUpdate: "tool_call_update", toolCallId: "tc-progress", status: "in_progress",
        rawOutput: {stderr: "timed out"},
      });
      sendUpdate("sess-ux-1", {
        sessionUpdate: "tool_call_update", toolCallId: "tc-progress", status: "in_progress", title: "waiting",
      });
      sendUpdate("sess-ux-1", {
        sessionUpdate: "tool_call_update", toolCallId: "tc-progress", status: "failed",
      });
      sendUpdate("sess-ux-1", {
        sessionUpdate: "tool_call", toolCallId: "tc-content", status: "in_progress",
      });
      sendUpdate("sess-ux-1", {
        sessionUpdate: "tool_call_update", toolCallId: "tc-content", status: "in_progress",
        content: [{type:"text",text:"AWS_SECRET_ACCESS_KEY=" + "sensitive".repeat(10000)}],
      });
      sendUpdate("sess-ux-1", {
        sessionUpdate: "tool_call_update", toolCallId: "tc-content", status: "cancelled",
      });
      for (const phase of ["update", "end"]) {
        const toolCallId = "tc-split-" + phase;
        sendUpdate("sess-ux-1", { sessionUpdate: "tool_call", toolCallId, status: "in_progress" });
        sendUpdate("sess-ux-1", {
          sessionUpdate: "tool_call_update", toolCallId, status: "in_progress",
          rawOutput: { stderr: "permission denied" },
        });
        const content = [{ type: "text", text: "exit 1" }];
        if (phase === "update") {
          sendUpdate("sess-ux-1", { sessionUpdate: "tool_call_update", toolCallId, status: "in_progress", content });
        }
        sendUpdate("sess-ux-1", {
          sessionUpdate: "tool_call_update", toolCallId, status: "failed",
          ...(phase === "end" ? { content } : {}),
        });
      }
      send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (text.includes("DENY_RO")) {
      send({
        jsonrpc: "2.0",
        id: 777,
        method: "session/request_permission",
        params: {
          sessionId: "sess-ux-1",
          toolCall: { toolCallId: "tc-ro-1", name: "Bash", title: "git diff", kind: "execute", rawInput: { command: "git diff" } },
          options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }, { optionId: "deny", kind: "reject_once", name: "Deny" }],
        },
      });
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
      }, 80);
      return;
    }
    sendUpdate("sess-ux-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Before tool." } });
    sendUpdate("sess-ux-1", { sessionUpdate: "tool_call", toolCallId: "tc-1", name: "Bash", title: "Terminal", kind: "execute", status: "in_progress", rawInput: {} });
    sendUpdate("sess-ux-1", { sessionUpdate: "tool_call_update", toolCallId: "tc-1", name: "Bash", title: "Terminal", kind: "execute", status: "in_progress", rawInput: { command: "git status --short" } });
    sendUpdate("sess-ux-1", { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: "clean" });
    sendUpdate("sess-ux-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "After tool." } });
    send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
    return;
  }
});
`;
  writeFileSync(scriptPath, script);
  return scriptPath;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const s = activeServers.pop();
    if (s) await s.shutdown();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("UX log-driven improvements (server)", () => {
  it("enforces REMOTE_COMMAND_ACCESS.ArchiveWorkers = 'full'", () => {
    expect(REMOTE_COMMAND_ACCESS.ArchiveWorkers).toBe("full");
    expect(isCommandAllowedForRemoteScope("ArchiveWorkers", "supervisor")).toBe(false);
    expect(isCommandAllowedForRemoteScope("ArchiveWorkers", "full")).toBe(true);
  });

  it("ArchiveWorkers archives completed workers, clears symmetric conflicts, syncs task status, supersedes decisions, and queues worktree removal", () => {
    let seq = 0;
    const ctx = () => ({ commandId: `cmd-${++seq}`, nextId: () => `id-${++seq}`, now: 1000 + seq });
    let state = createEmptyOrchestratorState();

    const apply = (cmd: Parameters<typeof decide>[1]) => {
      const res = decide(state, cmd, ctx());
      state = res.nextState;
      return res;
    };

    apply({
      type: "CreateProject",
      projectId: "p1",
      repoId: "r1",
      primaryThreadId: "coord",
      name: "P1",
      rootPath: "/tmp/p1",
      defaultBaseBranch: "main",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
    });
    apply({
      type: "CreateThread",
      projectId: "p1",
      repoId: "r1",
      threadId: "w1",
      role: "worker",
      origin: "spawned",
      title: "Worker 1",
      preferredEngine: "codex",
      createWorktree: true,
    });
    apply({
      type: "CreateThread",
      projectId: "p1",
      repoId: "r1",
      threadId: "w2",
      role: "worker",
      origin: "spawned",
      title: "Worker 2",
      preferredEngine: "codex",
      createWorktree: true,
    });
    apply({
      type: "CreateThread",
      projectId: "p1",
      repoId: "r1",
      threadId: "w3",
      role: "worker",
      origin: "spawned",
      title: "Worker 3 (adopted)",
      preferredEngine: "codex",
      createWorktree: true,
    });
    apply({
      type: "UpsertTask",
      projectId: "p1",
      task: {
        id: "t1",
        projectId: "p1",
        title: "Task 1",
        assignedThreadId: "w1",
        arenaGroupId: null,
        status: "review",
        createdAt: 1,
        updatedAt: 1,
      },
    });
    apply({
      type: "UpsertTask",
      projectId: "p1",
      task: {
        id: "t2",
        projectId: "p1",
        title: "Task 2",
        assignedThreadId: "w2",
        arenaGroupId: null,
        status: "in_progress",
        createdAt: 1,
        updatedAt: 1,
      },
    });
    apply({
      type: "UpsertTask",
      projectId: "p1",
      task: {
        id: "t3",
        projectId: "p1",
        title: "Task 3",
        assignedThreadId: "w3",
        arenaGroupId: null,
        status: "merged",
        createdAt: 1,
        updatedAt: 1,
      },
    });
    apply({
      type: "RecordWorkerFinished",
      projectId: "p1",
      workerThreadId: "w1",
      turnId: null,
      status: "done",
      summary: "Done",
    });
    apply({
      type: "RecordWorkerFinished",
      projectId: "p1",
      workerThreadId: "w3",
      turnId: null,
      status: "done",
      summary: "Merged",
    });
    apply({
      type: "UpdateConflicts",
      projectId: "p1",
      threadId: "w1",
      conflicts: [{ threadId: "w1", conflictingThreadId: "w2", conflictingFiles: ["a.ts"] }],
    });
    apply({
      type: "UpdateConflicts",
      projectId: "p1",
      threadId: "w2",
      conflicts: [{ threadId: "w2", conflictingThreadId: "w1", conflictingFiles: ["a.ts"] }],
    });
    apply({
      type: "RecordWorkerFinished",
      projectId: "p1",
      workerThreadId: "w2",
      turnId: null,
      status: "needs_input",
      summary: "Need direction",
      nextSteps: "Please confirm",
    });

    const w2Dec = Object.values(state.decisions).find(
      (d) => d.threadId === "w2" && d.status === "pending",
    );
    expect(w2Dec).toBeDefined();
    if (!w2Dec) {
      throw new Error("Expected pending decision for w2");
    }
    expect(w2Dec.options.map((o) => o.id)).toEqual(["reply", "mark_done", "dismiss"]);

    // Reject empty reply on needs_input decision
    expect(() =>
      apply({
        type: "ResolveDecision",
        projectId: "p1",
        decisionId: w2Dec.id,
        optionId: "reply",
        responseNote: "   ",
      }),
    ).toThrow(/Response note is required/);

    // Archive unmerged completed w1 -> task becomes cancelled (NEVER merged), branch preserved
    const archiveRes = apply({ type: "ArchiveWorkers", projectId: "p1", threadIds: ["w1"] });
    expect(state.threads.w1?.status).toBe("archived");
    expect(state.tasks.t1?.status).toBe("cancelled");
    expect(state.conflicts.w1).toEqual([]);
    expect(state.conflicts.w2).toEqual([]);
    expect(state.threads.w2?.conflictThreadIds).toEqual([]);
    const w1Removal = archiveRes.outboxEffects.find(
      (fx) => fx.effectType === "REMOVE_WORKTREE" && fx.payload.threadId === "w1",
    );
    expect(w1Removal?.effectType).toBe("REMOVE_WORKTREE");
    if (w1Removal?.effectType === "REMOVE_WORKTREE") {
      expect(w1Removal.payload.preserveBranch).toBe(true);
      expect(w1Removal.payload.branchName).toBeUndefined();
    }

    // Archive already-adopted w3 -> task stays merged and branch is eligible for cleanup
    const adoptedArchiveRes = apply({ type: "ArchiveWorkers", projectId: "p1", threadIds: ["w3"] });
    expect(state.threads.w3?.status).toBe("archived");
    expect(state.tasks.t3?.status).toBe("merged");
    const w3Removal = adoptedArchiveRes.outboxEffects.find(
      (fx) => fx.effectType === "REMOVE_WORKTREE" && fx.payload.threadId === "w3",
    );
    expect(w3Removal?.effectType).toBe("REMOVE_WORKTREE");
    if (w3Removal?.effectType === "REMOVE_WORKTREE") {
      expect(w3Removal.payload.preserveBranch).toBe(false);
    }

    // Resolve w2 via mark_done -> delegates to RecordWorkerFinished (review task + Coordinator inbox)
    const markDoneRes = apply({
      type: "ResolveDecision",
      projectId: "p1",
      decisionId: w2Dec.id,
      optionId: "mark_done",
    });
    expect(state.threads.w2?.status).toBe("completed");
    expect(state.tasks.t2?.status).toBe("review");
    expect(
      markDoneRes.events.some(
        (ev) => ev.eventType === "InboxItemEnqueued" && ev.payload.item.kind === "worker_finished",
      ),
    ).toBe(true);
    expect(markDoneRes.outboxEffects.filter((fx) => fx.effectType === "START_TURN")).toHaveLength(
      0,
    );

    // PR-only Arena winner is NOT adopted (branch must be preserved, task stays review)
    apply({
      type: "StartArena",
      projectId: "p1",
      repoId: "r1",
      arenaGroupId: "arena-pr",
      title: "PR Arena",
      prompt: "compare",
      sourceThreadId: "coord",
      sourceSeq: 1,
      baseCommit: "abc123",
      contextVersion: 0,
      engines: ["claude", "codex"],
      workerThreadIds: ["aw1", "aw2"],
      initialTurnIds: ["aturn1", "aturn2"],
      initialUserMessageIds: ["amsg1", "amsg2"],
      taskIds: ["at1", "at2"],
    });
    apply({
      type: "DispatchTurn",
      projectId: "p1",
      threadId: "aw1",
      turnId: "aturn1",
      engineSessionId: "s-aw1",
      startCheckpointRef: null,
    });
    apply({
      type: "CompleteTurn",
      projectId: "p1",
      threadId: "aw1",
      turnId: "aturn1",
      endCheckpointRef: null,
    });
    apply({
      type: "FinalizeArenaAdoption",
      projectId: "p1",
      arenaGroupId: "arena-pr",
      winnerThreadId: "aw1",
      strategy: "pr",
      prUrl: "https://github.com/org/repo/pull/99",
    });
    const aw1 = state.threads.aw1;
    expect(aw1).toBeDefined();
    if (aw1) {
      expect(isWorkerThreadAdopted(state, "p1", aw1)).toBe(false);
    }
    const prWinnerArchive = apply({ type: "ArchiveWorkers", projectId: "p1", threadIds: ["aw1"] });
    const aw1Removal = prWinnerArchive.outboxEffects.find(
      (fx) => fx.effectType === "REMOVE_WORKTREE" && fx.payload.threadId === "aw1",
    );
    expect(aw1Removal?.effectType).toBe("REMOVE_WORKTREE");
    if (aw1Removal?.effectType === "REMOVE_WORKTREE") {
      expect(aw1Removal.payload.preserveBranch).toBe(true);
      expect(aw1Removal.payload.branchName).toBeUndefined();
    }

    // Post-merge SteerWorker turn invalidates prior merged adoption status
    apply({
      type: "CreateThread",
      projectId: "p1",
      repoId: "r1",
      threadId: "w4",
      role: "worker",
      origin: "spawned",
      title: "Worker 4",
      preferredEngine: "codex",
      createWorktree: true,
    });
    apply({
      type: "UpsertTask",
      projectId: "p1",
      task: {
        id: "t4",
        projectId: "p1",
        title: "Task 4",
        assignedThreadId: "w4",
        arenaGroupId: null,
        status: "merged",
        createdAt: 1,
        updatedAt: 500,
      },
    });
    const w4BeforeSteer = state.threads.w4;
    if (w4BeforeSteer) {
      expect(isWorkerThreadAdopted(state, "p1", w4BeforeSteer)).toBe(true);
    }
    apply({
      type: "SteerWorker",
      projectId: "p1",
      workerThreadId: "w4",
      turnId: "w4-followup",
      userMessageId: "w4-followup-msg",
      feedbackPrompt: "Add follow-up fix",
    });
    const w4AfterSteer = state.threads.w4;
    if (w4AfterSteer) {
      expect(isWorkerThreadAdopted(state, "p1", w4AfterSteer)).toBe(false);
    }

    // mark_done on a repo with VerificationSpec and an ended turn queues RUN_VERIFICATION immediately
    apply({
      type: "UpdateRepositoryVerificationSpec",
      projectId: "p1",
      repoId: "r1",
      commands: [
        { id: "test", label: "Test", executable: "pnpm", args: ["test"], timeoutMs: 60_000 },
      ],
    });
    apply({
      type: "CreateThread",
      projectId: "p1",
      repoId: "r1",
      threadId: "w5-ver",
      role: "worker",
      origin: "spawned",
      title: "Worker 5 Verify",
      preferredEngine: "codex",
      createWorktree: true,
    });
    apply({
      type: "SendPrompt",
      projectId: "p1",
      threadId: "w5-ver",
      turnId: "w5-t1",
      userMessageId: "w5-u1",
      text: "impl",
    });
    apply({
      type: "DispatchTurn",
      projectId: "p1",
      threadId: "w5-ver",
      turnId: "w5-t1",
      engineSessionId: "s-w5",
      startCheckpointRef: null,
    });
    apply({
      type: "RecordWorkerFinished",
      projectId: "p1",
      workerThreadId: "w5-ver",
      turnId: "w5-t1",
      status: "needs_input",
      summary: "Confirm?",
    });
    apply({
      type: "CompleteTurn",
      projectId: "p1",
      threadId: "w5-ver",
      turnId: "w5-t1",
      endCheckpointRef: "refs/anyprojects/checkpoints/w5-ver/w5-t1",
    });
    const w5Dec = Object.values(state.decisions).find(
      (d) => d.threadId === "w5-ver" && d.status === "pending",
    );
    expect(w5Dec).toBeDefined();
    if (w5Dec) {
      const w5MarkDone = apply({
        type: "ResolveDecision",
        projectId: "p1",
        decisionId: w5Dec.id,
        optionId: "mark_done",
      });
      expect(state.threads["w5-ver"]?.pendingVerificationTurnId).toBeNull();
      expect(
        w5MarkDone.outboxEffects.some(
          (fx) => fx.effectType === "RUN_VERIFICATION" && fx.payload.threadId === "w5-ver",
        ),
      ).toBe(true);
      // Archiving while verification is in-flight must be rejected
      expect(() =>
        apply({ type: "ArchiveWorkers", projectId: "p1", threadIds: ["w5-ver"] }),
      ).toThrow(/verification is in progress/);
    }
  });

  it("FailTurn promotes streaming messages to MessageInterrupted (no streaming zombies)", () => {
    let seq = 0;
    const ctx = () => ({ commandId: `c-${++seq}`, nextId: () => `i-${++seq}`, now: 2000 + seq });
    let state = createEmptyOrchestratorState();
    const run = (cmd: Parameters<typeof decide>[1]) => {
      const r = decide(state, cmd, ctx());
      state = r.nextState;
      return r;
    };

    run({
      type: "CreateProject",
      projectId: "p1",
      repoId: "r1",
      primaryThreadId: "coord",
      name: "P1",
      rootPath: "/tmp/p1",
      defaultBaseBranch: "main",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
    });
    run({
      type: "SendPrompt",
      projectId: "p1",
      threadId: "coord",
      turnId: "t1",
      userMessageId: "u1",
      text: "hi",
    });
    run({
      type: "DispatchTurn",
      projectId: "p1",
      threadId: "coord",
      turnId: "t1",
      engineSessionId: "s1",
      startCheckpointRef: null,
    });
    run({
      type: "StartMessage",
      projectId: "p1",
      threadId: "coord",
      turnId: "t1",
      messageId: "m1",
      role: "assistant",
    });
    expect(state.messages.m1?.status).toBe("streaming");

    run({
      type: "FailTurn",
      projectId: "p1",
      threadId: "coord",
      turnId: "t1",
      errorKind: "UnknownEngineError",
      errorDetail: "failed mid-stream",
      inflightMessages: [{ messageId: "m1", text: "partial text" }],
    });
    expect(state.messages.m1?.status).toBe("interrupted");
    expect(state.messages.m1?.text).toBe("partial text");
    expect(state.turns.t1?.status).toBe("failed");
  });

  function seedCompletedTool(failed = false) {
    const dir = makeTempDir("anyp-tc-upd-");
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    let seq = 0;
    const ctx = () => ({ commandId: `c-${++seq}`, nextId: () => `i-${++seq}`, now: 3000 + seq });
    let state = createEmptyOrchestratorState();

    const commit = (cmd: Parameters<typeof decide>[1]) => {
      const c = ctx();
      const res = decide(state, cmd, c);
      const result = sink.commit({
        commandId: c.commandId,
        commandType: cmd.type,
        projectId: "p1",
        events: res.events,
        outboxEffects: res.outboxEffects,
        now: c.now,
      });
      for (const ev of res.events) {
        state = applyEventToState(state, ev);
      }
      return result.ops;
    };

    commit({
      type: "CreateProject",
      projectId: "p1",
      repoId: "r1",
      primaryThreadId: "coord",
      name: "P1",
      rootPath: dir,
      defaultBaseBranch: "main",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
    });
    commit({
      type: "SendPrompt",
      projectId: "p1",
      threadId: "coord",
      turnId: "t1",
      userMessageId: "u1",
      text: "run",
    });
    db.createEngineSession({
      id: "s1",
      threadId: "coord",
      engine: "claude",
      model: null,
      acpSessionId: "acp-s1",
      generation: 1,
      syncedThroughSeq: 0,
      contractVersionInjected: null,
      contextVersionInjected: null,
      cliVersion: "1.0.0",
      status: "active",
      createdAt: 3000,
    });
    commit({
      type: "DispatchTurn",
      projectId: "p1",
      threadId: "coord",
      turnId: "t1",
      engineSessionId: "s1",
      startCheckpointRef: null,
    });
    commit({
      type: "RecordToolCallStarted",
      projectId: "p1",
      threadId: "coord",
      turnId: "t1",
      toolCallId: "tc1",
      acpToolCallId: "acp-1",
      toolName: "Bash",
      toolKind: "execute",
      inputSummary: "Terminal: {}",
    });
    commit({
      type: "RecordToolCallUpdated",
      projectId: "p1",
      threadId: "coord",
      turnId: "t1",
      toolCallId: "tc1",
      inputSummary: "git status --short",
    });
    const ops = commit({
      type: "RecordToolCallCompleted",
      projectId: "p1",
      threadId: "coord",
      turnId: "t1",
      toolCallId: "tc1",
      status: failed ? "failed" : "completed",
      ...(failed ? { failureAttribution: { cause: "user_denied" as const } } : {}),
      outputSummary: "clean",
      outputBlobSha256: null,
    });

    return { db, state, ops, path: join(dir, "main.db") };
  }

  it("拒否理由は差分、履歴、再起動後の行に残る", () => {
    const { db, path, ops } = seedCompletedTool(true);
    const expected = { failureAttribution: { cause: "user_denied" } };
    expect(ops).toContainEqual({
      op: "toolCall.upserted",
      item: expect.objectContaining(expected),
    });
    db.close();
    const reopened = new MainDb(path);
    try {
      expect(reopened.listToolCallsForThread("coord")[0]).toMatchObject(expected);
      expect(
        reopened.reconstructThreadHistoryUpToSeq("p1", "coord", reopened.readLatestSeq("p1"))
          .toolCalls[0],
      ).toMatchObject(expected);
    } finally {
      reopened.close();
    }
  });
  it("完了時の要約が状態、差分、スナップショット、分岐履歴で一致する", () => {
    const { db, state, ops } = seedCompletedTool();
    expect(state.toolCalls.tc1?.outputSummary).toBe("clean");
    expect(ops).toContainEqual({
      op: "toolCall.upserted",
      item: expect.objectContaining({ outputSummary: "clean" }),
    });
    expect(db.readWorkspaceSnapshot("p1").state.items.tc1).toMatchObject({
      outputSummary: "clean",
    });
    const latestSeq = db.readLatestSeq("p1");
    const replayed = db.reconstructThreadHistoryUpToSeq("p1", "coord", latestSeq);
    expect(replayed.toolCalls[0]?.inputSummary).toBe("git status --short");
    expect(replayed.toolCalls[0]?.status).toBe("completed");
    expect(replayed.toolCalls[0]?.outputSummary).toBe("clean");
    db.close();
  });

  it("v21 から v23 への移行は自律ターン上限と未配送の再評価対象を保持する", () => {
    const { db, path } = seedCompletedTool(true);
    db.writer.exec(`
      ALTER TABLE tool_calls DROP COLUMN failure_attribution_json;
      UPDATE projects SET max_autonomous_turns = 6 WHERE id = 'p1';
      INSERT INTO pending_v21_wakeups(project_id) VALUES ('p1');
      PRAGMA user_version = 21;
    `);
    db.close();
    for (let i = 0; i < 2; i++) {
      const upgraded = new MainDb(path);
      try {
        expect(upgraded.writer.pragma("user_version", { simple: true })).toBe(28);
        expect(
          upgraded.writer
            .prepare("SELECT max_autonomous_turns FROM projects WHERE id = 'p1'")
            .pluck()
            .get(),
        ).toBe(6);
        expect(
          upgraded.writer.prepare("SELECT project_id FROM pending_v21_wakeups").pluck().all(),
        ).toEqual(["p1"]);
        expect(upgraded.listToolCallsForThread("coord")[0]).toMatchObject({
          status: "failed",
          failureAttribution: null,
        });
      } finally {
        upgraded.close();
      }
    }
  });

  it("v13 の既存行と旧イベントは v23 で要約が null になり、再移行しても行を維持する", () => {
    const { db, path } = seedCompletedTool(true);
    db.writer.exec(`
      ALTER TABLE tool_calls DROP COLUMN failure_attribution_json;
      ALTER TABLE tool_calls DROP COLUMN output_summary;
      UPDATE event_log SET payload_json = json_remove(payload_json, '$.failureAttribution', '$.outputSummary', '$.item.outputSummary')
        WHERE event_type IN ('ToolCallStarted', 'ToolCallCompleted');
      PRAGMA user_version = 13;
    `);
    db.close();
    const upgraded = new MainDb(path);
    try {
      expect(upgraded.writer.pragma("user_version", { simple: true })).toBe(28);
      expect(upgraded.listToolCallsForThread("coord")[0]).toMatchObject({
        id: "tc1",
        failureAttribution: null,
        outputSummary: null,
      });
      expect(
        upgraded.reconstructThreadHistoryUpToSeq("p1", "coord", upgraded.readLatestSeq("p1"))
          .toolCalls[0]?.outputSummary,
      ).toBeNull();
      expect(
        upgraded.reconstructThreadHistoryUpToSeq("p1", "coord", upgraded.readLatestSeq("p1"))
          .toolCalls[0]?.failureAttribution,
      ).toBeNull();
      upgraded.writer.exec(
        "UPDATE tool_calls SET output_summary = 'new'; PRAGMA user_version = 13;",
      );
    } finally {
      upgraded.close();
    }
    const reopened = new MainDb(path);
    try {
      expect(reopened.listToolCallsForThread("coord")[0]?.outputSummary).toBe("new");
      expect(reopened.writer.pragma("foreign_key_check")).toEqual([]);
    } finally {
      reopened.close();
    }
  });

  it("人間向けの完了返信だけを全件・単件・複数件のサマリーに含める", () => {
    const dir = makeTempDir("anyp-reply-");
    const db = new MainDb(join(dir, "main.db"));
    try {
      const sink = new EventSink(db);
      let seq = 0;
      const ctx = () => ({ commandId: `c-${++seq}`, nextId: () => `i-${++seq}`, now: 4000 + seq });
      let state = createEmptyOrchestratorState();

      const commit = (cmd: Parameters<typeof decide>[1]) => {
        const c = ctx();
        const res = decide(state, cmd, c);
        sink.commit({
          commandId: c.commandId,
          commandType: cmd.type,
          projectId: "p1",
          events: res.events,
          outboxEffects: res.outboxEffects,
          now: c.now,
        });
        for (const ev of res.events) state = applyEventToState(state, ev);
      };

      commit({
        type: "CreateProject",
        projectId: "p1",
        repoId: "r1",
        primaryThreadId: "coord",
        name: "P1",
        rootPath: dir,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });
      commit({
        type: "CreateThread",
        projectId: "p1",
        repoId: "r1",
        threadId: "w1",
        role: "worker",
        origin: "spawned",
        title: "W1",
        preferredEngine: "claude",
        createWorktree: false,
      });
      commit({
        type: "SendPrompt",
        projectId: "p1",
        threadId: "w1",
        turnId: "t1",
        userMessageId: "u1",
        text: "work",
      });

      db.writer.exec(`UPDATE turns SET status='completed', ended_at=7000 WHERE id='t1';
 INSERT INTO messages(id,thread_id,turn_id,role,status,text,ordinal,created_at) VALUES ('m','w1','t1','assistant','complete','ok',2,6500);`);
      const reply = { latestReplyAt: 7000, latestReplyTurnId: "t1" };
      expect(db.readAllThreadSummaries().w1).toMatchObject(reply);
      expect(db.readThreadSummariesByIds(["w1"])[0]).toMatchObject(reply);
      expect(db.readThreadSummariesByIds(["w1", "coord"]).find((s) => s.id === "w1")).toMatchObject(
        reply,
      );
      db.writer.exec("UPDATE threads SET parent_thread_id='coord' WHERE id='w1'");
      expect(db.readAllThreadSummaries().w1?.latestReplyAt).toBeUndefined();
      db.writer.exec(
        "UPDATE threads SET parent_thread_id=NULL,scheduled_by='coordinator' WHERE id='w1'",
      );
      expect(db.readAllThreadSummaries().w1?.latestReplyAt).toBeUndefined();
      db.writer.exec("UPDATE turns SET ordinal=2 WHERE id='t1'");
      expect(db.readAllThreadSummaries().w1).toMatchObject(reply);
      db.writer.exec("UPDATE threads SET read_only=1 WHERE id='w1'");
      expect(db.readAllThreadSummaries().w1?.latestReplyAt).toBeUndefined();
      db.writer.exec("UPDATE threads SET read_only=0 WHERE id='w1'");
      db.writer.exec("UPDATE messages SET text='   ' WHERE id='m'");
      expect(db.readAllThreadSummaries().w1?.latestReplyAt).toBeUndefined();
      db.writer.exec(
        "UPDATE messages SET text='ok' WHERE id='m';UPDATE turns SET trigger_kind='coordinator_steer' WHERE id='t1'",
      );
      expect(db.readAllThreadSummaries().w1?.latestReplyAt).toBeUndefined();
      db.writer.exec(
        `UPDATE turns SET thread_id='coord',trigger_kind='inbox',attention_json='{"disposition":"silent"}' WHERE id='t1';UPDATE messages SET thread_id='coord' WHERE turn_id='t1'`,
      );
      expect(db.readAllThreadSummaries().coord?.latestReplyAt).toBeUndefined();
      db.writer.exec(`UPDATE turns SET attention_json='{"disposition":"briefing"}' WHERE id='t1'`);
      expect(db.readAllThreadSummaries().coord).toMatchObject(reply);
    } finally {
      db.close();
    }
  });
  it("exposes interruptedByRestart in MainDb thread summaries for idle threads interrupted by graceful_shutdown", () => {
    const dir = makeTempDir("anyp-restart-flag-");
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    let seq = 0;
    const ctx = () => ({ commandId: `c-${++seq}`, nextId: () => `i-${++seq}`, now: 4000 + seq });
    let state = createEmptyOrchestratorState();

    const commit = (cmd: Parameters<typeof decide>[1]) => {
      const c = ctx();
      const res = decide(state, cmd, c);
      sink.commit({
        commandId: c.commandId,
        commandType: cmd.type,
        projectId: "p1",
        events: res.events,
        outboxEffects: res.outboxEffects,
        now: c.now,
      });
      for (const ev of res.events) state = applyEventToState(state, ev);
    };

    commit({
      type: "CreateProject",
      projectId: "p1",
      repoId: "r1",
      primaryThreadId: "coord",
      name: "P1",
      rootPath: dir,
      defaultBaseBranch: "main",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
    });
    commit({
      type: "CreateThread",
      projectId: "p1",
      repoId: "r1",
      threadId: "w1",
      role: "worker",
      origin: "spawned",
      title: "W1",
      preferredEngine: "claude",
      createWorktree: false,
    });
    commit({
      type: "SendPrompt",
      projectId: "p1",
      threadId: "w1",
      turnId: "t1",
      userMessageId: "u1",
      text: "work",
    });
    commit({
      type: "InterruptTurn",
      projectId: "p1",
      threadId: "w1",
      turnId: "t1",
      reason: "graceful_shutdown",
    });
    db.writer.prepare("UPDATE threads SET status = 'idle' WHERE id = 'w1'").run();
    expect(db.readAllThreadSummaries().w1?.interruptedByRestart).toBe(true);
    expect(db.readThreadSummariesByIds(["w1"])[0]?.interruptedByRestart).toBe(true);

    // Also detect daemon_restarted crash recovery
    commit({
      type: "CreateThread",
      projectId: "p1",
      repoId: "r1",
      threadId: "w2-crash",
      role: "worker",
      origin: "spawned",
      title: "W2 Crash",
      preferredEngine: "claude",
      createWorktree: false,
    });
    commit({
      type: "SendPrompt",
      projectId: "p1",
      threadId: "w2-crash",
      turnId: "t2-crash",
      userMessageId: "u2-crash",
      text: "crash",
    });
    commit({
      type: "InterruptTurn",
      projectId: "p1",
      threadId: "w2-crash",
      turnId: "t2-crash",
      reason: "daemon_restarted",
    });
    db.writer.prepare("UPDATE threads SET status = 'idle' WHERE id = 'w2-crash'").run();
    expect(db.readAllThreadSummaries()["w2-crash"]?.interruptedByRestart).toBe(true);
    expect(
      db.readThreadSummariesByIds(["w1", "w2-crash"]).map((s) => s.interruptedByRestart),
    ).toEqual([true, true]);
    db.close();
  });

  it("supports Review Worker git_diff MCP tool and blocks ref/path injection and untrusted archive_worker", async () => {
    const dir = makeTempDir("anyp-mcp-ux-");
    const { repoPath, baseSha, headSha } = createTempGitRepo(dir);
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    const queue = new CommandQueue({ mainDb: db, eventSink: sink });
    const gitWorktree = new GitWorktreeService();
    const mcp = new UdsMcpServer({
      sockPath: join(dir, "mcp.sock"),
      mainDb: db,
      commandQueue: queue,
      gitWorktree,
    });

    await queue.enqueue({
      source: "runtime",
      command: {
        type: "CreateProject",
        projectId: "p1",
        repoId: "r1",
        primaryThreadId: "coord",
        name: "P1",
        rootPath: repoPath,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      },
    });
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "SpawnWorkerFromMcp",
        projectId: "p1",
        repoId: "r1",
        coordinatorThreadId: "coord",
        coordinatorTurnId: "coord-t1",
        callerRole: "coordinator",
        trustLevel: "trusted",
        workerThreadId: "rev1",
        taskId: "rev-task-1",
        initialTurnId: "rev-turn-1",
        initialUserMessageId: "rev-msg-1",
        taskTitle: "Reviewer",
        prompt: "Review",
        promptHash: "hash-rev-1",
        engine: "claude",
        readOnly: true,
      },
    });

    const revGrant = mcp.issueCapabilityToken({
      projectId: "p1",
      threadId: "rev1",
      role: "worker",
      workerIntentRole: "review",
      trustLevel: "trusted",
    });
    // Review worker can call list_files and search_files, while implement worker is denied
    const listRes = await mcp.handleRequest({
      id: 10,
      token: revGrant.token,
      method: "tools/call",
      params: { name: "list_files", arguments: {} },
    });
    expect((listRes.result as { isError?: boolean } | undefined)?.isError).toBeFalsy();
    const searchRes = await mcp.handleRequest({
      id: 11,
      token: revGrant.token,
      method: "tools/call",
      params: { name: "search_files", arguments: { query: "two" } },
    });
    expect((searchRes.result as { isError?: boolean } | undefined)?.isError).toBeFalsy();
    const implGrant = mcp.issueCapabilityToken({
      projectId: "p1",
      threadId: "rev1",
      role: "worker",
      workerIntentRole: "implement",
      trustLevel: "trusted",
    });
    const deniedList = await mcp.handleRequest({
      id: 12,
      token: implGrant.token,
      method: "tools/call",
      params: { name: "list_files", arguments: {} },
    });
    expect(
      deniedList.error !== undefined ||
        (deniedList.result as { isError?: boolean } | undefined)?.isError === true,
    ).toBe(true);

    // Review worker must pass explicit targetRef to git_diff
    const missingTarget = await mcp.handleRequest({
      id: 13,
      token: revGrant.token,
      method: "tools/call",
      params: { name: "git_diff", arguments: { baseRef: baseSha } },
    });
    expect((missingTarget.result as { isError?: boolean } | undefined)?.isError).toBe(true);

    const diffRes = await mcp.handleRequest({
      id: 1,
      token: revGrant.token,
      method: "tools/call",
      params: { name: "git_diff", arguments: { baseRef: baseSha, targetRef: headSha } },
    });
    expect(diffRes.error).toBeUndefined();
    const diffResult = diffRes.result as { content?: Array<{ text?: string }>; isError?: boolean };
    expect(diffResult.isError).toBeFalsy();
    expect(diffResult.content?.[0]?.text ?? "").toContain("+two");

    // Reject option injection
    const badRef = await mcp.handleRequest({
      id: 2,
      token: revGrant.token,
      method: "tools/call",
      params: { name: "git_diff", arguments: { baseRef: "--output=/tmp/evil" } },
    });
    expect((badRef.result as { isError?: boolean } | undefined)?.isError).toBe(true);

    // Reject path traversal
    const badPath = await mcp.handleRequest({
      id: 3,
      token: revGrant.token,
      method: "tools/call",
      params: { name: "git_diff", arguments: { baseRef: baseSha, path: "../secret" } },
    });
    expect((badPath.result as { isError?: boolean } | undefined)?.isError).toBe(true);

    // Block archive_worker on untrusted coordinator turns
    const untrustedCoordGrant = mcp.issueCapabilityToken({
      projectId: "p1",
      threadId: "coord",
      role: "coordinator",
      trustLevel: "untrusted",
    });
    const blockedArchive = await mcp.handleRequest({
      id: 4,
      token: untrustedCoordGrant.token,
      method: "tools/call",
      params: { name: "archive_worker", arguments: { allCompleted: true } },
    });
    expect((blockedArchive.result as { isError?: boolean } | undefined)?.isError).toBe(true);

    // allCompleted skips unmerged completed worktree workers while archiving read-only completed workers
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "CreateThread",
        projectId: "p1",
        repoId: "r1",
        threadId: "unmerged-w",
        role: "worker",
        origin: "spawned",
        title: "Unmerged Writer",
        preferredEngine: "claude",
        createWorktree: true,
      },
    });
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "RecordWorkerFinished",
        projectId: "p1",
        workerThreadId: "unmerged-w",
        turnId: null,
        status: "done",
        summary: "Unmerged done",
      },
    });
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "CancelTurn",
        projectId: "p1",
        threadId: "rev1",
        turnId: "rev-turn-1",
        reason: "finished",
      },
    });
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "RecordWorkerFinished",
        projectId: "p1",
        workerThreadId: "rev1",
        turnId: null,
        status: "done",
        summary: "Review done",
      },
    });
    const trustedCoordGrant = mcp.issueCapabilityToken({
      projectId: "p1",
      threadId: "coord",
      role: "coordinator",
      trustLevel: "trusted",
    });
    const autoArchive = await mcp.handleRequest({
      id: 5,
      token: trustedCoordGrant.token,
      method: "tools/call",
      params: { name: "archive_worker", arguments: { allCompleted: true } },
    });
    const autoArchiveBody = JSON.parse(
      ((autoArchive.result as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]
        ?.text ?? "{}") as string,
    ) as {
      archivedThreadIds?: string[];
      skippedUnmergedThreadIds?: string[];
    };
    expect(autoArchiveBody.archivedThreadIds).toContain("rev1");
    expect(autoArchiveBody.archivedThreadIds).not.toContain("unmerged-w");
    expect(autoArchiveBody.skippedUnmergedThreadIds).toContain("unmerged-w");

    db.close();
  });

  it("streams and truncates large git_diff output and preserves ap/* branch when branchName is null", async () => {
    const dir = makeTempDir("anyp-gitdiff-cap-");
    const { repoPath, baseSha } = createTempGitRepo(dir);
    writeFileSync(join(repoPath, "big.txt"), `${"A".repeat(16_384)}\n`);
    execFileSync("git", ["-C", repoPath, "add", "big.txt"]);
    execFileSync("git", ["-C", repoPath, "commit", "-m", "big file"]);
    const bigSha = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    const gitWorktree = new GitWorktreeService();
    const diff = await gitWorktree.getGitDiff({
      repoPath,
      baseRef: baseSha,
      targetRef: bigSha,
      maxBytes: 1024,
    });
    expect(diff.truncated).toBe(true);
    expect(diff.byteLength).toBeLessThanOrEqual(1024);
    expect(diff.diff.length).toBeGreaterThan(0);

    const wt = await gitWorktree.createWorktree({
      repoPath,
      repoId: "r-keep",
      worktreesRoot: join(dir, "wt"),
      projectId: "p-keep",
      threadId: "t-keep",
      slug: "keep-me",
      baseBranch: "main",
    });
    const removed = await gitWorktree.removeWorktree({
      repoPath,
      repoId: "r-keep",
      worktreePath: wt.worktreePath,
      branchName: null,
      force: true,
    });
    expect(removed.removed).toBe(true);
    expect(removed.deletedBranch).toBe(false);
    const branchCheck = execFileSync("git", ["-C", repoPath, "branch", "--list", wt.branchName], {
      encoding: "utf8",
    });
    expect(branchCheck).toContain(wt.branchName);

    // Trailing slash in path is accepted and UTF-8 truncation preserves complete multi-byte chars
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(repoPath, "sub"), { recursive: true });
    writeFileSync(join(repoPath, "sub", "ja.txt"), `${"あ".repeat(600)}\n`, "utf8");
    execFileSync("git", ["-C", repoPath, "add", "sub/ja.txt"]);
    execFileSync("git", ["-C", repoPath, "commit", "-m", "utf8 file"]);
    const jaSha = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    for (const cap of [1024, 1025, 1026]) {
      const jaDiff = await gitWorktree.getGitDiff({
        repoPath,
        baseRef: bigSha,
        targetRef: jaSha,
        path: "sub/",
        maxBytes: cap,
      });
      expect(jaDiff.truncated).toBe(true);
      expect(jaDiff.byteLength).toBeLessThanOrEqual(cap);
      expect(jaDiff.diff).not.toContain("\uFFFD");
    }
  });

  it("splits assistant messages across ToolCallStarted, updates Terminal: {} via ToolCallUpdated, and separates read-only worker denial copy", async () => {
    const dir = makeTempDir("anyp-split-e2e-");
    const { repoPath } = createTempGitRepo(dir);
    const scriptPath = writeSplitToolMockAcpScript(dir);
    const dataDir = join(dir, "data");
    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      engineSpecs: {
        claude: { engine: "claude", command: process.execPath, args: [scriptPath] },
      },
    });
    activeServers.push(server);

    await server.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "CreateProject",
        projectId: "p-e2e",
        repoId: "r-e2e",
        primaryThreadId: "coord-e2e",
        name: "E2E",
        rootPath: repoPath,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "claude",
      },
    });
    const store = server.wsGateway.attachments;
    if (!store) throw new Error("添付ストアなし");
    const bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
      "base64",
    );
    const image = await store.save("p-e2e", "coord-e2e", "example.png", "image/png", bytes);
    const file = await store.save(
      "p-e2e",
      "coord-e2e",
      "example.txt",
      "text/plain",
      Buffer.from("添付テスト"),
    );
    await server.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "SendPrompt",
        attachments: [image, file],
        projectId: "p-e2e",
        threadId: "coord-e2e",
        turnId: "turn-e2e-1",
        userMessageId: "u-e2e-1",
        text: "Run tool split check",
      },
    });

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const turn = server.commandQueue.getState().turns["turn-e2e-1"];
      if (turn?.status === "completed") break;
      await new Promise((r) => setTimeout(r, 30));
    }

    const st = server.commandQueue.getState();
    expect(st.turns["turn-e2e-1"]?.status).toBe("completed");
    expect(st.violations["p-e2e"]).toContainEqual(
      expect.objectContaining({
        threadId: "coord-e2e",
        kind: "disallowed_tool",
        detail: expect.stringContaining("Mechanically denied Coordinator"),
      }),
    );
    const received = JSON.parse(readFileSync(join(dir, "received.json"), "utf8"));
    expect(received).toContainEqual({
      type: "image",
      mimeType: "image/png",
      data: bytes.toString("base64"),
    });
    expect(received).toContainEqual(
      expect.objectContaining({
        type: "resource",
        resource: expect.objectContaining({ text: "添付テスト" }),
      }),
    );
    expect(readFileSync(store.stagePath(file), "utf8")).toBe("添付テスト");
    const msgs = Object.values(st.messages)
      .filter((m) => m.turnId === "turn-e2e-1" && m.role === "assistant")
      .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
    const tools = Object.values(st.toolCalls).filter((tc) => tc.turnId === "turn-e2e-1");

    expect(msgs).toHaveLength(2);
    expect(msgs[0]?.text).toBe("Before tool.");
    expect(msgs[1]?.text).toBe("After tool.");
    expect(tools).toHaveLength(1);
    expect(tools[0]?.inputSummary).toBe("git status --short");
    expect((msgs[0]?.ordinal ?? 0) < (tools[0]?.ordinal ?? 0)).toBe(true);
    expect((tools[0]?.ordinal ?? 0) < (msgs[1]?.ordinal ?? 0)).toBe(true);

    // Read-only worker denial wording must say "read-only worker" instead of "Coordinator"
    await server.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "SpawnWorkerFromMcp",
        projectId: "p-e2e",
        repoId: "r-e2e",
        coordinatorThreadId: "coord-e2e",
        coordinatorTurnId: "turn-e2e-1",
        callerRole: "coordinator",
        trustLevel: "trusted",
        workerThreadId: "ro-w",
        taskId: "ro-task-1",
        initialTurnId: "turn-ro-1",
        initialUserMessageId: "u-ro-1",
        taskTitle: "RO Worker",
        prompt: "DENY_RO",
        promptHash: "hash-ro-1",
        engine: "claude",
        readOnly: true,
      },
    });
    const roDeadline = Date.now() + 8000;
    while (Date.now() < roDeadline) {
      const vs = server.commandQueue.getState().violations["p-e2e"] ?? [];
      if (vs.some((v) => v.threadId === "ro-w" && v.kind === "disallowed_tool")) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const roViolation = (server.commandQueue.getState().violations["p-e2e"] ?? []).find(
      (v) => v.threadId === "ro-w" && v.kind === "disallowed_tool",
    );
    expect(roViolation?.detail).toContain("Mechanically denied read-only worker tool");

    // Unpersisted toolKind change during placeholder ToolCallUpdated must be persisted on ToolCallCompleted
    const summarize = vi.spyOn(contracts, "summarizeToolOutput");
    try {
      await server.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "SendPrompt",
          projectId: "p-e2e",
          threadId: "coord-e2e",
          turnId: "turn-kind-1",
          userMessageId: "u-kind-1",
          text: "KIND_CHANGE",
        },
      });
      const kindDeadline = Date.now() + 8000;
      while (Date.now() < kindDeadline) {
        const turn = server.commandQueue.getState().turns["turn-kind-1"];
        if (turn?.status === "completed") break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const completedCalls = Object.values(server.commandQueue.getState().toolCalls).filter(
        (tc) => tc.turnId === "turn-kind-1" && tc.status !== "running",
      );
      expect(summarize).toHaveBeenCalledTimes(
        completedCalls.filter((tc) => !tc.acpToolCallId.startsWith("forced-")).length,
      );
    } finally {
      summarize.mockRestore();
    }
    const kindTool = Object.values(server.commandQueue.getState().toolCalls).find(
      (tc) => tc.turnId === "turn-kind-1" && tc.acpToolCallId === "tc-kind",
    );
    expect(kindTool?.toolKind).toBe("execute");
    expect(kindTool?.inputSummary).toBe("echo hi");
    expect(kindTool?.outputSummary).toBe("hi");
    const calls = Object.values(server.commandQueue.getState().toolCalls);
    const failed = calls.find((tc) => tc.acpToolCallId === "tc-failed");
    const persisted = server.mainDb.listToolCallsForThread("coord-e2e");
    const attributionFor = (id: string) =>
      persisted.find((tc) => tc.acpToolCallId === id)?.failureAttribution;
    expect(attributionFor("fast-cancel")).toMatchObject({
      cause: "auto_denied",
      policyReason: "deny_secret",
    });
    expect(attributionFor("fast-retry")?.cause).toBe("execution_error");
    expect(attributionFor("direct-progress")?.cause).toBe("execution_error");
    const conflict = attributionFor("conflict");
    expect(conflict?.cause).toBe("execution_error");
    expect(conflict?.mcpServer).toBeUndefined();
    expect(contracts.formatSanitizedToolDiagnostic({ attribution: conflict ?? null })).not.toMatch(
      /mcpServer|alpha|beta/,
    );
    expect(persisted.find((tc) => tc.acpToolCallId === "forced-deny")).toMatchObject({
      status: "cancelled",
      failureAttribution: {
        cause: "auto_denied",
        policyReason: "deny_coordinator",
        toolName: "unknown",
      },
    });
    expect(persisted.find((tc) => tc.acpToolCallId === "forced-neutral")).toMatchObject({
      status: "cancelled",
      failureAttribution: null,
    });
    expect(persisted.find((tc) => tc.acpToolCallId === "retry")).toMatchObject({
      status: "failed",
      failureAttribution: { cause: "execution_error", toolName: "unknown" },
    });
    for (const [id, policyReason] of [
      [801, "deny_coordinator"],
      [802, "deny_secret"],
      [803, "deny_attachment_boundary"],
    ] as const) {
      expect(
        persisted.find((tc) => tc.acpToolCallId === `deny-${id}`)?.failureAttribution,
      ).toMatchObject({
        cause: "auto_denied",
        role: "coordinator",
        policyReason,
        toolKind: id === 801 ? "other" : "read",
      });
    }
    expect(calls.find((tc) => tc.acpToolCallId === "tc-progress")?.failureAttribution?.cause).toBe(
      "execution_error",
    );
    expect(calls.find((tc) => tc.acpToolCallId === "tc-cancelled")?.failureAttribution).toBeNull();
    expect(failed?.failureAttribution?.cause).toBe("unconfirmed");
    expect(failed?.outputSummary).toContain("denied token=[REDACTED]");
    expect(failed?.outputSummary).not.toContain("sensitive");
    expect(failed?.outputBlobSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(calls.find((tc) => tc.acpToolCallId === "tc-cancelled")).toMatchObject({
      status: "cancelled",
      outputSummary: "user cancelled",
      outputBlobSha256: null,
    });
    expect(calls.find((tc) => tc.acpToolCallId === "tc-progress")?.outputSummary).toBe("timed out");
    expect(calls.find((tc) => tc.acpToolCallId === "tc-content")?.outputSummary).toBe(
      "AWS_SECRET_ACCESS_KEY=[REDACTED]",
    );
    for (const id of ["tc-split-update", "tc-split-end"]) {
      expect(calls.find((tc) => tc.acpToolCallId === id)?.outputSummary).toBe(
        "permission denied\nexit 1",
      );
    }
    expect(calls.find((tc) => tc.acpToolCallId === "tc-short")).toMatchObject({
      status: "failed",
      outputSummary: "no such file",
      outputBlobSha256: null,
    });

    // 拒否後に ACP の完了通知を待たずに停止しても、拒否された呼び出しだけに理由が残る。
    const target = { projectId: "p-e2e", threadId: "coord-e2e", turnId: "turn-cancel" };
    await server.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "SendPrompt",
        ...target,
        userMessageId: "u-cancel",
        text: "CANCEL_AFTER_DENIAL",
      },
    });
    const cancelledCalls = () =>
      server.mainDb
        .listToolCallsForThread(target.threadId)
        .filter((tc) => tc.turnId === target.turnId);
    await expect.poll(() => cancelledCalls().length, { timeout: 5000 }).toBe(2);
    await server.commandQueue.enqueue({
      source: "runtime",
      command: { type: "CancelTurn", ...target },
    });
    expect(cancelledCalls()).toMatchObject([
      {
        acpToolCallId: "cancel-denied",
        status: "cancelled",
        failureAttribution: { cause: "auto_denied", policyReason: "deny_coordinator" },
      },
      { acpToolCallId: "cancel-neutral", status: "cancelled", failureAttribution: null },
    ]);
  });
});
