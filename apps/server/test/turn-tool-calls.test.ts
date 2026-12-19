import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Command, DomainEvent } from "@anyprojects/contracts";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { EventSink, JournalDb, MainDb } from "../src/db/index.js";
import {
  applyEventToState,
  createEmptyOrchestratorState,
  decide,
  runStartupRecovery,
} from "../src/orchestrator/index.js";

const turn = { projectId: "p", threadId: "coord", turnId: "turn" };
const terminal = ["completed", "failed", "cancelled"] as const;
const endings = [
  { type: "CompleteTurn", ...turn },
  { type: "FailTurn", ...turn, errorKind: "engine", errorDetail: "exit" },
  { type: "InterruptTurn", ...turn, reason: "shutdown" },
  { type: "CancelTurn", ...turn },
] as const;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ap-turn-tools-"));
  const mainDb = new MainDb(join(dir, "main.db"));
  const journalDb = new JournalDb(join(dir, "journal.db"));
  const eventSink = new EventSink(mainDb);
  onTestFinished(() => {
    journalDb.close();
    mainDb.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let state = createEmptyOrchestratorState();
  let seq = 0;
  const nextId = () => `id-${++seq}`;
  const commit = (command: Command, legacy = false) => {
    const ctx = { commandId: nextId(), now: 1000 + seq, nextId };
    const decision = decide(state, command, ctx);
    // 旧版はターン終了時の ToolCallCompleted を記録していなかった。
    const events = legacy
      ? decision.events.filter((e) => e.eventType !== "ToolCallCompleted")
      : decision.events;
    const result = eventSink.commit({
      commandId: ctx.commandId,
      commandType: command.type,
      projectId: "p",
      events,
      outboxEffects: decision.outboxEffects,
      now: ctx.now,
    });
    state = legacy ? mainDb.readOrchestratorState() : decision.nextState;
    return result;
  };
  const start = (target: typeof turn, toolCallId: string) =>
    commit({
      type: "RecordToolCallStarted",
      ...target,
      toolCallId,
      acpToolCallId: toolCallId,
      toolName: toolCallId,
      toolKind: "other",
      inputSummary: "input",
    });
  const dispatch = (target: typeof turn) => {
    commit({ type: "SendPrompt", ...target, userMessageId: `msg-${target.turnId}`, text: "run" });
    commit({ type: "DispatchTurn", ...target, engineSessionId: null });
  };
  commit({
    type: "CreateProject",
    projectId: "p",
    primaryThreadId: "coord",
    name: "test",
    defaultCoordinatorEngine: "claude",
    defaultWorkerEngine: "codex",
  });
  dispatch(turn);
  start(turn, "ask_question");
  for (const status of terminal) {
    start(turn, status);
    commit({ type: "RecordToolCallCompleted", ...turn, toolCallId: status, status });
  }
  start(turn, "Agent Task");

  const recover = () =>
    runStartupRecovery({
      mainDb,
      journalDb,
      eventSink,
      acquireServerLock: () => ({ acquired: true }),
    });
  const verify = (status: "cancelled" | "failed") => {
    const rows = mainDb.listToolCallsForThread("coord");
    expect(rows.map((row) => row.status)).toEqual([status, ...terminal, status]);
    const history = mainDb.reconstructThreadHistoryUpToSeq("p", "coord", mainDb.readLatestSeq("p"));
    expect(history.toolCalls).toEqual(rows);
    const replay = eventSink
      .readUpcastedEvents("p")
      .reduce(
        (current, event) => applyEventToState(current, event as DomainEvent),
        createEmptyOrchestratorState(),
      );
    expect(rows.map((row) => replay.toolCalls[row.id])).toEqual(rows);
    const ops = commits.mock.results.flatMap((result) =>
      result.type === "return"
        ? result.value.ops.filter(
            (op) => op.op === "toolCall.upserted" && op.item.status !== "running",
          )
        : [],
    );
    expect(ops).toEqual([
      { op: "toolCall.upserted", item: rows[0] },
      { op: "toolCall.upserted", item: rows[4] },
    ]);
  };
  const commits = vi.spyOn(eventSink, "commit");
  return { mainDb, commit, dispatch, start, recover, verify, state: () => state };
}

describe("ターン終了時のツール呼び出し", () => {
  it.each(endings)("$type で同じターンの実行中ツールだけを閉じる", (command) => {
    const { commit, dispatch, start, state, verify } = setup();
    const other = { projectId: "p", threadId: "worker", turnId: "other" };
    commit({
      type: "CreateThread",
      projectId: "p",
      threadId: "worker",
      title: "worker",
      role: "worker",
      origin: "spawned",
      preferredEngine: "codex",
      createWorktree: false,
    });
    dispatch(other);
    start(other, "unrelated");
    const status = command.type === "FailTurn" ? "failed" : "cancelled";
    const result = commit(command);
    expect(
      result.events.filter(({ event }) => event.eventType === "ToolCallCompleted"),
    ).toHaveLength(2);
    expect(state().toolCalls["unrelated"]?.status).toBe("running");
    expect(state().toolCalls["ask_question"]?.status).toBe(status);
    for (const id of terminal) {
      expect(state().toolCalls[id]?.status).toBe(id);
    }
    verify(status);
  });

  it.each(["completed", "ask_question"])(
    "ターン終了後も %s の後着した完了通知で出力と表示情報を更新する",
    (toolCallId) => {
      const { mainDb, commit, state } = setup();
      commit({ type: "CompleteTurn", ...turn });
      const details = {
        toolName: "回答の確認",
        inputSummary: "選択肢を確認",
        outputBlobSha256: mainDb.putBlob("回答", "text/plain").sha256,
      };
      const result = commit({
        type: "RecordToolCallCompleted",
        ...turn,
        toolCallId,
        status: "completed",
        ...details,
      });
      const call = state().toolCalls[toolCallId];
      expect(call).toMatchObject({ ...details, status: "completed" });
      expect(result.ops).toEqual([{ op: "toolCall.upserted", item: call }]);
      expect(mainDb.listToolCallsForThread("coord")).toContainEqual(call);
      expect(
        mainDb.reconstructThreadHistoryUpToSeq("p", "coord", result.seq).toolCalls,
      ).toContainEqual(call);
    },
  );

  it("再起動時の InterruptTurn でも実行中ツールを閉じる", async () => {
    const { recover, verify } = setup();
    expect((await recover()).interruptedTurnIds).toEqual(["turn"]);
    verify("cancelled");
  });

  it.each(endings)("旧版の $type で残ったツールを起動時に一度だけ修復する", async (command) => {
    const { mainDb, commit, recover, verify } = setup();
    commit(command, true);
    expect(mainDb.listRunningToolCallsOnClosedTurns()).toHaveLength(2);
    expect((await recover()).interruptedTurnIds).toEqual([]);
    const seq = mainDb.readLatestSeq("p");
    await recover();
    expect(mainDb.readLatestSeq("p")).toBe(seq);
    verify(command.type === "FailTurn" ? "failed" : "cancelled");
  });
});
