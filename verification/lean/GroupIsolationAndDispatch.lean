/-! docs/08 §1.4–1.7。認証済みの出所、正規化済みのパス、直列化された台帳を入力とする。 -/
namespace GroupIsolation

inductive Trust where
  | trusted | untrusted
  deriving DecidableEq

inductive Scope where
  | localOwner | full | supervisor
  deriving DecidableEq

inductive Command where
  | create | membership | settings | dispatch | close | promote | release | cancel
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
  groupId : Nat
  groupStatus : Status
  projectStatus : Status
  title : String
  titleTrust : Trust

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

/-! Group Coordinator 用の台帳には、人間が確認した同一グループのタイトルだけを渡す。 -/
def coordinatorTitle (groupId : Nat) (r : Metadata) : Option String :=
  if r.groupId = groupId ∧ r.groupStatus = .active ∧ r.projectStatus = .active ∧
      r.titleTrust = .trusted then some r.title
  else none

def LedgerTitleIsolation : Prop :=
  ∀ groupId (r : Metadata),
    (r.titleTrust = Trust.untrusted → coordinatorTitle groupId r = none) ∧
    (∀ title, coordinatorTitle groupId r = some title ↔
      r.groupId = groupId ∧ r.groupStatus = .active ∧ r.projectStatus = .active ∧
      r.titleTrust = .trusted ∧ r.title = title)

theorem coordinator_redacts_untrusted_titles : LedgerTitleIsolation := by
  intro groupId r
  constructor
  · intro external
    simp [coordinatorTitle, external]
  · intro title
    simp [coordinatorTitle, and_assoc]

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

/-! §1.7。受理時に検証した依存先の一覧と、各先行 Intake の決済時点の証拠を使う。 -/
inductive Hold where
  | ready | held | released | cancelled
  deriving DecidableEq

inductive Settlement where
  | succeeded | failed | cancelled | blockedUntrusted
  deriving DecidableEq

inductive Gate where
  | landed | workCompleted
  deriving DecidableEq

structure Predecessor where
  project : Nat
  settled : Option Settlement
  trust : Trust
  gate : Gate
  gitChanges : Bool
  landed : Bool
  output : List UInt16

structure Intake where
  project : Nat
  status : Hold
  predecessors : List Predecessor

def passes (p : Predecessor) : Bool :=
  decide (p.settled = some .succeeded ∧ p.trust = .trusted ∧
    (p.gate = .workCompleted ∨ p.gitChanges = false ∨ p.landed = true))

/-! none は自動判定。some は認証済みの人間による手動解禁要求を表す。 -/
def canRelease (i : Intake) (approval : Option Scope) : Bool :=
  decide (i.status = .held) && !i.predecessors.isEmpty &&
    match approval with
    | none => i.predecessors.all passes
    | some scope => decide (scope = .localOwner ∨ scope = .full)

def AutomaticReleaseSafety : Prop :=
  ∀ i, canRelease i none = true ↔
    i.status = .held ∧ i.predecessors ≠ [] ∧
    ∀ p ∈ i.predecessors, p.settled = some .succeeded ∧ p.trust = .trusted ∧
      (p.gate = .workCompleted ∨ p.gitChanges = false ∨ p.landed = true)

theorem automatic_release_requires_all_gates : AutomaticReleaseSafety := by
  intro i
  simp [canRelease, List.all_eq_true, passes, and_assoc]

def ManualConfirmation : Prop :=
  ∀ i approval, canRelease i approval = true →
    ∀ p ∈ i.predecessors, p.trust = .untrusted ∨ p.settled = some .blockedUntrusted →
      approval = some .localOwner ∨ approval = some .full

theorem untrusted_release_requires_owner_confirmation : ManualConfirmation := by
  intro i approval allowed p member tainted
  cases approval with
  | none =>
    have h := ((automatic_release_requires_all_gates i).mp allowed).2.2 p member
    rcases tainted with ht | hb
    · simp [ht] at h
    · simp [hb] at h
  | some scope =>
    simp [canRelease] at allowed
    simpa using allowed.2

/-! 認証したメッセージの UTF-16 コード単位列と半開区間。 -/
structure Message where
  id : Nat
  human : Bool
  trust : Trust
  text : List UInt16

structure Payload where
  originMessageId : Nat
  body : List UInt16

def accept (m : Message) (start stop : Nat) : Option Payload :=
  if m.human ∧ m.trust = .trusted ∧ start < stop ∧ stop ≤ m.text.length then
    some ⟨m.id, (m.text.drop start).take (stop - start)⟩
  else none

def release (i : Intake) (approval : Option Scope) (saved : Payload) : Option Payload :=
  if canRelease i approval then some saved else none

def ReleaseProvenance : Prop :=
  (∀ i approval saved sent, release i approval saved = some sent ↔
    canRelease i approval = true ∧ saved = sent) ∧
  (∀ m start stop saved i approval sent,
    accept m start stop = some saved → release i approval saved = some sent →
      m.human = true ∧ m.trust = .trusted ∧ sent = saved ∧ sent.originMessageId = m.id ∧
      sent.body = (m.text.drop start).take (stop - start)) ∧
  (∀ i approval saved (replace : Predecessor → List UInt16),
    let changed := i.predecessors.map fun p => { p with output := replace p }
    release { i with predecessors := changed } approval saved = release i approval saved)

theorem release_preserves_human_slice_and_ignores_outputs : ReleaseProvenance := by
  refine ⟨?_, ?_, ?_⟩
  · simp [release]
  · intro m start stop saved i approval sent accepted released
    simp [accept] at accepted
    simp [release] at released
    obtain ⟨⟨human, trust, _⟩, rfl⟩ := accepted
    obtain ⟨_, rfl⟩ := released
    exact ⟨human, trust, rfl, rfl, rfl⟩
  · intro i approval saved replace
    cases approval <;> simp [release, canRelease, List.all_map, Function.comp_def, passes]

/-! 台帳は受理順。未配達の行から当該 Project の配達可能な先頭を選ぶ。 -/
def fifoHead (project : Nat) (rows : List Intake) : Option Intake :=
  rows.find? fun i => decide (i.project = project ∧ (i.status = .ready ∨ i.status = .released))

def NonBlockingFIFO : Prop :=
  ∀ (before : List Intake) (next : Intake) rest,
    (∀ i ∈ before, i.project ≠ next.project ∨ i.status = .held ∨ i.status = .cancelled) →
    next.status = .ready ∨ next.status = .released →
      fifoHead next.project (before ++ next :: rest) = some next

theorem held_intakes_do_not_block_fifo : NonBlockingFIFO := by
  intro before next rest skipped eligible
  induction before with
  | nil => simp [fifoHead, eligible]
  | cons i tail ih =>
    have head := ih (fun j h => skipped j (by simp [h]))
    rcases skipped i (by simp) with other | held | cancelled
    · simpa [fifoHead, other] using head
    · simpa [fifoHead, held] using head
    · simpa [fifoHead, cancelled] using head

def blocksClose (project : Nat) (rows : List Intake) : Bool :=
  rows.any fun i => decide (i.status = .held) &&
    (decide (i.project = project) ||
      i.predecessors.any fun p => decide (p.project = project ∧ p.settled = none))

def HeldClosureSafety : Prop :=
  ∀ project rows, blocksClose project rows = true ↔
    ∃ i ∈ rows, i.status = Hold.held ∧
      (i.project = project ∨ ∃ p ∈ i.predecessors, p.project = project ∧ p.settled = none)

theorem held_blocks_target_and_unsettled_predecessor_close : HeldClosureSafety := by
  intro project rows
  simp only [blocksClose, List.any_eq_true, Bool.and_eq_true, Bool.or_eq_true, decide_eq_true_eq]

theorem groupIsolationAndDispatch_invariants :
    DispatchIsolation ∧ SupervisorIsolation ∧ LedgerTitleIsolation ∧ InheritanceSafety ∧ WorkerSafety ∧
    AutomaticReleaseSafety ∧ ManualConfirmation ∧ ReleaseProvenance ∧ NonBlockingFIFO ∧
    HeldClosureSafety := by
  refine ⟨?dispatch, ?scope, ?titles, ?inheritance, ?workers, ?gates, ?manual, ?body, ?fifo, ?close⟩
  · exact untrusted_never_dispatches_across_projects
  · exact supervisor_cannot_mutate_or_dispatch_group
  · exact coordinator_redacts_untrusted_titles
  · exact inherited_permissions_never_exceed_group_or_grant_privilege
  · exact group_worker_budget_and_sibling_conflict_safety
  · exact automatic_release_requires_all_gates
  · exact untrusted_release_requires_owner_confirmation
  · exact release_preserves_human_slice_and_ignores_outputs
  · exact held_intakes_do_not_block_fifo
  · exact held_blocks_target_and_unsettled_predecessor_close

end GroupIsolation
