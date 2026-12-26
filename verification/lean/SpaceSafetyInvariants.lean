namespace SpaceSafety

def accept (uris : List String) (offset size bound : Nat) (bones : Bool) :=
  uris.isEmpty && decide (offset + size ≤ bound) && bones

inductive Auth where
  | local | full | supervisor
  deriving DecidableEq

def allow (m : Auth) := decide (m = .local)
def serve := allow

abbrev Seats := List (Nat × Nat)

-- 候補が使用済みなら、その値を除いて次の自然数から探索する。
def vacant (used : List Nat) (n : Nat) : { k : Nat // n ≤ k ∧ k ∉ used } :=
  if h : n ∈ used then
    let next := vacant (used.erase n) (n+1)
    ⟨next.val, Nat.le_trans (Nat.le_succ n) next.property.1, by
      have hn := next.property.1
      exact fun hm => next.property.2 ((List.mem_erase_of_ne (by omega : next.val ≠ n)).mpr hm)⟩
  else ⟨n, Nat.le_refl _, h⟩
termination_by used.length
decreasing_by rw [List.length_erase_of_mem h]; have := List.length_pos_of_mem h; omega

def reserve : Seats → Seats
  | [] => []
  | p :: ps =>
    let kept := reserve ps
    if p.2 ∈ kept.map Prod.snd then kept else p :: kept

def fill : List Nat → Seats → Seats
  | [], acc => acc
  | i :: ids, acc =>
    if i ∈ acc.map Prod.fst then fill ids acc
    else fill ids ((i, (vacant (acc.map Prod.snd) 0).val) :: acc)

-- reverse と末尾からの再帰で、先に現れた active ID を優先する。
def candidates (prev : Seats) (active : List Nat) : Seats :=
  active.reverse.flatMap fun i => prev.filter fun p => p.1 == i

def assignStableSlots (prev : Seats) (active : List Nat) : Seats :=
  fill active (reserve (candidates prev active))

def DistinctSlots (ps : Seats) : Prop :=
  ∀ i j s, (i,s) ∈ ps → (j,s) ∈ ps → i = j

theorem reserve_spec (ps : Seats) :
    ((reserve ps).map Prod.snd).Nodup ∧ reserve ps ⊆ ps ∧
    (DistinctSlots ps → ps ⊆ reserve ps) := by
  induction ps with
  | nil => simp [reserve]
  | cons p ps ih =>
    obtain ⟨i,s⟩ := p
    obtain ⟨unique, sub, keep⟩ := ih
    have tail : DistinctSlots ((i,s)::ps) → DistinctSlots ps :=
      fun h a b k ha hb => h a b k (by simp [ha]) (by simp [hb])
    simp only [reserve]
    split
    · rename_i h
      refine ⟨unique, fun _ hx => List.mem_cons_of_mem _ (sub hx), ?_⟩
      intro hd x hx
      obtain ⟨⟨j,t⟩,hj,eq⟩ := List.mem_map.mp h
      change t = s at eq
      subst t
      have e := hd i j s (by simp) (List.mem_cons_of_mem _ (sub hj))
      rcases List.mem_cons.mp hx with rfl | hm
      · simpa [e] using hj
      · exact keep (tail hd) hm
    · rename_i h
      exact ⟨by simp [h,unique], List.cons_subset_cons _ sub,
        fun hd => List.cons_subset_cons _ (keep (tail hd))⟩

theorem fill_spec (ids : List Nat) (acc : Seats) (h : (acc.map Prod.snd).Nodup) :
    ((fill ids acc).map Prod.snd).Nodup ∧ acc ⊆ fill ids acc := by
  induction ids generalizing acc with
  | nil => exact ⟨h, List.Subset.refl _⟩
  | cons i ids ih =>
    rw [fill]
    split
    · exact ih acc h
    · let k := vacant (acc.map Prod.snd) 0
      have step := ih ((i,k.val)::acc) (by simp [h,k.property.2])
      exact ⟨step.1, fun _ hm => step.2 (List.mem_cons_of_mem _ hm)⟩

def project (_path owner : Nat) (waiters : List Nat) (visible : Nat → Bool)
    (listed supervisor : Bool) : Option (Bool × Option Nat × List Nat) :=
  if listed then some (true, if !supervisor && visible owner then some owner else none,
    if supervisor then [] else waiters.filter visible) else none

def guardAction (host itemHost loaded target item selected itemThread gen req itemGen : Nat) :=
  host == itemHost && loaded == target && item == target && selected == itemThread && gen == req && itemGen == req

def animate (hidden visible eco camera transition busy : Bool) :=
  !hidden && visible && (camera || transition || (!eco && busy))

theorem glb_policy_rejects_any_uri_and_non_vrm (uris : List String) (offset size bound : Nat) (bones : Bool) :
    accept uris offset size bound bones = true → uris = [] ∧ offset + size ≤ bound ∧ bones = true := by
  simp [accept] <;> grind

theorem avatar_cas_strictly_local_only (m : Auth) :
    (allow m = true ↔ m = .local) ∧ (serve m = true ↔ m = .local) := by
  cases m <;> decide

theorem stable_slots_preserve_active_positions (prev : Seats) (active : List Nat) :
    ((assignStableSlots prev active).map Prod.snd).Nodup ∧
    (DistinctSlots (candidates prev active) → ∀ i s, i ∈ active → (i,s) ∈ prev →
      (i,s) ∈ assignStableSlots prev active) := by
  have r := reserve_spec (candidates prev active)
  have f := fill_spec active _ r.1
  refine ⟨f.1, ?_⟩
  intro hd i s hi hp
  exact f.2 (r.2.2 hd (List.mem_flatMap.mpr ⟨i, by simpa using hi, by simp [hp]⟩))

theorem folder_lock_projection_redacts_paths_and_hidden_threads (path owner : Nat) (waiters : List Nat) (visible : Nat → Bool) (supervisor : Bool) :
    project path owner waiters visible false supervisor = none ∧ (visible owner = false → project path owner waiters visible true supervisor = some (true, none, if supervisor then [] else waiters.filter visible)) ∧ project path owner waiters visible true true = some (true, none, []) := by
  simp [project]; intro h; simp [h]

theorem drawer_action_guard_blocks_project_or_gen_mismatch (host itemHost loaded target item selected itemThread gen req itemGen : Nat) :
    guardAction host itemHost loaded target item selected itemThread gen req itemGen = true → host = itemHost ∧ loaded = target ∧ item = target ∧ selected = itemThread ∧ gen = req ∧ itemGen = req := by
  simp [guardAction] <;> grind

theorem render_loop_zero_fps_when_hidden_or_idle (hidden visible eco camera transition busy : Bool) :
    (hidden = true ∨ visible = false ∨ (camera = false ∧ transition = false ∧ (eco = true ∨ busy = false))) → animate hidden visible eco camera transition busy = false := by
  simp [animate] <;> grind

theorem spaceSafety_invariants :
    (∀ (uris : List String) (offset size bound : Nat) (bones : Bool), accept uris offset size bound bones = true → uris = [] ∧ offset + size ≤ bound ∧ bones = true) ∧
    (∀ (m : Auth), (allow m = true ↔ m = .local) ∧ (serve m = true ↔ m = .local)) ∧
    (∀ (prev : Seats) (active : List Nat), ((assignStableSlots prev active).map Prod.snd).Nodup ∧
    (DistinctSlots (candidates prev active) → ∀ i s, i ∈ active → (i,s) ∈ prev →
      (i,s) ∈ assignStableSlots prev active)) ∧
    (∀ (path owner : Nat) (waiters : List Nat) (visible : Nat → Bool) (supervisor : Bool), project path owner waiters visible false supervisor = none ∧ (visible owner = false → project path owner waiters visible true supervisor = some (true, none, if supervisor then [] else waiters.filter visible)) ∧ project path owner waiters visible true true = some (true, none, [])) ∧
    (∀ (host itemHost loaded target item selected itemThread gen req itemGen : Nat), guardAction host itemHost loaded target item selected itemThread gen req itemGen = true → host = itemHost ∧ loaded = target ∧ item = target ∧ selected = itemThread ∧ gen = req ∧ itemGen = req) ∧
    (∀ (hidden visible eco camera transition busy : Bool), (hidden = true ∨ visible = false ∨ (camera = false ∧ transition = false ∧ (eco = true ∨ busy = false))) → animate hidden visible eco camera transition busy = false) := by
  refine ⟨?binary, ?access, ?slots, ?locks, ?drawer, ?render⟩
  · exact glb_policy_rejects_any_uri_and_non_vrm
  · exact avatar_cas_strictly_local_only
  · exact stable_slots_preserve_active_positions
  · exact folder_lock_projection_redacts_paths_and_hidden_threads
  · exact drawer_action_guard_blocks_project_or_gen_mismatch
  · exact render_loop_zero_fps_when_hidden_or_idle

end SpaceSafety
