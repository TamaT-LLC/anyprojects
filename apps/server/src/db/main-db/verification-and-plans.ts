import {
  mapDecisionRow,
  mapExecutionPlanNodeRow,
  mapExecutionPlanRow,
  mapIntegrationTrainRow,
  mapReviewVerdictRow,
  mapRoutingOutcomeRow,
  mapVerificationRunRow,
  mapVerificationSpecRow,
  mapWorkspaceVerificationRunRow,
  type RawDecisionRow,
  type RawExecutionPlanNodeRow,
  type RawExecutionPlanRow,
  type RawIntegrationTrainRow,
  type RawRepositoryVerificationSpecRow,
  type RawReviewVerdictRow,
  type RawRoutingOutcomeRow,
  type RawVerificationRunRow,
  type RawWorkspaceVerificationRunRow,
} from "../phase7-rows.js";
import type { DbReader } from "./connection.js";
import {
  CHAT_SCOPE,
  type Decision,
  type DecisionKind,
  type DecisionStatus,
  type ExecutionPlan,
  type ExecutionPlanNode,
  type IntegrationTrain,
  type IntegrationTrainStatus,
  type RepositoryVerificationSpec,
  type ReviewVerdict,
  type RoutingOutcome,
  type VerificationRun,
  type VerificationRunStatus,
  type WorkspaceVerificationRun,
  type WorkspaceVerificationStatus,
} from "./contracts.js";

export function listInflightVerificationRuns(db: DbReader): VerificationRun[] {
  const rows = db
    .prepareRead(
      `SELECT *
       FROM verification_runs
       WHERE status IN ('queued', 'awaiting_approval', 'running')
       ORDER BY started_at ASC`,
    )
    .all() as RawVerificationRunRow[];
  return rows.map(mapVerificationRunRow);
}

export function listPendingPermissionDecisions(db: DbReader): Decision[] {
  const rows = db
    .prepareRead(
      `SELECT *
       FROM decisions
       WHERE kind = 'permission' AND status = 'pending'
       ORDER BY created_at ASC`,
    )
    .all() as RawDecisionRow[];
  return rows.map(mapDecisionRow);
}

export function listPendingElicitationDecisions(db: DbReader): Decision[] {
  const rows = db
    .prepareRead(
      `SELECT *
       FROM decisions
       WHERE kind = 'question' AND reason = 'elicitation' AND status = 'pending'
       ORDER BY created_at ASC`,
    )
    .all() as RawDecisionRow[];
  return rows.map(mapDecisionRow);
}

export function getDecision(db: DbReader, id: string): Decision | null {
  const row = db.prepareRead(`SELECT * FROM decisions WHERE id = ?`).get(id) as
    | RawDecisionRow
    | undefined;
  return row ? mapDecisionRow(row) : null;
}

export type DecisionFilter =
  | string
  | null
  | {
      readonly projectId?: string | null;
      readonly threadId?: string;
      readonly status?: DecisionStatus;
      readonly kind?: DecisionKind;
    };

export function listDecisions(db: DbReader, filter?: DecisionFilter): Decision[] {
  const opts =
    filter === undefined
      ? {}
      : typeof filter === "string" || filter === null
        ? { projectId: filter === CHAT_SCOPE ? null : filter }
        : filter;

  const clauses: string[] = [];
  const params: unknown[] = [];

  if (opts.projectId !== undefined) {
    if (opts.projectId === null || opts.projectId === CHAT_SCOPE) {
      clauses.push(`project_id IS NULL`);
    } else {
      clauses.push(`project_id = ?`);
      params.push(opts.projectId);
    }
  }
  if (opts.threadId !== undefined) {
    clauses.push(`thread_id = ?`);
    params.push(opts.threadId);
  }
  if (opts.status !== undefined) {
    clauses.push(`status = ?`);
    params.push(opts.status);
  }
  if (opts.kind !== undefined) {
    clauses.push(`kind = ?`);
    params.push(opts.kind);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepareRead(`SELECT * FROM decisions ${where} ORDER BY created_at ASC`)
    .all(...params) as RawDecisionRow[];
  return rows.map(mapDecisionRow);
}

export function getVerificationRun(db: DbReader, id: string): VerificationRun | null {
  const row = db.prepareRead(`SELECT * FROM verification_runs WHERE id = ?`).get(id) as
    | RawVerificationRunRow
    | undefined;
  return row ? mapVerificationRunRow(row) : null;
}

export type VerificationRunFilter =
  | string
  | {
      readonly projectId?: string;
      readonly repoId?: string;
      readonly threadId?: string;
      readonly status?: VerificationRunStatus;
    };

export function listVerificationRuns(
  db: DbReader,
  filter?: VerificationRunFilter,
): VerificationRun[] {
  const opts =
    filter === undefined ? {} : typeof filter === "string" ? { projectId: filter } : filter;

  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.projectId !== undefined) {
    clauses.push(`project_id = ?`);
    params.push(opts.projectId);
  }
  if (opts.repoId !== undefined) {
    clauses.push(`repo_id = ?`);
    params.push(opts.repoId);
  }
  if (opts.threadId !== undefined) {
    clauses.push(`thread_id = ?`);
    params.push(opts.threadId);
  }
  if (opts.status !== undefined) {
    clauses.push(`status = ?`);
    params.push(opts.status);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepareRead(`SELECT * FROM verification_runs ${where} ORDER BY started_at ASC`)
    .all(...params) as RawVerificationRunRow[];
  return rows.map(mapVerificationRunRow);
}

export function getRepositoryVerificationSpec(
  db: DbReader,
  repoId: string,
): RepositoryVerificationSpec | null {
  const row = db
    .prepareRead(`SELECT * FROM repository_verification_specs WHERE repo_id = ?`)
    .get(repoId) as RawRepositoryVerificationSpecRow | undefined;
  return row ? mapVerificationSpecRow(row) : null;
}

export function listRepositoryVerificationSpecs(
  db: DbReader,
  projectId?: string,
): RepositoryVerificationSpec[] {
  const rows = (
    projectId
      ? db
          .prepareRead(
            `SELECT * FROM repository_verification_specs WHERE project_id = ? ORDER BY updated_at ASC`,
          )
          .all(projectId)
      : db.prepareRead(`SELECT * FROM repository_verification_specs ORDER BY updated_at ASC`).all()
  ) as RawRepositoryVerificationSpecRow[];
  return rows.map(mapVerificationSpecRow);
}

export function listReviewVerdicts(db: DbReader, projectId?: string): ReviewVerdict[] {
  const rows = (
    projectId
      ? db
          .prepareRead(`SELECT * FROM review_verdicts WHERE project_id = ? ORDER BY created_at ASC`)
          .all(projectId)
      : db.prepareRead(`SELECT * FROM review_verdicts ORDER BY created_at ASC`).all()
  ) as RawReviewVerdictRow[];
  return rows.map(mapReviewVerdictRow);
}

export function getExecutionPlan(db: DbReader, id: string): ExecutionPlan | null {
  const row = db.prepareRead(`SELECT * FROM execution_plans WHERE id = ?`).get(id) as
    | RawExecutionPlanRow
    | undefined;
  return row ? mapExecutionPlanRow(row) : null;
}

export function listExecutionPlans(db: DbReader, projectId?: string): ExecutionPlan[] {
  const rows = (
    projectId
      ? db
          .prepareRead(`SELECT * FROM execution_plans WHERE project_id = ? ORDER BY created_at ASC`)
          .all(projectId)
      : db.prepareRead(`SELECT * FROM execution_plans ORDER BY created_at ASC`).all()
  ) as RawExecutionPlanRow[];
  return rows.map(mapExecutionPlanRow);
}

export function listExecutionPlanNodes(db: DbReader, planId?: string): ExecutionPlanNode[] {
  const rows = (
    planId
      ? db
          .prepareRead(`SELECT * FROM execution_plan_nodes WHERE plan_id = ? ORDER BY rowid ASC`)
          .all(planId)
      : db.prepareRead(`SELECT * FROM execution_plan_nodes ORDER BY rowid ASC`).all()
  ) as RawExecutionPlanNodeRow[];
  return rows.map(mapExecutionPlanNodeRow);
}

export function listRoutingOutcomes(db: DbReader, projectId?: string): RoutingOutcome[] {
  const rows = (
    projectId
      ? db
          .prepareRead(
            `SELECT * FROM routing_outcomes WHERE project_id = ? ORDER BY recorded_at ASC`,
          )
          .all(projectId)
      : db.prepareRead(`SELECT * FROM routing_outcomes ORDER BY recorded_at ASC`).all()
  ) as RawRoutingOutcomeRow[];
  return rows.map(mapRoutingOutcomeRow);
}

export function getIntegrationTrain(db: DbReader, id: string): IntegrationTrain | null {
  const row = db.prepareRead(`SELECT * FROM integration_trains WHERE id = ?`).get(id) as
    | RawIntegrationTrainRow
    | undefined;
  return row ? mapIntegrationTrainRow(row) : null;
}

export type IntegrationTrainFilter =
  | string
  | {
      readonly projectId?: string;
      readonly repoId?: string;
      readonly planId?: string;
      readonly status?: IntegrationTrainStatus;
    };

export function listIntegrationTrains(
  db: DbReader,
  filter?: IntegrationTrainFilter,
): IntegrationTrain[] {
  const opts =
    filter === undefined ? {} : typeof filter === "string" ? { projectId: filter } : filter;
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.projectId !== undefined) {
    clauses.push(`project_id = ?`);
    params.push(opts.projectId);
  }
  if (opts.repoId !== undefined) {
    clauses.push(`repo_id = ?`);
    params.push(opts.repoId);
  }
  if (opts.planId !== undefined) {
    clauses.push(`plan_id = ?`);
    params.push(opts.planId);
  }
  if (opts.status !== undefined) {
    clauses.push(`status = ?`);
    params.push(opts.status);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepareRead(`SELECT * FROM integration_trains ${where} ORDER BY created_at ASC`)
    .all(...params) as RawIntegrationTrainRow[];
  return rows.map(mapIntegrationTrainRow);
}

export function listInflightIntegrationTrains(db: DbReader): IntegrationTrain[] {
  const rows = db
    .prepareRead(
      `SELECT * FROM integration_trains WHERE status IN ('queued', 'running') ORDER BY created_at ASC`,
    )
    .all() as RawIntegrationTrainRow[];
  return rows.map(mapIntegrationTrainRow);
}

export function getWorkspaceVerificationRun(
  db: DbReader,
  id: string,
): WorkspaceVerificationRun | null {
  const row = db.prepareRead(`SELECT * FROM workspace_verification_runs WHERE id = ?`).get(id) as
    | RawWorkspaceVerificationRunRow
    | undefined;
  return row ? mapWorkspaceVerificationRunRow(row) : null;
}

export type WorkspaceVerificationRunFilter =
  | string
  | {
      readonly projectId?: string;
      readonly threadId?: string;
      readonly status?: WorkspaceVerificationStatus;
    };

export function listWorkspaceVerificationRuns(
  db: DbReader,
  filter?: WorkspaceVerificationRunFilter,
): WorkspaceVerificationRun[] {
  const opts =
    filter === undefined ? {} : typeof filter === "string" ? { projectId: filter } : filter;
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.projectId !== undefined) {
    clauses.push(`project_id = ?`);
    params.push(opts.projectId);
  }
  if (opts.threadId !== undefined) {
    clauses.push(`thread_id = ?`);
    params.push(opts.threadId);
  }
  if (opts.status !== undefined) {
    clauses.push(`status = ?`);
    params.push(opts.status);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepareRead(`SELECT * FROM workspace_verification_runs ${where} ORDER BY started_at ASC`)
    .all(...params) as RawWorkspaceVerificationRunRow[];
  return rows.map(mapWorkspaceVerificationRunRow);
}

export function listInflightWorkspaceVerificationRuns(db: DbReader): WorkspaceVerificationRun[] {
  const rows = db
    .prepareRead(
      `SELECT * FROM workspace_verification_runs
       WHERE status IN ('queued', 'awaiting_approval', 'running')
       ORDER BY started_at ASC`,
    )
    .all() as RawWorkspaceVerificationRunRow[];
  return rows.map(mapWorkspaceVerificationRunRow);
}
