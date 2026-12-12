/-!
# StreamSyncInvariants

Standalone Lean 4 formalization of the WebSocket ephemeral stream merger
(`computeStreamAppend`) and zero-replace completion invariant (`message.completed`)
from `apps/web/src/store.ts` and `docs/04-frontend-sync-and-roadmap.md` (§1.1, §2.1).

Standard library only (no `lakefile`, no `.lake/`, zero `sorry`, zero `native_decide`,
zero custom axioms).
-/

namespace StreamSync

/-- Message lifecycle status matching `MessageStatus` in `packages/contracts/src/domain.ts`. -/
inductive MessageStatus where
  | streaming
  | complete
  | interrupted
  deriving DecidableEq, Repr

/-- Minimal client-side message buffer state modeled over UTF-16 code units (`List α`). -/
structure MessageState (α : Type) where
  status : MessageStatus
  text : List α
  deriving Repr

/-- Result of `computeStreamAppend` matching `StreamApplyResult` in `apps/web/src/store.ts`. -/
inductive StreamApplyResult (α : Type) where
  | noop
  | append (suffix : List α)
  | resubscribe
  deriving DecidableEq, Repr

/-- Prefix relation over code-unit sequences (`client` is a prefix of `server`). -/
def IsPrefix {α : Type} (xs ys : List α) : Prop :=
  ∃ rest : List α, xs ++ rest = ys

/--
Precondition (Server Invariants I2/I5):
Every incoming `stream` frame `(off, chunk)` emitted by the server is a contiguous slice
of the monotonic `server` buffer starting at UTF-16 offset `off`.
-/
structure ValidServerChunk {α : Type} (server : List α) (off : Nat) (chunk : List α) : Prop where
  slice_eq : (server.drop off).take chunk.length = chunk
  end_le : off + chunk.length ≤ server.length

/--
Pure formalization of `computeStreamAppend` from `apps/web/src/store.ts`.
- Returns `.noop` when the message is absent or not `streaming`.
- Returns `.resubscribe` on a forward gap (`off > have`).
- Otherwise slices the non-overlapping tail `chunk.drop (have - off)`, returning `.noop`
  if already fully covered or `.append suffix` when new code units are present.
-/
def computeStreamAppend {α : Type} (current : Option (MessageState α))
    (off : Nat) (chunk : List α) : StreamApplyResult α :=
  match current with
  | none => .noop
  | some msg =>
    if msg.status != .streaming then
      .noop
    else
      let haveLen := msg.text.length
      if off > haveLen then
        .resubscribe
      else
        let suffix := chunk.drop (haveLen - off)
        if suffix.isEmpty then
          .noop
        else
          .append suffix

/-- Applies a single `stream` frame to a client `MessageState` via `computeStreamAppend`. -/
def applyStream {α : Type} (msg : MessageState α) (off : Nat) (chunk : List α) :
    MessageState α :=
  match computeStreamAppend (some msg) off chunk with
  | .append suffix => { msg with text := msg.text ++ suffix }
  | .noop => msg
  | .resubscribe => msg

/-- Extracting the prefix of `ys` of length `xs.length` recovers `xs` whenever `IsPrefix xs ys`. -/
theorem isPrefix_take_eq {α : Type} {xs ys : List α} (h : IsPrefix xs ys) :
    ys.take xs.length = xs := by
  rcases h with ⟨rest, rfl⟩
  simp

/-- If `xs` is a prefix of `ys`, then `ys` decomposes as `xs ++ ys.drop xs.length`. -/
theorem isPrefix_split {α : Type} {xs ys : List α} (h : IsPrefix xs ys) :
    xs ++ ys.drop xs.length = ys := by
  have hTake : ys.take xs.length = xs := isPrefix_take_eq h
  calc
    xs ++ ys.drop xs.length = ys.take xs.length ++ ys.drop xs.length := by rw [hTake]
    _ = ys := List.take_append_drop xs.length ys

/--
Slicing the non-overlapping suffix `chunk.drop (haveLen - off)` from a valid server chunk
with `off ≤ haveLen` yields an exact prefix of `server.drop haveLen`.
-/
theorem validChunk_suffix_eq {α : Type} {server chunk : List α} {off haveLen : Nat}
    (hChunk : ValidServerChunk server off chunk)
    (hOff : off ≤ haveLen) :
    chunk.drop (haveLen - off) =
      (server.drop haveLen).take (chunk.length - (haveLen - off)) := by
  calc
    chunk.drop (haveLen - off)
        = ((server.drop off).take chunk.length).drop (haveLen - off) := by
          rw [hChunk.slice_eq]
    _ = ((server.drop off).drop (haveLen - off)).take (chunk.length - (haveLen - off)) := by
          rw [List.drop_take]
    _ = (server.drop (off + (haveLen - off))).take (chunk.length - (haveLen - off)) := by
          rw [List.drop_drop]
    _ = (server.drop haveLen).take (chunk.length - (haveLen - off)) := by
          have hAdd : off + (haveLen - off) = haveLen := by omega
          rw [hAdd]

/--
Invariant 1 (`applyStream_preserves_prefix`):
Applying any valid server chunk preserves `clientBuffer` as a prefix of `serverBuffer`
across all branches (`status ≠ streaming`, forward gap `resubscribe`, covered `noop`,
and overlapping `append`).
-/
theorem applyStream_preserves_prefix {α : Type}
    (msg : MessageState α) (server : List α) (off : Nat) (chunk : List α)
    (hPref : IsPrefix msg.text server)
    (hChunk : ValidServerChunk server off chunk) :
    IsPrefix (applyStream msg off chunk).text server := by
  unfold applyStream computeStreamAppend
  cases hStatus : msg.status with
  | complete =>
    simpa [hStatus] using hPref
  | interrupted =>
    simpa [hStatus] using hPref
  | streaming =>
    simp only [hStatus, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte]
    by_cases hGap : off > msg.text.length
    · simp only [hGap, ↓reduceIte]
      exact hPref
    · simp only [hGap, ↓reduceIte]
      by_cases hEmpty : (chunk.drop (msg.text.length - off)).isEmpty = true
      · simp only [hEmpty, ↓reduceIte]
        exact hPref
      · simp only [hEmpty, Bool.false_eq_true, ↓reduceIte]
        have hOff : off ≤ msg.text.length := by omega
        have hSuffix := validChunk_suffix_eq hChunk hOff
        refine ⟨(server.drop msg.text.length).drop (chunk.length - (msg.text.length - off)), ?_⟩
        rw [List.append_assoc, hSuffix, List.take_append_drop]
        exact isPrefix_split hPref

/--
Invariant 2 (`applyStream_idempotent`):
Re-applying an already-covered chunk (`off + chunk.length ≤ msg.text.length`) leaves
`clientBuffer` completely unchanged.
-/
theorem applyStream_idempotent {α : Type}
    (msg : MessageState α) (off : Nat) (chunk : List α)
    (hCovered : off + chunk.length ≤ msg.text.length) :
    (applyStream msg off chunk).text = msg.text := by
  unfold applyStream computeStreamAppend
  cases hStatus : msg.status with
  | complete =>
    simp [hStatus]
  | interrupted =>
    simp [hStatus]
  | streaming =>
    simp only [hStatus, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte]
    have hNotGap : ¬ (off > msg.text.length) := by omega
    simp only [hNotGap, ↓reduceIte]
    have hDropGe : chunk.length ≤ msg.text.length - off := by omega
    have hDropNil : chunk.drop (msg.text.length - off) = [] :=
      List.drop_eq_nil_of_le hDropGe
    simp [hDropNil]

/--
Corollary (`applyStream_twice_eq`):
Applying any frame `(off, chunk)` twice in a row produces the exact same text as applying it once.
-/
theorem applyStream_twice_eq {α : Type}
    (msg : MessageState α) (off : Nat) (chunk : List α) :
    (applyStream (applyStream msg off chunk) off chunk).text =
      (applyStream msg off chunk).text := by
  cases hStatus : msg.status with
  | complete =>
    simp [applyStream, computeStreamAppend, hStatus]
  | interrupted =>
    simp [applyStream, computeStreamAppend, hStatus]
  | streaming =>
    by_cases hGap : off > msg.text.length
    · simp [applyStream, computeStreamAppend, hStatus, hGap]
    · by_cases hEmpty : (chunk.drop (msg.text.length - off)).isEmpty = true
      · simp [applyStream, computeStreamAppend, hStatus, hGap, hEmpty]
      · have hStep :
            applyStream msg off chunk =
              { msg with text := msg.text ++ chunk.drop (msg.text.length - off) } := by
          simp [applyStream, computeStreamAppend, hStatus, hGap, hEmpty]
        rw [hStep]
        apply applyStream_idempotent
        simp only [List.length_append, List.length_drop]
        omega

/--
Invariant 3 (`applyStream_noop_when_complete`):
Once `msg.status = .complete`, any incoming `stream` frame is a strict no-op and leaves
`msg.text` untouched.
-/
theorem applyStream_noop_when_complete {α : Type}
    (msg : MessageState α) (off : Nat) (chunk : List α)
    (hComplete : msg.status = .complete) :
    (applyStream msg off chunk).text = msg.text := by
  unfold applyStream computeStreamAppend
  simp [hComplete]

/--
Forward-gap safety (`applyStream_resubscribe_on_gap`):
When `msg.status = .streaming` and `off > msg.text.length`, `computeStreamAppend` requests
a `.resubscribe` and `applyStream` leaves `msg.text` uncorrupted.
-/
theorem applyStream_resubscribe_on_gap {α : Type}
    (msg : MessageState α) (off : Nat) (chunk : List α)
    (hStreaming : msg.status = .streaming)
    (hGap : off > msg.text.length) :
    computeStreamAppend (some msg) off chunk = .resubscribe ∧
      (applyStream msg off chunk).text = msg.text := by
  unfold applyStream computeStreamAppend
  simp [hStreaming, hGap]

/--
Invariant 4 (`completed_exact_match`):
Mathematical foundation of zero-replace `message.completed { id, len }`:
if `client` is a prefix of `server` and `client.length = server.length`, then
`client = server` identically, so flipping `status` to `complete` without touching `text`
is guaranteed to preserve exact content equality.
-/
theorem completed_exact_match {α : Type}
    (client server : List α)
    (hPref : IsPrefix client server)
    (hLen : client.length = server.length) :
    client = server := by
  rcases hPref with ⟨rest, hEq⟩
  have hRestLen : rest.length = 0 := by
    have hSum : client.length + rest.length = server.length := by
      rw [← List.length_append, hEq]
    omega
  have hRestNil : rest = [] := List.eq_nil_of_length_eq_zero hRestLen
  subst hRestNil
  simpa using hEq

/--
Master theorem bundling all four Stream Sync safety invariants for visual proof auditing.
-/
theorem streamSync_invariants {α : Type}
    (msg : MessageState α) (server : List α) (off : Nat) (chunk : List α) :
    (IsPrefix msg.text server →
      ValidServerChunk server off chunk →
      IsPrefix (applyStream msg off chunk).text server) ∧
    (off + chunk.length ≤ msg.text.length →
      (applyStream msg off chunk).text = msg.text) ∧
    (msg.status = .complete →
      (applyStream msg off chunk).text = msg.text) ∧
    (IsPrefix msg.text server →
      msg.text.length = server.length →
      msg.text = server) := by
  refine ⟨?preserves, ?idempotent, ?completeNoop, ?exactMatch⟩
  · intro hPref hChunk
    exact applyStream_preserves_prefix msg server off chunk hPref hChunk
  · intro hCovered
    exact applyStream_idempotent msg off chunk hCovered
  · intro hComplete
    exact applyStream_noop_when_complete msg off chunk hComplete
  · intro hPref hLen
    exact completed_exact_match msg.text server hPref hLen

end StreamSync
