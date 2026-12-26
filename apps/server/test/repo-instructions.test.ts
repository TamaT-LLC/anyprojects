import { EventEmitter } from "node:events";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CHAT_SCOPE, LOCAL_AUTH_CONTEXT, type ServerFrame } from "@anyprojects/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { AttachmentStore } from "../src/attachments.js";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { HtmlArtifactStore } from "../src/html-artifacts.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import {
  instructionRepositories,
  scanRepositoryInstructions,
} from "../src/verification/repo-instructions.js";
import { WsGateway } from "../src/ws/gateway.js";

let base: string;
let root: string;
beforeEach(async () => {
  base = await mkdtemp(join(await realpath(tmpdir()), "repo-instructions-"));
  root = join(base, "repo");
  await mkdir(root);
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function put(path: string, text = "") {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, text);
}
const scan = (dataDir?: string) => scanRepositoryInstructions({ id: "r", rootPath: root }, dataDir);

describe("ルールファイルと Skills の走査", () => {
  it("存在、サイズ、Skill のフォルダ名だけを返す", async () => {
    await put("AGENTS.md", "本文は返さない");
    await put(".claude/CLAUDE.md");
    await put(".gemini/GEMINI.md", "abc");
    await put(".agents/skills/release-check/SKILL.md", "name: 秘密の説明");
    await put(".agents/skills/日本語の手順/SKILL.md");
    await put(".agents/skills/no-file/README.md");
    await put(".agents/skills/group/nested/SKILL.md");
    await put(".claude/skills/review/SKILL.md");
    const result = await scan();
    expect(result).toEqual({
      repoId: "r",
      available: true,
      files: [
        { path: "AGENTS.md", byteSize: Buffer.byteLength("本文は返さない") },
        { path: ".claude/CLAUDE.md", byteSize: 0 },
        { path: ".gemini/GEMINI.md", byteSize: 3 },
      ],
      skills: [
        { root: ".agents/skills", names: ["release-check", "日本語の手順"] },
        { root: ".claude/skills", names: ["review"] },
      ],
      skillsTruncated: false,
    });
    expect(JSON.stringify(result)).not.toMatch(/本文は返さない|秘密の説明/);
    expect(JSON.stringify(result)).not.toContain(base);
  });

  it("リンクを辿らず、リポジトリ外と機密名を返さない", async () => {
    const outside = join(base, "outside");
    await mkdir(join(outside, "leak"), { recursive: true });
    await writeFile(join(outside, "leak", "SKILL.md"), "外部");
    await writeFile(join(outside, "CLAUDE.md"), "外部");
    await symlink(join(outside, "CLAUDE.md"), join(root, "CLAUDE.md"));
    await writeFile(join(outside, "GEMINI.md"), "外部");
    await link(join(outside, "GEMINI.md"), join(root, "GEMINI.md"));
    await mkdir(join(root, ".claude"));
    await symlink(outside, join(root, ".claude", "skills"));
    await put(".agents/skills/ok/SKILL.md");
    await symlink(join(outside, "leak"), join(root, ".agents", "skills", "linked"));
    for (const name of ["control.key", ".env", ".git", "id_rsa", "a..b", "x".repeat(65)])
      await put(`.agents/skills/${name}/SKILL.md`);
    expect(await scan()).toMatchObject({
      files: [
        { path: "CLAUDE.md", byteSize: null },
        { path: "GEMINI.md", byteSize: null },
      ],
      skills: [{ root: ".agents/skills", names: ["ok"] }],
    });
  });

  it("Skill は全ディレクトリの合計で50件までとし、省略を伝える", async () => {
    const names = Array.from({ length: 30 }, (_, i) => `skill-${String(i).padStart(2, "0")}`);
    await Promise.all(
      names.flatMap((name) => [
        put(`.agents/skills/${name}/SKILL.md`),
        put(`.claude/skills/${name}/SKILL.md`),
      ]),
    );
    const { skills, skillsTruncated } = await scan();
    expect(skills.map((group) => group.names.length)).toEqual([30, 20]);
    expect(skillsTruncated).toBe(true);
  });

  it("ない場所とデーモンの secrets は走査しない", async () => {
    const missing = { id: "r", rootPath: join(base, "missing") };
    expect(await scanRepositoryInstructions(missing)).toMatchObject({ available: false });
    await put("secrets/token", "x");
    await put("AGENTS.md");
    expect(await scan(root)).toMatchObject({ available: false, files: [] });
    expect(await scan(base)).toMatchObject({ available: true });
  });

  it("公開中の Project だけを対象にする", () => {
    const repo = (id: string, projectId: string) => ({
      id,
      projectId,
      rootPath: root,
      isPrimary: true,
      defaultBaseBranch: "main",
    });
    const state = {
      projects: {
        p: { id: "p" },
        old: { id: "old", library: { status: "archived", changedAt: 1 } },
        trash: { id: "trash", library: { status: "trashed", changedAt: 1 } },
      },
      repositories: { a: repo("a", "p"), f: repo("f", "p"), b: repo("b", "old") },
    } as unknown as Parameters<typeof instructionRepositories>[0];
    expect(instructionRepositories(state, "p")?.map((item) => item.id)).toEqual(["a", "f"]);
    for (const id of ["old", "trash", "none", CHAT_SCOPE, "@global", "__proto__"])
      expect(instructionRepositories(state, id)).toBeNull();
  });
});

it.each([
  ["local", "local"],
  ["direct_remote", "full"],
  ["e2ee", "full"],
  ["direct_remote", "supervisor"],
  ["e2ee", "supervisor"],
] as const)("WS %s/%s は購読とスコープを照合する", async (deliveryTransport, scope) => {
  await put("AGENTS.md", "rule");
  const dataDir = join(base, "data");
  await mkdir(dataDir);
  const db = new MainDb(join(dataDir, "main.db"));
  const queue = new CommandQueue({ mainDb: db, eventSink: new EventSink(db) });
  const collectors = [
    vi.spyOn(HtmlArtifactStore.prototype, "collect"),
    vi.spyOn(AttachmentStore.prototype, "collect"),
  ];
  const gateway = new WsGateway({
    epoch: "instructions",
    mainDb: db,
    commandQueue: queue,
    port: 0,
    dataDir,
    remoteAuthenticator: { authenticate: () => null, isDeviceActive: () => true },
  });
  const frames: ServerFrame[] = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    send: (text: string) => frames.push(JSON.parse(text)),
    close: vi.fn(),
  });
  const detach = gateway.attachExternalAuthenticatedClient(
    socket as unknown as WebSocket,
    scope === "local"
      ? LOCAL_AUTH_CONTEXT
      : { mode: "remote", scope, deviceId: "d", deviceName: "d" },
    { deliveryTransport },
  );
  const send = (frame: object) => socket.emit("message", Buffer.from(JSON.stringify(frame)));
  const ask = async (requestId: string, projectId: string) => {
    send({ t: "requestProjectInstructions", requestId, projectId });
    return vi.waitFor(() => {
      const reply = frames.find((f) => f.t === "projectInstructions" && f.requestId === requestId);
      if (!reply) throw new Error("応答なし");
      return reply;
    });
  };
  try {
    await queue.enqueueClientCommand("create", {
      type: "CreateProject",
      name: "Rules",
      rootPath: root,
    });
    const projectId = Object.keys(queue.getState().projects)[0];
    if (!projectId) throw new Error("Project がありません");
    if (scope === "supervisor") {
      send({ t: "subscribe", projectId, liveThreads: [] });
      const reply = await ask("denied", projectId);
      expect(reply).toEqual({
        t: "projectInstructions",
        requestId: "denied",
        ok: false,
        code: "REMOTE_SCOPE_FORBIDDEN",
      });
      return;
    }
    expect(await ask("before", projectId)).toMatchObject({ ok: false, code: "NOT_FOUND" });
    send({ t: "subscribe", projectId, liveThreads: [] });
    expect(await ask("ok", projectId)).toMatchObject({
      ok: true,
      projectId,
      repositories: [{ available: true, files: [{ path: "AGENTS.md", byteSize: 4 }] }],
    });
    send({ t: "requestProjectInstructions", requestId: "first", projectId });
    expect(await ask("second", projectId)).toMatchObject({ ok: false, code: "BUSY" });
    expect(await ask("other", "another")).toMatchObject({ ok: false, code: "NOT_FOUND" });
    send({ t: "subscribe", projectId: CHAT_SCOPE, liveThreads: [] });
    for (const id of [CHAT_SCOPE, "@global", projectId])
      expect(await ask(`scope-${id}`, id)).toMatchObject({ ok: false, code: "NOT_FOUND" });
    const count = frames.length;
    send({ t: "requestProjectInstructions", requestId: "", projectId });
    send({ t: "requestProjectInstructions", requestId: "x" });
    expect(frames.length).toBe(count);
  } finally {
    detach();
    await gateway.close();
    // 起動時の回収は data 配下にフォルダを作るため、完了してから片付ける。
    await Promise.allSettled(
      collectors.flatMap((spy) => spy.mock.results.map((result) => result.value)),
    );
    for (const spy of collectors) spy.mockRestore();
    db.close();
  }
});
