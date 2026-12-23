import { describe, expect, it } from "vitest";
import { requestsPrivilegeEscalation } from "./permission-envelope.js";
import { authorizeDecisionResolution, authorizePermissionResolution } from "./remote.js";

describe("特権コマンドの位置判定", () => {
  it.each([
    "sudo id",
    "/usr/bin/sudoedit file",
    "doas id",
    "su -",
    "/usr/bin/pkexec app",
    "X=1 Y='a b' s'ud'o id",
    '"/usr/bin/su"do id',
    "s\\udo id",
    "su\\\ndo id",
    ...[";", "&", "&&", "|", "||", "|&", "\n"].map((op) => `true ${op} sudo id`),
    "(sudo id)",
    "{ sudo id; }",
    "echo $(sudo id)",
    "echo `sudo id`",
    "cat <(sudo id)",
    "tee >(doas id)",
    'echo "$(echo $(sudo id))"',
    'echo "`sudo id`"',
    "if sudo id; then :; fi",
    "if :; then sudo id; fi",
    "while sudo id; do :; done",
    "until :; do sudo id; done",
    "! sudo id",
    "sh <<'EOF'\nsudo id\nEOF",
    "bash -s <<-EOF\n\tsudo id\n\tEOF",
    "sh <<< 'sudo id'",
    "cat <<< 'sudo id' | sh",
    'cat <<< "sudo id" |& bash',
    "cat <<< 'sudo id' | cat | env bash -s",
    "cat <<< 'echo ok' | sh <<EOF\nsudo id\nEOF",
    "sh <<< 'echo ok' <<EOF\nsudo id\nEOF",
    "sh <<EOF <<< 'sudo id'\necho ok\nEOF",
    "sh <<A <<B\necho ok\nA\nsudo id\nB",
    "sh <<< 'sudo id' 3<<EOF\necho ok\nEOF",
    "sh 3<<< 'sudo id' <&3",
    "cat <<EOF | sh 3<<< 'echo ok'\nsudo id\nEOF",
    ...["|", "|&"].flatMap((pipe) => [
      `cat <<< 'sudo id' ${pipe}\nsh`,
      `cat <<< 'sudo id' ${pipe} (sh)`,
      `cat <<< 'sudo id' ${pipe} { sh; }`,
      `cat <<EOF ${pipe} (sh)\nsudo id\nEOF`,
      `cat <<EOF ${pipe} { sh; }\nsudo id\nEOF`,
      `cat <<EOF ${pipe}\nsudo id\nEOF\nsh`,
    ]),
    "2>/dev/null sudo id",
    "env -i -u X -C /tmp VAR=x /bin/sudo id",
    "env -S 'sudo id'",
    "env -S '-i sudo id'",
    "sh <<EOF | cat\nsudo id\nEOF",
    "cat <<EOF | sh\nsudo id\nEOF",
    "cat <<'EOF' | bash\nsudo id\nEOF",
    "cat <<EOF |& sh\nsudo id\nEOF",
    "cat <<EOF | cat | env bash -s | cat; echo done\nsudo id\nEOF",
    "cat <<EOF\n$(sudo id)\nEOF",
    "xargs -I {} sudo id",
    "find . -exec echo {} \\; -exec sudo id {} \\;",
    "env --split-string='sudo id'",
    "command -- sudo id",
    "exec -a alias sudo id",
    "builtin command sudo id",
    "nohup sudo id",
    "nice -n 2 sudo id",
    "ionice -c 2 -n 4 sudo id",
    "time -p sudo id",
    "timeout -k 1 10 sudo id",
    "stdbuf -oL sudo id",
    "setsid sudo id",
    "caffeinate -t 5 sudo id",
    "xargs -0 -n 1 sudo id",
    ...["--replace", "--replace={}", "-i", "-i{}", "--eof", "-e", "--max-lines", "-l"].map(
      (option) => `xargs ${option} sudo id`,
    ),
    "watch -n 1 'sudo id'",
    "unbuffer sudo id",
    "script -q -c 'sudo id' /dev/null",
    "script -q /dev/null sudo id",
    "script /dev/null sudo id",
    "script -t 1 /dev/null sudo id",
    "script -t -c 'sudo id' /tmp/out",
    "script /tmp/out -c 'sudo id'",
    "script /tmp/out --command 'sudo id'",
    "script /tmp/out --command='sudo id'",
    "script --command='sudo id' /tmp/out",
    ...[
      "-euo pipefail -c",
      "-oe pipefail -c",
      "+o pipefail -c",
      "-eO extglob -c",
      "+O extglob -c",
      "--init-file x -c",
      "-oc pipefail",
      "-co pipefail",
      "-ec -o pipefail",
      "-euo pipefail -c --",
      "-euo pipefail -c -",
      "-oO pipefail extglob -c",
      "-euo pipefail --command",
    ].map((options) => `bash ${options} 'sudo id'`),
    ...["exec", "execdir", "ok", "okdir"].map((action) => `find . -${action} sudo id {} \\;`),
    ...["sh", "bash", "zsh", "dash", "ksh", "fish"].map(
      (shell) => `${shell} -lc 'echo x; sudo id'`,
    ),
    "eval 'sudo id'",
    "env --unknown arg /bin/sudo",
    `${"eval ".repeat(6)}echo sudo`,
    `echo ${"x".repeat(16384)} sudo`,
    `echo ${"あ".repeat(6000)} sudo`,
  ])("検出 %s", (input) => expect(requestsPrivilegeEscalation(input)).toBe(true));
  it.each([
    "grep sudo",
    "time -p grep sudo",
    "env --unknown ./su-tool",
    "cat <<'EOF'\n$(sudo id)\nEOF",
    "echo {sudo}",
    'echo "sudo x"',
    "echo '$(sudo id)'",
    "echo `echo sudo`",
    "echo \\$(echo ok)",
    "which sudo",
    "man sudo",
    "command -v sudo",
    "command -V sudo",
    "brew install sudo",
    "./su-tool",
    "sudoers",
    "echo /usr/bin/sudo",
    "echo ok # sudo id",
    "cat <<'EOF'\nsudo id\nEOF",
    "cat <<EOF | grep sudo\nsudo id\nEOF",
    "cat <<< 'sudo id' | grep sudo",
    "cat <<< 'sudo id' | sh <<EOF\necho ok\nEOF",
    "sh <<EOF <<< 'echo ok'\nsudo id\nEOF",
    "sh <<A <<B\nsudo id\nA\necho ok\nB",
    "sh <<< 'sudo id' 0<<EOF\necho ok\nEOF",
    "cat <<EOF |\nsudo id\nEOF\ngrep sudo",
    "cat <<< 'sudo id'; (sh)",
    "cat <<< 'sudo id' && { sh; }",
    "cat <<< 'sudo id' |\ngrep sudo",
    "cat <<< 'sudo id' | (grep sudo); sh",
    "cat <<< 'sudo id' | { grep sudo; }; sh",
    "cat <<EOF | (grep sudo); sh\nsudo id\nEOF",
    "cat <<EOF | { grep sudo; }; sh\nsudo id\nEOF",
    ...[";", "&&", "||", "&", "\n"].map((op) => `cat <<< 'sudo id' ${op} sh`),
    "cat <<< 'sudo id' | grep x && cat | bash",
    "cat <<< 'sudo id' | bash -c 'echo ok'",
    ...[";", "&&", "||", "&"].map((op) => `cat <<EOF ${op} sh\nsudo id\nEOF`),
    "cat <<EOF | grep x && cat | bash\nsudo id\nEOF",
    "bash -euo pipefail -c 'echo sudo'",
    "bash -oc pipefail 'echo sudo'",
    "bash -ec -o pipefail 'echo sudo'",
    "bash -euo pipefail -c -- 'echo sudo'",
    "bash --init-file x -c 'echo sudo'",
    "script /tmp/out -c 'echo sudo'",
    "script --command='echo sudo' /tmp/out",
    "script /tmp/out --command='echo sudo'",
    "script /dev/null echo sudo",
    ...["--replace", "--replace=sudo", "-i", "-isudo", "--eof", "-e", "--max-lines", "-l"].map(
      (option) => `xargs ${option} echo sudo`,
    ),
    "sh -c 'grep sudo'",
    "env FOO=sudo echo ok",
    "exec -a sudo echo ok",
    "find . -name sudo",
    `echo ${"x".repeat(16385)}`,
  ])("引数やデータを除外 %s", (input) => expect(requestsPrivilegeEscalation(input)).toBe(false));
  it("全コマンド欄を検査し、コマンドがない場合だけタイトルを使う", () => {
    for (const key of ["command", "CommandLine", "cmd", "argv", "executable"]) {
      expect(requestsPrivilegeEscalation({ [key]: "/bin/bash", args: ["-c", "sudo id"] })).toBe(
        true,
      );
      expect(requestsPrivilegeEscalation({ [key]: ["sudo", "id"] })).toBe(true);
    }
    expect(requestsPrivilegeEscalation({ command: "ls", cmd: "sudo id" })).toBe(true);
    expect(requestsPrivilegeEscalation(["bash", "-lc", "sudo id"])).toBe(true);
    expect(requestsPrivilegeEscalation({ command: "bash -lc", args: ["true && sudo id"] })).toBe(
      true,
    );
    expect(requestsPrivilegeEscalation({ executable: "env", args: "-i sudo id" })).toBe(true);
    expect(requestsPrivilegeEscalation({ command: "echo", args: ["a'b; sudo id"] })).toBe(false);
    expect(requestsPrivilegeEscalation(["echo", "sudo id"])).toBe(false);
    expect(requestsPrivilegeEscalation({ command: "ls" }, "sudo id")).toBe(false);
    expect(
      requestsPrivilegeEscalation({
        description: "sudo",
        prompt: "sudo",
        content: "sudo",
        path: "sudo",
      }),
    ).toBe(false);
    expect(requestsPrivilegeEscalation({ path: "test" }, "sudo id")).toBe(true);
  });
});

it("supervisor は特権要求を個別に拒否できるが、承認と Decision 経由の解決はできない", () => {
  for (const scope of ["local", "full", "supervisor"] as const) {
    expect(
      authorizePermissionResolution({ scope, privileged: true, decision: "approved" }).allowed,
    ).toBe(scope !== "supervisor");
    expect(
      authorizePermissionResolution({ scope, privileged: true, decision: "denied" }).allowed,
    ).toBe(true);
    expect(authorizePermissionResolution({ scope, decision: "approved" }).allowed).toBe(true);
    expect(
      authorizeDecisionResolution({
        scope,
        kind: "permission",
        decisionReason: "privileged_command",
      }).allowed,
    ).toBe(scope !== "supervisor");
  }
});
