import { expect, it } from "vitest";
import { computeFinalTurnDisposition } from "./domain.js";

it("背景判定は宣言と事実の下限を守る", () => {
  for (const triggerKind of ["user", "inbox", "subscription"] as const)
    for (const trustLevel of ["trusted", "untrusted"] as const)
      for (const terminalStatus of ["completed", "failed", "interrupted"] as const)
        for (const declared of [null, "silent", "briefing"] as const)
          for (const interruptedByUserMessage of [true, false])
            for (const hasPendingInterrupt of [true, false])
              for (const hasAdvisoryProposal of [true, false]) {
                const result = computeFinalTurnDisposition(declared, {
                  triggerKind,
                  trustLevel,
                  terminalStatus,
                  interruptedByUserMessage,
                  hasPendingInterrupt,
                  hasAdvisoryProposal,
                });
                const silent =
                  declared === "silent" &&
                  trustLevel === "trusted" &&
                  !hasAdvisoryProposal &&
                  (terminalStatus === "completed" || interruptedByUserMessage);
                expect(result).toBe(
                  triggerKind === "user"
                    ? null
                    : hasPendingInterrupt
                      ? "interrupt"
                      : silent
                        ? "silent"
                        : "briefing",
                );
              }
});
