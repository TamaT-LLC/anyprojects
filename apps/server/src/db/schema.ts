/** プロジェクトとチャットの整理状態は、Worker の実行状態と別に保存する。 */
export const LIBRARY_COLUMNS = {
  library_status:
    "TEXT NOT NULL DEFAULT 'active' CHECK (library_status IN ('active','archived','trashed'))",
  library_changed_at: "INTEGER NOT NULL DEFAULT 0",
  library_version: "INTEGER NOT NULL DEFAULT 0",
};
const LIBRARY_COLUMNS_SQL = Object.entries(LIBRARY_COLUMNS)
  .map(([column, type]) => `${column} ${type}`)
  .join(",\n  ");

export const PROJECT_PERMISSION_SQL =
  "TEXT NOT NULL DEFAULT 'standard' CHECK (permission_mode IN ('standard','auto_worktree','auto_trusted'))";
export const THREAD_PERMISSION_SQL =
  "TEXT CHECK (permission_mode IS NULL OR permission_mode IN ('standard','auto_worktree','auto_trusted'))";

export const THREAD_COLUMNS_SQL = `
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  chat_context_start INTEGER NOT NULL DEFAULT 0,
  repo_id TEXT REFERENCES project_repositories(id),
  role TEXT NOT NULL CHECK (role IN ('coordinator', 'worker', 'chat')),
  origin TEXT NOT NULL CHECK (origin IN ('primary', 'spawned', 'btw', 'fork', 'arena')),
  arena_group_id TEXT,
  parent_thread_id TEXT,
  fork_from_seq INTEGER,
  title TEXT NOT NULL,
  preferred_engine TEXT NOT NULL,
  preferred_model TEXT,
  preferred_effort TEXT,
  status TEXT NOT NULL CHECK (status IN (
    'idle', 'queued', 'running', 'awaiting_permission',
    'reminded', 'needs_input', 'blocked', 'completed', 'failed', 'archived'
  )),
  permission_mode ${THREAD_PERMISSION_SQL},
  queued_prompt_json TEXT,
  startup_json TEXT,
  read_only INTEGER NOT NULL DEFAULT 0,
 additional_write_repo_ids_json TEXT,
  requires_worktree INTEGER NOT NULL DEFAULT 0,
  requires_detached_worktree INTEGER NOT NULL DEFAULT 0,
  routing_json TEXT,
  used_families_json TEXT,
  remind_at INTEGER,
  remind_note TEXT,scheduled_by TEXT,
  finish_summary TEXT,
  finish_next_steps TEXT,
  latest_checkpoint_summary TEXT,
  latest_checkpoint_ref TEXT,
  conflict_thread_ids_json TEXT NOT NULL DEFAULT '[]',
  repair_attempts_since_user INTEGER NOT NULL DEFAULT 0,
  pending_verification_turn_id TEXT,
  plan_id TEXT,
  plan_node_id TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ${LIBRARY_COLUMNS_SQL},
  CHECK (role = 'chat' OR project_id IS NOT NULL)`;

export const TURNS_COLUMNS_SQL = `
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  engine_session_id TEXT REFERENCES engine_sessions(id),
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN (
    'user', 'inbox', 'handover', 'subscription', 'finish_nudge',
    'verification_repair', 'coordinator_steer'
  )),
  trust_level TEXT NOT NULL CHECK (trust_level IN ('trusted', 'untrusted')),
  status TEXT NOT NULL CHECK (status IN ('requested', 'dispatched', 'streaming', 'completed', 'failed', 'interrupted')),
  ordinal INTEGER,
  preamble_blob_sha256 TEXT REFERENCES blobs(sha256),
  start_checkpoint_ref TEXT,
  attention_json TEXT,
  end_checkpoint_ref TEXT,
  error_kind TEXT,
  error_detail TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  execution_engine TEXT,
  execution_model TEXT,
  execution_effort TEXT`;

export const DECISIONS_COLUMNS_SQL = `
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  thread_id TEXT REFERENCES threads(id),
  kind TEXT NOT NULL CHECK (kind IN (
    'plan_approval', 'permission', 'question', 'adopt',
    'repair_exhausted', 'failover', 'context_proposal'
  )),
  status TEXT NOT NULL CHECK (status IN ('pending', 'resolved', 'superseded', 'expired')),
  trust_level TEXT NOT NULL DEFAULT 'trusted' CHECK (trust_level IN ('trusted', 'untrusted')),
  source_ref_id TEXT NOT NULL,
  risk_level TEXT CHECK (risk_level IS NULL OR risk_level IN ('low', 'medium', 'high', 'critical')),
  reason TEXT,
  question TEXT NOT NULL,
  options_json TEXT NOT NULL,
  recommended_option_id TEXT,
  evidence_json TEXT,
  blocking_scope_json TEXT NOT NULL,
  default_on_idle TEXT NOT NULL DEFAULT 'hold_blocked_continue_others',
  chosen_option_id TEXT,
  response_note TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  CHECK (project_id IS NOT NULL OR (kind IN ('permission', 'question') AND thread_id IS NOT NULL))`;

export const PHASE7_TABLES_SQL = `
-- 9. Phase 7: Repository Verification Specs & Immutable Evidence Ledger
CREATE TABLE IF NOT EXISTS repository_verification_specs (
  repo_id TEXT PRIMARY KEY REFERENCES project_repositories(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  commands_json TEXT NOT NULL DEFAULT '[]',
  surface_globs_json TEXT NOT NULL,
  test_globs_json TEXT NOT NULL,
  artifact_globs_json TEXT,
  spec_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS verification_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_id TEXT NOT NULL REFERENCES project_repositories(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  turn_id TEXT REFERENCES turns(id),
  checkpoint_ref TEXT NOT NULL,
  base_ref TEXT,
  base_target TEXT CHECK (base_target IS NULL OR base_target IN ('local', 'remote')),
  base_sha TEXT,
  head_tree_hash TEXT,
  merged_tree_hash TEXT,
  verified_commit_sha TEXT,
  spec_hash TEXT NOT NULL,
  requested_scope TEXT NOT NULL CHECK (requested_scope IN ('contract_partial', 'full_adoptable')),
  adoptable INTEGER NOT NULL DEFAULT 0 CHECK (adoptable IN (0, 1)),
  executed_command_ids_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'awaiting_approval', 'running', 'passed', 'failed', 'rejected', 'unmergeable', 'error', 'interrupted'
  )),
  failure_kind TEXT CHECK (failure_kind IN ('command_exit', 'timeout', 'signal', 'locked_tests_touched')),
  exit_code INTEGER,
  failed_command_id TEXT,
  error_kind TEXT,
  log_blob_sha256 TEXT REFERENCES blobs(sha256),
  log_digest TEXT,
  surface_touched INTEGER NOT NULL DEFAULT 0,
  upstream_locked_tests_touched INTEGER NOT NULL DEFAULT 0,
  touched_surface_paths_json TEXT NOT NULL DEFAULT '[]',
  test_delta_json TEXT NOT NULL DEFAULT '{}',
  conflicting_files_json TEXT NOT NULL DEFAULT '[]',
  sandbox_mode TEXT CHECK (sandbox_mode IN ('os_sandbox', 'human_approved_unsandboxed')),
  env_fingerprint TEXT,
  red_green_proof_json TEXT,
  harvest_warnings_json TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  CHECK (
    status NOT IN ('passed', 'failed', 'unmergeable')
    OR (base_sha IS NOT NULL AND head_tree_hash IS NOT NULL)
  ),
  CHECK (
    adoptable = 0
    OR (status = 'passed' AND requested_scope = 'full_adoptable' AND merged_tree_hash IS NOT NULL AND upstream_locked_tests_touched = 0)
  )
);

CREATE TABLE IF NOT EXISTS review_verdicts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_id TEXT REFERENCES project_repositories(id),
  reviewer_thread_id TEXT NOT NULL REFERENCES threads(id),
  target_thread_id TEXT NOT NULL REFERENCES threads(id),
  target_tree_hash TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('approve', 'request_changes', 'comment')),
  independence TEXT NOT NULL CHECK (independence IN ('independent', 'degraded')),
  reviewer_family TEXT NOT NULL,
  summary TEXT NOT NULL,
  findings_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);

-- 10. Phase 7 / 7.5: Unified Decision Queue (@chats NULL project_id supported) & Static Execution Plans
CREATE TABLE IF NOT EXISTS decisions (${DECISIONS_COLUMNS_SQL}
);

CREATE TABLE IF NOT EXISTS execution_plans (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  coordinator_thread_id TEXT NOT NULL REFERENCES threads(id),
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  template TEXT NOT NULL CHECK (template IN ('custom', 'parallel_implement', 'contract_separated')),
  status TEXT NOT NULL CHECK (status IN (
    'awaiting_approval', 'running', 'blocked', 'completed', 'cancelled'
  )),
  permission_envelope_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  plan_version INTEGER NOT NULL DEFAULT 1 CHECK (plan_version IN (1, 2)),
  hold INTEGER NOT NULL DEFAULT 0,
  linked_pr_urls_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS execution_plan_nodes (
  plan_id TEXT NOT NULL REFERENCES execution_plans(id),
  node_id TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('contract', 'implement', 'audit')),
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  repo_id TEXT NOT NULL REFERENCES project_repositories(id),
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  scope_hints_json TEXT NOT NULL DEFAULT '[]',
  lock_upstream_tests INTEGER NOT NULL DEFAULT 0,
  locked_test_paths_json TEXT NOT NULL DEFAULT '[]',
  requested_slot TEXT,
  assigned_thread_id TEXT REFERENCES threads(id),
  status TEXT NOT NULL CHECK (status IN (
    'pending', 'ready', 'running', 'verifying', 'verified', 'blocked', 'failed', 'cancelled'
  )),
  verified_run_id TEXT REFERENCES verification_runs(id),
  pending_repair_run_id TEXT REFERENCES verification_runs(id),
  proof_mode TEXT CHECK (proof_mode IS NULL OR proof_mode IN ('standard', 'red_green')),
  repro_command_ids_json TEXT,
  synthesized_for_node_id TEXT,
  max_review_rounds INTEGER,
  review_repair_remaining INTEGER,
  rejected_head_tree_hashes_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (plan_id, node_id)
);

-- Phase 7 record-only table (source for Phase 8 routing recommendations)
CREATE TABLE IF NOT EXISTS routing_outcomes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_id TEXT,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  slot TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  family TEXT NOT NULL,
  first_pass_verified INTEGER,
  repair_attempts INTEGER NOT NULL DEFAULT 0,
  final_verified INTEGER,
  adopted INTEGER NOT NULL DEFAULT 0,
  arena_group_id TEXT,
  recorded_at INTEGER NOT NULL,
  actual_model TEXT,
  actual_effort TEXT,
  review_reject_count INTEGER NOT NULL DEFAULT 0,
  source TEXT,
  first_pass_reviewed INTEGER,
  final_review_verdict TEXT,
  target_tree_hash TEXT,
  review_cycle_json TEXT
);

-- 11. Phase 8: Ephemeral Integration Trains & Non-Git Workspace Verification Runs
CREATE TABLE IF NOT EXISTS integration_trains (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_id TEXT NOT NULL REFERENCES project_repositories(id),
  plan_id TEXT,
  target_node_id TEXT,
  members_json TEXT NOT NULL DEFAULT '[]',
  base_ref TEXT,
  base_sha TEXT,
  combined_tree_hash TEXT,
  verified_commit_sha TEXT,
  verification_run_id TEXT,
  spec_hash TEXT NOT NULL,
  adoptable INTEGER NOT NULL DEFAULT 0 CHECK (adoptable IN (0, 1)),
  conflicting_thread_id TEXT,
  conflicting_files_json TEXT NOT NULL DEFAULT '[]',
  pr_url TEXT,
  adopted_commit TEXT,
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'running', 'passed', 'failed', 'unmergeable', 'error', 'interrupted', 'adopted', 'cancelled'
  )),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_verification_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  turn_id TEXT REFERENCES turns(id),
  manifest_sha256 TEXT NOT NULL,
  file_count INTEGER NOT NULL,
  total_bytes INTEGER NOT NULL,
  commands_json TEXT NOT NULL DEFAULT '[]',
  executed_command_ids_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'awaiting_approval', 'running', 'passed', 'failed', 'rejected', 'error', 'interrupted'
  )),
  exit_code INTEGER,
  failed_command_id TEXT,
  log_blob_sha256 TEXT REFERENCES blobs(sha256),
  log_digest TEXT,
  sandbox_mode TEXT CHECK (sandbox_mode IS NULL OR sandbox_mode IN ('os_sandbox', 'human_approved_unsandboxed')),
  harvest_warnings_json TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);

-- 12. Phase 9: Media Artifacts Metadata (Binary bytes live in <dataDir>/media/<ab>/<sha256>)
CREATE TABLE IF NOT EXISTS media_artifacts (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  repo_id TEXT REFERENCES project_repositories(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('turn', 'repository_verification', 'workspace_verification')),
  source_id TEXT NOT NULL,
  command_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'video', 'audio')),
  relative_path TEXT NOT NULL,
  label TEXT,
  mime_type TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  duration_ms INTEGER,
  trust_level TEXT NOT NULL CHECK (trust_level IN ('trusted', 'untrusted')),
  availability TEXT NOT NULL DEFAULT 'available' CHECK (availability IN ('available', 'evicted')),
  created_at INTEGER NOT NULL
);

-- 13. ACP Form Elicitations (AskUserQuestion / request_user_input / MCP form elicitation)
CREATE TABLE IF NOT EXISTS elicitations (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  turn_id TEXT NOT NULL REFERENCES turns(id),
  engine_generation INTEGER NOT NULL,
  acp_request_id TEXT NOT NULL,
  tool_call_id TEXT,
  source_kind TEXT NOT NULL CHECK (source_kind IN (
    'ask_user_question', 'user_input', 'mcp_elicitation', 'dialog', 'other'
  )),
  delivery TEXT NOT NULL CHECK (delivery IN ('sync', 'async')),
  trust_level TEXT NOT NULL CHECK (trust_level IN ('trusted', 'untrusted')),
  subscription_id TEXT,
  message TEXT NOT NULL,
  requested_schema_json TEXT NOT NULL,
  has_secret_field INTEGER NOT NULL DEFAULT 0 CHECK (has_secret_field IN (0, 1)),
  has_freeform_field INTEGER NOT NULL DEFAULT 0 CHECK (has_freeform_field IN (0, 1)),
  auto_resolution_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled', 'expired')),
  delivery_status TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'delivered', 'unconfirmed', 'failed')),
  response_action TEXT CHECK (response_action IS NULL OR response_action IN ('accept', 'decline', 'cancel')),
  response_content_json TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);`;

export const PHASE7_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_verification_runs_thread
  ON verification_runs(thread_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_verification_runs_tree
  ON verification_runs(repo_id, merged_tree_hash, spec_hash, adoptable);
CREATE INDEX IF NOT EXISTS idx_review_verdicts_target
  ON review_verdicts(target_thread_id, target_tree_hash);
CREATE INDEX IF NOT EXISTS idx_decisions_project_pending
  ON decisions(project_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_decisions_thread_pending
  ON decisions(thread_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_integration_trains_project
  ON integration_trains(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_integration_trains_plan
  ON integration_trains(plan_id, target_node_id);
CREATE INDEX IF NOT EXISTS idx_integration_trains_inflight
  ON integration_trains(status, created_at) WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS idx_workspace_verification_runs_thread
  ON workspace_verification_runs(thread_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_verification_runs_project
  ON workspace_verification_runs(project_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_media_artifacts_thread_created
  ON media_artifacts(thread_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_media_artifacts_source
  ON media_artifacts(source_kind, source_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_media_artifacts_sha256_avail
  ON media_artifacts(sha256, availability);
CREATE INDEX IF NOT EXISTS idx_elicitations_thread_created
  ON elicitations(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_elicitations_pending_thread
  ON elicitations(thread_id, created_at) WHERE status = 'pending';`;

export const ENGINE_SESSIONS_SQL = `CREATE TABLE IF NOT EXISTS engine_sessions (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  engine TEXT NOT NULL,
  model TEXT,
  account_id TEXT NOT NULL DEFAULT 'default',
  acp_session_id TEXT,
  generation INTEGER NOT NULL,
  synced_through_seq INTEGER NOT NULL DEFAULT 0,
  contract_version_injected INTEGER,
  context_version_injected INTEGER,
  cli_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'expired', 'crashed', 'closed')),
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_engine_sessions_gen ON engine_sessions(thread_id, generation);`;

export const MAIN_DB_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS avatar_assets (
 id TEXT PRIMARY KEY, sha256 TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
 byte_length INTEGER NOT NULL, vrm_version TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS avatar_slots (
 slot_key TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES avatar_assets(id) ON DELETE CASCADE,
 updated_at INTEGER NOT NULL
);

-- 1. Event Sourcing & Outbox Core
CREATE TABLE IF NOT EXISTS command_receipts (
  command_id TEXT PRIMARY KEY,
  command_type TEXT NOT NULL,
  result_seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS event_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  repo_id TEXT,
  aggregate_kind TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  event_version INTEGER NOT NULL DEFAULT 1,
  command_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_event_log_project_seq ON event_log(project_id, seq);

CREATE TABLE IF NOT EXISTS blobs (
  sha256 TEXT PRIMARY KEY,
  byte_length INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  content BLOB NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  effect_type TEXT NOT NULL,
  idempotency_class TEXT NOT NULL CHECK (idempotency_class IN ('idempotent', 'at-most-once')),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'done', 'failed', 'abandoned')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox(status, created_seq);

-- 2. Projects & Multi-Repository Projections
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  default_coordinator_engine TEXT NOT NULL,
  default_worker_engine TEXT NOT NULL,
  auto_failover_enabled INTEGER NOT NULL DEFAULT 0,
  max_concurrent_workers INTEGER NOT NULL DEFAULT 4,
  max_autonomous_turns INTEGER NOT NULL DEFAULT 0,
  worktree_setup_script TEXT,
  worktree_copy_paths TEXT NOT NULL DEFAULT '[]',
  routing_preset TEXT NOT NULL DEFAULT 'balanced',
  require_independent_review INTEGER NOT NULL DEFAULT 1,
  slot_profile_overrides_json TEXT,
  slot_route_overrides_json TEXT,
  engine_account_overrides_json TEXT,
  auto_repair_enabled INTEGER NOT NULL DEFAULT 0,
  permission_mode ${PROJECT_PERMISSION_SQL},
  max_repair_attempts INTEGER NOT NULL DEFAULT 2 CHECK (max_repair_attempts BETWEEN 1 AND 3),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ${LIBRARY_COLUMNS_SQL}
);

CREATE TABLE IF NOT EXISTS pending_v21_wakeups (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS project_repositories (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  root_path TEXT NOT NULL,
  checkout_identity TEXT,
 shared_write INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'git',
  default_base_branch TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 1,
  attached INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS pr_review_guides (
  repo_id TEXT NOT NULL REFERENCES project_repositories(id) ON DELETE CASCADE,
  repo_slug TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  pr_url TEXT NOT NULL,
  guide_json TEXT,
  guide_attempt_id TEXT,
  head_sha TEXT,
  base_sha TEXT,
  merge_base_sha TEXT,
  base_ref_name TEXT,
  generated_at INTEGER,
  attempt_id TEXT,
  attempt_status TEXT CHECK (attempt_status IN ('generating','failed','interrupted')),
  attempt_error TEXT,
  attempt_started_at INTEGER,
  PRIMARY KEY (repo_id, repo_slug, pr_number)
);

-- 3. Threads, Worktrees, Engine Sessions & Turns
CREATE TABLE IF NOT EXISTS threads (${THREAD_COLUMNS_SQL}
);

CREATE TABLE IF NOT EXISTS thread_worktrees (
  thread_id TEXT NOT NULL REFERENCES threads(id),
  repo_id TEXT NOT NULL REFERENCES project_repositories(id),
  worktree_path TEXT NOT NULL,
  branch_name TEXT,
  base_branch TEXT NOT NULL,
  base_remote_ref TEXT,
  base_commit TEXT NOT NULL,
  PRIMARY KEY (thread_id, repo_id)
);

${ENGINE_SESSIONS_SQL}

CREATE TABLE IF NOT EXISTS turns (${TURNS_COLUMNS_SQL}
);

-- 4. Timeline Items & Permissions
CREATE TABLE IF NOT EXISTS prompt_attachments (
 id TEXT PRIMARY KEY, project TEXT NOT NULL, thread TEXT NOT NULL, meta TEXT NOT NULL,
 hash TEXT NOT NULL, size INTEGER NOT NULL, updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachment_hash ON prompt_attachments(hash);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  turn_id TEXT NOT NULL REFERENCES turns(id),
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'thought')),
  status TEXT NOT NULL CHECK (status IN ('streaming', 'complete', 'interrupted')),
  text TEXT NOT NULL DEFAULT '',
  ordinal INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_thread_ord ON messages(thread_id, ordinal);

CREATE TABLE IF NOT EXISTS html_artifacts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  untrusted INTEGER NOT NULL DEFAULT 0 CHECK (untrusted IN (0,1)),
  kind TEXT NOT NULL DEFAULT 'html' CHECK (kind IN ('html','interactive')),
  surface_id TEXT,
  revision INTEGER,
  schema_json TEXT,
  submitted_revision INTEGER,
  ordinal INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS surface_drafts (
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  surface_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  base_revision INTEGER NOT NULL,
  draft_version INTEGER NOT NULL,
  values_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (thread_id, surface_id)
);
CREATE INDEX IF NOT EXISTS idx_html_artifacts_thread_ord ON html_artifacts(thread_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_html_artifacts_turn ON html_artifacts(turn_id);
CREATE INDEX IF NOT EXISTS idx_html_artifacts_sha256 ON html_artifacts(sha256);

CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  turn_id TEXT NOT NULL REFERENCES turns(id),
  acp_tool_call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  tool_kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
  input_summary TEXT NOT NULL,
  output_summary TEXT,
  failure_attribution_json TEXT,
  output_blob_sha256 TEXT REFERENCES blobs(sha256),
  ordinal INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS privileged_commands (
 operation_id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL,
 thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
 status TEXT NOT NULL CHECK(status IN ('awaiting_approval','approved','denied','started','finished','cancelled','expired','interrupted')),
 summary_json TEXT NOT NULL,
 stdout_summary TEXT,
 stderr_summary TEXT
);
CREATE TABLE IF NOT EXISTS permissions (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  turn_id TEXT NOT NULL REFERENCES turns(id),
  engine_generation INTEGER NOT NULL,
  acp_request_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  tool_kind TEXT NOT NULL,
  input_summary TEXT NOT NULL,
  privileged INTEGER NOT NULL DEFAULT 0 CHECK (privileged IN (0,1)),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'cancelled', 'expired')),
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  trust_level TEXT CHECK (trust_level IN ('trusted', 'untrusted')),
  origin TEXT,
  subscription_id TEXT,
  escalation_reason_json TEXT
);

-- 5. Coordinator Durable Inbox
CREATE TABLE IF NOT EXISTS coordinator_inbox (
 trigger_json TEXT,
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  kind TEXT NOT NULL CHECK (kind IN (
    'user_message', 'worker_finished', 'worker_failed', 'worker_question',
    'btw_spawned', 'btw_finished', 'conflict', 'context_proposal', 'subscription', 'reminder'
  )),
  ref_id TEXT NOT NULL,
  ref_rev INTEGER NOT NULL DEFAULT 0,
  wakes INTEGER NOT NULL DEFAULT 1,
  trust_level TEXT NOT NULL DEFAULT 'trusted',
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'superseded')),
  delivered_turn_id TEXT REFERENCES turns(id),
  created_seq INTEGER NOT NULL,
  summary TEXT
);
CREATE INDEX IF NOT EXISTS idx_inbox_pending ON coordinator_inbox(thread_id, status, created_seq);

-- 6. Shared Task Board & Shared Context
CREATE TABLE IF NOT EXISTS work_requests (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  data_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_work_requests_project ON work_requests(project_id);
CREATE TABLE IF NOT EXISTS coordinator_prompt_intakes (
  user_message_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  data_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_prompt_intakes_project ON coordinator_prompt_intakes(project_id);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  assigned_thread_id TEXT REFERENCES threads(id),
  arena_group_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'in_progress', 'review', 'merged', 'cancelled')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS task_prs (
  task_id TEXT NOT NULL REFERENCES tasks(id),
  repo_id TEXT NOT NULL REFERENCES project_repositories(id),
  pr_url TEXT NOT NULL,
  PRIMARY KEY (task_id, repo_id)
);

CREATE TABLE IF NOT EXISTS shared_context_docs (
  project_id TEXT NOT NULL REFERENCES projects(id),
  doc_name TEXT NOT NULL CHECK (doc_name IN ('goal', 'architecture', 'decisions', 'discoveries')),
  version INTEGER NOT NULL DEFAULT 1,
  sections_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, doc_name)
);

CREATE TABLE IF NOT EXISTS shared_context_entries (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  doc_name TEXT NOT NULL CHECK (doc_name IN ('decisions', 'discoveries')),
  author_role TEXT NOT NULL,
  source_thread_id TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  retired_reason TEXT,
  absorbed_into TEXT,
  retired_at_version INTEGER,
  version_added INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS shared_context_curations (
 project_id TEXT NOT NULL REFERENCES projects(id),
 proposal_id TEXT NOT NULL,
 proposal_json TEXT NOT NULL,
 status TEXT NOT NULL,
 applied_version INTEGER,
 record_json TEXT,
 PRIMARY KEY(project_id,proposal_id)
);

CREATE TABLE IF NOT EXISTS shared_context_proposals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  worker_thread_id TEXT NOT NULL REFERENCES threads(id),
  target_doc TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected')),
  created_at INTEGER NOT NULL
);

-- 7. Subscriptions & Subprocess Reaper Tracking
CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK (source IN ('github_pr', 'github_ci', 'slack', 'cron')),
  config_json TEXT NOT NULL,
  cursor_state_json TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  trust_level TEXT NOT NULL DEFAULT 'untrusted' CHECK (trust_level IN ('trusted', 'untrusted')),
  last_triggered_at INTEGER,
  last_error TEXT,
  dedupe_accepted_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_project ON subscriptions(project_id);

-- Phase 5: accepted subscription trigger dedupe keys (one inbox item per external event)
CREATE TABLE IF NOT EXISTS subscription_trigger_dedupe (
  subscription_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  inbox_item_id TEXT NOT NULL,
  triggered_at INTEGER NOT NULL,
  event_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (subscription_id, dedupe_key)
);

-- Phase 5 & 6: paired remote devices (token hashes and/or P-256 E2EE public keys).
CREATE TABLE IF NOT EXISTS device_tokens (
  id TEXT PRIMARY KEY,
  device_name TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('supervisor', 'full')),
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  auth_method TEXT NOT NULL DEFAULT 'token' CHECK (auth_method IN ('token', 'e2ee_key')),
  public_key_spki TEXT,
  public_key_fingerprint TEXT,
  route_hint_key_hex TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  last_used_at INTEGER,
  revoked_at INTEGER
);

-- Phase 6: per-device push notification subscriptions (deleted on revoke or relay 410).
CREATE TABLE IF NOT EXISTS device_push_subscriptions (
  device_id TEXT NOT NULL REFERENCES device_tokens(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
  push_token TEXT NOT NULL,
  privacy_mode TEXT NOT NULL DEFAULT 'summary' CHECK (privacy_mode IN ('summary', 'redacted')),
  filter_json TEXT NOT NULL,
  app_version TEXT,
  relay_url TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, push_token)
);

-- Tracks the latest active pairing (device_id) that registered or unregistered an OS push token,
-- so delayed RegisterPushSubscription frames from an older pairing cannot resurrect notifications
-- after a newer pairing disabled/unregistered push notifications.
CREATE TABLE IF NOT EXISTS push_token_claims (
  push_token TEXT PRIMARY KEY,
  owner_device_id TEXT NOT NULL REFERENCES device_tokens(id) ON DELETE CASCADE,
  updated_at INTEGER NOT NULL
);

-- Phase 6: companion transport & sleep-prevention configuration (all transports default OFF).
CREATE TABLE IF NOT EXISTS companion_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  lan_enabled INTEGER NOT NULL DEFAULT 0,
  tailscale_enabled INTEGER NOT NULL DEFAULT 0,
  cloudflared_enabled INTEGER NOT NULL DEFAULT 0,
  cloudflared_mode_json TEXT NOT NULL DEFAULT '{"kind":"quick"}',
  sleep_policy TEXT NOT NULL DEFAULT 'ac_only' CHECK (sleep_policy IN ('ac_only', 'always', 'off')),
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS processes (
  pid INTEGER PRIMARY KEY,
  pgid INTEGER NOT NULL,
  start_time TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  recorded_at INTEGER NOT NULL
);

-- 8. Phase 4: Arenas, Engine Circuit Breakers, Failover Suggestions & /btw Chips
CREATE TABLE IF NOT EXISTS arenas (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_id TEXT REFERENCES project_repositories(id),
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  context_version INTEGER NOT NULL,
  context_snapshot_sha256 TEXT,
  source_thread_id TEXT NOT NULL,
  source_seq INTEGER NOT NULL,
  engines_json TEXT NOT NULL,
  worker_thread_ids_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'ready', 'adopted', 'discarded')),
  winner_thread_id TEXT,
  dedup_key TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ${LIBRARY_COLUMNS_SQL}
);

CREATE TABLE IF NOT EXISTS engine_circuits (
  engine TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('closed', 'open', 'half_open')),
  consecutive_quota_errors INTEGER NOT NULL DEFAULT 0,
  opened_at INTEGER,
  cooldown_until INTEGER,
  last_error TEXT,
  limit_kind TEXT CHECK (limit_kind IS NULL OR limit_kind IN ('quota', 'rate_limit', 'overloaded')),
  provider_resets_at INTEGER
);

-- Non-durable runtime telemetry table for per-turn model token usage (kept outside event_log)
CREATE TABLE IF NOT EXISTS turn_token_usage (
  turn_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (turn_id, engine, model)
);

CREATE TABLE IF NOT EXISTS failover_suggestions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  failed_engine TEXT NOT NULL,
  suggested_engine TEXT,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'dismissed')),
  trust_level TEXT CHECK (trust_level IN ('trusted', 'untrusted')),
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE TABLE IF NOT EXISTS btw_chips (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  worker_thread_id TEXT NOT NULL REFERENCES threads(id),
  title TEXT NOT NULL,
  read_only INTEGER NOT NULL DEFAULT 0,
  engine TEXT,
  status TEXT,
  ordinal INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_btw_chips_thread_ord ON btw_chips(thread_id, ordinal);

CREATE TABLE IF NOT EXISTS pending_worker_launches (
  worker_thread_id TEXT PRIMARY KEY REFERENCES threads(id),
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  base_branch TEXT,
  base_remote_ref TEXT,
  from_commit TEXT,
  reason TEXT NOT NULL CHECK (reason IN ('queued', 'untrusted_approval')),
  permission_id TEXT,
  btw_meta_json TEXT,
  created_at INTEGER NOT NULL
);

${PHASE7_TABLES_SQL}
`;

/**
 * Secondary performance indexes created after legacy column migrations so older
 * databases receive newly-added columns before index creation runs.
 */
export const BLOB_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_turns_preamble_blob ON turns(preamble_blob_sha256);
CREATE INDEX IF NOT EXISTS idx_tool_calls_output_blob ON tool_calls(output_blob_sha256);
CREATE INDEX IF NOT EXISTS idx_verification_runs_log_blob ON verification_runs(log_blob_sha256);
CREATE INDEX IF NOT EXISTS idx_workspace_verification_runs_log_blob ON workspace_verification_runs(log_blob_sha256);
CREATE INDEX IF NOT EXISTS idx_arenas_context_blob ON arenas(context_snapshot_sha256);
CREATE INDEX IF NOT EXISTS idx_projects_trash_age ON projects(library_changed_at,id) WHERE library_status='trashed';
CREATE INDEX IF NOT EXISTS idx_arenas_trash_age ON arenas(library_changed_at,id) WHERE library_status='trashed';
CREATE INDEX IF NOT EXISTS idx_threads_retention_project ON threads(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_threads_retention_arena ON threads(arena_group_id) WHERE arena_group_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_threads_archive_age ON threads(updated_at) WHERE status='archived';
CREATE INDEX IF NOT EXISTS idx_threads_trash_age ON threads(library_changed_at) WHERE library_status='trashed';
CREATE INDEX IF NOT EXISTS idx_tool_calls_retention ON tool_calls(thread_id) WHERE output_blob_sha256 IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_blobs_created_sha ON blobs(created_at, sha256);
CREATE INDEX IF NOT EXISTS idx_command_receipts_created ON command_receipts(created_at);
`;

export const MAIN_DB_INDEXES_SQL = `
${BLOB_INDEXES_SQL}
-- Event log: partial covering index for global circuit events (zero write cost for normal events)
CREATE INDEX IF NOT EXISTS idx_event_log_circuit_seq
  ON event_log(seq) WHERE event_type = 'EngineCircuitUpdated';
-- Event log: unified (event_type, project_id, seq) index covering both project-scoped and global
-- event_type lookups (conflicts, PRs, violations, shared context latest version, autonomous loop,
-- failover history, and arena command receipts)
CREATE INDEX IF NOT EXISTS idx_event_log_type_project_seq
  ON event_log(event_type, project_id, seq);

-- Projection table indexes matching hot snapshot, summary, recovery, and EventSink queries
CREATE INDEX IF NOT EXISTS idx_project_repos_project
  ON project_repositories(project_id, is_primary);
CREATE INDEX IF NOT EXISTS idx_turn_token_usage_recorded_engine
  ON turn_token_usage(recorded_at, engine);
CREATE INDEX IF NOT EXISTS idx_turns_started_at_session
  ON turns(started_at, engine_session_id);
-- Replace legacy idx_threads_project_created with active-only covering index for snapshot joins
-- and active-thread queries (both project-scoped and CHAT_SCOPE project_id IS NULL).
DROP INDEX IF EXISTS idx_threads_project_created;
CREATE INDEX IF NOT EXISTS idx_threads_active_project_created
  ON threads(project_id, created_at, id) WHERE library_status = 'active';
CREATE INDEX IF NOT EXISTS idx_threads_active_created
  ON threads(created_at) WHERE library_status = 'active';
CREATE INDEX IF NOT EXISTS idx_threads_hidden_chats
  ON threads(library_changed_at DESC) WHERE role = 'chat' AND library_status <> 'active';
CREATE INDEX IF NOT EXISTS idx_threads_coordinators
  ON threads(project_id, id) WHERE role = 'coordinator';
CREATE INDEX IF NOT EXISTS idx_pending_worker_launches_project
  ON pending_worker_launches(project_id);
CREATE INDEX IF NOT EXISTS idx_outbox_active_worktree_project
  ON outbox(project_id, effect_type)
  WHERE status IN ('pending', 'processing')
    AND effect_type IN ('CREATE_WORKTREE', 'REMOVE_WORKTREE', 'RUN_MERGE_TREE');
CREATE INDEX IF NOT EXISTS idx_turns_thread_started
  ON turns(thread_id, started_at);
CREATE INDEX IF NOT EXISTS idx_messages_reply ON messages(turn_id) WHERE role='assistant' AND status='complete';
CREATE INDEX IF NOT EXISTS idx_turns_reply ON turns(thread_id, COALESCE(ended_at,started_at)) WHERE status='completed';
CREATE INDEX IF NOT EXISTS idx_turns_thread_latest
  ON turns(thread_id, COALESCE(ordinal, -1), started_at);
CREATE INDEX IF NOT EXISTS idx_turns_engine_session
  ON turns(engine_session_id) WHERE engine_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_turns_inflight
  ON turns(started_at) WHERE status IN ('requested', 'dispatched', 'streaming');
CREATE INDEX IF NOT EXISTS idx_messages_streaming_thread
  ON messages(thread_id) WHERE status = 'streaming';
CREATE INDEX IF NOT EXISTS idx_messages_user_thread_ord
  ON messages(thread_id, ordinal, id) WHERE role = 'user';
CREATE INDEX IF NOT EXISTS idx_tool_calls_thread_ord
  ON tool_calls(thread_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_tool_calls_running_thread
  ON tool_calls(thread_id) WHERE status = 'running';
CREATE UNIQUE INDEX IF NOT EXISTS idx_privileged_commands_active ON privileged_commands(thread_id)
 WHERE status IN ('awaiting_approval','approved','started');
CREATE INDEX IF NOT EXISTS idx_permissions_thread_created
  ON permissions(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_permissions_pending_thread
  ON permissions(thread_id, created_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_btw_chips_worker_ord
  ON btw_chips(worker_thread_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_tasks_project_created
  ON tasks(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_assigned_thread
  ON tasks(assigned_thread_id) WHERE assigned_thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_shared_ctx_entries_project_ver
  ON shared_context_entries(project_id, version_added, created_at);
CREATE INDEX IF NOT EXISTS idx_shared_ctx_proposals_project_created
  ON shared_context_proposals(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_arenas_project_created
  ON arenas(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_failover_project_created
  ON failover_suggestions(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sub_dedupe_sub_order
  ON subscription_trigger_dedupe(subscription_id, event_seq DESC, triggered_at DESC);
-- Replace redundant idx_push_subs_device (already covered by PRIMARY KEY(device_id, push_token))
-- with ordered covering/lookup indexes for per-device listing and token-based deletion.
DROP INDEX IF EXISTS idx_push_subs_device;
CREATE INDEX IF NOT EXISTS idx_push_subs_device_updated
  ON device_push_subscriptions(device_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_push_subs_token
  ON device_push_subscriptions(push_token);
${PHASE7_INDEXES_SQL}
`;

export const JOURNAL_DB_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS inflight_messages (
  message_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  text TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export const REVIEW_COLUMNS_SQL = `SELECT COUNT(*) FROM pragma_table_info('execution_plan_nodes')
  WHERE name IN ('pending_repair_run_id', 'synthesized_for_node_id', 'max_review_rounds', 'review_repair_remaining', 'rejected_head_tree_hashes_json')
  HAVING COUNT(*) = 5 AND EXISTS (SELECT 1 FROM pragma_table_info('execution_plans') WHERE name = 'hold')`;

export const REQUIRED_SCHEMA_COUNT_SQL = `SELECT
 (SELECT COUNT(*) FROM sqlite_master WHERE name IN (
 'repo_groups','repo_group_repositories','repo_group_context_docs','repo_group_context_entries','project_intakes',
 'idx_group_primary_repo','idx_group_context_version','idx_project_intakes_project_created','idx_project_intakes_fifo',
 'idx_projects_group','idx_project_repositories_group_repo','project_intakes_require_id_insert','project_intakes_require_id_update')) +
 (SELECT COUNT(*) FROM pragma_table_info('projects') WHERE name='repo_group_id') +
 (SELECT COUNT(*) FROM pragma_table_info('project_repositories') WHERE name='group_repo_id') +
 (SELECT COUNT(*) FROM pragma_table_info('project_intakes') WHERE name IN ('origin_kind','origin_message_id')) +
 (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('avatar_assets','avatar_slots')) +
                 (SELECT COUNT(*) FROM pragma_table_info('shared_context_entries') WHERE name IN ('status','retired_reason','absorbed_into','retired_at_version')) +
                 (SELECT COUNT(*) FROM pragma_table_info('messages') WHERE name IN ('attachments_json','model') AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='prompt_attachments')) +
                 (SELECT COUNT(*) FROM pragma_table_info('projects')
                  WHERE name IN ('permission_mode','library_status', 'library_changed_at', 'library_version', 'slot_profile_overrides_json', 'slot_route_overrides_json', 'auto_repair_enabled', 'max_repair_attempts', 'max_autonomous_turns')) +
                 (SELECT COUNT(*) FROM pragma_table_info('threads')
                  WHERE name IN ('permission_mode','library_status', 'library_changed_at', 'library_version', 'queued_prompt_json','startup_json','repo_id', 'arena_group_id', 'additional_write_repo_ids_json', 'requires_worktree', 'repair_attempts_since_user', 'pending_verification_turn_id', 'plan_id', 'plan_node_id')) +
                 (SELECT COUNT(*) FROM pragma_table_info('project_repositories')
                  WHERE name IN ('attached', 'checkout_identity', 'kind', 'shared_write')) +
                 (SELECT COUNT(*) FROM pragma_table_info('permissions') WHERE name IN ('privileged','escalation_reason_json')) +
                 (SELECT COUNT(*) FROM pragma_table_info('html_artifacts')
                  WHERE name IN ('id','project_id','thread_id','turn_id','ordinal','title','byte_length','sha256','untrusted','created_at','kind','surface_id','revision','schema_json','submitted_revision')) +
                 (SELECT COUNT(*) FROM pragma_table_info('tool_calls') WHERE name IN ('output_summary','failure_attribution_json')) +
                 (SELECT COUNT(*) FROM pragma_table_info('arenas')
                  WHERE name IN ('repo_id', 'library_status', 'library_changed_at', 'library_version')) +
                 (SELECT COUNT(*) FROM pragma_table_info('device_tokens')
                  WHERE name IN ('auth_method', 'public_key_spki', 'public_key_fingerprint', 'route_hint_key_hex')) +
                 (SELECT COUNT(*) FROM pragma_table_info('repository_verification_specs')
                  WHERE name = 'artifact_globs_json') +
                 (SELECT COUNT(*) FROM pragma_table_info('verification_runs')
                  WHERE name IN ('red_green_proof_json', 'harvest_warnings_json')) +
                 (SELECT COUNT(*) FROM pragma_table_info('workspace_verification_runs')
                  WHERE name = 'harvest_warnings_json') +
                 (SELECT COUNT(*) FROM pragma_table_info('execution_plans')
                  WHERE name IN ('plan_version', 'linked_pr_urls_json')) +
                 (SELECT COUNT(*) FROM pragma_table_info('execution_plan_nodes')
                  WHERE name IN ('proof_mode', 'repro_command_ids_json')) +
                 (SELECT COUNT(*) FROM pragma_table_info('routing_outcomes')
                  WHERE name IN ('actual_model', 'actual_effort', 'review_reject_count',
                                 'source', 'first_pass_reviewed', 'final_review_verdict', 'target_tree_hash', 'review_cycle_json')) +
                 (SELECT COUNT(*) FROM pragma_table_info('threads') WHERE name='scheduled_by') + (SELECT COUNT(*) FROM pragma_table_info('coordinator_inbox') WHERE name='trigger_json') + (SELECT COUNT(*) FROM pragma_table_info('turns') WHERE name='attention_json') + (SELECT COUNT(*) FROM pragma_table_info('turns')
                  WHERE name IN ('execution_engine', 'execution_model', 'execution_effort')) +
                 (SELECT COUNT(*) FROM sqlite_master
                  WHERE type = 'table' AND name IN (
                    'work_requests','coordinator_prompt_intakes',
                    'device_push_subscriptions', 'push_token_claims', 'companion_settings',
                    'repository_verification_specs', 'verification_runs', 'review_verdicts',
                    'decisions', 'execution_plans', 'execution_plan_nodes', 'routing_outcomes',
                    'integration_trains', 'workspace_verification_runs', 'media_artifacts',
                    'elicitations','shared_context_curations','pr_review_guides','surface_drafts','privileged_commands'
                  )) +
                 (SELECT CASE WHEN EXISTS (
                    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'turns' AND sql LIKE '%verification_repair%'
                  ) THEN 1 ELSE 0 END) +
                 (SELECT CASE WHEN EXISTS (
                    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'decisions' AND sql LIKE '%kind IN (''permission'', ''question'') AND thread_id IS NOT NULL%'
                  ) THEN 1 ELSE 0 END) AS cnt`;

export const REPO_GROUP_SQL = `CREATE TABLE IF NOT EXISTS repo_groups (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  library_status TEXT NOT NULL DEFAULT 'active'
    CHECK (library_status IN ('active','archived','trashed')),
  library_changed_at INTEGER NOT NULL DEFAULT 0,
  library_version INTEGER NOT NULL DEFAULT 0,
  max_concurrent_workers INTEGER NOT NULL DEFAULT 4 CHECK (max_concurrent_workers >= 1),
  permission_mode TEXT NOT NULL DEFAULT 'standard'
    CHECK (permission_mode IN ('standard','auto_worktree','auto_trusted')),
  default_coordinator_engine TEXT NOT NULL,
  default_worker_engine TEXT NOT NULL,
  routing_preset TEXT NOT NULL DEFAULT 'balanced'
    CHECK (routing_preset IN ('balanced','speed','quality')),
  slot_profile_overrides_json TEXT,
  slot_route_overrides_json TEXT,
  engine_account_overrides_json TEXT,
  worktree_setup_script TEXT,
  worktree_copy_paths TEXT NOT NULL DEFAULT '[]',
  coordinator_thread_id TEXT UNIQUE REFERENCES threads(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS repo_group_repositories (
  id TEXT PRIMARY KEY NOT NULL,
  repo_group_id TEXT NOT NULL REFERENCES repo_groups(id),
  root_path TEXT NOT NULL,
  checkout_identity TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('git','folder')),
  default_base_branch TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
  shared_write INTEGER NOT NULL DEFAULT 0 CHECK (shared_write IN (0,1)),
  verification_spec_json TEXT,
  UNIQUE (repo_group_id, root_path)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_group_primary_repo
  ON repo_group_repositories(repo_group_id) WHERE is_primary = 1;

CREATE TABLE IF NOT EXISTS repo_group_context_docs (
  repo_group_id TEXT NOT NULL REFERENCES repo_groups(id),
  doc_name TEXT NOT NULL CHECK (doc_name IN ('architecture','discoveries')),
  version INTEGER NOT NULL DEFAULT 1,
  last_rewrite_version INTEGER NOT NULL DEFAULT 0,
  sections_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (repo_group_id, doc_name)
);

CREATE TABLE IF NOT EXISTS repo_group_context_entries (
  id TEXT PRIMARY KEY NOT NULL,
  repo_group_id TEXT NOT NULL,
  doc_name TEXT NOT NULL,
  author_role TEXT NOT NULL,
  source_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  source_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')),
  retired_reason TEXT,
  absorbed_into TEXT,
  version_added INTEGER NOT NULL,
  retired_at_version INTEGER,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (repo_group_id, doc_name)
    REFERENCES repo_group_context_docs(repo_group_id, doc_name)
);
CREATE INDEX IF NOT EXISTS idx_group_context_version
  ON repo_group_context_entries(repo_group_id, doc_name, version_added, created_at);

CREATE TABLE IF NOT EXISTS project_intakes (
  id TEXT PRIMARY KEY,
  dispatch_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  coordinator_thread_id TEXT NOT NULL REFERENCES threads(id),
  wire_body_sha256 TEXT NOT NULL,
  body_text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  delivered_turn_id TEXT REFERENCES turns(id),
  origin_kind TEXT CHECK (origin_kind IN ('human_direct','group_coordinator')),
  origin_message_id TEXT,
  UNIQUE (dispatch_id, project_id)
);
CREATE TRIGGER IF NOT EXISTS project_intakes_require_id_insert
  BEFORE INSERT ON project_intakes WHEN NEW.id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'MISSING_INTAKE_ID');
END;
CREATE TRIGGER IF NOT EXISTS project_intakes_require_id_update
  BEFORE UPDATE OF id ON project_intakes WHEN NEW.id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'MISSING_INTAKE_ID');
END;
CREATE INDEX IF NOT EXISTS idx_project_intakes_project_created
  ON project_intakes(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_project_intakes_fifo
  ON project_intakes(project_id, created_at, id) WHERE delivered_turn_id IS NULL;
`;
