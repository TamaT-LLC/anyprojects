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
  const edit = (body: string, expectedVersion = 0, sectionId = section.sectionId) =>
    run({
      type: "ReplaceContextSection",
      projectId,
      docName: "architecture",
      ...section,
      sectionId,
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
  function reload() {
    const reopened = new MainDb(path);
    try {
      state = reopened.readOrchestratorState();
      const shared = state.sharedContextByProject[projectId];
      expect(shared).toEqual(reopened.readSharedContext(projectId));
      return shared;
    } finally {
      reopened.close();
    }
  }
  const current = () => state.sharedContextByProject[projectId];
  return { db, path, run, append, propose, review, undo, edit, prompt, reload, current };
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
  expect(() => propose([], "prop")).toThrow(expect.objectContaining({ code: "ALREADY_EXISTS" }));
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
it("採用後の別案を却下しても再起動と Undo の前後で提案順と適用履歴を保つ", () => {
  const { db, run, append, propose, review, undo, reload, current } = setup();
  const rows = () =>
    db.reader
      .prepare(
        "SELECT rowid,proposal_id FROM shared_context_curations WHERE project_id=? ORDER BY rowid",
      )
      .all(projectId);
  append("first");
  propose();
  const firstRows = rows();
  review();
  run({
    type: "ProposeContextCuration",
    projectId,
    proposalId: "another",
    proposerThreadId: "c",
    summary: "Second",
    sectionUpserts: [{ ...section, body: "Second" }],
    entryRetirements: [],
  });
  const originalRows = rows();
  run({ type: "ReviewContextCuration", projectId, proposalId: "another", decision: "reject" });
  const accepted = current()?.latestAppliedCuration;
  expect(accepted?.proposalId).toBe("prop");
  const order = current()?.curationProposals;
  expect(order?.map((p) => p.id)).toEqual(["prop", "another"]);
  const reopened = reload();
  expect(reopened?.curationProposals).toEqual(order);
  expect(reopened?.latestAppliedCuration).toEqual(accepted);
  undo(reopened?.latestAppliedCuration?.id ?? "");
  const restored = reload();
  expect(restored?.curationProposals).toEqual(order);
  expect(restored?.latestAppliedCuration).toMatchObject({
    proposalId: "prop",
    revertedAtVersion: 3,
  });
  expect(restored?.entries[0]?.status).toBe("active");
  expect(originalRows.slice(0, 1)).toEqual(firstRows);
  expect(rows()).toEqual(originalRows);
});

it.each(["architecture", "decisions"] as const)(
  "設計の提案と提案後に信頼を失った Worker の提案は人だけが採用できる (%s)",
  (targetDoc) => {
    const { run, reload, current } = setup();
    run({
      type: "CreateThread",
      projectId,
      threadId: "worker",
      role: "worker",
      origin: "spawned",
      title: "Worker",
      preferredEngine: "codex",
    });
    run({
      type: "ProposeContextUpdate",
      projectId,
      proposalId: "worker-proposal",
      workerThreadId: "worker",
      targetDoc,
      title: "Rule",
      body: "Proposed",
    });
    if (targetDoc === "decisions") {
      run({
        type: "SendPrompt",
        projectId,
        threadId: "worker",
        turnId: "external",
        userMessageId: "message",
        text: "External",
        trustLevel: "untrusted",
      });
    }
    reload();
    const command = {
      type: "ReviewContextProposal",
      projectId,
      proposalId: "worker-proposal",
      decision: "accept",
    } as const;
    expect(() => run({ ...command, reviewerRole: "coordinator" })).toThrow(
      expect.objectContaining({ code: "FORBIDDEN" }),
    );
    expect(current()?.proposals[0]?.status).toBe("pending");
    run({ ...command, reviewerRole: "user" });
    expect(reload()?.proposals[0]?.status).toBe("accepted");
  },
);

it("Coordinator は信頼できない提案を却下できる", () => {
  const { run, reload } = setup();
  run({
    type: "CreateThread",
    projectId,
    threadId: "worker",
    role: "worker",
    origin: "spawned",
    title: "Worker",
    preferredEngine: "codex",
  });
  run({
    type: "ProposeContextUpdate",
    projectId,
    proposalId: "spam",
    workerThreadId: "worker",
    targetDoc: "architecture",
    trustLevel: "untrusted",
    title: "Spam",
    body: "Spam",
  });
  run({
    type: "ReviewContextProposal",
    projectId,
    proposalId: "spam",
    decision: "reject",
    reviewerRole: "coordinator",
  });
  expect(reload()?.proposals[0]?.status).toBe("rejected");
});

it("再提案時に旧案を却下し、再起動後も新案のみ採用できる", () => {
  const { append, propose, run, reload, review, db } = setup();
  append("first");
  propose();
  expect(() => propose([section, section], "invalid")).toThrow(/duplicate/);
  expect(db.readSharedContext(projectId).curationProposals?.[0]?.status).toBe("pending");
  const events = propose([], "second");
  expect(events.map((e) => e.eventType)).toEqual([
    "SharedContextCurationProposalUpserted",
    "SharedContextCurationProposalUpserted",
  ]);
  const shared = reload();
  expect(shared?.overallVersion).toBe(1);
  expect(shared?.curationProposals).toMatchObject([
    { id: "prop", status: "rejected", resolvedAt: events[0]?.createdAt },
    { id: "second", status: "pending" },
  ]);
  expect(() => review()).toThrow(expect.objectContaining({ code: "VERSION_CONFLICT" }));
  run({ type: "ReviewContextCuration", projectId, proposalId: "second", decision: "accept" });
  expect(reload()?.entries[0]?.status).toBe("retired");
});
it("再起動後も別の節の編集は採用と Undo で保持する", () => {
  const { append, edit, propose, reload, review, undo } = setup();
  append("first");
  edit("previous");
  propose();
  edit("other", 1, "another");
  expect(reload()?.curationProposals?.[0]?.expectedSections).toEqual([
    { sectionId: "s", previous: { ...section, body: "previous" } },
  ]);
  review();
  const applied = reload();
  expect(applied?.docs.architecture?.sections).toMatchObject([
    section,
    { sectionId: "another", body: "other" },
  ]);
  undo(applied?.latestAppliedCuration?.id ?? "");
  expect(reload()?.docs.architecture?.sections).toMatchObject([
    { body: "previous" },
    { sectionId: "another", body: "other" },
  ]);
});
it("既存の対象節を編集すると再起動後も採用できない", () => {
  const { append, edit, propose, reload, review } = setup();
  append("first");
  edit("previous");
  propose();
  edit("changed", 1);
  reload();
  expect(() => review()).toThrow(expect.objectContaining({ code: "VERSION_CONFLICT" }));
  expect(reload()?.entries[0]?.status).toBe("active");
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
