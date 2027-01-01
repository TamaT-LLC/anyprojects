/-! docs/08 §1.4–1.6。認証済みの出所、正規化済みのパス、直列化された台帳を入力とする。 -/
namespace GroupIsolation

inductive Trust where
  | trusted | untrusted
  deriving DecidableEq

inductive Scope where
  | localOwner | full | supervisor
  deriving DecidableEq

inductive Command where
  | create | settings | dispatch | close
  deriving DecidableEq

inductive Result where
  | allowed | forbidden

def authorize (scope : Scope) (cmd : Command) (turn ledger : Trust) : Result :=
  if scope = .supervisor then .forbidden
  else if cmd = .dispatch ∧ (turn = .untrusted ∨ ledger = .untrusted) then .forbidden
  else .allowed

def DispatchIsolation : Prop :=
  ∀ scope turn ledger, turn = Trust.untrusted ∨ ledger = Trust.untrusted →
    authorize scope .dispatch turn ledger = .forbidden

theorem untrusted_never_dispatches_across_projects : DispatchIsolation := by
  intro scope turn ledger tainted
  simp [authorize, tainted]

inductive Status where
  | active | archived | trashed
  deriving DecidableEq

structure Metadata where
  groupStatus : Status
  projectStatus : Status
  title : String

def snapshot (scope : Scope) (rows : List Metadata) : List Metadata :=
  match scope with
  | .supervisor => rows.filter fun r =>
      decide (r.groupStatus = .active ∧ r.projectStatus = .active)
  | _ => rows

def SupervisorIsolation : Prop :=
  (∀ cmd turn ledger, authorize .supervisor cmd turn ledger = .forbidden) ∧
  (∀ rows r, r ∈ snapshot .supervisor rows →
    r.groupStatus = .active ∧ r.projectStatus = .active)

theorem supervisor_cannot_mutate_or_dispatch_group : SupervisorIsolation := by
  constructor
  · intro cmd turn ledger
    rfl
  · intro rows r visible
    simp [snapshot] at visible
    exact visible.2

/-! 既存のロール制限を通過した操作だけが継承判定に進む。各 Bool は対象ごとの許可。 -/
structure Permissions where
  autoAllow : Bool
  sharedWrite : Bool

inductive Disposition where
  | requireHumanApproval | autoAllow

def inheritDefaults (group requested : Permissions) (approvedFolder : Bool) : Permissions :=
  { autoAllow := group.autoAllow && requested.autoAllow
    sharedWrite := group.sharedWrite && requested.sharedWrite && approvedFolder }

def evaluate (policy : Permissions) (turn : Trust) (privileged : Bool) : Disposition :=
  if privileged ∨ turn = .untrusted then .requireHumanApproval
  else if policy.autoAllow then .autoAllow else .requireHumanApproval

def InheritanceSafety : Prop :=
  ∀ group requested approved turn privileged,
    let child := inheritDefaults group requested approved
    (child.autoAllow = true → group.autoAllow = true ∧ requested.autoAllow = true) ∧
    (child.sharedWrite = true →
      group.sharedWrite = true ∧ requested.sharedWrite = true ∧ approved = true) ∧
    (privileged = true ∨ turn = .untrusted →
      evaluate child turn privileged = .requireHumanApproval)

theorem inherited_permissions_never_exceed_group_or_grant_privilege : InheritanceSafety := by
  intro group requested approved turn privileged
  refine ⟨?_, ?_, ?_⟩
  · simp [inheritDefaults]
  · simp [inheritDefaults, and_assoc]
  · intro restricted
    simp [evaluate, restricted]

/-! 1 要素は 1 Project の稼働・予約数。対象の加算前後を左右の兄弟で挟む。 -/
def admit (limit : Nat) (before : List Nat) (active : Nat) (after_ : List Nat)
    (batch : Nat) : Option (List Nat) :=
  if (before ++ active :: after_).sum + batch ≤ limit then
    some (before ++ (active + batch) :: after_)
  else none

structure Changes where
  groupId : Nat
  projectId : Nat
  repoId : Nat
  files : List String

inductive Conflict where
  | independent | requiresHumanConflictDecision

def classify (a b : Changes) : Conflict :=
  if a.groupId = b.groupId ∧ a.projectId ≠ b.projectId ∧ a.repoId = b.repoId ∧
      a.files.any (fun path => decide (path ∈ b.files)) then
    .requiresHumanConflictDecision
  else .independent

def WorkerSafety : Prop :=
  (∀ limit before active after_ batch next,
    admit limit before active after_ batch = some next → next.sum ≤ limit) ∧
  (∀ a b : Changes, a.groupId = b.groupId → a.projectId ≠ b.projectId →
    a.repoId = b.repoId → (∃ path, path ∈ a.files ∧ path ∈ b.files) →
    classify a b = .requiresHumanConflictDecision)

theorem group_worker_budget_and_sibling_conflict_safety : WorkerSafety := by
  constructor
  · intro limit before active after_ batch next accepted
    unfold admit at accepted
    split at accepted
    · rename_i enough
      cases accepted
      simp only [List.sum_append, List.sum_cons] at enough ⊢
      omega
    · contradiction
  · intro a b sameGroup siblings sameRepo overlap
    simp [classify, sameGroup, siblings, sameRepo, List.any_eq_true, overlap]

theorem groupIsolationAndDispatch_invariants :
    DispatchIsolation ∧ SupervisorIsolation ∧ InheritanceSafety ∧ WorkerSafety := by
  refine ⟨?dispatch, ?scope, ?inheritance, ?workers⟩
  · exact untrusted_never_dispatches_across_projects
  · exact supervisor_cannot_mutate_or_dispatch_group
  · exact inherited_permissions_never_exceed_group_or_grant_privilege
  · exact group_worker_budget_and_sibling_conflict_safety

end GroupIsolation
