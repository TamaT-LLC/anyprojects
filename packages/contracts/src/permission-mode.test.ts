import { describe, expect, it } from "vitest";
import {
  ALL_PERMISSION_MODES,
  CHAT_SCOPE,
  inspectCommandForAutoWorktree as inspect,
  isCommandAllowedForRemoteScope,
  isPermissionMode,
  matchesExtraAllowedCommands,
  resolveEffectivePermissionMode,
  resolveProjectPermissionMode,
  tokenizeSingleShellFreeCommand,
} from "./index.js";

describe("PermissionMode", () => {
  it("CommandLine のメタデータと実行形式を検査する", () => {
    const input = {
      CommandLine: "git status && pnpm test",
      WaitMsBeforeAsync: 5000,
      NotificationTimeoutSeconds: 60,
      toolSummary: "Run tests",
    };
    expect(inspect(input).safe).toBe(true);
    expect(inspect({ ...input, IsDaemon: false, cwd: "sub" }).safe).toBe(true);
    for (const extra of [
      { IsDaemon: true },
      { Blocking: false },
      { command: "ls" },
      { args: [] },
      { cwd: ".git" },
      { CommandLine: "curl example.org" },
    ])
      expect(inspect({ ...input, ...extra }).safe).toBe(false);
  });
  it("作業ディレクトリの別名を正規化し、重複や不正な指定を拒否する", () => {
    for (const key of ["Cwd", "WorkDir", "WorkingDirectory", "Dir"]) {
      const input = { CommandLine: "git status", [key]: "/work" };
      expect(inspect(input)).toMatchObject({ safe: true, cwd: "/work" });
      expect(inspect({ ...input, cwd: "sub" }).safe).toBe(false);
      for (const path of ["", "~", "$HOME", "../outside", "sub/.git"])
        expect(inspect({ ...input, [key]: path }).safe).toBe(false);
    }
    expect(inspect({ CommandLine: "ls", Cwd: "/tmp" })).toMatchObject({ cwd: "/tmp" });
  });
  it("監査済みのメタデータのみを受け付ける", () => {
    for (const key of ["UnknownKey", "UnknownDir", "chroot", "user", "sudo", "env", "shell"])
      expect(inspect({ CommandLine: "ls", [key]: "x" }).safe).toBe(false);
    expect(inspect({ command: "ls", run_in_background: true }).safe).toBe(false);
    expect(
      inspect({ command: "ls", description: "一覧", timeout: 5000, run_in_background: false }).safe,
    ).toBe(true);
    expect(
      inspect({
        cmd: "ls",
        timeout_ms: 5000,
        timeoutMs: 5000,
        justification: "確認",
        prefix_rule: ["ls"],
      }).safe,
    ).toBe(true);
    expect(inspect({ CommandLine: "ls", Blocking: true, SafeToAutoRun: false }).safe).toBe(true);
  });
  it("絶対パスを検査候補に残し、検索文字列は除外する", () => {
    expect(inspect('cd "/work dir" && git log -G /pattern -- src')).toMatchObject({
      safe: true,
      candidatePaths: ["/work dir", "src", "/work dir/src"],
    });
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
    "uniq input -c | cat",
    "sort -t-oout | cat",
    "sort --comp=sh | cat",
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
    "git stash list",
    "git --config-env=core.pager=CI log",
    "git --exec-path=bin status",
    "git --paginate log",
    "git --no-pag status",
    "git -Csrc status",
    "git --no-pager -C src diff --sta",
    "git log -n --output=out",
    "git branch --form=x",
    "git branch -c main",
    "git tag -a v1",
    "git commit -F ../outside.txt",
    "git commit -F -",
    "git commit -F",
    "git commit --file=",
    "git commit --file=~/msg",
    "git commit --fil=msg",
    "git commit -am",
    "git commit -am ''",
    "git commit -amv fix",
    "git commit -anm fix",
    "git commit -ac fix",
    "git commit -avm fix && git status",
    "git show -n -1",
    "git show --max-c=3",
    "git status -5",
    "git branch -D main",
    "git push",
    "git fetch",
    "git pull",
    "git reset --hard",
    "echo hi > out.txt | cat",
    "echo hi >> out.txt 2>&1 && cat out.txt",
    "echo hi 1>out || cat out",
    "echo hi 2>out; cat out",
    "echo gitdir: /tmp > .git",
    "cat .git",
    "cat < .git",
    "cat .git/config",
    "git diff -- sub/./.git/config",
    "git commit -F .git",
    "uniq foo .git",
    "sort -o .git x",
    "sort -o.git x",
    "sort -uo.git x",
    "sort --output=.git x",
    "tree -o .git",
    "eslint -o .git",
    "eslint --output-file=.git",
    "prettier --write .git",
    "tsc --outFile .git",
    "uniq foo ./.git",
    "sort --output=sub/.git x",
    "pnpm test && eslint -o sub/./.git",
    "rm .git",
    "mv foo .git",
    "cp foo sub/.git/config",
    "touch ./.GIT",
    "mkdir sub/.git",
    "cd .git && touch config",
    "cp --target-directory=.git foo",
    "mv -ft.git foo",
    "pnpm dev && pnpm test",
    "pnpm test && npm run start",
    "yarn run serve && yarn lint",
    "pnpm run watch && pnpm test",
    "pnpm test --watch && pnpm lint",
    "vitest -w && pnpm lint",
    "vitest dev && pnpm lint",
    "pnpm lint && pnpm -w vitest dev",
    "npm run test:watch && npm test",
    "pnpm lint && yarn run test:unit-watch",
    "pnpm lint && tsc -w",
    "pnpm -w vitest -w && pnpm lint",
    "tsc --watch && pnpm lint",
    "pnpm lint && vitest --watch=true",
    "pnpm test | tail -n 5 file",
    "pnpm test | tail && cat leak",
    "pnpm test && tail",
    "pnpm test | tail > out",
    "pnpm test && pnpm lint ../outside",
    "pnpm --filter web test && npm test --prefix=foo",
    "cargo check && cargo test --config=x",
    "cargo bench && cargo test",
    "git commit --no-verify",
    "git commit --mess=fix",
    "git commit -m fix --amend",
    "git add --pathspec-from-file=list",
    "git add --al",
    "git -C sub add . && git diff",
    "git config --file local user.email",
    "git constructor",
    "env -u PATH git status",
    "printf -v PATH bin; git status",
    "env CI=1 CUSTOM=bad git status",
    "pnpm test && cat leak",
    "pnpm test && pnpm typecheck > result",
    "cp a b && cat b",
    "echo test > out; git status",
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
    "git add . && cat leak",
    "CI=1 env git -C sub commit -m fix | git status",
    "git add . || ls",
    "git commit -m fix; git status",
    "echo x > out && cat out",
    "git status 2>>log | cat",
    "mv sub temp; cat temp/escape",
    "git -C 2>err status config core.fsmonitor bad",
  ])("承認が必要: %s", (command) => {
    expect(inspect(command).safe).toBe(false);
  });
  it.each([
    "git status",
    "git diff --stat",
    "git status && git diff",
    "git log -5",
    "git rev-list -10 HEAD",
    "git show -1",
    "git show -n 2",
    "git show --max-count=3",
    'git commit -am "fix"',
    'git commit -avm "fix"',
    "git commit -qvs -m fix",
    "git commit -F msg.txt",
    "git commit --file=msg",
    "cat .github/config",
    "pnpm -w test && pnpm -w lint",
    "touch .gitignore",
    "pnpm test 2>&1 | tail -n 50",
    "git status 2>&1 | head -n 20",
    "git status 1>&2 && git diff",
    "echo hi 2>&1|| echo bye",
    "echo hi 1>&2; echo bye",
    "pnpm lint --error-on-warnings && pnpm typecheck",
    "pnpm --filter pkg test && pnpm test",
    "pnpm --filter @anyprojects/contracts test && pnpm --filter @anyprojects/server test",
    "npm test && npm run lint",
    "yarn -s run verify:ui:typecheck && npm --workspace=web run build",
    "pnpm -r -F web test && pnpm --filter=app lint",
    "cargo check && cargo test",
    "tsc --noEmit && vitest run && biome check && eslint src && prettier --check src",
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
    "git branch",
    "git tag",
    "git add -A -- .",
    "git commit --message=fix -- src/a.ts",
    "git log --max-count=3",
    "git grep -n needle -- src",
    "git -C sub -C inner diff --cached",
    "git check-ignore src/generated",
    "git blame src/a.ts",
    "git merge-base main HEAD",
    "git shortlog -sn",
    "git describe --tags",
    "git rev-list --count HEAD",
    "git cat-file -t HEAD",
    "git ls-tree -r HEAD",
    "git branch '--format=%(refname:short)'",
    "git tag --list",
    "git add src/a.ts",
    'git commit -m "fix"',
    "CI=1 pnpm test && pnpm typecheck",
    "env NODE_ENV=test git --no-optional-locks -C sub --no-pager status",
    "git status && git add -- src/a.ts",
    "cat < input | cat > output",
    "git status 2>err",
  ])("自動許可: %s", (command) => {
    expect(inspect(command).safe).toBe(true);
  });

  it("メッセージファイルと後続タスクのパスを実パス検証に渡す", () => {
    for (const flag of ["-F msg.txt", "--file=msg.txt"]) {
      expect(inspect(`git -C sub commit ${flag}`)).toMatchObject({
        safe: true,
        candidatePaths: ["sub", "sub/msg.txt"],
      });
    }
    expect(inspect("pnpm test && eslint src")).toMatchObject({
      safe: true,
      candidatePaths: expect.arrayContaining(["src"]),
    });
    expect(inspect({ cwd: "sub/.git", command: "echo hi > config" }).safe).toBe(false);
  });

  it("直接実行と env・argv 経由で同じキーとオプションを検査する", () => {
    for (const key of [
      "GIT_CONFIG_PARAMETERS",
      "NODE_OPTIONS",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "PATH",
      "HOME",
      "EDITOR",
      "PAGER",
      "NPM_CONFIG_PREFIX",
      "PYTHONPATH",
      "BASH_ENV",
      "ENV",
      "ci",
      "UNKNOWN",
    ]) {
      for (const prefix of ["", "env ", "CI=1 env -i "]) {
        expect(inspect(`${prefix}${key}=x git status`).safe, key).toBe(false);
      }
    }
    for (const key of [
      "CI",
      "NODE_ENV",
      "TZ",
      "LANG",
      "LC_ALL",
      "LC_CTYPE",
      "NO_COLOR",
      "FORCE_COLOR",
      "TERM",
      "DEBUG",
      "VITEST",
      "JEST_WORKER_ID",
      "RUST_LOG",
      "RUST_BACKTRACE",
      "COLUMNS",
      "LINES",
    ]) {
      expect(inspect({ argv: ["env", `${key}=1`, "git", "status"] }).safe, key).toBe(true);
    }
    expect(inspect({ executable: "git", args: ["branch", "-f", "main"] }).safe).toBe(false);
    expect(inspect({ command: "env", args: ["NODE_OPTIONS=x", "pnpm", "test"] }).safe).toBe(false);
    expect(inspect(["git", "diff", "--out=log"]).safe).toBe(false);
  });
  it("旧データの既定値、継承、上書きと未所属チャットを解決する", () => {
    expect(resolveProjectPermissionMode(undefined)).toBe("standard");
    expect(isPermissionMode("auto")).toBe(false);
    for (const permissionMode of ALL_PERMISSION_MODES) {
      const project = { permissionMode };
      expect(resolveEffectivePermissionMode(project, {})).toBe(permissionMode);
      expect(resolveEffectivePermissionMode(project, { permissionMode: null })).toBe(
        permissionMode,
      );
      expect(resolveEffectivePermissionMode(project, { projectId: CHAT_SCOPE })).toBe("standard");
      for (const override of ALL_PERMISSION_MODES)
        expect(resolveEffectivePermissionMode(project, { permissionMode: override })).toBe(
          override,
        );
    }
  });
  it("設定変更は full のみリモート許可", () => {
    for (const command of ["UpdateProjectSettings", "UpdateThreadPermissionMode"] as const) {
      expect(isCommandAllowedForRemoteScope(command, "supervisor")).toBe(false);
      expect(isCommandAllowedForRemoteScope(command, "full")).toBe(true);
    }
  });
  it("複合コマンドを解析しても PermissionEnvelope は緩和しない", () => {
    const input = {
      command: "CI=1 git status || echo 'a;b' | cat > 'some file' 2>&1",
      cwd: "src",
    };
    expect(inspect(input)).toMatchObject({
      safe: true,
      cwd: "src",
      candidatePaths: expect.arrayContaining(["some file", "a;b"]),
    });
    expect(tokenizeSingleShellFreeCommand(input)).toBeNull();
    expect(matchesExtraAllowedCommands(input, [{ executable: "pnpm", argsPrefix: ["test"] }])).toBe(
      false,
    );
  });
  it("リダイレクト、cd と Git のパスを抽出する", () => {
    expect(inspect("cd src && git -C lib status > ../outside").safe).toBe(false);
    expect(inspect("cd src && git -C lib status > /tmp/out 2>> err < in")).toMatchObject({
      safe: true,
      candidatePaths: expect.arrayContaining([
        "src",
        "src/lib",

        "/tmp/out",
        "src/err",
        "src/in",
      ]),
    });
  });
  it("入力形式と安全なローカル操作を受理する", () => {
    for (const input of [
      ["git", "status"],
      { argv: ["git", "diff"] },
      { cmd: "cat", args: ["a b"] },
      { executable: "git", args: ["log"] },
      { command: ["git", "show"] },
      "env -i CI=1 env -u DEBUG git --no-pager log",
      "git tag -l",
      "rm file.txt",
      "cat a\\ b | grep 'x|y' > /dev/null",
      "git commit -m 'a & b'",
      "git rev-parse HEAD; git ls-files || git status",
      "pnpm --filter web test",
      "npm run build",
      "cargo test",
    ])
      expect(inspect(input), JSON.stringify(input)).toMatchObject({ safe: true });
  });
  it("展開・曖昧な構文・ラッパー・危険操作を拒否する", () => {
    for (const input of [
      "",
      null,
      [],
      { cmd: "ls", command: "curl" },
      { argv: ["git", null] },
      { command: "ls", cwd: "~" },
      "echo $HOME",
      "cat <(ls)",
      "echo >(ls)",
      "echo $(ls)",
      "echo \x60ls\x60",
      "ls\nls",
      "ls\rls",
      "ls\0",
      "cat <<EOF",
      "cat >",
      "ls &",
      "ls |",
      "ls && || pwd",
      "echo 'bad",
      "echo \\",
      "env -S 'curl url'",
      "env -i CI=1 env sudo ls",
      "CI=1 /bin/sh",
      "cd ~",
      "cd ..",
      "cd /work/.git",
      "cd /work/../outside",
      "echo x > ~/file",
      "git -C dir -c color.ui=auto push",
      "git --git-dir a --work-tree=b fetch",
      "git -c alias.ok=!curl ok",
      "git branch -D x",
      "git reset --hard",
      "git config --global x",
      "git config --system x",
      "rm -fr a",
      "rm -R x",
      "rm --recursive x",
      "rm .",
      "rm ~",
      "rm /",
      "rm '*.ts'",
      "rm ?",
      "rm [abc]",
      "find . -exec curl",
      "pnpm i -g a",
      "npm --global install a",
      "npm ping",
      "npm dist-tag add pkg stable",
      "pnpm --filter web publish",
      "yarn global add a",
      "yarn publish",
      "cargo publish",
      "twine upload",
      "git status; curl example",
      "ls | bash",
      "ls || /usr/bin/sudo",
      "PATH=./bin ls",
      "node -e '1'",
      "python -c '1'",
    ])
      expect(inspect(input), JSON.stringify(input)).toMatchObject({ safe: false });
    for (const name of "ln tar unzip ditto cpio pax curl wget ssh scp sftp rsync nc netcat ncat telnet ftp nmap ping dig nslookup sudo su doas chmod chown chgrp launchctl systemctl shutdown reboot halt kill killall pkill diskutil dd mkfs mount umount brew apt apt-get yum dnf pacman docker podman kubectl terraform aws gcloud az gh sh bash zsh fish dash ksh csh tcsh eval exec xargs source .".split(
      " ",
    ))
      expect(inspect(`env CI=1 ${name}`).safe, name).toBe(false);
    for (const sub of "push fetch pull clone remote submodule credential filter-branch gc worktree clean checkout switch restore reset rebase merge cherry-pick revert update-ref prune archive bundle apply am init notes replace bisect".split(
      " ",
    ))
      expect(inspect(`git --no-pager ${sub}`).safe, sub).toBe(false);
  });
});
