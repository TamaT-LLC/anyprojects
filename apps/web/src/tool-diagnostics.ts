import type { ToolCallItem } from "@anyprojects/contracts";
import { t } from "./i18n/index.js";

export function toolFailureLabel(
  call: Pick<ToolCallItem, "status" | "failureAttribution">,
): string | null {
  const a = call.failureAttribution;
  if (
    call.status !== "failed" &&
    !(call.status === "cancelled" && (a?.cause === "user_denied" || a?.cause === "auto_denied"))
  )
    return null;
  switch (a?.cause) {
    case "user_denied":
      return t("Denied by user");
    case "startup_failed":
      return t("MCP server failed to start");
    case "execution_error":
      return t("Tool execution error");
    case "auto_denied": {
      const reason =
        a.policyReason === "deny_secret"
          ? t("Protected secret")
          : a.policyReason === "deny_attachment_boundary"
            ? t("Attachment boundary")
            : a.policyReason === "read_only"
              ? t("Read-only access")
              : a.role === "coordinator"
                ? "Coordinator"
                : a.role === "worker"
                  ? "Worker"
                  : t("Permission policy");
      return t("Auto-denied by AnyProjects ({p0}, kind: {p1})", {
        p0: reason,
        p1: a.toolKind ?? "—",
      });
    }
    default:
      return t("Cause unconfirmed");
  }
}
