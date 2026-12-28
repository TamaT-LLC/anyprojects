import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Command, DomainEvent } from "@anyprojects/contracts";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { EventSink, JournalDb, MainDb } from "../src/db/index.js";
import { EXPIRE_TOOL_OUTPUTS_SQL, PRUNE_ORPHANED_BLOBS_SQL } from "../src/db/main-db.js";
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

it("同一内容の再登録は猶予を延長し、検証ログや preamble の保存サイズは制限しない", () => {
  const { mainDb: db } = setup();
  const text = "a".repeat(300000);
  const { sha256 } = db.putBlob(text, "text/plain", 1);
  db.putBlob(text, "text/plain", 1000);
  db.putBlob(text, "text/plain", 10);
  expect(db.pruneOrphanedBlobs({ now: 1010, olderThanMs: 20 })).toBe(0);
  const preamble = db.putBlob(`p${text}`, "text/markdown", 1);
  db.writer.prepare("UPDATE turns SET preamble_blob_sha256=? WHERE id='turn'").run(preamble.sha256);
  db.writer
    .prepare(`INSERT INTO workspace_verification_runs
    (id,project_id,thread_id,turn_id,manifest_sha256,file_count,total_bytes,status,log_blob_sha256,started_at)
    VALUES ('run','p','coord','turn','manifest',1,1,'queued',?,1)`)
    .run(sha256);
  db.runPeriodicMaintenance({ now: 2000, blobMaxAgeMs: 0 });
  expect(db.getBlob(sha256)?.content.toString() === text).toBe(true);
  expect(db.getBlob(preamble.sha256)?.content.toString() === `p${text}`).toBe(true);
  expect(db.writer.pragma("auto_vacuum", { simple: true })).toBe(2);
});

it("出力の保持期限とセッション寿命を分離し、履歴の欠損参照を除く", () => {
  const { mainDb: db, commit, start, dispatch } = setup();
  const day = 86400000;
  const now = 10 * day;
  const sha = db.putBlob("old", "text/plain", 1).sha256;
  const shared = db.putBlob("shared", "text/plain", 1).sha256;
  for (const [toolCallId, outputBlobSha256] of [
    ["ask_question", sha],
    ["Agent Task", shared],
  ] as const) {
    commit({
      type: "RecordToolCallCompleted",
      ...turn,
      toolCallId,
      outputBlobSha256,
      outputSummary: "summary",
      status: "completed",
    });
  }
  commit({ type: "CompleteTurn", ...turn });
  commit({
    type: "CreateThread",
    projectId: "p",
    threadId: "worker",
    role: "worker",
    origin: "spawned",
    title: "Worker",
    preferredEngine: "codex",
    createWorktree: false,
  });
  const worker = { ...turn, threadId: "worker", turnId: "worker-turn" };
  dispatch(worker);
  start(worker, "live");
  commit({
    type: "RecordToolCallCompleted",
    ...worker,
    toolCallId: "live",
    outputBlobSha256: shared,
    status: "completed",
  });
  commit({ type: "CompleteTurn", ...worker });
  const sql = db.writer;
  sql.exec(
    "INSERT INTO engine_sessions(id,thread_id,engine,generation,cli_version,status,created_at) SELECT id,id,'codex',1,'1','active',1 FROM threads",
  );
  const status = (id: string) =>
    sql.prepare("SELECT status FROM engine_sessions WHERE id=?").pluck().get(id);
  for (const state of ["idle", "completed"]) {
    sql.prepare("UPDATE threads SET status=? WHERE id='worker'").run(state);
    db.runPeriodicMaintenance({ now });
    expect(status("worker")).toBe("active");
  }
  sql
    .prepare("UPDATE threads SET status='archived',updated_at=? WHERE id='coord'")
    .run(now - 7 * day);
  db.runPeriodicMaintenance({ now });
  expect(status("coord")).toBe("closed");
  expect(db.getBlob(sha)).not.toBeNull();
  db.runPeriodicMaintenance({ now: now + 1 });
  expect(db.getBlob(sha)).toBeNull();
  expect(db.getBlob(shared)).not.toBeNull();
  expect(db.listToolCallsForThread("worker")[0]?.outputBlobSha256).toBe(shared);
  for (const calls of [
    db.listToolCallsForThread("coord"),
    db.reconstructThreadHistoryUpToSeq("p", "coord", db.readLatestSeq("p")).toolCalls,
  ]) {
    expect(calls[0]).toMatchObject({ outputSummary: "summary", outputBlobSha256: null });
  }
  commit({
    type: "ForkThread",
    projectId: "p",
    sourceThreadId: "coord",
    newThreadId: "fork",
    fromSeq: db.readLatestSeq("p"),
    engine: "codex",
    title: "Fork",
  });
  expect(db.writer.pragma("foreign_key_check")).toEqual([]);
  commit({ type: "ArchiveWorkers", projectId: "p", threadIds: ["worker"] });
  expect(status("worker")).toBe("closed");
});

it("旧 DB のセッション制約を移行してもターンの参照とモデルを保持する", () => {
  const { mainDb: db } = setup();
  const sql = db.writer;
  const schema = String(
    sql.prepare("SELECT sql FROM sqlite_schema WHERE name='engine_sessions'").pluck().get(),
  );
  sql.pragma("foreign_keys = OFF");
  sql.exec(`DROP TABLE engine_sessions;
 ${schema.replace(", 'closed'", "")};
 INSERT INTO engine_sessions(id,thread_id,engine,model,generation,cli_version,status,created_at) VALUES('es','coord','codex','model',1,'1','active',1);
 UPDATE turns SET engine_session_id='es';`);
  db.close();
  const migrated = new MainDb(db.dbPath);
  try {
    expect(
      migrated.writer.prepare("SELECT engine_session_id FROM turns WHERE id='turn'").pluck().get(),
    ).toBe("es");
    migrated.updateEngineSessionStatus("es", "closed");
    expect(
      migrated.writer.prepare("SELECT model,status FROM engine_sessions WHERE id='es'").get(),
    ).toEqual({ model: "model", status: "closed" });
    expect(migrated.writer.pragma("foreign_key_check")).toEqual([]);
    expect(migrated.writer.pragma("foreign_keys", { simple: true })).toBe(1);
  } finally {
    migrated.close();
  }
});

it("ゴミ箱の期限を過ぎても進行中のターンを保護し、終了後は指定件数ずつ回収する", () => {
  const { mainDb: db, commit } = setup();
  const sha = db.putBlob("log", "text/plain", 1).sha256;
  db.writer.prepare("UPDATE tool_calls SET output_blob_sha256=?").run(sha);
  db.writer.exec("UPDATE threads SET library_status='trashed', library_changed_at=1");
  const expiry = 1 + 30 * 86400000;
  expect(db.expireAgedToolOutputBlobs(expiry)).toBe(0);
  commit({ type: "CompleteTurn", ...turn });
  expect(db.expireAgedToolOutputBlobs(expiry - 1)).toBe(0);
  expect(db.expireAgedToolOutputBlobs(expiry, 1)).toBe(1);
  expect(db.pruneOrphanedBlobs({ now: expiry })).toBe(0);
});

it("既存 DB でも Blob の外部キー検査と期限切れ回収に索引を使う", () => {
  const { mainDb: db } = setup();
  const references = [
    ["turns", "idx_turns_preamble_blob"],
    ["tool_calls", "idx_tool_calls_output_blob"],
    ["verification_runs", "idx_verification_runs_log_blob"],
    ["workspace_verification_runs", "idx_workspace_verification_runs_log_blob"],
    ["arenas", "idx_arenas_context_blob"],
  ] as const;
  for (const [, name] of references) db.writer.exec(`DROP INDEX ${name}`);
  db.close();
  const reopened = new MainDb(db.dbPath);
  try {
    const sql = reopened.writer;
    const plan = (query: string, ...params: (string | number)[]) =>
      sql
        .prepare(`EXPLAIN QUERY PLAN ${query}`)
        .all(...params)
        .map((row) => (row as { detail: string }).detail)
        .join("\n");
    const deletion = plan("DELETE FROM blobs WHERE sha256=?", "sha");
    const prune = plan(PRUNE_ORPHANED_BLOBS_SQL, 1, 128);
    for (const [table, name] of references) {
      expect(
        sql
          .prepare("SELECT partial FROM pragma_index_list(?) WHERE name=?")
          .pluck()
          .get(table, name),
      ).toBe(0);
      expect(prune).toContain(`USING COVERING INDEX ${name}`);
      // arenas は論理参照のみで、親行削除時の FK 検査はない。
      if (table !== "arenas")
        expect(deletion).toContain(`SEARCH ${table} USING COVERING INDEX ${name}`);
      expect(deletion).not.toContain(`SCAN ${table}`);
    }
    const expiry = plan(EXPIRE_TOOL_OUTPUTS_SQL, 1, 1, 1, 1, 500);
    expect(expiry).toMatch(/SEARCH c USING (COVERING )?INDEX idx_tool_calls_retention/);
    expect(expiry).toContain("idx_threads_retention_project");
    expect(expiry).toContain("idx_threads_retention_arena");
    expect(expiry).not.toMatch(/SCAN (c|t|turns|tool_calls)\b/);
  } finally {
    reopened.close();
  }
});

it("旧セッション移行で参照違反を検出したら旧制約ごとロールバックする", () => {
  const { mainDb: db } = setup();
  const sql = db.writer;
  const schema = () =>
    String(sql.prepare("SELECT sql FROM sqlite_schema WHERE name='engine_sessions'").pluck().get());
  sql.pragma("foreign_keys=OFF");
  sql.exec(
    `DROP TABLE engine_sessions; ${schema().replace(", 'closed'", "")}; UPDATE turns SET engine_session_id='missing'`,
  );
  expect(() => new MainDb(db.dbPath)).toThrow(/foreign_key_check/);
  expect(schema()).not.toContain("'closed'");
});

it.each(["projects", "arenas"])("親 %s のゴミ箱期限と現在の所属を参照する", (parent) => {
  const { mainDb: db, commit } = setup();
  const sql = db.writer;
  const sha = db.putBlob("parent", "text/plain", 1).sha256;
  sql
    .prepare(
      "UPDATE tool_calls SET output_blob_sha256=?, output_summary='summary' WHERE id='completed'",
    )
    .run(sha);
  if (parent === "arenas") {
    sql.exec(`INSERT INTO arenas(id,project_id,title,prompt,base_commit,context_version,source_thread_id,source_seq,engines_json,worker_thread_ids_json,status,created_at,updated_at)
 VALUES('a','p','arena','task','base',1,'coord',1,'[]','[]','ready',1,1);
 UPDATE threads SET arena_group_id='a',role='worker',origin='arena'`);
  } else sql.exec("UPDATE threads SET role='chat'");
  const expires = 30 * 86400000 + 1;
  const trash = () =>
    sql.exec(`UPDATE ${parent} SET library_status='trashed',library_changed_at=1`);
  trash();
  expect(db.expireAgedToolOutputBlobs(expires)).toBe(0);
  commit({ type: "CompleteTurn", ...turn });
  expect(db.expireAgedToolOutputBlobs(expires - 1)).toBe(0);
  sql.exec(`UPDATE ${parent} SET library_status='active'`);
  expect(db.expireAgedToolOutputBlobs(expires)).toBe(0);
  trash();
  if (parent === "projects") {
    sql.exec("UPDATE threads SET project_id=NULL");
    expect(db.expireAgedToolOutputBlobs(expires)).toBe(0);
    sql.exec("UPDATE threads SET project_id='p'");
  }
  // 完全削除時は親の変更日時を保持期間分だけ遡らせる。
  sql.exec(`UPDATE ${parent} SET library_changed_at=0`);
  expect(db.expireAgedToolOutputBlobs(expires - 1)).toBe(1);
  sql.prepare("UPDATE tool_calls SET output_blob_sha256=? WHERE id='completed'").run(sha);
  trash();
  expect(db.expireAgedToolOutputBlobs(expires)).toBe(1);
  expect(db.listToolCallsForThread("coord").find((c) => c.id === "completed")).toMatchObject({
    outputSummary: "summary",
    outputBlobSha256: null,
  });
});
