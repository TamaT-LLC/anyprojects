/-!
# MediaDeliveryAndProvenance

Standalone Lean 4 formalization of Phase 9 Media Artifact Plane invariants
(`docs/02-backend-and-data-spec.md` §7, `docs/04-frontend-sync-and-roadmap.md` §1.2/§2.1,
`docs/05-evidence-and-decision-plane-spec.md` `INV-MED-001`–`003`, `AC-901`–`904`):

1. `e2ee_never_issues_plaintext_ticket` (`INV-MED-001`):
   Connections with `deliveryTransport = .e2ee` never receive a plaintext HTTP
   ticket from `issueMediaTicket` (always rejected with `.errorForbidden`).
2. `local_ticket_rejected_when_proxied`:
   `authorizeMediaHttpRequest` rejects any `.local` ticket whenever
   `classifyConnection meta ≠ .local` (including any proxy header or
   non-loopback `Host` header).
3. `harvest_excludes_preexisting_unchanged` (`INV-MED-002`):
   `harvestDelta pre post` includes only entries present in `post` whose
   path was absent in `pre` or whose `sha256` changed from `pre`; any
   pre-existing unchanged file is excluded.
4. `untrusted_media_zero_network_before_reveal` (`INV-MED-003`):
   When `artifact.trustLevel = .untrusted` and `artifact.id ∉ revealedIds`,
   `canAutoLoadMediaArtifact` is `false` and `computeInitialMediaFetch`
   produces `.none` (zero ticket/chunk network requests across all transports).
5. `cas_unlink_preserves_live_references_and_streams`:
   `unlinkCasBlob` never unlinks any CAS blob that holds an in-memory lease
   (`leaseCount > 0`), an active delivery stream (`activeStreams > 0`), a
   live durable DB reference (`availableDbRefCount > 0`), or lacks a committed
   `MediaArtifactsEvicted` event (`evictionEventRecorded = false`).

Standard library only (no `lakefile`, no `.lake/`, zero `sorry`, zero `native_decide`,
zero custom axioms).
-/

namespace MediaDelivery

/-! ## 1. Transport Boundary & E2EE Ticket Guard (`INV-MED-001`) -/

/-- Server-recorded connection transport mode (immutable per WebSocket connection). -/
inductive DeliveryTransport where
  | local
  | directRemote
  | e2ee
  deriving DecidableEq, Repr

/-- Authenticated client session metadata held by `WsGateway`. -/
structure ClientSession where
  deliveryTransport : DeliveryTransport
  authenticated : Bool
  deriving DecidableEq, Repr

/-- Result of handling a `media.issueTicket` WS request. -/
inductive TicketResponse where
  | ticketIssued (url : String)
  | errorForbidden
  | errorNotFound
  | errorHidden
  deriving DecidableEq, Repr

/-- Server-side ticket issuer enforcing `INV-MED-001` before any target lookup. -/
def issueMediaTicket (session : ClientSession) (targetExists targetHidden : Bool) : TicketResponse :=
  if session.deliveryTransport == .e2ee then
    .errorForbidden
  else if !session.authenticated then
    .errorForbidden
  else if targetHidden then
    .errorHidden
  else if !targetExists then
    .errorNotFound
  else
    .ticketIssued "http://127.0.0.1/media/artifact"

/-- Predicate identifying whether a plaintext HTTP ticket URL was minted. -/
def isPlaintextTicketIssued : TicketResponse → Bool
  | .ticketIssued _ => true
  | _ => false

theorem e2ee_never_issues_plaintext_ticket
    (session : ClientSession) (targetExists targetHidden : Bool)
    (hE2ee : session.deliveryTransport = .e2ee) :
    issueMediaTicket session targetExists targetHidden = .errorForbidden ∧
    isPlaintextTicketIssued (issueMediaTicket session targetExists targetHidden) = false := by
  simp [issueMediaTicket, isPlaintextTicketIssued, hE2ee]

/-! ## 2. Direct HTTP Proxy Non-Escalation (`classifyConnection`) -/

/-- Result of `classifyConnection` (`apps/server/src/ws/remote-auth.ts`). -/
inductive HttpConnKind where
  | local
  | remote
  deriving DecidableEq, Repr

/-- Normalized metadata extracted from an incoming HTTP request. -/
structure HttpRequestMeta where
  isLoopbackSocket : Bool
  hasProxyHeaders : Bool
  isLoopbackHost : Bool
  isMobileClientParam : Bool
  forceRemoteHeader : Bool
  deriving DecidableEq, Repr

/-- Proxy-first connection classification (`docs/05` §2.2 Step 1). -/
def classifyConnection (reqMeta : HttpRequestMeta) : HttpConnKind :=
  if !reqMeta.isLoopbackSocket || reqMeta.hasProxyHeaders || !reqMeta.isLoopbackHost ||
      reqMeta.isMobileClientParam || reqMeta.forceRemoteHeader then
    .remote
  else
    .local

/-- Signed principal embedded inside an HMAC media ticket. -/
inductive TicketPrincipal where
  | local (bootEpoch : Nat)
  | remote (deviceId : Nat)
  deriving DecidableEq, Repr

/-- HTTP `/media/:id` ticket verification gate. -/
def authorizeMediaHttpRequest
    (reqMeta : HttpRequestMeta)
    (principal : TicketPrincipal)
    (currentBootEpoch : Nat)
    (deviceActive : Bool)
    (targetHidden : Bool)
    (signatureValid : Bool)
    (notExpired : Bool) : Bool :=
  if !signatureValid || !notExpired || targetHidden then
    false
  else
    match principal with
    | .local epoch => (classifyConnection reqMeta == .local) && (epoch == currentBootEpoch)
    | .remote _ => deviceActive

theorem proxied_connection_classified_remote
    (reqMeta : HttpRequestMeta)
    (hProxy : reqMeta.hasProxyHeaders = true) :
    classifyConnection reqMeta = .remote := by
  simp [classifyConnection, hProxy]

theorem local_ticket_rejected_when_proxied
    (reqMeta : HttpRequestMeta)
    (epoch currentBootEpoch : Nat)
    (deviceActive targetHidden sigValid notExpired : Bool)
    (hNotLocal : classifyConnection reqMeta ≠ .local) :
    authorizeMediaHttpRequest reqMeta (.local epoch) currentBootEpoch deviceActive targetHidden
      sigValid notExpired = false := by
  unfold authorizeMediaHttpRequest
  have hNeq : (classifyConnection reqMeta == .local) = false := by
    cases hCls : classifyConnection reqMeta
    · exact False.elim (hNotLocal hCls)
    · rfl
  cases sigValid <;> cases notExpired <;> cases targetHidden <;> simp [hNeq]

/-! ## 3. Verification Media Provenance (`INV-MED-002` Manifest Diff) -/

/-- Minimal pre/post manifest entry keyed by normalized path identifier and SHA-256 digest. -/
structure ManifestEntry where
  pathId : Nat
  sha256 : Nat
  deriving DecidableEq, Repr

/-- Looks up the recorded SHA-256 for `pathId` in a pre-command manifest. -/
def lookupManifestHash : List ManifestEntry → Nat → Option Nat
  | [], _ => none
  | e :: rest, p => if e.pathId == p then some e.sha256 else lookupManifestHash rest p

/-- True iff `candidate` was created during the verification run or its hash changed. -/
def isNewlyCreatedOrModified (pre : List ManifestEntry) (candidate : ManifestEntry) : Bool :=
  match lookupManifestHash pre candidate.pathId with
  | none => true
  | some prevHash => prevHash != candidate.sha256

/-- Filters post-command candidate files against the pre-command manifest (`INV-MED-002`). -/
def harvestDelta (pre post : List ManifestEntry) : List ManifestEntry :=
  post.filter (isNewlyCreatedOrModified pre)

theorem isNewlyCreatedOrModified_eq_true_iff
    (pre : List ManifestEntry) (candidate : ManifestEntry) :
    isNewlyCreatedOrModified pre candidate = true ↔
      lookupManifestHash pre candidate.pathId ≠ some candidate.sha256 := by
  unfold isNewlyCreatedOrModified
  cases hLook : lookupManifestHash pre candidate.pathId with
  | none =>
    simp
  | some prevHash =>
    simp [bne_iff_ne]

theorem harvest_excludes_preexisting_unchanged
    (pre post : List ManifestEntry) (entry : ManifestEntry) :
    (entry ∈ harvestDelta pre post →
      entry ∈ post ∧ lookupManifestHash pre entry.pathId ≠ some entry.sha256) ∧
    (lookupManifestHash pre entry.pathId = some entry.sha256 →
      entry ∉ harvestDelta pre post) := by
  constructor
  · intro hMem
    simp only [harvestDelta, List.mem_filter] at hMem
    exact ⟨hMem.1, (isNewlyCreatedOrModified_eq_true_iff pre entry).mp hMem.2⟩
  · intro hUnchanged hMem
    simp only [harvestDelta, List.mem_filter] at hMem
    have hDiff := (isNewlyCreatedOrModified_eq_true_iff pre entry).mp hMem.2
    exact hDiff hUnchanged

/-! ## 4. Untrusted Media Zero-Prefetch Guard (`INV-MED-003`) -/

/-- Provenance trust level derived server-side from Thread / VerificationRun. -/
inductive TrustLevel where
  | trusted
  | untrusted
  deriving DecidableEq, Repr

/-- CAS availability status of a MediaArtifact. -/
inductive MediaAvailability where
  | available
  | evicted
  deriving DecidableEq, Repr

/-- Minimal MediaArtifact metadata needed for client load gating. -/
structure MediaArtifactSpec where
  id : Nat
  trustLevel : TrustLevel
  availability : MediaAvailability
  deriving DecidableEq, Repr

/-- Network effect triggered on initial mount before explicit user interaction. -/
inductive MediaFetchEffect where
  | none
  | issueHttpTicket
  | openE2eeTransfer
  deriving DecidableEq, Repr

/-- Mirrors `canAutoLoadMediaArtifact` in `packages/contracts/src/media.ts`. -/
def canAutoLoadMediaArtifact (artifact : MediaArtifactSpec) (revealedIds : List Nat) : Bool :=
  (artifact.availability == .available) &&
    match artifact.trustLevel with
    | .trusted => true
    | .untrusted => revealedIds.contains artifact.id

/-- Initial client media fetch decision on mount. -/
def computeInitialMediaFetch
    (transport : DeliveryTransport)
    (artifact : MediaArtifactSpec)
    (revealedIds : List Nat) : MediaFetchEffect :=
  if !canAutoLoadMediaArtifact artifact revealedIds then
    .none
  else
    match transport with
    | .e2ee => .openE2eeTransfer
    | .local => .issueHttpTicket
    | .directRemote => .issueHttpTicket

theorem untrusted_media_zero_network_before_reveal
    (transport : DeliveryTransport)
    (artifact : MediaArtifactSpec)
    (revealedIds : List Nat)
    (hUntrusted : artifact.trustLevel = .untrusted)
    (hNotRevealed : artifact.id ∉ revealedIds) :
    canAutoLoadMediaArtifact artifact revealedIds = false ∧
    computeInitialMediaFetch transport artifact revealedIds = .none := by
  have hNotContains : revealedIds.contains artifact.id = false := by
    cases hC : revealedIds.contains artifact.id with
    | false => rfl
    | true =>
      exact False.elim (hNotRevealed (List.contains_iff_mem.mp hC))
  have hAuto : canAutoLoadMediaArtifact artifact revealedIds = false := by
    simp [canAutoLoadMediaArtifact, hUntrusted, hNotRevealed]
  refine ⟨hAuto, ?_⟩
  simp [computeInitialMediaFetch, hAuto]

/-! ## 5. CAS Unlink Safety (`cas_unlink_preserves_live_references_and_streams`) -/

/-- On-disk lifecycle state of a content-addressed media blob. -/
inductive CasBlobState where
  | absent
  | staging
  | published
  | evicted
  deriving DecidableEq, Repr

/-- Combined CAS entry accounting for leases, active delivery streams, and DB refs. -/
structure CasEntry where
  state : CasBlobState
  leaseCount : Nat
  activeStreams : Nat
  availableDbRefCount : Nat
  evictionEventRecorded : Bool
  deriving DecidableEq, Repr

/-- Pre-unlink guard mirroring `apps/server/src/media/cas-store.ts`. -/
def canUnlinkCasBlob (entry : CasEntry) : Bool :=
  (entry.state == .published) &&
  (entry.leaseCount == 0) &&
  (entry.activeStreams == 0) &&
  (entry.availableDbRefCount == 0) &&
  entry.evictionEventRecorded

/-- Executes CAS blob unlink only if all live-reference and stream guards hold. -/
def unlinkCasBlob (entry : CasEntry) : CasEntry :=
  if canUnlinkCasBlob entry then
    { entry with state := .evicted }
  else
    entry

theorem cas_unlink_preserves_live_references_and_streams (entry : CasEntry) :
    ((entry.leaseCount > 0 ∨ entry.activeStreams > 0 ∨
      entry.availableDbRefCount > 0 ∨ entry.evictionEventRecorded = false) →
      canUnlinkCasBlob entry = false ∧ unlinkCasBlob entry = entry) ∧
    (entry.state ≠ .evicted → (unlinkCasBlob entry).state = .evicted →
      entry.state = .published ∧
      entry.leaseCount = 0 ∧
      entry.activeStreams = 0 ∧
      entry.availableDbRefCount = 0 ∧
      entry.evictionEventRecorded = true) := by
  constructor
  · intro hBusy
    have hGuard : canUnlinkCasBlob entry = false := by
      unfold canUnlinkCasBlob
      rcases hBusy with hLease | hStream | hRef | hNoEvent
      · have hNe : (entry.leaseCount == 0) = false := by
          simp [Nat.ne_of_gt hLease]
        simp [hNe]
      · have hNe : (entry.activeStreams == 0) = false := by
          simp [Nat.ne_of_gt hStream]
        simp [hNe]
      · have hNe : (entry.availableDbRefCount == 0) = false := by
          simp [Nat.ne_of_gt hRef]
        simp [hNe]
      · simp [hNoEvent]
    exact ⟨hGuard, by simp [unlinkCasBlob, hGuard]⟩
  · intro hNotEvicted hUnlinked
    unfold unlinkCasBlob at hUnlinked
    cases hCan : canUnlinkCasBlob entry with
    | false =>
      simp [hCan] at hUnlinked
      exact False.elim (hNotEvicted hUnlinked)
    | true =>
      simp only [canUnlinkCasBlob, Bool.and_eq_true, beq_iff_eq] at hCan
      rcases hCan with ⟨⟨⟨⟨hPub, hLease⟩, hStream⟩, hRef⟩, hEv⟩
      exact ⟨hPub, hLease, hStream, hRef, hEv⟩

/-! ## 6. Master Phase 9 Media Delivery & Provenance Theorem -/

/-- Master invariant bundling all five Phase 9 Media Artifact guarantees. -/
theorem mediaDeliveryAndProvenance_invariants
    (session : ClientSession) (targetExists targetHidden : Bool)
    (reqMeta : HttpRequestMeta) (epoch currentBootEpoch : Nat)
    (deviceActive sigValid notExpired : Bool)
    (pre post : List ManifestEntry) (manifestEntry : ManifestEntry)
    (transport : DeliveryTransport) (artifact : MediaArtifactSpec) (revealedIds : List Nat)
    (casEntry : CasEntry) :
    (session.deliveryTransport = .e2ee →
      issueMediaTicket session targetExists targetHidden = .errorForbidden ∧
      isPlaintextTicketIssued (issueMediaTicket session targetExists targetHidden) = false) ∧
    (classifyConnection reqMeta ≠ .local →
      authorizeMediaHttpRequest reqMeta (.local epoch) currentBootEpoch deviceActive targetHidden
        sigValid notExpired = false) ∧
    ((manifestEntry ∈ harvestDelta pre post →
        manifestEntry ∈ post ∧
        lookupManifestHash pre manifestEntry.pathId ≠ some manifestEntry.sha256) ∧
      (lookupManifestHash pre manifestEntry.pathId = some manifestEntry.sha256 →
        manifestEntry ∉ harvestDelta pre post)) ∧
    (artifact.trustLevel = .untrusted →
      artifact.id ∉ revealedIds →
      canAutoLoadMediaArtifact artifact revealedIds = false ∧
      computeInitialMediaFetch transport artifact revealedIds = .none) ∧
    (((casEntry.leaseCount > 0 ∨ casEntry.activeStreams > 0 ∨
        casEntry.availableDbRefCount > 0 ∨ casEntry.evictionEventRecorded = false) →
        canUnlinkCasBlob casEntry = false ∧ unlinkCasBlob casEntry = casEntry) ∧
      (casEntry.state ≠ .evicted → (unlinkCasBlob casEntry).state = .evicted →
        casEntry.state = .published ∧
        casEntry.leaseCount = 0 ∧
        casEntry.activeStreams = 0 ∧
        casEntry.availableDbRefCount = 0 ∧
        casEntry.evictionEventRecorded = true)) := by
  refine ⟨?e2ee, ?proxied, ?harvest, ?untrusted, ?cas⟩
  · intro hE2ee
    exact e2ee_never_issues_plaintext_ticket session targetExists targetHidden hE2ee
  · intro hNotLocal
    exact local_ticket_rejected_when_proxied reqMeta epoch currentBootEpoch deviceActive
      targetHidden sigValid notExpired hNotLocal
  · exact harvest_excludes_preexisting_unchanged pre post manifestEntry
  · intro hUntrusted hNotRevealed
    exact untrusted_media_zero_network_before_reveal transport artifact revealedIds
      hUntrusted hNotRevealed
  · exact cas_unlink_preserves_live_references_and_streams casEntry

end MediaDelivery
