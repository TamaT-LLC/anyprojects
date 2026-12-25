import { afterEach, expect, it } from "vitest";
import { resetLocaleForTests } from "../src/i18n/index.js";
import { toolFailureLabel } from "../src/tool-diagnostics.js";

afterEach(() => resetLocaleForTests());
it("旧データを未確認として表示し、通常の中断には拒否を表示しない", () => {
  expect(toolFailureLabel({ status: "failed" })).toBe("Cause unconfirmed");
  resetLocaleForTests("ja");
  expect(toolFailureLabel({ status: "failed", failureAttribution: null })).toBe("原因未確認");
  expect(toolFailureLabel({ status: "cancelled" })).toBeNull();
  expect(
    toolFailureLabel({ status: "cancelled", failureAttribution: { cause: "user_denied" } }),
  ).toBe("ユーザーが拒否しました");
  expect(
    toolFailureLabel({
      status: "failed",
      failureAttribution: { cause: "auto_denied", role: "coordinator", toolKind: "other" },
    }),
  ).toBe("AnyProjects が自動拒否しました（Coordinator、分類 other）");
});
