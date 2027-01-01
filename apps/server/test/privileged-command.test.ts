import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import {
  type Command,
  isPrivilegedResultFrame,
  isPrivilegedSessionFrame,
  isPrivilegedSessionView,
  LOCAL_AUTH_CONTEXT,
  type PrivilegedRequestAction,
  type PrivilegedSessionView,
  resolveWorkerRoute,
  type ServerFrame,
} from "@anyprojects/contracts";
import * as bridge from "@anyprojects/mcp-bridge";
import { type ShimmedProcess, spawnWithShim } from "@anyprojects/mcp-bridge";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { EventSink, JournalDb, MainDb, REQUIRED_SCHEMA_COUNT_SQL } from "../src/db/index.js";
import { GitWorktreeService } from "../src/git/worktree.js";
import { UdsMcpServer } from "../src/mcp/uds-mcp-server.js";
import { runStartupRecovery } from "../src/orchestrator/recovery.js";
import * as stateMachine from "../src/orchestrator/state-machine.js";
import { buildRoleContract } from "../src/prompt/composer.js";
import { DevicePairingService } from "../src/remote/pairing.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { DesktopNotificationHub } from "../src/runtime/control-socket.js";
import { DaemonLifecycle } from "../src/runtime/daemon-lifecycle.js";
import { PrivilegedCommandService } from "../src/runtime/privileged-command.js";
import { readOutput } from "../src/runtime/privileged-output.js";
import { SecretInputBroker } from "../src/runtime/secret-input-broker.js";
import { WsGateway } from "../src/ws/gateway.js";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const f of cleanup.splice(0).reverse()) await f();
});
function temp() {
  const dir = mkdtempSync(join(tmpdir(), "ap-priv-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const hostId = "host";
const caller = { projectId: "p", threadId: "worker" };
const allowed = () => true;
const canary = `  試験🌱${randomUUID()}  `;
const hash = createHash("sha256").update(canary).digest("hex");
it("v19 を再構築せず v30 に上げ、再起動後も 123 要素を満たす", () => {
  const file = join(temp(), "main.db");
  const old = new MainDb(file);
  old.writer.exec(
    "ALTER TABLE threads DROP COLUMN queued_prompt_json; ALTER TABLE threads DROP COLUMN startup_json; ALTER TABLE threads DROP COLUMN scheduled_by; ALTER TABLE turns DROP COLUMN attention_json; ALTER TABLE coordinator_inbox DROP COLUMN trigger_json; ALTER TABLE project_repositories DROP COLUMN shared_write; ALTER TABLE threads DROP COLUMN additional_write_repo_ids_json; ALTER TABLE tool_calls DROP COLUMN failure_attribution_json; ALTER TABLE messages DROP COLUMN model; DROP TABLE work_requests; DROP TABLE coordinator_prompt_intakes; DROP TABLE privileged_commands; DROP TABLE avatar_slots; DROP TABLE avatar_assets; PRAGMA user_version=19; CREATE TABLE sentinel(a); INSERT INTO sentinel VALUES(1)",
  );
  for (const column of [
    "source",
    "first_pass_reviewed",
    "final_review_verdict",
    "target_tree_hash",
    "review_cycle_json",
  ])
    old.writer.exec(`ALTER TABLE routing_outcomes DROP COLUMN ${column}`);
  expect(old.writer.prepare(REQUIRED_SCHEMA_COUNT_SQL).get()).toEqual({ cnt: 104 });
  old.close();
  for (let i = 0; i < 2; i++) {
    const db = new MainDb(file);
    expect(db.writer.pragma("user_version", { simple: true })).toBe(30);
    expect(db.writer.prepare(REQUIRED_SCHEMA_COUNT_SQL).get()).toEqual({ cnt: 123 });
    expect(db.writer.prepare("SELECT * FROM sentinel").get()).toEqual({ a: 1 });
    expect(
      db.writer
        .prepare("SELECT sql FROM sqlite_master WHERE name='idx_privileged_commands_active'")
        .get(),
    ).toMatchObject({ sql: expect.stringContaining("UNIQUE INDEX") });
    db.close();
  }
});

it("broker は目的、所有者、ダイジェスト、有効期限を照合し、最初の await 前に消費する", async () => {
  const broker = new SecretInputBroker();
  const binding = {
    purpose: "privileged_command" as const,
    hostId,
    sessionId: "s",
    owner: "local",
    expiresAt: Date.now() + 10000,
    requestDigest: "a",
  };
  let saved: Buffer | undefined;
  broker.open(binding, async (bytes) => {
    saved = bytes;
    expect(bytes.toString()).toBe(canary);
  });
  for (const patch of [
    { hostId: "wrong" },
    { owner: "device" },
    { requestDigest: "wrong" },
    { expiresAt: 0 },
  ])
    expect(await broker.submit({ ...binding, ...patch }, canary)).toBe("input_unavailable");
  expect(await broker.submit({ ...binding, purpose: "engine_login", engine: "codex" }, "xyz")).toBe(
    "input_unavailable",
  );
  const first = broker.submit(binding, canary);
  expect(await broker.submit(binding, canary)).toBe("input_unavailable");
  expect(await first).toBeUndefined();
  expect(saved?.every((b) => b === 0)).toBe(true);
  const expired = { ...binding, expiresAt: Date.now() - 1 };
  broker.open(expired, async () => {
    throw new Error("unexpected");
  });
  expect(await broker.submit(expired, canary)).toBe("input_unavailable");
});

const discardedPrefix = `TOKEN="${"a ".repeat(10000)}" ${"x ".repeat(25000)}`;
const longLine = "x ".repeat(40000);

function nestedSecrets(count: number) {
  return [`TOKEN="${"x ".repeat(count)}SECRET="bar `, 'API_SECRET="CANARY1\nCANARY2"'];
}

function paddedChunks(start: string, end: string) {
  return [
    `${"x ".repeat(30000)}${"a".repeat(20000)}`,
    `${"a".repeat(40000)}${start}${"a".repeat(10000)}`,
    `${"a".repeat(60000)}${end}`,
  ];
}

const discardedSecretCases = [
  ["引用符の持ち越し", [`TOKEN="${"a ".repeat(35000)}`, '"\nAPI_SECRET="CANARY1\nCANARY2"']],
  ["入れ子の引用符", nestedSecrets(35000)],
  [
    "異種の鍵終了行",
    [
      `-----BEGIN PRIVATE KEY-----${"x ".repeat(35000)}-----END PRIVATE KEY-----\n`,
      "-----BEGIN PGP PRIVATE KEY BLOCK-----\nCANARY1\n-----END PRIVATE KEY-----\nCANARY2\n-----END PGP PRIVATE KEY BLOCK-----",
    ],
  ],
  ["秘密の途中にある破棄行", ['TOKEN="CANARY1\n', longLine, '"\nCANARY2"']],
  [
    "鍵の途中にある破棄行",
    ["-----BEGIN PRIVATE KEY-----\n", longLine, "\nCANARY2\n-----END PRIVATE KEY-----"],
  ],
  ["破棄区間で開始", ["x ".repeat(15000), "TOKEN='CANARY1", "y ".repeat(25000), "\nCANARY2'"]],
  ["破棄行の途中で閉じた引用符に続く秘密", [discardedPrefix, 'API_SECRET="CANARY1\nCANARY2"']],
  ["破棄行の先頭で開いたままの秘密", [`TOKEN="CANARY1${"x ".repeat(35000)}`, '\nCANARY2"']],
  ["秘密の後で分割した次の秘密", [`${discardedPrefix}API_SEC`, 'RET="CANARY1\nCANARY2"']],
  [
    "秘密の後で分割した PGP 見出し",
    [
      `${discardedPrefix}-----BE`,
      "GIN PGP PRIVATE KEY BLOCK-----\nCANARY2\n-----END PGP PRIVATE KEY BLOCK-----",
    ],
  ],
  ["破棄行の末尾で分割した秘密", [`${longLine}API_SEC`, 'RET="CANARY1\nCANARY2"']],
  [
    "破棄行の末尾で分割した PGP 見出し",
    [
      `${longLine}-----BE`,
      "GIN PGP PRIVATE KEY BLOCK-----\nCANARY2\n-----END PGP PRIVATE KEY BLOCK-----",
    ],
  ],
  ["3 チャンクにまたがる秘密", paddedChunks('API_SECRET="CANARY1', '\nCANARY2"')],
  [
    "3 チャンクにまたがる鍵",
    paddedChunks(
      "-----BEGIN PGP PRIVATE KEY BLOCK-----",
      "\nCANARY2\n-----END PGP PRIVATE KEY BLOCK-----\nok",
    ),
  ],
] as const;

describe("特権コマンドの複数行出力", () => {
  const read = (parts: string[]) => readOutput(Readable.from(parts), "/private/askpass");
  it.each([
    ["二重引用符", ['API_SECRET="CANARY1\nCANARY2\nCANARY3"']],
    ["単一引用符", ["TOKEN='CANARY1\nCANARY2\nCANARY3'"]],
    ["エスケープと偶数個の逆斜線", ['apiKey="CANARY1\\"\nCANARY2\\"more\nCANARY3\\\\"']],
    ["引用符とチャンク境界", ["--token 'CANARY1\nCANARY2\\", "'\nCAN", "ARY3", "'"]],
    [
      "同じ行で次の秘密が始まる",
      ["TOKEN='ok' API_SECRET=\"CANARY1\nCANARY2\" TOKEN='CANARY3\nCANARY4'"],
    ],
    ["上限未満の入れ子の引用符", nestedSecrets(30000)],
    [
      "PGP 秘密鍵",
      [
        "-----BEGIN PGP PRIVATE KEY BL",
        "OCK-----\nCANARY1\n-----END PRIVATE KEY-----\nCANARY2\n-----END PGP PRIVATE KEY BLOCK-----",
      ],
    ],
    [
      "単一行の PGP 秘密鍵",
      ["-----BEGIN PGP PRIVATE KEY BLOCK-----CANARY-----END PGP PRIVATE KEY BLOCK-----"],
    ],
  ] as const)("%s を伏せ、閉じた次の行から表示を再開する", async (_, chunks) => {
    const summary = await read(["before\n", ...chunks, "\nafter"]);
    expect(summary).not.toMatch(/CANARY|PRIVATE KEY/);
    expect(summary).toMatch(/^before\n.*\[REDACTED\].*\nafter$/s);
  });
  it("秘密を含まない破棄行の次の行は残す", async () => {
    expect(await read(["before\n", longLine, "\nafter"])).toBe("before\n[REDACTED]\nafter");
    expect(await read([longLine, 'NAME="ok" token_count="1"\nafter'])).toBe("[REDACTED]\nafter");
  });
  it("改行のない破棄行も EOF で一度だけ伏せる", async () => {
    expect(await read(["before\n", longLine, "--api-key 'CANARY'"])).toBe("before\n[REDACTED]");
  });
  it.each(discardedSecretCases)("%s は破棄後 EOF まで伏せる", async (_, chunks) => {
    const summary = await read(["before\n", ...chunks, "\nafter"]);
    expect(summary).not.toMatch(/CANARY|PRIVATE KEY/);
    expect(summary).toBe("before\n[REDACTED]");
  });
  it("先頭と末尾の省略位置をまたぐ本文も伏せ、閉じ引用符が欠けたら EOF まで伏せる", async () => {
    const summary = await read([
      "h".repeat(4020),
      '\nTOKEN="CANARY1\n',
      "CANARY2\n".repeat(4000),
      'CANARY3"\n',
      "log\n".repeat(5000),
      "TOKEN='start\n",
      "CANARYtail\n".repeat(2000),
      "end'\n",
      "API_SECRET='v\nCANARY4\nCANARY5",
    ]);
    expect(summary).toContain("\n…\n");
    expect(summary).toContain("log");
    expect(summary).not.toContain("CANARY");
  });
  it("通常フィールドや閉じた秘密フィールドの次の行は残す", async () => {
    expect(await read(['NAME="first\npublic"\nTOKEN="one"\nend'])).toBe(
      'NAME="first\npublic"\nTOKEN=[REDACTED]\nend',
    );
  });
});

function fakeSudo(dir: string) {
  const script = join(dir, "fake-sudo.cjs");
  writeFileSync(
    script,
    `#!${process.execPath}
const cp=require("node:child_process"),fs=require("node:fs"),path=require("node:path");
const helper=process.env.SUDO_ASKPASS;
const mode=process.argv[6];
if(process.argv.slice(2,6).join(" ")!=="-k -A -- /usr/bin/true"||fs.readFileSync(0).length)process.exit(88);
if(mode==="inherited"){
 const child=cp.spawn(process.execPath,["-e",\`
   const fs=require("node:fs");
   const end=Date.now()+5000;
   const poll=setInterval(()=>{
     if(fs.existsSync("release")||Date.now()>end){
       clearInterval(poll); fs.writeFileSync("done","");
     }
   },20);
 \`],{detached:true,stdio:["ignore","inherit","inherit"]});
 child.unref();
 fs.writeSync(1,"out ghp_abcdefghijklmno");
 fs.writeSync(2,"err");
 process.exit(23);
}
if(mode==="nopass")process.exit(0);
if(mode==="nopass-failed"){setTimeout(()=>process.exit(23),150);return;}
if(mode==="credentials"||mode==="oversize-credentials"){
 const count=mode==="credentials"?1000:30000;
 const log="ordinary log\\n".repeat(500);
 process.stdout.write(log+"TOKEN='first\\nquotedCANARY'\\nBear");
 process.stdout.write("er "+"opaqueCANARYvalue".repeat(count)+"\\nout-end");
 process.stderr.write(log+"-----BEGIN PGP PRIVATE KEY BLOCK-----\\npgpCANARY\\n-----END PGP PRIVATE KEY BLOCK-----\\n-----BEGIN RSA PRIV");
 process.stderr.write("ATE KEY-----\\n"+"privateCANARYbody\\n".repeat(count)+"-----END RSA PRIVATE KEY-----\\nerr-end");
 return;
}
if(mode==="large"){
 process.stdout.write("\\x1b[31mghp_abcdefghijklmno\\x1b[0m "+"x".repeat(500000)+"END");
 process.stderr.write("BEGIN"+"z".repeat(500000)+" Bearer mytoken");
 return;
}
if(mode==="bad-token"||mode==="foreign"||mode==="oversize"||mode==="spoof"){
 // 本物のトークンと生存中の子の PID を送り、親自身がソケットに接続する。
 const claimed=mode==="spoof"?cp.spawn(process.execPath,["-e","process.stdin.resume()"]):null;
 const dir=path.dirname(helper);
 const token=mode==="bad-token"?"0".repeat(64):fs.readFileSync(dir+"/t","utf8");
 const s=require("node:net").createConnection(dir+"/s");
 s.write(mode==="oversize"?"x".repeat(1025):JSON.stringify({v:1,token,pid:claimed?.pid??process.pid})+"\\n");
 s.on("data",()=>process.exit(89));
 s.on("end",()=>process.exit(1));
 return;
}
if(["hang","observe","disconnect","disconnect-extra"].includes(mode)){
 const child=cp.spawn(process.execPath,["-e",\`
 const dir=require("node:path").dirname(process.env.SUDO_ASKPASS);
 const fs=require("node:fs"), token=fs.readFileSync(dir+"/t","utf8");
 fs.unlinkSync(dir+"/t");
 const s=require("node:net").createConnection(dir+"/s");
 s.write(JSON.stringify({v:1,token,pid:process.pid})+"\\\\n");
 const mode=process.argv[1];
 s.on("data",()=>process.exit(89));
 if(mode==="hang")setInterval(()=>{},1000);
 if(mode.startsWith("disconnect")){
   const timeout=setTimeout(()=>process.exit(87),5000);
   const poll=setInterval(()=>{
     if(!fs.existsSync("disconnect"))return;
     clearInterval(poll);
     clearTimeout(timeout);
     if(mode==="disconnect-extra")s.end("extra");
     else process.exit(0);
   },10);
 }
 \`,mode]);
 child.on("exit",(code,signal)=>{
   process.stderr.write(signal||"none");
   process.exitCode=code||1;
   if(mode.startsWith("disconnect")){
     const end=Date.now()+4000;
     const poll=setInterval(()=>{
       if(fs.existsSync("release")||Date.now()>end)clearInterval(poll);
     },10);
   }
 });
 return;
}
const ask=()=>cp.spawnSync(helper,[],{stdio:["ignore","pipe","pipe"]});
if(mode==="before-read"){
 const dir=path.dirname(helper);
 const end=Date.now()+3000;
 const poll=setInterval(()=>{
   if(Date.now()>end)process.exit(87);
   if(!fs.existsSync(path.join(dir,"t"))){
     clearInterval(poll);
     const reply=ask();
     process.exit(reply.status===1&&fs.existsSync(path.join(dir,"retry"))?1:86);
   }
 },10);
 return;
}
const answer=ask();
if(answer.status!==0)process.exit(answer.stdout?.length?89:1);
if(mode==="wrong"){ask();process.exit(1);}
if(require("node:crypto").createHash("sha256").update(answer.stdout).digest("hex")!=="${hash}")process.exit(90);
answer.stdout.fill(0);
process.stdout.write("accepted");
if(mode==="slow")setTimeout(()=>{},600);
if(mode==="hold"){
 const end=Date.now()+5000;
 const poll=setInterval(()=>{
   if(fs.existsSync("release")||Date.now()>end)clearInterval(poll);
 },20);
}
`,
    { mode: 0o700 },
  );
  return script;
}
async function setup(secret = 10000, stdoutChunks?: readonly string[]) {
  const mode = { safe: false };
  const dir = temp();
  const workspace = temp();
  const db = new MainDb(join(dir, "main.db"));
  const journal = new JournalDb(join(dir, "journal.db"));
  cleanup.push(() => {
    journal.close();
    db.close();
  });
  const sink = new EventSink(db);
  const queue = new CommandQueue({ mainDb: db, eventSink: sink });
  await queue.enqueueClientCommand(randomUUID(), {
    type: "CreateProject",
    projectId: "p",
    primaryThreadId: "coord",
    name: "P",
  });
  const create = (threadId: string) =>
    queue.enqueueClientCommand(randomUUID(), {
      type: "CreateThread",
      projectId: "p",
      threadId,
      title: threadId,
    });
  await create("worker");
  const sudoPath = fakeSudo(dir);
  const views: PrivilegedSessionView[] = [];
  const procs: ShimmedProcess<null>[] = [];
  const dirs: string[] = [];
  const committed: unknown[] = [];
  queue.onCommitted((r) => committed.push([r.events, r.ops, r.outboxEffects]));
  const gateway = new WsGateway({
    epoch: "p",
    mainDb: db,
    commandQueue: queue,
    dataDir: dir,
    port: 0,
    authSweepIntervalMs: 60,
    remoteAuthenticator: { authenticate: () => null, isDeviceActive: () => true },
  });
  const service = new PrivilegedCommandService({
    db,
    queue,
    hostId,
    dataDir: dir,
    sudoPath,
    isSafeMode: () => mode.safe,
    deadlines: { secret, cancelling: 120, output: 100, shutdown: 150 },
    verifyExecutable: (file) => file === "/usr/bin/true",
    notify(owner, view) {
      views.push(view);
      gateway.notifyPrivileged(owner, view);
    },
    spawn(options) {
      expect(options.command).toBe(sudoPath);
      expect(options.stdinMode).toBe("ignore");
      const wrapper = String(options.env?.SUDO_ASKPASS);
      const root = dirname(wrapper);
      dirs.push(root);
      expect(Object.keys(options.env ?? {}).sort()).toEqual(["LANG", "PATH", "SUDO_ASKPASS"]);
      expect(statSync(root).mode & 0o777).toBe(0o700);
      for (const name of ["s", "t", "askpass"])
        expect(statSync(join(root, name)).mode & 0o777).toBe(name === "askpass" ? 0o700 : 0o600);
      expect(
        db.listActivePrivilegedCommands().find((item) => item.threadId === options.threadId)
          ?.status,
      ).toBe("started");
      const proc = spawnWithShim(options);
      // OS のパイプによる分割・結合に依存せず、指定したチャンク境界を再現する。
      if (stdoutChunks) proc.child.stdout = Readable.from(stdoutChunks);
      vi.spyOn(proc, "stop");
      vi.spyOn(proc, "closeLifeline");
      procs.push(proc);
      return proc;
    },
  });
  cleanup.push(async () => {
    await service.shutdown();
    await gateway.close();
  });
  const mcp = new UdsMcpServer({
    mainDb: db,
    commandQueue: queue,
    gitWorktree: new GitWorktreeService(),
    sockPath: join(dir, "mcp.sock"),
    dataDir: dir,
    getHealth: () => ({ safeMode: { active: mode.safe } }),
    resolveWorkspaceDir: () => workspace,
  });
  const grant = mcp.issueCapabilityToken({ ...caller, role: "worker" });
  const call = async (name: string, args: object, token = grant.token) =>
    mcp.handleRequest({ token, id: 1, method: "tools/call", params: { name, arguments: args } });
  const list = async (token = grant.token) =>
    (
      (await mcp.handleRequest({ token, id: 2, method: "tools/list" })).result as {
        tools: { name: string }[];
      }
    ).tools.map((t) => t.name);
  const request = (mode: string, threadId = "worker") =>
    service.request(
      { projectId: "p", threadId },
      { argv: ["/usr/bin/true", mode], reason: "試験" },
      () => workspace,
      allowed,
    );
  const pending = async (mode: string, threadId = "worker") => {
    const result = await request(mode, threadId);
    if (!("operationId" in result)) throw new Error(result.failure);
    const item = db.readPrivilegedCommand(result.operationId);
    if (!item) throw new Error("missing");
    return {
      operationId: item.operationId,
      hostId,
      requestDigest: item.requestDigest,
      kind: "approve" as const,
    };
  };
  const approve = async (mode: string) => {
    const action = await pending(mode);
    expect(await service.handle("local", action, allowed)).toEqual({ ok: true });
    return action.operationId;
  };
  const secretView = async () =>
    vi.waitUntil(() => views.find((v) => v.phase === "awaiting_secret"), {
      timeout: 5000,
      interval: 10,
    });
  const submit = async (operationId: string) => {
    const { expiresAt } = await secretView();
    if (!expiresAt) throw new Error("missing");
    const action = { kind: "submit" as const, operationId, hostId, expiresAt, input: canary };
    expect((await service.handle("other", action, allowed)).ok).toBe(false);
    expect((await service.handle("local", action, allowed)).ok).toBe(true);
    expect((await service.handle("local", action, allowed)).ok).toBe(false);
  };
  const wait = (operationId: string) => service.getResult({ ...caller, operationId, waitMs: 6000 });
  return {
    mode,
    dir,
    workspace,
    db,
    journal,
    queue,
    sink,
    views,
    dirs,
    procs,
    committed,
    service,
    gateway,
    mcp,
    grant,
    call,
    list,
    create,
    request,
    pending,
    approve,
    secretView,
    submit,
    wait,
  };
}

describe.skipIf(process.platform !== "darwin")("fake sudo と専用 UDS", () => {
  it.each(["nopass", "normal", "wrong", "large"])(
    "%s の結果を単回確定し、秘密を永続化しない",
    async (mode) => {
      const f = await setup();
      const logsWritten = [
        vi.spyOn(console, "log"),
        vi.spyOn(console, "error"),
        vi.spyOn(console, "warn"),
        vi.spyOn(console, "info"),
      ];
      const operationId = await f.approve(mode);
      if (mode === "normal" || mode === "wrong") await f.submit(operationId);
      const result = await f.wait(operationId);
      expect(result).toMatchObject({
        status: "finished",
        exitCode: mode === "wrong" ? 1 : 0,
        commandMayHaveRun: mode !== "wrong",
      });
      if (mode === "normal") expect(result).toMatchObject({ stdoutSummary: "accepted" });
      if (mode === "wrong") expect(result).toMatchObject({ failure: "authentication_failed" });
      if (mode === "large") {
        expect(result).toMatchObject({
          stdoutSummary: expect.stringMatching(/^\[REDACTED\].*END$/s),
          stderrSummary: expect.stringMatching(/^BEGIN.*REDACTED\]$/s),
        });
        expect(JSON.stringify(result)).not.toMatch(/ghp_|mytoken|\\u001b/);
        expect(JSON.stringify(result).length).toBeLessThan(35000);
      }
      if (mode === "nopass") expect(f.views.map((v) => v.phase)).not.toContain("awaiting_secret");
      expect(f.dirs).toHaveLength(1);
      expect(existsSync(f.dirs[0] ?? "")).toBe(false);
      const logs = JSON.stringify([
        f.committed,
        logsWritten.map((spy) => spy.mock.calls),
        f.db.writer.prepare("SELECT * FROM event_log").all(),
        f.db.readWorkspaceSnapshot("p"),
      ]);
      expect(logs).not.toContain(canary);
      expect(logs).not.toMatch(
        /stdoutSummary|stderrSummary|accepted|SUDO_ASKPASS|awaiting_secret|submitting/,
      );
      expect(logs).not.toContain(f.dirs[0]);
      for (const name of readdirSync(f.dir)) {
        const file = join(f.dir, name);
        if (statSync(file).isFile())
          expect(readFileSync(file).includes(Buffer.from(canary))).toBe(false);
      }
      expect(JSON.stringify(result)).not.toContain(canary);
      const reply = { t: "privileged.result", requestId: "id", ok: true, session: result };
      expect(isPrivilegedResultFrame(reply)).toBe(true);
      expect(isPrivilegedResultFrame({ ...reply, input: "x" })).toBe(false);
      expect(isPrivilegedSessionFrame({ t: "privileged.session", session: result })).toBe(false);
      for (const session of f.views)
        expect(isPrivilegedSessionFrame({ t: "privileged.session", session })).toBe(true);
      expect(
        (await f.service.handle("other", { kind: "resume", hostId, operationId }, allowed)).ok,
      ).toBe(false);
      expect(
        (await f.service.handle("local", { kind: "resume", hostId, operationId }, allowed)).session,
      ).toEqual(result);
    },
  );
  it.each(discardedSecretCases)("%s の破棄後の出力を DB と MCP に残さない", async (_, chunks) => {
    const f = await setup(undefined, [...chunks, "\nafter"]);
    f.mcp.setPrivilegedCommandService(f.service);
    const operationId = await f.approve("nopass");
    const response = await f.call("get_privileged_command_result", { operationId, waitMs: 6000 });
    const expected = { status: "finished", stdoutSummary: "[REDACTED]" };
    expect(f.db.readPrivilegedCommand(operationId)).toMatchObject(expected);
    expect(response).toMatchObject({ result: { structuredContent: expected } });
    expect(JSON.stringify([response, f.committed])).not.toMatch(/CANARY|PRIVATE KEY/);
    const files = readdirSync(f.dir).filter((name) => name.startsWith("main.db"));
    expect(files).toEqual(expect.arrayContaining(["main.db", "main.db-wal"]));
    for (const name of files) {
      const file = readFileSync(join(f.dir, name));
      expect(file.includes("CANARY")).toBe(false);
      expect(file.includes("PRIVATE KEY")).toBe(false);
    }
  });
  it.each(["credentials", "oversize-credentials"])(
    "長い Bearer、複数行の秘密フィールドと秘密鍵を要約前に伏せ、DB と MCP に残さない (%s)",
    async (mode) => {
      const f = await setup();
      f.mcp.setPrivilegedCommandService(f.service);
      const operationId = await f.approve(mode);
      const response = await f.call("get_privileged_command_result", { operationId, waitMs: 6000 });
      const summaries = {
        status: "finished",
        stdoutSummary: expect.stringMatching(/Bearer \[REDACTED\]\nout-end$/),
        stderrSummary: expect.stringMatching(/\[REDACTED\]\nerr-end$/),
      };
      expect(response).toMatchObject({ result: { structuredContent: summaries } });
      expect(f.db.readPrivilegedCommand(operationId)).toMatchObject(summaries);
      const owner = await f.service.handle(
        "local",
        { kind: "resume", hostId, operationId },
        allowed,
      );
      expect(owner).toMatchObject({ session: summaries });
      expect(JSON.stringify([response, owner, f.committed])).not.toContain("CANARY");
      for (const name of readdirSync(f.dir)) {
        const file = join(f.dir, name);
        if (name.startsWith("main.db") && statSync(file).isFile())
          expect(readFileSync(file).includes("CANARY")).toBe(false);
      }
    },
  );

  it("別セッションの子が継承したパイプを待ち続けず、部分出力と終了コードを残す", async () => {
    const f = await setup();
    const id = await f.approve("inherited");
    try {
      const result = await f.service.getResult({ ...caller, operationId: id, waitMs: 2500 });
      expect(result).toMatchObject({
        status: "finished",
        exitCode: 23,
        outcome: "completed",
        stdoutSummary: "out [REDACTED]",
        stderrSummary: "err",
      });
      expect(f.service.activeCount).toBe(0);
      expect(existsSync(join(f.workspace, "done"))).toBe(false);
      expect(f.procs[0]?.child.stdout.destroyed).toBe(true);
      expect(f.procs[0]?.child.stderr.destroyed).toBe(true);
      expect(f.procs[0]?.stop).not.toHaveBeenCalled();
      expect(f.procs[0]?.closeLifeline).not.toHaveBeenCalled();
    } finally {
      writeFileSync(join(f.workspace, "release"), "");
      await vi.waitUntil(() => existsSync(join(f.workspace, "done")), { timeout: 3000 });
    }
  });
  it("shutdown の待機上限を過ぎたら実行中のプロセスを止めず unknown で確定する", async () => {
    const f = await setup();
    const id = await f.approve("hold");
    try {
      await f.submit(id);
      expect(f.views.at(-1)?.phase).toBe("running");
      const start = Date.now();
      await f.service.shutdown();
      expect(Date.now() - start).toBeGreaterThanOrEqual(140);
      expect(f.procs[0]?.child.exitCode).toBeNull();
      expect(f.procs[0]?.stop).not.toHaveBeenCalled();
      expect(f.procs[0]?.closeLifeline).not.toHaveBeenCalled();
      expect(f.service.activeCount).toBe(0);
      expect(f.db.readPrivilegedCommand(id)).toMatchObject({
        status: "interrupted",
        outcome: "unknown",
        commandMayHaveRun: true,
      });
    } finally {
      writeFileSync(join(f.workspace, "release"), "");
      await f.procs[0]?.exited;
    }
    expect(f.db.readPrivilegedCommand(id)?.status).toBe("interrupted");
  });
  it("初回のトークン読取前の取消を認証失敗にしない", async () => {
    const f = await setup();
    const operationId = await f.approve("before-read");
    expect(
      await f.service.handle("local", { hostId, kind: "cancel", operationId }, allowed),
    ).toEqual({ ok: true });
    expect(await f.wait(operationId)).toMatchObject({
      status: "cancelled",
      failure: "cancelled",
      commandMayHaveRun: false,
    });
    expect(await f.procs[0]?.exited).toMatchObject({ code: 1 });
    expect(f.views.some((view) => view.phase === "awaiting_secret")).toBe(false);
  });
  it("接続元 PID を取得できない場合は正規の helper にも入力を求めない", async () => {
    const f = await setup();
    const peer = vi.spyOn(bridge, "socketPeerPid").mockResolvedValue(undefined);
    const id = await f.approve("normal");
    expect(await f.wait(id)).toMatchObject({
      status: "interrupted",
      failure: "askpass_protocol_error",
    });
    expect(peer).toHaveBeenCalledOnce();
    expect(f.views.some((v) => v.phase === "awaiting_secret")).toBe(false);
  });
  it.each([undefined, 1])("認証後に送信直前の PID が %s なら 1 バイトも送信しない", async (pid) => {
    const f = await setup();
    const peer = vi.spyOn(bridge, "socketPeerPid");
    const operationId = await f.approve("observe");
    const { expiresAt } = await f.secretView();
    if (!expiresAt) throw new Error("missing");
    expect(peer).toHaveBeenCalledOnce();
    peer.mockResolvedValueOnce(pid);
    expect(
      await f.service.handle(
        "local",
        { kind: "submit", hostId, operationId, expiresAt, input: canary },
        allowed,
      ),
    ).toEqual({ ok: false, failure: "input_unavailable" });
    expect(peer).toHaveBeenCalledTimes(2);
    expect(await f.wait(operationId)).toMatchObject({
      status: "interrupted",
      failure: "askpass_protocol_error",
    });
    expect(await f.procs[0]?.exited).toMatchObject({ code: 1 });
    expect(f.views.some((v) => v.phase === "running")).toBe(false);
  });
  it.each(["disconnect", "disconnect-extra"])(
    "入力待ち中の helper 切断を親の終了前に検出する (%s)",
    async (mode) => {
      const f = await setup();
      const operationId = await f.approve(mode);
      const { expiresAt } = await f.secretView();
      if (!expiresAt) throw new Error("missing");
      try {
        writeFileSync(join(f.workspace, "disconnect"), "");
        await vi.waitUntil(() => f.views.some((v) => v.phase === "cancelling"), {
          timeout: 2000,
          interval: 10,
        });
        expect(
          await f.service.handle(
            "local",
            { kind: "submit", hostId, operationId, expiresAt, input: canary },
            allowed,
          ),
        ).toMatchObject({ failure: "input_unavailable" });
      } finally {
        writeFileSync(join(f.workspace, "release"), "");
      }
      expect(await f.wait(operationId)).toMatchObject({
        status: "finished",
        exitCode: 1,
        failure: "askpass_protocol_error",
        commandMayHaveRun: false,
      });
      expect(f.views.some((v) => v.phase === "submitting")).toBe(false);
    },
  );
  it.each(["bad-token", "foreign", "oversize", "spoof"])(
    "%s の hello には秘密欄を提示しない",
    async (mode) => {
      const f = await setup();
      const id = await f.approve(mode);
      expect(await f.wait(id)).toMatchObject({
        failure: "askpass_protocol_error",
        status: "interrupted",
        outcome: "unknown",
        commandMayHaveRun: true,
      });
      expect(f.views.some((v) => v.phase === "awaiting_secret")).toBe(false);
    },
  );
  it("送信処理中の失効を最終確認し、helper に入力を渡さない", async () => {
    const f = await setup();
    const action = await f.pending("normal");
    const valid = () => !f.views.some((view) => view.phase === "submitting");
    const owner = "device:test";
    expect(await f.service.handle(owner, action, valid)).toEqual({ ok: true });
    const { expiresAt } = await f.secretView();
    if (!expiresAt) throw new Error("missing");
    const { operationId } = action;
    expect(
      await f.service.handle(
        owner,
        { hostId, operationId, kind: "submit", expiresAt, input: canary },
        valid,
      ),
    ).toEqual({ ok: false, failure: "input_unavailable" });
    expect(await f.procs[0]?.exited).toMatchObject({ code: 1 });
    expect(await f.wait(operationId)).toMatchObject({ status: "interrupted", outcome: "unknown" });
    expect(f.views.some((view) => view.phase === "running")).toBe(false);
    expect(f.procs[0]?.stop).not.toHaveBeenCalled();
    expect(f.procs[0]?.closeLifeline).not.toHaveBeenCalled();
  });
  it.each(["cancel", "hang", "expired"])(
    "%s は EOF で閉じ、停止しない helper だけを処理する",
    async (mode) => {
      const f = await setup(mode === "expired" ? 200 : 10000);
      const operationId = await f.approve(mode);
      await f.secretView();
      const kill = vi.spyOn(process, "kill");
      if (mode !== "expired")
        expect(
          await f.service.handle("local", { kind: "cancel", hostId, operationId }, allowed),
        ).toEqual({ ok: true });
      expect(await f.wait(operationId)).toMatchObject({
        status: mode === "expired" ? "expired" : "cancelled",
        commandMayHaveRun: false,
      });
      expect(kill.mock.calls.map((c) => c[1])).toEqual(mode === "hang" ? ["SIGKILL"] : []);
      expect(f.procs[0]?.stop).not.toHaveBeenCalled();
      expect(f.procs[0]?.closeLifeline).not.toHaveBeenCalled();
    },
  );
});

describe.skipIf(process.platform !== "darwin")("特権操作の境界", () => {
  it("プロジェクト所属 Chat のみ要求し、操作中は移動を防ぎ、不許可後の移動に投影を追従する", async () => {
    const f = await setup();
    await f.queue.enqueueClientCommand(randomUUID(), {
      type: "StartChat",
      projectId: "p",
      threadId: "chat",
      turnId: "t",
      userMessageId: "msg",
      text: "test",
      engine: "codex",
    });
    await f.queue.enqueueClientCommand(randomUUID(), {
      type: "CancelTurn",
      projectId: "p",
      threadId: "chat",
    });
    f.mcp.setPrivilegedCommandService(f.service);
    const { token } = f.mcp.issueCapabilityToken({
      projectId: "p",
      threadId: "chat",
      role: "chat",
    });
    expect(await f.list(token)).toContain("request_privileged_command");
    expect(buildRoleContract("chat", 2, false, f.mcp.privilegedCommandsEnabled(token))).toContain(
      "get_privileged_command_result",
    );
    const req = await f.call(
      "request_privileged_command",
      { argv: ["/usr/bin/true"], reason: "試験" },
      token,
    );
    expect(req).toMatchObject({ result: { isError: false } });
    const item = f.db.listActivePrivilegedCommands()[0];
    if (!item) throw new Error("missing");
    expect(item.approvalExpiresAt - item.createdAt).toBe(600000);
    const move = {
      type: "MoveChat",
      threadId: "chat",
      projectId: "p",
      destination: { kind: "unfiled" },
    } as const;
    await expect(f.queue.enqueueClientCommand(randomUUID(), move)).rejects.toThrow(/Privileged/);
    const action = {
      kind: "deny" as const,
      hostId,
      operationId: item.operationId,
      requestDigest: item.requestDigest,
    };
    expect(
      await f.service.handle("local", { ...action, requestDigest: "0".repeat(64) }, allowed),
    ).toMatchObject({ ok: false });
    expect(await f.service.handle("local", action, allowed)).toEqual({ ok: true });
    await f.queue.enqueueClientCommand(randomUUID(), move);
    expect(f.db.readPrivilegedCommand(item.operationId)).toMatchObject({
      status: "denied",
      projectId: "@chats",
    });
    expect(f.procs).toHaveLength(0);
  });
  it("Safe Mode 中の要求と承認済みの操作の起動直前の両方を拒否する", async () => {
    const f = await setup();
    f.mode.safe = true;
    expect(await f.request("normal")).toMatchObject({ failure: "forbidden" });
    expect(f.db.listActivePrivilegedCommands()).toHaveLength(0);
    f.mode.safe = false;
    const action = await f.pending("normal");
    f.queue.onCommitted((r) => {
      if (r.command.type === "StartPrivilegedCommand") f.mode.safe = true;
    });
    expect(await f.service.handle("local", action, allowed)).toMatchObject({
      failure: "forbidden",
    });
    expect(f.db.readPrivilegedCommand(action.operationId)).toMatchObject({
      outcome: "not_started",
      failure: "forbidden",
    });
    expect(f.procs).toHaveLength(0);
  });
  it.each(["token", "thread", "turn", "threadTurn", "nextTurn"] as const)(
    "%s の失効で古い承認待ちだけを自動取消する",
    async (method) => {
      const f = await setup();
      f.mcp.setPrivilegedCommandService(f.service);
      const args = { argv: ["/usr/bin/true", "nopass"], reason: "試験" };
      const res = await f.call("request_privileged_command", args);
      expect(res.result).toMatchObject({ structuredContent: { status: "awaiting_approval" } });
      const item = f.db.listActivePrivilegedCommands()[0];
      if (!item) throw new Error("missing");
      await f.create("independent");
      const second = await f.pending("normal", "independent");
      const extra = f.mcp.issueCapabilityToken({ ...caller, role: "worker" });
      f.mcp.revokeToken(extra.token);
      await f.queue.drain();
      expect(f.db.readPrivilegedCommand(item.operationId)?.status).toBe("awaiting_approval");
      switch (method) {
        case "token":
          f.mcp.revokeToken(f.grant.token);
          break;
        case "thread":
          f.mcp.revokeThreadTokens(caller.threadId);
          break;
        case "turn":
          f.mcp.updateTokenTurnContext(f.grant.token, { turnId: "next" });
          break;
        case "threadTurn":
          f.mcp.updateThreadTurnContext(caller.threadId, { turnId: "next" });
          break;
        case "nextTurn":
          await f.queue.enqueue({
            source: "runtime",
            command: {
              type: "SendPrompt",
              ...caller,
              text: "test",
              turnId: "next",
              userMessageId: "next-msg",
            },
          });
          break;
      }
      await f.queue.drain();
      expect(f.db.readPrivilegedCommand(item.operationId)).toMatchObject({
        status: "cancelled",
        outcome: "not_started",
      });
      expect(f.db.readPrivilegedCommand(second.operationId)?.status).toBe("awaiting_approval");
      expect(f.service.activeCount).toBe(1);
      expect(f.procs).toHaveLength(0);
    },
  );
  it("長すぎる非パス引数はファイル扱いしない", async () => {
    const f = await setup();
    const action = await f.pending("x".repeat(1500));
    expect(f.db.readPrivilegedCommand(action.operationId)?.mutableInputs).toEqual([]);
  });
  it("EACCES は未検査として記録し、承認時に読めるようになれば拒否する", async () => {
    const f = await setup();
    const dir = join(f.workspace, "private");
    mkdirSync(dir);
    const file = join(dir, "input");
    writeFileSync(file, "data");
    chmodSync(dir, 0);
    const action = await f.pending(file).finally(() => chmodSync(dir, 0o700));
    const item = f.db.readPrivilegedCommand(action.operationId);
    expect(item?.mutableInputs).toEqual([{ path: file, unavailable: "EACCES" }]);
    expect(isPrivilegedSessionView(item)).toBe(true);
    expect(await f.service.handle("local", action, allowed)).toMatchObject({
      failure: "mutable_input_changed",
    });
    expect(f.procs).toHaveLength(0);
  });
  it.each(["relative", "absolute"])(
    "リンク後の .. を OS で解決し、%s の実際の参照先を再照合する",
    async (kind) => {
      const f = await setup();
      mkdirSync(join(f.workspace, "sub", "dir"), { recursive: true });
      symlinkSync("sub/dir", join(f.workspace, "link"));
      writeFileSync(join(f.workspace, "input"), "decoy");
      const target = join(f.workspace, "sub", "input");
      writeFileSync(target, "v1");
      const arg = "link/../input";
      const action = await f.pending(kind === "relative" ? arg : `if=${f.workspace}/${arg}`);
      expect(f.db.readPrivilegedCommand(action.operationId)?.mutableInputs).toEqual([
        expect.objectContaining({
          path: realpathSync(target),
          ino: String(statSync(target, { bigint: true }).ino),
        }),
      ]);
      writeFileSync(`${target}.new`, "v2");
      renameSync(`${target}.new`, target);
      expect(await f.service.handle("local", action, allowed)).toMatchObject({
        failure: "mutable_input_changed",
      });
      expect(f.procs).toHaveLength(0);
    },
  );
  it.each(["if", "of"])(
    "%s= の値にあるファイルを追跡し、起動直前の差し替えを拒否する",
    async (key) => {
      const f = await setup();
      const file = join(f.workspace, "file=old");
      writeFileSync(file, "v1");
      const action = await f.pending(`${key}=${file}`);
      const stat = statSync(file, { bigint: true });
      expect(f.db.readPrivilegedCommand(action.operationId)?.mutableInputs).toEqual([
        {
          path: realpathSync(file),
          dev: String(stat.dev),
          ino: String(stat.ino),
          size: String(stat.size),
          mtime: String(stat.mtimeNs),
        },
      ]);
      f.queue.onCommitted((r) => {
        if (r.command.type === "StartPrivilegedCommand") {
          writeFileSync(`${file}.new`, "v2");
          renameSync(`${file}.new`, file);
        }
      });
      expect(await f.service.handle("local", action, allowed)).toMatchObject({
        failure: "mutable_input_changed",
      });
      expect(f.procs).toHaveLength(0);
    },
  );
  it("承認期限に到達した要求は起動せず失効する", async () => {
    const f = await setup();
    vi.useFakeTimers();
    try {
      const operation = await f.pending("normal");
      await vi.advanceTimersByTimeAsync(600001);
      expect(f.db.readPrivilegedCommand(operation.operationId)).toMatchObject({
        status: "expired",
      });
      expect((await f.service.handle("local", operation, allowed)).ok).toBe(false);
      expect(f.procs).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it("標準の実行ファイル検証で作業先の可変ファイルを拒否する", async () => {
    const f = await setup();
    const service = new PrivilegedCommandService({
      db: f.db,
      isSafeMode: () => false,
      queue: f.queue,
      dataDir: f.dir,
      hostId,
      sudoPath: join(f.dir, "fake-sudo.cjs"),
    });
    const file = join(f.workspace, "mutable");
    writeFileSync(file, "", { mode: 0o700 });
    const request = (path: string) =>
      service.request(caller, { argv: [path], reason: "試験" }, () => f.workspace, allowed);
    expect(await request(file)).toMatchObject({ failure: "forbidden" });
    expect(await request("/usr/bin/true")).toMatchObject({ status: "awaiting_approval" });
    await service.shutdown();
  });
  it.each(["manual", "timer", "listener"])(
    "取消記録失敗時は確定状態で判断し、未確定なら取消だけを再試行する (%s)",
    async (mode) => {
      const f = await setup();
      const action = await f.pending("nopass");
      const cancel = () =>
        f.service.handle(
          "local",
          { kind: "cancel", operationId: action.operationId, hostId },
          allowed,
        );
      if (mode === "listener") {
        f.queue.onCommitted(({ command }) => {
          if (command.type === "CancelPrivilegedCommand") throw new Error("after commit");
        });
        expect(await cancel()).toEqual({ ok: true });
      } else {
        f.db.writer.exec(`CREATE TEMP TRIGGER reject_cancel BEFORE INSERT ON event_log
        WHEN NEW.event_type='PrivilegedCommandCancelled' BEGIN SELECT RAISE(ABORT,'rollback'); END;`);
        expect(await cancel()).toMatchObject({ ok: false });
        expect(f.db.readPrivilegedCommand(action.operationId)?.status).toBe("awaiting_approval");
        expect(f.service.activeCount).toBe(1);
        expect(await f.service.handle("local", action, allowed)).toMatchObject({ ok: false });
        f.db.writer.exec("DROP TRIGGER reject_cancel");
        if (mode === "manual") expect(await cancel()).toEqual({ ok: true });
      }
      expect(await f.wait(action.operationId)).toMatchObject({ status: "cancelled" });
      expect(f.service.activeCount).toBe(0);
      expect(f.procs).toHaveLength(0);
      expect(await f.request("nopass")).toMatchObject({ status: "awaiting_approval" });
    },
  );

  it("終了と代替中断の両方がロールバックしたら中断記録だけを再試行する", async () => {
    const f = await setup();
    f.db.writer.exec(`CREATE TEMP TRIGGER reject_end BEFORE INSERT ON event_log
      WHEN NEW.event_type IN ('PrivilegedCommandFinished','PrivilegedCommandInterrupted')
      BEGIN SELECT RAISE(ABORT,'rollback'); END;`);
    const enqueue = vi.spyOn(f.queue, "enqueue");
    const id = await f.approve("normal");
    await f.submit(id);
    const attempts = () => enqueue.mock.calls.map(([input]) => input.command.type);
    await vi.waitUntil(() => attempts().includes("InterruptPrivilegedCommand"), { timeout: 5000 });
    expect(f.db.readPrivilegedCommand(id)?.status).toBe("started");
    expect(f.service.activeCount).toBe(1);
    f.db.writer.exec("DROP TRIGGER reject_end");
    expect(await f.wait(id)).toMatchObject({ status: "interrupted", outcome: "unknown" });
    expect(
      attempts().filter((type) => type === "InterruptPrivilegedCommand").length,
    ).toBeGreaterThanOrEqual(2);
    expect(attempts().filter((type) => type === "FinishPrivilegedCommand")).toHaveLength(1);
    expect(f.views.filter((view) => view.phase === "submitting")).toHaveLength(1);
    expect(f.procs).toHaveLength(1);
    expect(await f.wait(await f.approve("nopass"))).toMatchObject({ status: "finished" });
  });

  it.each(["commit", "duplicate", "listener"])(
    "開始記録の %s 異常では起動せず中断する",
    async (mode) => {
      const f = await setup();
      const action = await f.pending("nopass");
      const enqueue = f.queue.enqueue.bind(f.queue);
      if (mode === "listener")
        f.queue.onCommitted((result) => {
          if (result.command.type === "StartPrivilegedCommand") throw new Error("test");
        });
      else
        vi.spyOn(f.queue, "enqueue").mockImplementation(async (input) => {
          if (input.command.type !== "StartPrivilegedCommand") return enqueue(input);
          if (mode === "commit")
            return enqueue({
              ...input,
              beforeCommitHook: () => {
                throw new Error("test");
              },
            });
          await enqueue(input);
          return enqueue(input);
        });
      expect((await f.service.handle("local", action, allowed)).ok).toBe(false);
      expect(f.procs).toHaveLength(0);
      expect(f.db.readPrivilegedCommand(action.operationId)).toMatchObject({
        status: "interrupted",
        outcome: "not_started",
      });
      expect(
        f.db.writer
          .prepare(
            "SELECT COUNT(*) AS n FROM event_log WHERE event_type='PrivilegedCommandStarted'",
          )
          .get(),
      ).toEqual({ n: mode === "commit" ? 0 : 1 });
    },
  );

  it("直列化された同時承認、同一スレッド、ホストの上限、作業先変更を検査する", async () => {
    const f = await setup();
    const action = await f.pending("normal");
    expect(await f.request("normal")).toMatchObject({ failure: "thread_busy" });
    const snap = f.db.readWorkspaceSnapshot("p").state;
    expect(snap.privilegedCommands).toHaveLength(1);
    expect(snap.threadSummaries?.worker?.pendingPrivilegedCount).toBe(1);
    expect(snap.privilegedCommandsSupported).toBe(false);
    for (const kind of ["archive", "trash"] as const)
      await expect(
        f.queue.enqueue({
          source: "runtime",
          command: {
            type: "ManageLibraryItem",
            projectId: "p",
            action: { kind },
            target: { kind: "project" },
            expectedVersion: 0,
          },
        }),
      ).rejects.toThrow(/Privileged/);
    await expect(
      f.queue.enqueue({
        source: "runtime",
        command: { type: "SetPrimaryRepository", projectId: "p", repoId: "q" },
      }),
    ).rejects.toThrow(/Privileged/);
    for (let i = 1; i <= 8; i++) {
      await f.create(`w${i}`);
      if (i < 8) await f.pending("normal", `w${i}`);
    }
    expect(await f.request("normal", "w8")).toMatchObject({ failure: "limit_reached" });
    const other = f.db.listActivePrivilegedCommands().find((c) => c.threadId === "w1");
    if (!other) throw new Error("missing");
    const results = await Promise.all(
      [
        action,
        action,
        { ...action, operationId: other.operationId, requestDigest: other.requestDigest },
      ].map((a) => f.service.handle("local", a, allowed)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(f.procs).toHaveLength(1);
    await f.secretView();
    await f.service.beginDrain();
    expect(await f.request("normal")).toMatchObject({ failure: "daemon_draining" });
    expect(await f.wait(action.operationId)).toMatchObject({ status: "cancelled" });
    expect(f.db.listActivePrivilegedCommands()).toHaveLength(0);
  });

  it("実行直前に入力が変化すれば拒否、作業先外と機密ディレクトリも拒否する", async () => {
    const f = await setup();
    const input = join(f.workspace, "normal");
    writeFileSync(input, "a");
    const action = await f.pending("normal");
    f.queue.onCommitted((r) => {
      if (r.command.type === "StartPrivilegedCommand") writeFileSync(input, "changed");
    });
    expect(await f.service.handle("local", action, allowed)).toMatchObject({
      failure: "mutable_input_changed",
    });
    expect(f.procs).toHaveLength(0);
    for (const cwd of [f.dir, dirname(f.workspace)])
      expect(
        await f.service.request(
          caller,
          { argv: ["/usr/bin/true"], reason: "試験", cwd },
          () => f.workspace,
          allowed,
        ),
      ).toMatchObject({ failure: "forbidden" });
    expect(
      await f.service.request(
        caller,
        { argv: ["/usr/bin/true"], reason: "試験" },
        () => f.dir,
        allowed,
      ),
    ).toMatchObject({ failure: "forbidden" });
  });

  it.each(["approved", "started"])("%s と承認待ちを再起動時に再送せず復旧する", async (status) => {
    const f = await setup();
    const action = await f.pending("normal");
    await f.create("w2");
    const pending = await f.pending("normal", "w2");
    const key = { projectId: "p", operationId: action.operationId };
    await f.queue.enqueue({
      source: "runtime",
      command: {
        ...key,
        type: "ResolvePrivilegedCommand",
        decision: "approved",
        requestDigest: action.requestDigest,
      },
    });
    if (status === "started")
      await f.queue.enqueue({
        source: "runtime",
        command: { ...key, type: "StartPrivilegedCommand" },
      });
    await f.service.shutdown(true);
    expect(f.db.listActivePrivilegedCommands()).toHaveLength(2);
    for (let i = 0; i < 2; i++) {
      const report = await runStartupRecovery({
        mainDb: f.db,
        journalDb: f.journal,
        eventSink: f.sink,
        acquireServerLock: () => ({ acquired: true }),
      });
      expect(report.resumableOutbox).toHaveLength(0);
      expect(f.db.readPrivilegedCommand(action.operationId)).toMatchObject({
        status: "interrupted",
        outcome: status === "approved" ? "not_started" : "unknown",
      });
      expect(f.db.readPrivilegedCommand(pending.operationId)).toMatchObject({ status: "expired" });
      expect(f.db.readOrchestratorState().privilegedCommands).toEqual({});
    }
    expect(f.procs).toHaveLength(0);
  });

  it("起動中の取消と NOPASSWD の非ゼロ終了が競合しても結果を保持する", async () => {
    const f = await setup();
    const operationId = await f.approve("nopass-failed");
    await f.service.handle("local", { hostId, kind: "cancel", operationId }, allowed);
    expect(await f.wait(operationId)).toMatchObject({
      status: "finished",
      exitCode: 23,
      commandMayHaveRun: true,
    });
  });

  it.each([true, false])(
    "送信後の取消と stop を禁止し、強制 drain=%s の結果を区別する",
    async (force) => {
      const f = await setup();
      const lifecycle = new DaemonLifecycle({
        commandQueue: f.queue,
        privilegedCommands: f.service,
        notifications: new DesktopNotificationHub(),
        version: "1",
        startedAt: Date.now(),
        getWsPort: () => 0,
        isSafeMode: () => false,
        interruptActiveTurns: async () => 0,
        onShutdownRequested: () => {},
      });
      cleanup.push(() => lifecycle.close());
      const signals: string[] = [];
      lifecycle.onStatusChanged((_, change) => signals.push(change));
      const operationId = await f.approve("slow");
      await f.submit(operationId);
      expect(
        await f.service.handle("local", { kind: "cancel", operationId, hostId }, allowed),
      ).toMatchObject({ ok: false });
      expect((await lifecycle.beginDrain({})).activeTurnCount).toBe(1);
      expect(signals).not.toContain("drain_ready");
      if (force) await lifecycle.forceInterruptAndDrain({});
      expect(await f.wait(operationId)).toMatchObject(
        force
          ? { status: "interrupted", outcome: "unknown" }
          : { status: "finished", outcome: "completed" },
      );
      await f.procs[0]?.exited;
      expect(f.procs[0]?.stop).not.toHaveBeenCalled();
      expect(f.procs[0]?.closeLifeline).not.toHaveBeenCalled();
      expect(signals).toContain("drain_ready");
    },
  );

  it("Safe Mode 切替を同一 token の一覧・規約・実行に反映する", async () => {
    const f = await setup();
    f.mcp.setPrivilegedCommandService(f.service);
    const { token } = f.grant;
    for (const safe of [false, true, false]) {
      f.mode.safe = safe;
      const enabled = f.mcp.privilegedCommandsEnabled(token);
      expect(enabled).toBe(!safe);
      const init = await f.mcp.handleRequest({ token, id: 3, method: "initialize" });
      for (const text of [
        JSON.stringify(init.result),
        buildRoleContract("worker", 2, false, enabled),
        JSON.stringify(await f.list()),
      ]) {
        expect(text.includes("request_privileged_command")).toBe(!safe);
        expect(text.includes("get_privileged_command_result")).toBe(!safe);
      }
      if (safe)
        expect(
          JSON.stringify(
            await f.call("request_privileged_command", { argv: ["/usr/bin/true"], reason: "mock" }),
          ),
        ).toContain("forbidden");
    }
    expect(f.db.listActivePrivilegedCommands()).toEqual([]);
    expect(buildRoleContract("coordinator", 2, false, true)).not.toContain(
      "request_privileged_command",
    );
  });

  it("通知は会話名だけを載せ、秘密待ちで再通知しない", async () => {
    const f = await setup();
    const notifications = new DesktopNotificationHub();
    const publish = vi.spyOn(notifications, "publish");
    const lifecycle = new DaemonLifecycle({
      commandQueue: f.queue,
      privilegedCommands: f.service,
      notifications,
      version: "1",
      startedAt: Date.now(),
      getWsPort: () => 0,
      isSafeMode: () => false,
      interruptActiveTurns: async () => 0,
      onShutdownRequested: () => {},
    });
    cleanup.push(() => lifecycle.close());
    const operationId = await f.approve("normal");
    await f.secretView();
    const calls = publish.mock.calls.filter(([event]) => event.kind === "permission_requested");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toMatchObject({
      riskLevel: "high",
      requiresInteractiveReview: true,
      body: "worker",
    });
    expect(calls[0]?.[0]).not.toHaveProperty("permissionId");
    for (const fragment of [f.workspace, "/usr/bin/true", "試験"])
      expect(JSON.stringify(calls)).not.toContain(fragment);
    await f.service.handle("local", { kind: "cancel", hostId, operationId }, allowed);
    await f.wait(operationId);
  });
  it.each([
    ["役割を明示したトークン", { workerIntentRole: "chore" }],
    ["役割を省いたトークン", {}],
  ] as const)("chore Worker の要求を受け付け、人の承認を待つ（%s）", async (_name, intent) => {
    const f = await setup();
    f.mcp.setPrivilegedCommandService(f.service);
    await f.create("chore");
    const route = (role: "chore" | "explore") => {
      const routed = resolveWorkerRoute({ role, defaultWorkerEngine: "codex" });
      if (!routed.ok) throw new Error("経路を解決できない");
      f.db.writer
        .prepare("UPDATE threads SET routing_json=? WHERE id='chore'")
        .run(JSON.stringify(routed.routing));
      f.queue.reloadStateFromDb();
    };
    route("chore");
    expect(f.queue.getState().threads.chore?.routing?.slot).toBe("chore");
    const { token } = f.mcp.issueCapabilityToken({
      ...caller,
      role: "worker",
      threadId: "chore",
      ...intent,
    });
    const names = ["request_privileged_command", "get_privileged_command_result"] as const;
    const args = { argv: ["/usr/bin/true", "nopass"], reason: "動作確認" };
    expect(f.mcp.privilegedCommandsEnabled(token)).toBe(true);
    expect(await f.list(token)).toEqual(expect.arrayContaining([...names]));
    const requested = await f.call(names[0], args, token);
    const { operationId } = (requested.result as { structuredContent: { operationId: string } })
      .structuredContent;
    expect(await f.call(names[1], { operationId }, token)).toMatchObject({
      result: { structuredContent: { status: "awaiting_approval" } },
    });
    expect(f.procs).toEqual([]);
    // 役割の指定にかかわらず、調査用のスロットでは拒否する。
    route("explore");
    expect(f.mcp.privilegedCommandsEnabled(token)).toBe(false);
  });
  it("MCP は注入前と非許可ロールを拒否し、要求と結果を同じ grant の所属に限る", async () => {
    const f = await setup();
    const req = "request_privileged_command",
      get = "get_privileged_command_result";
    const args = { argv: ["/usr/bin/true", "nopass"], reason: "動作確認" };
    expect(await f.list()).not.toContain(req);
    expect(await f.call(req, args)).toMatchObject({
      result: { isError: true, structuredContent: { failure: "unsupported" } },
    });
    f.mcp.setPrivilegedCommandService(f.service);
    expect(await f.list()).toEqual(expect.arrayContaining([req, get]));
    await f.create("second");
    await f.create("readonly");
    f.db.writer.prepare("UPDATE threads SET read_only=1 WHERE id='readonly'").run();
    f.queue.reloadStateFromDb();
    await f.queue.enqueueClientCommand(randomUUID(), {
      type: "StartChat",
      threadId: "chat",
      turnId: "t",
      userMessageId: "msg",
      text: "test",
      engine: "codex",
    });
    for (const spec of [
      { ...caller, role: "worker", workerIntentRole: "review" },
      { ...caller, role: "worker", workerIntentRole: "explore" },
      { ...caller, role: "worker", trustLevel: "untrusted" },
      { ...caller, role: "worker", threadId: "readonly" },
      { ...caller, role: "worker", turnId: "t" },
      { ...caller, role: "coordinator", threadId: "coord" },
      { role: "chat", projectId: "@chats", threadId: "chat" },
    ] as const) {
      const { token } = f.mcp.issueCapabilityToken(spec);
      const names = await f.list(token);
      expect(f.mcp.privilegedCommandsEnabled(token)).toBe(false);
      expect(
        JSON.stringify(await f.mcp.handleRequest({ token, id: 3, method: "initialize" })),
      ).not.toContain(req);
      expect(names).not.toContain(req);
      expect(names).not.toContain(get);
      for (const tool of [req, get]) {
        const response = await f.call(tool, args, token);
        expect(response.error ?? response.result).toBeTruthy();
        expect(JSON.stringify(response)).toMatch(/forbidden|not allowed/);
      }
    }
    const requested = await f.call(req, args);
    const { operationId } = (requested.result as { structuredContent: { operationId: string } })
      .structuredContent;
    const other = f.mcp.issueCapabilityToken({ ...caller, role: "worker", threadId: "second" });
    expect(await f.call(get, { operationId }, other.token)).toMatchObject({
      result: { isError: true },
    });
    expect(await f.call(get, { operationId, waitMs: 8001 })).toMatchObject({
      result: { isError: true },
    });
    expect(await f.call(get, { operationId })).toMatchObject({
      result: { structuredContent: { status: "awaiting_approval" } },
    });
    const original = f.queue.enqueue.bind(f.queue);
    vi.spyOn(f.queue, "enqueue").mockImplementation((input) => {
      if (input.command.type === "RequestPrivilegedCommand") f.mcp.revokeToken(other.token);
      return original(input);
    });
    expect(await f.call(req, args, other.token)).toMatchObject({ result: { isError: true } });
    expect(f.db.listActivePrivilegedCommands()).toHaveLength(1);
  });
});

async function setupArena() {
  const f = await setup();
  const projectId = "p";
  const arenaGroupId = "arena";
  const winnerThreadId = "winner";
  const workerThreadIds = [winnerThreadId, "loser"];
  await f.queue.enqueue({
    source: "runtime",
    command: {
      type: "AttachRepository",
      projectId,
      repoId: "repo",
      rootPath: f.workspace,
      defaultBaseBranch: "main",
    },
  });
  await f.queue.enqueue({
    source: "runtime",
    command: {
      type: "StartArena",
      projectId,
      arenaGroupId,
      sourceThreadId: "coord",
      sourceSeq: 1,
      title: "比較",
      prompt: "試験",
      baseCommit: "abc1234",
      contextVersion: 1,
      engines: ["codex", "claude"],
      workerThreadIds,
      initialTurnIds: ["t1", "t2"],
      initialUserMessageIds: ["m1", "m2"],
    },
  });
  for (const [threadId, turnId] of [
    ["winner", "t1"],
    ["loser", "t2"],
  ] as const) {
    f.db.createEngineSession({
      id: turnId,
      threadId,
      engine: threadId === "winner" ? "codex" : "claude",
      acpSessionId: turnId,
      generation: 1,
      syncedThroughSeq: 0,
      contractVersionInjected: 1,
      contextVersionInjected: 1,
      cliVersion: "test",
      status: "active",
      createdAt: Date.now(),
    });
    await f.queue.enqueue({
      source: "runtime",
      command: { type: "DispatchTurn", projectId, threadId, turnId, engineSessionId: turnId },
    });
    await f.queue.enqueue({
      source: "runtime",
      command: {
        type: "RecordWorkerFinished",
        projectId,
        workerThreadId: threadId,
        status: "done",
        summary: "完了",
      },
    });
    await f.queue.enqueue({
      source: "runtime",
      command: { type: "CompleteTurn", projectId, threadId, turnId },
    });
  }
  const decision = Object.values(f.queue.getState().decisions).find(
    (d) => d.kind === "adopt" && d.sourceRefId === arenaGroupId,
  );
  if (!decision) throw new Error("missing arena decision");
  return { ...f, projectId, arenaGroupId, winnerThreadId, decisionId: decision.id };
}

describe.skipIf(process.platform !== "darwin")("Arena の特権操作", () => {
  it.each([
    "DiscardArena",
    "AdoptArenaWinner",
    "FinalizeArenaAdoption",
    "discard",
    "adopt:winner",
  ] as const)("%s は参加者の承認待ちがあれば確定前に拒否する", async (route) => {
    const f = await setupArena();
    const { projectId, arenaGroupId, winnerThreadId, decisionId } = f;
    const pending = await f.pending("nopass", "loser");
    const count = f.committed.length;
    const input: Command =
      route === "discard" || route === "adopt:winner"
        ? {
            type: "ResolveDecision",
            projectId,
            decisionId,
            optionId: route,
            gitActionCompleted: true,
          }
        : route === "DiscardArena"
          ? { type: route, projectId, arenaGroupId }
          : { type: route, projectId, arenaGroupId, winnerThreadId };
    await expect(f.queue.enqueue({ source: "runtime", command: input })).rejects.toMatchObject({
      code: "THREAD_BUSY",
    });
    expect(f.committed).toHaveLength(count);
    expect(f.queue.getState().threads.loser?.status).not.toBe("archived");
    expect(f.queue.getState().arenas[arenaGroupId]?.status).toBe("ready");
    await f.service.handle("local", { ...pending, kind: "deny" }, allowed);
    const result = await f.queue.enqueue({ source: "runtime", command: input });
    expect(result.state.threads.loser?.status).toBe("archived");
  });
  it.each(["ThreadStatusChanged", "REMOVE_WORKTREE"])(
    "コマンドの種類にかかわらず %s のみでも commit 直前に遮断する",
    async (kind) => {
      const f = await setupArena();
      await f.pending("normal", "loser");
      const state = f.queue.getState();
      const discard = stateMachine.decide(
        state,
        { type: "DiscardArena", projectId: f.projectId, arenaGroupId: f.arenaGroupId },
        { now: Date.now(), commandId: "discard", nextId: randomUUID },
      );
      // 未知の経路が単独で同じ副作用を生成しても、共通の commit 処理で拒否する。
      const events = discard.events.filter(
        (e) =>
          e.eventType === "ThreadStatusChanged" &&
          e.payload.threadId === "loser" &&
          kind === e.eventType,
      );
      const outboxEffects = discard.outboxEffects.filter(
        (e) =>
          e.effectType === "REMOVE_WORKTREE" &&
          e.payload.threadId === "loser" &&
          kind === e.effectType,
      );
      expect(events.length + outboxEffects.length).toBe(1);
      vi.spyOn(stateMachine, "decide").mockReturnValueOnce({
        nextState: state,
        events,
        outboxEffects,
      });
      const commit = vi.spyOn(f.sink, "commit");
      await expect(f.create("independent")).rejects.toMatchObject({ code: "THREAD_BUSY" });
      expect(commit).not.toHaveBeenCalled();
    },
  );
  it("強制 drain 解除後もプロセス終了までホストと Arena の作業先を占有する", async () => {
    const f = await setupArena();
    const { projectId, arenaGroupId, winnerThreadId } = f;
    const pending = await f.pending("hold", "loser");
    expect(await f.service.handle("local", pending, allowed)).toEqual({ ok: true });
    await f.submit(pending.operationId);
    const discard = () =>
      f.queue.enqueue({
        source: "runtime",
        command: { type: "DiscardArena", projectId, arenaGroupId },
      });
    try {
      await f.service.forceDrain();
      f.service.cancelDrain();
      expect(f.db.readPrivilegedCommand(pending.operationId)).toMatchObject({
        status: "interrupted",
        outcome: "unknown",
      });
      expect(f.queue.getState().privilegedCommands[pending.operationId]).toBeUndefined();
      expect(await f.request("nopass", "loser")).toMatchObject({ failure: "thread_busy" });
      await expect(discard()).rejects.toMatchObject({ code: "THREAD_BUSY" });
      await expect(
        f.queue.reserveArenaWinner(projectId, arenaGroupId, winnerThreadId),
      ).rejects.toMatchObject({ code: "THREAD_BUSY" });
      const next = await f.pending("nopass");
      expect(await f.service.handle("local", next, allowed)).toMatchObject({
        failure: "limit_reached",
      });
      expect(f.procs).toHaveLength(1);
      writeFileSync(join(f.workspace, "release"), "");
      await f.procs[0]?.exited;
      expect(f.procs[0]?.stop).not.toHaveBeenCalled();
      expect(f.procs[0]?.closeLifeline).not.toHaveBeenCalled();
      expect(await f.service.handle("local", next, allowed)).toEqual({ ok: true });
      expect(await f.wait(next.operationId)).toMatchObject({ status: "finished" });
      expect((await discard()).state.threads.loser?.status).toBe("archived");
    } finally {
      writeFileSync(join(f.workspace, "release"), "");
      await f.procs[0]?.exited;
    }
  });
  it("Git 採用予約と参加者の新規要求を相互に排他する", async () => {
    const f = await setupArena();
    const reserve = () => f.queue.reserveArenaWinner(f.projectId, f.arenaGroupId, f.winnerThreadId);
    const pending = await f.pending("nopass", "loser");
    await expect(reserve()).rejects.toMatchObject({ code: "THREAD_BUSY" });
    await f.service.handle("local", { ...pending, kind: "deny" }, allowed);
    const release = await reserve();
    try {
      for (const id of ["winner", "loser"])
        expect(await f.request("nopass", id)).toMatchObject({ failure: "thread_busy" });
    } finally {
      release();
    }
    expect(await f.request("nopass", "loser")).toMatchObject({ status: "awaiting_approval" });
  });
});

function client(
  f: Awaited<ReturnType<typeof setup>>,
  scope: "local" | "supervisor" | "full",
  transport: "local" | "direct_remote" | "e2ee",
) {
  const frames: ServerFrame[] = [];
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    send: (s: string) => frames.push(JSON.parse(s)),
    close: vi.fn(),
    terminate: vi.fn(),
  });
  const device =
    scope === "local"
      ? null
      : new DevicePairingService({ store: f.db }).issueToken({ deviceName: "test", scope }).device;
  const detach = f.gateway.attachExternalAuthenticatedClient(
    ws as unknown as WebSocket,
    device
      ? { mode: "remote", scope: device.scope, deviceId: device.id, deviceName: "test" }
      : LOCAL_AUTH_CONTEXT,
    { deliveryTransport: transport },
  );
  cleanup.push(() => {
    detach();
  });
  const send = (v: unknown) => ws.emit("message", Buffer.from(JSON.stringify(v)));
  send({ t: "subscribe", projectId: "p", liveThreads: [] });
  const ask = (action: PrivilegedRequestAction) => {
    const requestId = randomUUID();
    send({ t: "privileged.request", requestId, action });
    return vi.waitUntil(
      () =>
        frames.find(
          (v): v is Extract<ServerFrame, { t: "privileged.result" }> =>
            v.t === "privileged.result" && v.requestId === requestId,
        ),
      { timeout: 3000, interval: 10 },
    );
  };
  return { device, frames, ask };
}

it.skipIf(process.platform !== "darwin")(
  "WS は full E2EE 所有者のみ入力を受け取り、出力は resume と同一 MCP だけに返す",
  async () => {
    const f = await setup();
    const local = client(f, "local", "local"),
      owner = client(f, "full", "e2ee"),
      other = client(f, "full", "e2ee");
    const action = await f.pending("normal");
    expect(await local.ask(action)).toMatchObject({ failure: "unsupported" });
    f.gateway.setPrivilegedCommandService(f.service);
    f.mcp.setPrivilegedCommandService(f.service);
    for (const invalid of [client(f, "full", "direct_remote"), client(f, "supervisor", "e2ee")])
      expect(await invalid.ask(action)).toMatchObject({ failure: "forbidden" });
    expect(await owner.ask(action)).toMatchObject({ ok: true });
    const { operationId } = action;
    const { expiresAt } = await f.secretView();
    if (!expiresAt) throw new Error("missing");
    const submit = { hostId, operationId, kind: "submit" as const, input: canary, expiresAt };
    expect((await other.ask(submit)).ok).toBe(false);
    expect((await owner.ask(submit)).ok).toBe(true);
    const response = await f.call("get_privileged_command_result", { operationId, waitMs: 4000 });
    expect(response).toMatchObject({
      result: { structuredContent: { stdoutSummary: "accepted" } },
    });
    expect(JSON.stringify([response, owner.frames, other.frames, local.frames])).not.toContain(
      canary,
    );
    expect(JSON.stringify([owner.frames, other.frames, local.frames])).not.toContain("accepted");
    expect(other.frames.some((e) => e.t === "privileged.session")).toBe(false);
    expect(await local.ask({ kind: "resume", hostId, operationId })).toMatchObject({
      failure: "forbidden",
    });
    expect(await owner.ask({ kind: "resume", hostId, operationId })).toMatchObject({
      session: { stdoutSummary: "accepted" },
    });
  },
);
it.skipIf(process.platform !== "darwin").each(["disconnect", "sweep"])(
  "所有端末失効を %s で取り消す",
  async (method) => {
    const f = await setup();
    f.gateway.setPrivilegedCommandService(f.service);
    const owner = client(f, "full", "e2ee");
    const action = await f.pending("normal");
    expect(await owner.ask(action)).toMatchObject({ ok: true });
    await f.secretView();
    const id = owner.device?.id;
    if (!id) throw new Error("missing");
    f.db.revokeDeviceToken(id, Date.now());
    if (method === "disconnect") f.gateway.disconnectDevice(id);
    expect(await f.wait(action.operationId)).toMatchObject({ status: "cancelled" });
  },
);
