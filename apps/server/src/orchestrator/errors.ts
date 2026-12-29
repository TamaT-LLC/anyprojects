export type OrchestratorErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "INVALID_TURN_TRANSITION"
  | "INVALID_STATE"
  | "THREAD_BUSY"
  | "FORBIDDEN"
  | "VERSION_CONFLICT"
  | "INVALID_PROFILE"
  | "NO_ROUTE"
  | "NO_INDEPENDENT_REVIEWER"
  | "STALE_REVIEW_AUTHOR_HISTORY"
  | "ESCALATION_EXHAUSTED"
  | "REPAIR_DECISION_PENDING";

export class OrchestratorError extends Error {
  readonly code: OrchestratorErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: OrchestratorErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "OrchestratorError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}
