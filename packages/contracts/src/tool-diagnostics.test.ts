import { expect, it } from "vitest";
import { formatSanitizedToolDiagnostic, type ToolFailureAttribution } from "./tool-diagnostics.js";

it("許可された診断項目だけをコピーする", () => {
  const input = {
    toolName: "mcp_anyprojects_finish",
    attribution: {
      toolName: "mcp_anyprojects_finish",
      cause: "auto_denied",
      policyReason: "deny_coordinator",
      role: "coordinator",
      engine: "antigravity",
      toolKind: "other",
      mcpServer: "anyprojects",
    },
    rawInput: "apl_123",
    rawOutput: "Bearer abc",
    outputSummary: "/Users/a",
    inputSummary: "Cookie: abc",
    prompt: "秘密",
    env: { KEY: "abc" },
    headers: { Authorization: "abc" },
  } as const;
  expect(formatSanitizedToolDiagnostic(input)).toBe(
    "cause: auto_denied\nreason: deny_coordinator\nengine: antigravity\nrole: coordinator\ntoolName: mcp_anyprojects_finish\nclassification: other\nmcpServer: anyprojects",
  );
});
it.each([
  "Bearer abc",
  "apl_abcdef",
  "X-API-Key",
  "Cookie: abc",
  "/Users/user/file",
  "C:\\project\\a",
  "cat --env",
  "run\nheader",
  "a".repeat(65),
  "HOME_DIR",
  "ghp_123",
  "x;env",
])("不正な識別子 %s を全項目から除外する", (value) => {
  const attribution = {
    toolName: value,
    cause: value,
    policyReason: value,
    engine: value,
    role: value,
    toolKind: value,
    mcpServer: value,
  } as ToolFailureAttribution;
  expect(formatSanitizedToolDiagnostic({ attribution })).toBe(
    "cause: unconfirmed\ntoolName: unknown",
  );
});

it("明示名がない場合はタイトルも先頭語もコピーしない", () => {
  const unnamed = {
    hasExplicitToolName: false,
    title: "curl -H 'Authorization: Bearer secret' /Users/me/file",
    toolName: "curl",
    attribution: { cause: "unconfirmed" as const },
  };
  expect(formatSanitizedToolDiagnostic(unnamed)).toBe("cause: unconfirmed\ntoolName: unknown");
});
