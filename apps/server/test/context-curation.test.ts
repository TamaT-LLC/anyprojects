import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveEngineCaps } from "@anyprojects/acp-adapters";
import type { Command, SharedContextSection } from "@anyprojects/contracts";
import { afterEach, expect, it } from "vitest";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { createEmptyOrchestratorState, decide } from "../src/orchestrator/state-machine.js";
import { composeTurnPrompt } from "../src/prompt/composer.js";
import { buildContextHygieneHint } from "../src/runtime/session-manager.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});
const projectId = "p";
const section = { sectionId: "s", heading: "Arch", body: "Rule" };
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "curation-"));
  const path = join(dir, "main.db");
  const db = new MainDb(path);
  cleanup.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const sink = new EventSink(db);
  let state = createEmptyOrchestratorState();
  let n = 0;
  function run(cmd: Command) {
    const commandId = String(++n);
    let index = 0;
    const result = decide(state, cmd, {
      commandId,
      now: n,
      nextId: () => `${commandId}-${++index}`,
    });
    sink.commit({
      commandId,
      commandType: cmd.type,
      projectId,
      events: result.events,
      outboxEffects: result.outboxEffects,
      now: n,
    });
    state = result.nextState;
    return result.events;
  }
  run({
    type: "CreateProject",
    projectId,
    repoId: "r",
    primaryThreadId: "c",
    name: "Project",
    rootPath: "/repo",
    defaultBaseBranch: "main",
    defaultCoordinatorEngine: "claude",
    defaultWorkerEngine: "codex",
  });
  function append(id: string, body = id, docName: "decisions" | "discoveries" = "decisions") {
    run({
      type: "AppendContextEntry",
      projectId,
      entryId: id,
      docName,
      authorRole: "user",
      title: id,
      body,
    });
  }
  function propose(sectionUpserts: SharedContextSection[] = [section], proposalId = "prop") {
    return run({
      type: "ProposeContextCuration",
      projectId,
      proposalId,
      proposerThreadId: "c",
      summary: "Ship",
      sectionUpserts,
      entryRetirements: [{ entryId: "first", reason: "implemented" }],
    });
  }
  const review = (decision: "accept" | "reject" = "accept") =>
    run({ type: "ReviewContextCuration", projectId, proposalId: "prop", decision });
  const undo = (curationId: string) =>
    run({ type: "RevertContextCuration", projectId, curationId });
  const edit = (body: string, expectedVersion = 0) =>
    run({
      type: "ReplaceContextSection",
      projectId,
      docName: "architecture",
      ...section,
      body,
      expectedVersion,
      actorRole: "user",
    });
  const prompt = (since: number) => {
    const ctx = db.readSharedContextState(projectId);
    return composeTurnPrompt({
      role: "worker",
      caps: deriveEngineCaps("claude", { protocolVersion: 1 }),
      contractVersion: 1,
      contextVersion: ctx.version,
      lastRewriteVersion: ctx.lastRewriteVersion,
      injected: { contract: 1, context: since },
      contextSnapshotText: ctx.snapshotText,
      contextDeltaText: db.readSharedContextDelta(projectId, since),
      inboxSummaryLines: [],
      userText: "Go",
    });
  };
  return { db, path, run, append, propose, review, undo, edit, prompt };
}

it("文書更新と追記が混在したら置換し、発見のみならカーソルを進める", () => {
  const { append, edit, prompt, run } = setup();
  append("first");
  edit("changed");
  run({ type: "UpdateGoalDocument", projectId, sections: [{ ...section, body: "goal changed" }] });
  append("last");
  const replacement = prompt(1);
  expect(replacement.preamble).toContain(
    "[Shared Context Snapshot v4 — replaces prior Shared Context]",
  );
  for (const text of ["changed", "goal changed", "last"])
    expect(replacement.preamble).toContain(text);
  expect(prompt(3).contextInjectedMode).toBe("delta");
  append("private", "not injected", "discoveries");
  expect(prompt(4)).toMatchObject({ contextInjectedMode: "none", injectedContextVersion: 5 });
  expect(prompt(4).preamble).toBeNull();
});
it("退役のみの一括採用でも空の置換を通知し Undo で復元する", () => {
  const { db, append, propose, review, undo, prompt } = setup();
  append("first");
  propose([]);
  expect(db.readSharedContextState(projectId).version).toBe(1);
  expect(review()).toHaveLength(1);
  expect(prompt(1).preamble).toContain("(No active goal, architecture, or decision entries.)");
  expect(prompt(1).injectedContextVersion).toBe(2);
  expect(db.readSharedContextDelta(projectId, 0)).toBeNull();
  expect(() => propose([], "again")).toThrow(/already retired/);
  const id = db.readSharedContext(projectId).latestAppliedCuration?.id ?? "";
  undo(id);
  expect(prompt(2).preamble).toContain("first");
  expect(() => undo(id)).toThrow(/reversible/);
});
it("無関係な追記後も採用し、再起動後に版と逆操作を復元する", () => {
  const { db, path, append, edit, propose, review, undo } = setup();
  append("first");
  edit("previous");
  propose([section, { ...section, sectionId: "new" }]);
  expect(() => propose([], "second")).toThrow(/pending/);
  append("unrelated");
  expect(review()).toHaveLength(1);
  const read = (v: number) => {
    const reopened = new MainDb(path);
    try {
      const ctx = reopened.readSharedContext(projectId);
      expect(ctx).toMatchObject({ overallVersion: v, lastRewriteVersion: v });
      expect(reopened.readOrchestratorState().sharedContextByProject[projectId]).toEqual(ctx);
      expect(reopened.readSharedContextState(projectId)).toMatchObject({
        version: v,
        lastRewriteVersion: v,
      });
      return ctx;
    } finally {
      reopened.close();
    }
  };
  const after = read(4);
  expect(after.entries[0]?.status).toBe("retired");
  expect(after.docs.architecture?.sections).toHaveLength(2);
  append("even later");
  undo(after.latestAppliedCuration?.id ?? "");
  const before = read(6);
  expect(before.docs.architecture?.sections).toEqual([{ ...section, body: "previous" }]);
  expect(before.entries[0]?.status).toBe("active");
  expect(db.readSharedContextDelta(projectId, 0)).toContain("even later");
});
it("提案後の編集に競合し、却下は文書の版を変えない", () => {
  const { db, append, edit, propose, review } = setup();
  append("first");
  propose();
  edit("changed");
  expect(() => review()).toThrow(/Architecture changed/);
  review("reject");
  expect(db.readSharedContext(projectId).curationProposals?.[0]?.status).toBe("rejected");
  expect(db.readSharedContextState(projectId).version).toBe(2);
});
it("採用後の上書きを Undo で消さない", () => {
  const { db, append, edit, propose, review, undo } = setup();
  append("first");
  propose();
  review();
  edit("edited", 1);
  edit(section.body, 2);
  expect(() => undo(db.readSharedContext(projectId).latestAppliedCuration?.id ?? "")).toThrow(
    /section changed/,
  );
});
it("UTF-16 予算を守り、過去の決定と設計への参照を付ける", () => {
  const { db, append, edit } = setup();
  edit("🪴".repeat(4000));
  append("old");
  append("new", "a".repeat(5000));
  append("secret", "secret", "discoveries");
  const text = db.readSharedContextState(projectId).snapshotText ?? "";
  expect(text).toContain("+1 architecture sections omitted");
  expect(text).toContain("+1 decisions omitted: old [old]");
  expect(text).toContain("truncated; read_shared_context");
  expect(text).not.toContain("secret");
  expect(text.length).toBeLessThan(10400);
  expect(Buffer.from(text).toString()).toEqual(text);
});
it("整理ヒントは信頼済みのユーザー起点かつ待機中の Coordinator の各版で一度だけ", () => {
  const { append, db } = setup();
  for (let i = 0; i < 8; i++) append(String(i));
  const ctx = db.readSharedContextState(projectId);
  const coord = { role: "coordinator", projectId } as const;
  const turn = { triggerKind: "user", trustLevel: "trusted" } as const;
  const args = [coord, turn, ctx, null, [], "trusted", []] as const;
  expect(buildContextHygieneHint(...args)).toContain("[Context Hygiene Hint]");
  const blocked: Parameters<typeof buildContextHygieneHint>[] = [
    [{ ...coord, readOnly: true }, turn, ctx, null, [], "trusted", []],
    [coord, { ...turn, triggerKind: "subscription" }, ctx, null, [], "trusted", []],
    [coord, { ...turn, trustLevel: "untrusted" }, ctx, null, [], "trusted", []],
    [coord, turn, ctx, null, [], "untrusted", []],
    [coord, turn, ctx, ctx.version, [], "trusted", []],
    [coord, turn, ctx, null, ["pending"], "trusted", []],
    [coord, turn, { ...ctx, hasPendingCuration: true }, null, [], "trusted", []],
    [coord, turn, { ...ctx, entries: ctx.entries.slice(1) }, null, [], "trusted", []],
    [coord, turn, ctx, null, [], "trusted", [{ projectId, role: "worker", status: "blocked" }]],
  ];
  for (const params of blocked) expect(buildContextHygieneHint(...params)).toBeNull();
});

it("既存 DB のエントリと行 ID を維持したまま退役列を追加する", () => {
  const { db, path, append } = setup();
  append("first");
  const row = () => db.writer.prepare("SELECT rowid,id FROM shared_context_entries").get();
  const original = row();
  for (const name of ["status", "retired_reason", "absorbed_into", "retired_at_version"]) {
    db.writer.exec(`ALTER TABLE shared_context_entries DROP COLUMN ${name}`);
  }
  const reopened = new MainDb(path);
  try {
    expect(row()).toEqual(original);
    expect(reopened.readSharedContext(projectId).entries[0]).toMatchObject({
      status: "active",
      retiredReason: null,
    });
  } finally {
    reopened.close();
  }
});
