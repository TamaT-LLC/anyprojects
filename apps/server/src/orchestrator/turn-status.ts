import type { TurnStatus } from "@anyprojects/contracts";

export function isTurnActive(status: TurnStatus): boolean {
  return status === "requested" || status === "dispatched" || status === "streaming";
}
