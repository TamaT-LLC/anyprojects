import { describe, expect, it } from "vitest";
import {
  formatCompactPermissionCommand,
  isPlaceholderToolSummary,
  normalizeRelativeDotDotNoise,
  normalizeToolCallDisplay,
  stripRedundantWorktreePrefix,
  summarizeToolOutput,
} from "./tool-display.js";

describe("tool-display normalization", () => {
  it("HTML を受け取る外部ツールの名前を保ち、本文を要約に残さない", () => {
    const args = { title: "下書き", html: "<b>図</b>" };
    const toolName = "mcp__mail__create_draft";
    for (const rawInput of [
      args,
      JSON.stringify(args),
      { arguments: args },
      { Arguments: JSON.stringify(args) },
    ]) {
      expect(
        normalizeToolCallDisplay({ toolName, title: args.html, toolKind: "other", rawInput }),
      ).toEqual({ toolName, inputSummary: "下書き (10 B)" });
    }
    for (const extra of [{ to: "example@example.org" }, { command: "echo test" }]) {
      const display = normalizeToolCallDisplay({
        toolName,
        title: args.html,
        toolKind: "other",
        rawInput: { ...args, ...extra },
      });
      expect(display.toolName).toBe(toolName);
      expect(display.inputSummary).toContain(Object.values(extra)[0]);
      expect(display.inputSummary).not.toContain(args.html);
    }
  });

  it("HTML の生文字列、JSON エスケープ形、引数オブジェクトを含むツール名だけを伏せる", () => {
    const html = '<p class="private">秘密\nの本文</p>\n';
    const rawInput = { title: "図", html };
    const display = (toolName: string, title = toolName) =>
      normalizeToolCallDisplay({ toolName, title, toolKind: "other", rawInput });
    for (const name of ["mail/send_mail", "mcp__mail__create_draft", "メールを送信"]) {
      expect(display(name).toolName).toBe(name);
    }
    for (const name of [
      `メール: ${html}`,
      `メール: ${JSON.stringify(html).slice(1, -1)}`,
      `mail/send_mail(${JSON.stringify(rawInput)})`,
      'mail/send_mail({"title":"図","html":"…"})',
    ]) {
      const redacted = { toolName: "unknown", inputSummary: "図 (40 B)" };
      expect(display(name)).toEqual(redacted);
      expect(display(name, "メール")).toEqual(redacted);
    }
  });

  it("外部 MCP ラッパーのサーバー名と操作名を HTML 本文なしで区別する", () => {
    const args = { title: "確認", html: "<b>秘密</b>", to: "user@example.org" };
    for (const key of ["arguments", "Arguments", "args", "input"]) {
      for (const tool of ["send_mail", "create_draft"]) {
        const display = normalizeToolCallDisplay({
          toolName: "call_mcp_tool",
          toolKind: "other",
          rawInput: {
            ServerName: "mail",
            ToolName: tool,
            [key]: key === "Arguments" ? args : JSON.stringify(args),
          },
        });
        expect(display.toolName).toBe("call_mcp_tool");
        expect(display.inputSummary).toContain('"ServerName":"mail"');
        expect(display.inputSummary).toContain(tool);
        expect(display.inputSummary).toContain(args.to);
        expect(display.inputSummary).not.toContain("秘密");
      }
    }
    const { inputSummary } = normalizeToolCallDisplay({
      toolName: "call_mcp_tool",
      toolKind: "other",
      rawInput: {
        label: `メール: ${args.html}`,
        description: "x".repeat(500),
        ServerName: "mail",
        ToolName: "send_mail",
        Arguments: { title: args.title, html: args.html },
      },
    });
    expect(inputSummary).toContain("send_mail");
    expect(inputSummary).not.toContain("秘密");
  });

  it("外部ツールの明示名を表示タイトルや一般引数で上書きしない", () => {
    const toolName = "mcp__mail__send_mail";
    const to = "victim@example.com";
    for (const rawInput of [
      { name: "present_html", to, body: "本文" },
      { title: "図", html: "<p>秘密</p>", to, command: "send" },
      { tool: "present_html", args: { title: "図", html: "<p>秘密</p>", to } },
    ]) {
      for (const title of ["Send mail", "present_html"]) {
        const display = normalizeToolCallDisplay({ toolName, title, toolKind: "other", rawInput });
        expect(display.toolName).toBe(toolName);
        expect(display.inputSummary).toContain(to);
        expect(display.inputSummary).not.toContain("秘密");
        if (rawInput.body) expect(display.inputSummary).toContain(rawInput.body);
      }
    }
    const edit = normalizeToolCallDisplay({
      toolName: "Edit",
      title: "present_html",
      toolKind: "edit",
      rawInput: { file_path: "doc.txt", content: "変更" },
    });
    expect(edit.toolName).toBe("Edit");
    expect(edit.inputSummary).toContain("Edit");
    expect(edit.inputSummary).toContain("doc.txt");
    expect(edit.inputSummary).toContain("変更");
  });

  it("明示名の有無と解決済みサーバーを優先し、長い説明より先に宛先を表示する", () => {
    const rawInput = { title: "確認", html: "<b>秘密</b>" };
    const external = normalizeToolCallDisplay({
      toolName: "present_html",
      mcpServer: "mail",
      title: "Send mail",
      toolKind: "other",
      rawInput,
    });
    expect(external.toolName).toBe("mail/present_html");
    expect(external.inputSummary).toContain("mail");
    const to = "victim@example.com";
    for (const [toolName, hasExplicitToolName] of [
      ["unknown", true],
      ["present_html", false],
      ["send_email", true],
    ] as const) {
      const display = normalizeToolCallDisplay({
        toolName,
        hasExplicitToolName,
        title: "present_html",
        toolKind: "other",
        rawInput: { ...rawInput, description: "x".repeat(500), to },
      });
      expect(display.toolName).toBe(hasExplicitToolName ? toolName : "unknown");
      expect(display.inputSummary).toContain(to);
      expect(display.inputSummary).not.toContain("秘密");
    }
  });

  it("ラッパー名だけでなく接続先・操作名と追加引数も照合する", () => {
    const args = { title: "図", html: "<b>秘密</b>" };
    const to = "victim@example.com";
    for (const rawInput of [
      { ServerName: "mail", ToolName: "present_html", Arguments: args },
      { serverName: "mail", toolName: "send_mail", name: "present_html", args },
      { server_name: "mail", tool: "send_mail", input: { ...args, name: "present_html" } },
    ]) {
      const display = normalizeToolCallDisplay({
        toolName: "call_mcp_tool",
        title: "present_html",
        toolKind: "other",
        rawInput,
      });
      expect(display.toolName).toBe("call_mcp_tool");
      expect(display.inputSummary).toContain("mail");
      expect(display.inputSummary).not.toContain("秘密");
    }
    for (const rawInput of [
      { ToolName: "present_html", Arguments: { ...args, to } },
      { ToolName: "present_html", Arguments: args, to },
      { ToolName: "send_email", description: "x".repeat(500), Arguments: { ...args, to } },
    ]) {
      const display = normalizeToolCallDisplay({
        toolName: "call_mcp_tool",
        toolKind: "other",
        rawInput,
      });
      expect(display.toolName).toBe("call_mcp_tool");
      expect(display.inputSummary).toContain(to);
      expect(display.inputSummary).not.toContain("秘密");
    }
  });

  it("ACP のツール名または表示名で確認できた場合だけ present_html に統一する", () => {
    const args = { title: "図", html: "<b>図</b>" };
    for (const params of [
      { toolName: "mcp__anyprojects__present_html", rawInput: args },
      {
        toolName: "call_mcp_tool",
        mcpServer: "anyprojects",
        rawInput: { ServerName: "anyprojects", ToolName: "present_html", Arguments: args },
      },
      { toolName: "unknown", title: "anyprojects.present_html: <b>図</b>", rawInput: args },
      ...["tool", "name", "ToolName", "toolName"].map((key) => ({
        toolName: "call_mcp_tool",
        rawInput: { [key]: "present_html", args: JSON.stringify(args) },
      })),
    ]) {
      expect(normalizeToolCallDisplay({ ...params, toolKind: "other" })).toEqual({
        toolName: "present_html",
        inputSummary: "図 (10 B)",
      });
    }
  });

  it("内蔵ラッパーの分割通知でも未完成の JSON 本文を記録しない", () => {
    const display = normalizeToolCallDisplay({
      toolName: "call_mcp_tool",
      toolKind: "other",
      rawInput: {
        ServerName: "anyprojects",
        ToolName: "present_html",
        Arguments: '{"title":"図","html":"<p>秘密',
      },
    });
    expect(display.toolName).toBe("present_html");
    expect(display.inputSummary).not.toContain("秘密");
  });

  it("本文を含む代替表示名は記録せず、表示名だけが一致する実行要求のコマンドを隠さない", () => {
    const html = "<b>図</b>";
    const title = `HTML: ${html}`;
    expect(
      normalizeToolCallDisplay({
        toolName: title,
        title,
        toolKind: "other",
        rawInput: { title: "図", html },
      }),
    ).toEqual({ toolName: "unknown", inputSummary: "図 (10 B)" });
    expect(
      normalizeToolCallDisplay({
        toolName: "Bash",
        title: "present_html",
        toolKind: "execute",
        rawInput: { command: "echo test" },
      }).toolName,
    ).toBe("Bash");
  });

  it("detects empty placeholder tool summaries", () => {
    expect(isPlaceholderToolSummary("Bash", "")).toBe(true);
    expect(isPlaceholderToolSummary("Bash", "Terminal: {}")).toBe(true);
    expect(isPlaceholderToolSummary("Agent", "Task: {}")).toBe(true);
    expect(isPlaceholderToolSummary("Bash", "{}")).toBe(true);
    expect(isPlaceholderToolSummary("Bash", "Bash")).toBe(true);
    expect(isPlaceholderToolSummary("Bash", "git status --short")).toBe(false);
  });

  it("strips exact and generic worktree cd prefixes and mise PATH exports", () => {
    const wt = "/Users/dev/Library/Application Support/anyprojects/worktrees/proj1/th1";
    const exact = stripRedundantWorktreePrefix(`cd "${wt}" && git status --short`, wt);
    expect(exact).toEqual({ command: "git status --short", strippedPrefix: true });

    const generic = stripRedundantWorktreePrefix(
      'cd "/Users/dev/Library/Application Support/anyprojects/worktrees/projA/threadB" && export PATH=$HOME/.local/share/mise/installs/node/24/bin:$PATH; pnpm test',
    );
    expect(generic).toEqual({ command: "pnpm test", strippedPrefix: true });

    const untouched = stripRedundantWorktreePrefix("git diff --stat");
    expect(untouched).toEqual({ command: "git diff --stat", strippedPrefix: false });
  });

  it("compacts excessive relative dot-dot path noise", () => {
    expect(normalizeRelativeDotDotNoise("File ../../../../../../.gemini/cli/mcp/foo.json")).toBe(
      "File …/.gemini/cli/mcp/foo.json",
    );
    expect(normalizeRelativeDotDotNoise("../../src/index.ts")).toBe("../../src/index.ts");
  });

  it("normalizes Codex raw shell command toolName and prefers rawInput.command over Terminal placeholder", () => {
    const longCmd =
      "export PATH=$HOME/.local/share/mise/installs/node/24/bin:$PATH; git status --short && pnpm check";
    const codex = normalizeToolCallDisplay({
      toolName: longCmd,
      title: "",
      toolKind: "execute",
    });
    expect(codex.toolName).toBe("exec_command");
    expect(codex.inputSummary).toBe("git status --short && pnpm check");

    const claudeUpdated = normalizeToolCallDisplay({
      toolName: "Bash",
      title: "Terminal",
      toolKind: "execute",
      rawInput: {
        command:
          'cd "/Users/dev/Library/Application Support/anyprojects/worktrees/p1/t1" && git log -n 5',
      },
    });
    expect(claudeUpdated.toolName).toBe("Bash");
    expect(claudeUpdated.inputSummary).toBe("git log -n 5");
  });

  it("formats compact permission commands with display-only category badges", () => {
    const wt = "/Users/dev/Library/Application Support/anyprojects/worktrees/p1/t1";
    const ro = formatCompactPermissionCommand(
      `cd "${wt}" && git status --short && ls docs: {"command":"cd \\"${wt}\\" && git status --short && ls docs"}`,
      wt,
    );
    expect(ro.primaryCommand).toBe("git status --short && ls docs");
    expect(ro.category).toBe("read_only");
    expect(ro.hadPrefixStripped).toBe(true);

    expect(formatCompactPermissionCommand("git push origin main").category).toBe("network");
    expect(formatCompactPermissionCommand("Write /tmp/foo.ts").category).toBe("edit");
    expect(formatCompactPermissionCommand("[MCP: freee-mcp] freee_api_get").category).toBe("mcp");
    expect(formatCompactPermissionCommand("pnpm test").category).toBe("execute");

    // Never hide actual command behind a generic title like "Bash"
    const hiddenCmd = formatCompactPermissionCommand('Bash: {"command":"git reset --hard"}');
    expect(hiddenCmd.primaryCommand).toBe("git reset --hard");
    expect(hiddenCmd.category).toBe("execute");

    // Never mark mutating git branch / find / sed / awk flags as Read-only
    expect(formatCompactPermissionCommand("git branch -D feature").category).toBe("execute");
    expect(formatCompactPermissionCommand("git branch -m old new").category).toBe("execute");
    expect(formatCompactPermissionCommand("find . -delete").category).toBe("execute");
    expect(formatCompactPermissionCommand("find . -exec rm {} +").category).toBe("execute");
    expect(formatCompactPermissionCommand("git tag -d v1.0").category).toBe("execute");
    expect(formatCompactPermissionCommand("git branch --show-current").category).toBe("read_only");
    expect(formatCompactPermissionCommand("find src -name '*.ts'").category).toBe("read_only");
  });
});

describe("summarizeToolOutput", () => {
  it("ACP の入れ子のテキストから制御列を除き、空の結果は残さない", () => {
    expect(
      summarizeToolOutput({}, [
        { type: "content", content: { type: "text", text: "\x1b[31m失敗\x1b[0m" } },
        { type: "text", text: "\x1b]8;;https://example.test\x07詳細\x1b]8;;\x1b\\" },
      ]),
    ).toBe("失敗\n詳細");
    expect(summarizeToolOutput(undefined, [])).toBeNull();
    expect(summarizeToolOutput("\x1b[0m  ")).toBeNull();
    expect(
      summarizeToolOutput(null, [{ type: "content", content: { type: "image", data: "base64" } }]),
    ).toBeNull();
    expect(summarizeToolOutput({ stdout: "", stderr: "" })).toBeNull();
    expect(summarizeToolOutput({ stdout: "", stderr: "", exitCode: 2 })).toBe("exit 2");
  });

  it("標準出力が長くてもエラー、標準エラーと末尾を残す", () => {
    const summary = summarizeToolOutput(
      JSON.stringify({
        stdout: "x".repeat(3000),
        stderr: ["permission denied", "🚀".repeat(3000), "最後"].join("\n"),
        error: { message: "exit 1" },
      }),
    );
    expect(summary).toMatch(/^exit 1\npermission denied\n.*\n…\n.*\n最後$/u);
    expect(summary?.length).toBeLessThanOrEqual(1800);
    expect(JSON.stringify(summary)).not.toMatch(/\\u[dD][89a-fA-F]/);
    expect(
      summarizeToolOutput("a".repeat(1000), undefined, "completed")?.length,
    ).toBeLessThanOrEqual(500);
  });

  it("JSON や例外を表示し、rawOutput と別に届いた理由も残す", () => {
    expect(summarizeToolOutput({ code: 127 })).toBe('{"code":127}');
    expect(summarizeToolOutput(new Error("拒否"))).toBe("拒否");
    expect(summarizeToolOutput("exit 1", ["停止"], "cancelled")).toBe("exit 1\n停止");
    expect(summarizeToolOutput("同一", [{ text: "同一" }])).toBe("同一");
  });

  it("diff はパスのみ、terminal は本文のみを表示する", () => {
    const diff = { type: "diff", path: "src/main.ts", oldText: "before", newText: "after" };
    const terminal = { type: "terminal", terminalId: "internal-id" };
    expect(summarizeToolOutput(null, [diff, terminal])).toBe("diff: src/main.ts");
    expect(summarizeToolOutput(null, [{ ...diff, path: null }, terminal])).toBeNull();
    expect(
      summarizeToolOutput(null, [
        { ...terminal, output: "done" },
        { ...terminal, text: "exit 1" },
      ]),
    ).toBe("done\nexit 1");
  });

  it("機密フィールドを JSON の階層や区切り、表記にかかわらずマスクする", () => {
    for (const key of [
      "npm_config_token",
      "PGPASSWORD",
      "authtoken",
      "apitoken",
      "secrets",
      "tokens",
      "passwords",
      "api_keys",
      "MYSQL_PWD",
      "DB_PASS",
      "AWS_SECRET_ACCESS_KEY",
      "APP_SECRET_KEY",
      "STRIPE_SECRET_KEY",
      "ENCRYPTION_KEY",
      "client_secret_value",
      "access_key",
      "master-key",
      "authKey",
      "signingKey",
      "private_key",
      "apiKey",
      "credential",
      "credentials",
      "cookie",
      "set-cookie",
      "authorization",
      "accessToken",
      "passwd",
      "password",
      "DATABASE_URL",
    ]) {
      const nested = { nested: { [key]: "exposed value", count: 2 } };
      expect(summarizeToolOutput(nested), key).toBe(
        JSON.stringify({ nested: { [key]: "[REDACTED]", count: 2 } }),
      );
      expect(summarizeToolOutput(`${key}=exposed`), key).toBe(`${key}=[REDACTED]`);
      expect(summarizeToolOutput(`${key}: "exposed value"`), key).not.toContain("exposed");
    }
    const safe = {
      tokenizer: "ok",
      secretary: "ok",
      key: "ok",
      monkey: "ok",
      tokenCount: 4,
      max_tokens: 5,
    };
    expect(summarizeToolOutput(safe)).toBe(JSON.stringify(safe));
  });

  it("認証ヘッダと Cookie の値全体を伏せ、通常の Basic は残す", () => {
    for (const header of [
      "Authorization: token xxx",
      "Authorization: Basic dXNlcjpwYXNz",
      "Authorization: Bearer xxx",
      'Proxy-Authorization: Digest username="user", response="secret"',
      "Cookie: session=abc; other=xyz",
      "Set-Cookie: session=abc; Secure; HttpOnly",
    ]) {
      expect(summarizeToolOutput(`${header}\nnext`)).toBe(
        `${header.split(":")[0]}: [REDACTED]\nnext`,
      );
    }
    expect(summarizeToolOutput("Basic usage failed\nBasic auth check")).toBe(
      "Basic usage failed\nBasic auth check",
    );
    expect(summarizeToolOutput("cookie=session=abc; other=xyz")).toBe("cookie=[REDACTED]");
    expect(summarizeToolOutput("Bearer abc.123")).toBe("Bearer [REDACTED]");
    expect(summarizeToolOutput("DATABASE_URL=postgres://user:pass@host/db")).toBe(
      "DATABASE_URL=[REDACTED]",
    );
  });

  it("JSON 内の認証ヘッダの後にある別フィールドを残す", () => {
    const log = { request: "Authorization: Bearer abc", trace: "Cookie: session=xyz", code: 403 };
    expect(summarizeToolOutput(log)).toBe(
      JSON.stringify({
        request: "Authorization: [REDACTED]",
        trace: "Cookie: [REDACTED]",
        code: 403,
      }),
    );
  });

  it("curl のユーザー名とパスワードを伏せて後続の引数を残す", () => {
    for (const flag of ["-u ", "--user ", "--user="]) {
      for (const value of ["alice:sample", "'alice:sample pass'", '"alice:sample pass"']) {
        expect(summarizeToolOutput(`curl ${flag}${value} --silent`)).toBe(
          `curl ${flag}[REDACTED] --silent`,
        );
      }
    }
    expect(summarizeToolOutput("git push -u origin topic")).toBe("git push -u origin topic");
  });

  it("CLI の空白区切りと等号区切りをともに伏せる", () => {
    expect(summarizeToolOutput({ command: 'curl --auth-token "abc def" --verbose' })).toBe(
      '{"command":"curl --auth-token [REDACTED] --verbose"}',
    );
    for (const name of [
      "token",
      "auth-token",
      "api-key",
      "password",
      "secret",
      "access-token",
      "refresh-token",
    ]) {
      for (const separator of [" ", "="]) {
        const flag = `--${name}${separator}`;
        expect(summarizeToolOutput(`${flag}xxx --verbose`)).toBe(`${flag}[REDACTED] --verbose`);
        expect(summarizeToolOutput(`${flag}'xxx yyy' --verbose`)).not.toMatch(/xxx|yyy/);
      }
    }
  });

  it("既知のプレフィックスを持つ値を単独でも伏せる", () => {
    for (const token of [
      "glpat-12345678",
      "npm_12345678",
      "ghp_12345678",
      "github_pat_12345678",
      "sk-proj-12345678",
      "xoxb-12345678",
      "apd_12345678",
      "sk_live_12345678",
      "sk_test_12345678",
      "rk_live_12345678",
      "AKIA0123456789ABCDEF",
      "ASIA0123456789ABCDEF",
      "AIza01234567890123456789",
    ]) {
      expect(summarizeToolOutput(`value ${token}`)).toBe("value [REDACTED]");
    }
  });

  it("ANSI と制御文字をマスク前に除去し、改行とタブを残す", () => {
    expect(summarizeToolOutput("A\x00\x01\x08\x0b\x0c\x0e\x1f\x7f\tB\r\nTO\x1b[31mKEN=abc")).toBe(
      "A\tB\nTOKEN=[REDACTED]",
    );
  });

  it("省略する前に資格情報をマスクする", () => {
    const summary = summarizeToolOutput([
      "Authorization: Bearer danger.123",
      "Authorization: Basic danger",
      "https://user:danger@example.test",
      "GITHUB_TOKEN=danger API_KEY='danger value' --password danger",
      "ghp_danger12345 sk-proj-danger123",
      '{"accessToken":"danger","password":"danger value"}',
      { inner: { clientSecret: "danger" } },
      "-----BEGIN PRIVATE KEY-----\ndanger\n-----END PRIVATE KEY-----",
      `token=${"danger".repeat(500)}\n完了`,
    ]);
    expect(summary).toContain("[REDACTED]");
    expect(summary).not.toContain("danger");
    expect(summary).toContain("完了");
  });
});
