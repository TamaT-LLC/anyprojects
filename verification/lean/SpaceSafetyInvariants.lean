namespace SpaceSafety

def accept (uris : List String) (offset size bound : Nat) (bones : Bool) :=
  uris.isEmpty && decide (offset + size ≤ bound) && bones

inductive Auth where
  | local | full | supervisor
  deriving DecidableEq

def allow (m : Auth) := decide (m = .local)
def serve := allow

def allocate (old fresh : Nat → Option Nat) (active _attention : Nat → Bool) (i : Nat) :=
  if active i then (old i).orElse (fun _ => fresh i) else none

def project (_path owner : Nat) (waiters : List Nat) (visible : Nat → Bool)
    (listed supervisor : Bool) : Option (Bool × Option Nat × List Nat) :=
  if listed then some (true, if !supervisor && visible owner then some owner else none,
    if supervisor then [] else waiters.filter visible) else none

def guardAction (loaded target gen req item : Nat) :=
  loaded == target && gen == req && item == target

def animate (hidden visible eco camera transition busy : Bool) :=
  !hidden && visible && (camera || transition || (!eco && busy))

theorem glb_policy_rejects_any_uri_and_non_vrm (uris : List String) (offset size bound : Nat) (bones : Bool) :
    accept uris offset size bound bones = true → uris = [] ∧ offset + size ≤ bound ∧ bones = true := by
  simp [accept] <;> grind

theorem avatar_cas_strictly_local_only (m : Auth) :
    (allow m = true ↔ m = .local) ∧ (serve m = true ↔ m = .local) := by
  cases m <;> decide

theorem stable_slots_preserve_active_positions (old fresh : Nat → Option Nat) (active attention : Nat → Bool) (i n : Nat) :
    active i = true → old i = some n → allocate old fresh active attention i = some n := by
  intro h e; simp [allocate,h,e]

theorem folder_lock_projection_redacts_paths_and_hidden_threads (path owner : Nat) (waiters : List Nat) (visible : Nat → Bool) (supervisor : Bool) :
    project path owner waiters visible false supervisor = none ∧ (visible owner = false → project path owner waiters visible true supervisor = some (true, none, if supervisor then [] else waiters.filter visible)) ∧ project path owner waiters visible true true = some (true, none, []) := by
  simp [project]; intro h; simp [h]

theorem drawer_action_guard_blocks_project_or_gen_mismatch (loaded target gen req item : Nat) :
    guardAction loaded target gen req item = true → loaded = target ∧ gen = req ∧ item = target := by
  simp [guardAction] <;> grind

theorem render_loop_zero_fps_when_hidden_or_idle (hidden visible eco camera transition busy : Bool) :
    (hidden = true ∨ visible = false ∨ (camera = false ∧ transition = false ∧ (eco = true ∨ busy = false))) → animate hidden visible eco camera transition busy = false := by
  simp [animate] <;> grind

theorem spaceSafety_invariants :
    (∀ (uris : List String) (offset size bound : Nat) (bones : Bool), accept uris offset size bound bones = true → uris = [] ∧ offset + size ≤ bound ∧ bones = true) ∧
    (∀ (m : Auth), (allow m = true ↔ m = .local) ∧ (serve m = true ↔ m = .local)) ∧
    (∀ (old fresh : Nat → Option Nat) (active attention : Nat → Bool) (i n : Nat), active i = true → old i = some n → allocate old fresh active attention i = some n) ∧
    (∀ (path owner : Nat) (waiters : List Nat) (visible : Nat → Bool) (supervisor : Bool), project path owner waiters visible false supervisor = none ∧ (visible owner = false → project path owner waiters visible true supervisor = some (true, none, if supervisor then [] else waiters.filter visible)) ∧ project path owner waiters visible true true = some (true, none, [])) ∧
    (∀ (loaded target gen req item : Nat), guardAction loaded target gen req item = true → loaded = target ∧ gen = req ∧ item = target) ∧
    (∀ (hidden visible eco camera transition busy : Bool), (hidden = true ∨ visible = false ∨ (camera = false ∧ transition = false ∧ (eco = true ∨ busy = false))) → animate hidden visible eco camera transition busy = false) := by
  refine ⟨?binary, ?access, ?slots, ?locks, ?drawer, ?render⟩
  · exact glb_policy_rejects_any_uri_and_non_vrm
  · exact avatar_cas_strictly_local_only
  · exact stable_slots_preserve_active_positions
  · exact folder_lock_projection_redacts_paths_and_hidden_threads
  · exact drawer_action_guard_blocks_project_or_gen_mismatch
  · exact render_loop_zero_fps_when_hidden_or_idle

end SpaceSafety
