# MediaDelivery.mediaDeliveryAndProvenance_invariants

Clean. Closed proof resting on standard axioms at most (Quot.sound, propext).

File: `MediaDeliveryAndProvenance.lean` · Module: `MediaDeliveryAndProvenance` · Lean: `v4.34.1`
Lemmas: 7 drawn of 7 · Proof blocks: 6 drawn of 6.

## Axioms
- `Quot.sound` (standard)
- `propext` (standard)

## Goals
- **root** (clean, assigned, proof)
  `session : ClientSession`
  `targetExists : Bool`
  `targetHidden : Bool`
  `reqMeta : HttpRequestMeta`
  `epoch : Nat`
  `currentBootEpoch : Nat`
  `deviceActive : Bool`
  `sigValid : Bool`
  `notExpired : Bool`
  `pre : List ManifestEntry`
  `post : List ManifestEntry`
  `manifestEntry : ManifestEntry`
  `transport : DeliveryTransport`
  `artifact : MediaArtifactSpec`
  `revealedIds : List Nat`
  `casEntry : CasEntry`
  `⊢ (session.deliveryTransport = DeliveryTransport.e2ee → issueMediaTicket session targetExists targetHidden = TicketResponse.errorForbidden ∧ isPlaintextTicketIssued (issueMediaTicket session targetExists targetHidden) = false) ∧ (classifyConnection reqMeta ≠ HttpConnKind.local → authorizeMediaHttpRequest reqMeta (TicketPrincipal.local epoch) currentBootEpoch deviceActive targetHidden sigValid notExpired = false) ∧ ((manifestEntry ∈ harvestDelta pre post → manifestEntry ∈ post ∧ lookupManifestHash pre manifestEntry.pathId ≠ some manifestEntry.sha256) ∧ (lookupManifestHash pre manifestEntry.pathId = some manifestEntry.sha256 → ¬manifestEntry ∈ harvestDelta pre post)) ∧ (artifact.trustLevel = TrustLevel.untrusted → ¬artifact.id ∈ revealedIds → canAutoLoadMediaArtifact artifact revealedIds = false ∧ computeInitialMediaFetch transport artifact revealedIds = MediaFetchEffect.none) ∧ (casEntry.leaseCount > 0 ∨ casEntry.activeStreams > 0 ∨ casEntry.availableDbRefCount > 0 ∨ casEntry.evictionEventRecorded = false → canUnlinkCasBlob casEntry = false ∧ unlinkCasBlob casEntry = casEntry) ∧ (casEntry.state ≠ CasBlobState.evicted → (unlinkCasBlob casEntry).state = CasBlobState.evicted → casEntry.state = CasBlobState.published ∧ casEntry.leaseCount = 0 ∧ casEntry.activeStreams = 0 ∧ casEntry.availableDbRefCount = 0 ∧ casEntry.evictionEventRecorded = true)`
  Tactics: `refine ⟨?e2ee, ?proxied, ?harvest, ?untrusted, ?cas⟩`
- **root.0 (e2ee)** (clean, assigned, proof)
  `session : ClientSession`
  `targetExists : Bool`
  `targetHidden : Bool`
  `reqMeta : HttpRequestMeta`
  `epoch : Nat`
  `currentBootEpoch : Nat`
  `deviceActive : Bool`
  `sigValid : Bool`
  `notExpired : Bool`
  `pre : List ManifestEntry`
  `post : List ManifestEntry`
  `manifestEntry : ManifestEntry`
  `transport : DeliveryTransport`
  `artifact : MediaArtifactSpec`
  `revealedIds : List Nat`
  `casEntry : CasEntry`
  `⊢ session.deliveryTransport = DeliveryTransport.e2ee → issueMediaTicket session targetExists targetHidden = TicketResponse.errorForbidden ∧ isPlaintextTicketIssued (issueMediaTicket session targetExists targetHidden) = false`
  Tactics: `intro hE2ee`; `exact e2ee_never_issues_plaintext_ticket session targetExists targetHidden hE2ee`
- **root.1 (proxied)** (clean, assigned, proof)
  `session : ClientSession`
  `targetExists : Bool`
  `targetHidden : Bool`
  `reqMeta : HttpRequestMeta`
  `epoch : Nat`
  `currentBootEpoch : Nat`
  `deviceActive : Bool`
  `sigValid : Bool`
  `notExpired : Bool`
  `pre : List ManifestEntry`
  `post : List ManifestEntry`
  `manifestEntry : ManifestEntry`
  `transport : DeliveryTransport`
  `artifact : MediaArtifactSpec`
  `revealedIds : List Nat`
  `casEntry : CasEntry`
  `⊢ classifyConnection reqMeta ≠ HttpConnKind.local → authorizeMediaHttpRequest reqMeta (TicketPrincipal.local epoch) currentBootEpoch deviceActive targetHidden sigValid notExpired = false`
  Tactics: `intro hNotLocal`; `exact local_ticket_rejected_when_proxied reqMeta epoch currentBootEpoch deviceActive targetHidden sigValid notExpired hNotLocal`
- **root.2 (harvest)** (clean, assigned, proof)
  `session : ClientSession`
  `targetExists : Bool`
  `targetHidden : Bool`
  `reqMeta : HttpRequestMeta`
  `epoch : Nat`
  `currentBootEpoch : Nat`
  `deviceActive : Bool`
  `sigValid : Bool`
  `notExpired : Bool`
  `pre : List ManifestEntry`
  `post : List ManifestEntry`
  `manifestEntry : ManifestEntry`
  `transport : DeliveryTransport`
  `artifact : MediaArtifactSpec`
  `revealedIds : List Nat`
  `casEntry : CasEntry`
  `⊢ (manifestEntry ∈ harvestDelta pre post → manifestEntry ∈ post ∧ lookupManifestHash pre manifestEntry.pathId ≠ some manifestEntry.sha256) ∧ (lookupManifestHash pre manifestEntry.pathId = some manifestEntry.sha256 → ¬manifestEntry ∈ harvestDelta pre post)`
  Tactics: `exact harvest_excludes_preexisting_unchanged pre post manifestEntry`
- **root.3 (untrusted)** (clean, assigned, proof)
  `session : ClientSession`
  `targetExists : Bool`
  `targetHidden : Bool`
  `reqMeta : HttpRequestMeta`
  `epoch : Nat`
  `currentBootEpoch : Nat`
  `deviceActive : Bool`
  `sigValid : Bool`
  `notExpired : Bool`
  `pre : List ManifestEntry`
  `post : List ManifestEntry`
  `manifestEntry : ManifestEntry`
  `transport : DeliveryTransport`
  `artifact : MediaArtifactSpec`
  `revealedIds : List Nat`
  `casEntry : CasEntry`
  `⊢ artifact.trustLevel = TrustLevel.untrusted → ¬artifact.id ∈ revealedIds → canAutoLoadMediaArtifact artifact revealedIds = false ∧ computeInitialMediaFetch transport artifact revealedIds = MediaFetchEffect.none`
  Tactics: `intro hUntrusted hNotRevealed`; `exact untrusted_media_zero_network_before_reveal transport artifact revealedIds hUntrusted hNotRevealed`
- **root.4 (cas)** (clean, assigned, proof)
  `session : ClientSession`
  `targetExists : Bool`
  `targetHidden : Bool`
  `reqMeta : HttpRequestMeta`
  `epoch : Nat`
  `currentBootEpoch : Nat`
  `deviceActive : Bool`
  `sigValid : Bool`
  `notExpired : Bool`
  `pre : List ManifestEntry`
  `post : List ManifestEntry`
  `manifestEntry : ManifestEntry`
  `transport : DeliveryTransport`
  `artifact : MediaArtifactSpec`
  `revealedIds : List Nat`
  `casEntry : CasEntry`
  `⊢ (casEntry.leaseCount > 0 ∨ casEntry.activeStreams > 0 ∨ casEntry.availableDbRefCount > 0 ∨ casEntry.evictionEventRecorded = false → canUnlinkCasBlob casEntry = false ∧ unlinkCasBlob casEntry = casEntry) ∧ (casEntry.state ≠ CasBlobState.evicted → (unlinkCasBlob casEntry).state = CasBlobState.evicted → casEntry.state = CasBlobState.published ∧ casEntry.leaseCount = 0 ∧ casEntry.activeStreams = 0 ∧ casEntry.availableDbRefCount = 0 ∧ casEntry.evictionEventRecorded = true)`
  Tactics: `exact cas_unlink_preserves_live_references_and_streams casEntry`

## Lemmas
- `MediaDelivery.mediaDeliveryAndProvenance_invariants` (theorem, MediaDeliveryAndProvenance:339) — Master invariant bundling all five Phase 9 Media Artifact guarantees.
  `∀ (session : MediaDelivery.ClientSession) (targetExists targetHidden : Bool) (reqMeta : MediaDelivery.HttpRequestMeta) (epoch currentBootEpoch : Nat) (deviceActive sigValid notExpired : Bool) (pre post : List MediaDelivery.ManifestEntry) (manifestEntry : MediaDelivery.ManifestEntry) (transport : MediaDelivery.DeliveryTransport) (artifact : MediaDelivery.MediaArtifactSpec) (revealedIds : List Nat) (casEntry : MediaDelivery.CasEntry), (session.deliveryTransport = MediaDelivery.DeliveryTransport.e2ee → MediaDelivery.issueMediaTicket session targetExists targetHidden = MediaDelivery.TicketResponse.errorForbidden ∧ MediaDelivery.isPlaintextTicketIssued (MediaDelivery.issueMediaTicket session targetExists targetHidden) = false) ∧ (MediaDelivery.classifyConnection reqMeta ≠ MediaDelivery.HttpConnKind.local → MediaDelivery.authorizeMediaHttpRequest reqMeta (MediaDelivery.TicketPrincipal.local epoch) currentBootEpoch deviceActive targetHidden sigValid notExpired = false) ∧ ((manifestEntry ∈ MediaDelivery.harvestDelta pre post → manifestEntry ∈ post ∧ MediaDelivery.lookupManifestHash pre manifestEntry.pathId ≠ some manifestEntry.sha256) ∧ (MediaDelivery.lookupManifestHash pre manifestEntry.pathId = some manifestEntry.sha256 → ¬manifestEntry ∈ MediaDelivery.harvestDelta pre post)) ∧ (artifact.trustLevel = MediaDelivery.TrustLevel.untrusted → ¬artifact.id ∈ revealedIds → MediaDelivery.canAutoLoadMediaArtifact artifact revealedIds = false ∧ MediaDelivery.computeInitialMediaFetch transport artifact revealedIds = MediaDelivery.MediaFetchEffect.none) ∧ (casEntry.leaseCount > 0 ∨ casEntry.activeStreams > 0 ∨ casEntry.availableDbRefCount > 0 ∨ casEntry.evictionEventRecorded = false → MediaDelivery.canUnlinkCasBlob casEntry = false ∧ MediaDelivery.unlinkCasBlob casEntry = casEntry) ∧ (casEntry.state ≠ MediaDelivery.CasBlobState.evicted → (MediaDelivery.unlinkCasBlob casEntry).state = MediaDelivery.CasBlobState.evicted → casEntry.state = MediaDelivery.CasBlobState.published ∧ casEntry.leaseCount = 0 ∧ casEntry.activeStreams = 0 ∧ casEntry.availableDbRefCount = 0 ∧ casEntry.evictionEventRecorded = true)`
  Library: Nat.ne_of_beq_eq_false, congrArg
- `MediaDelivery.cas_unlink_preserves_live_references_and_streams` (theorem, MediaDeliveryAndProvenance:299)
  `∀ (entry : MediaDelivery.CasEntry), (entry.leaseCount > 0 ∨ entry.activeStreams > 0 ∨ entry.availableDbRefCount > 0 ∨ entry.evictionEventRecorded = false → MediaDelivery.canUnlinkCasBlob entry = false ∧ MediaDelivery.unlinkCasBlob entry = entry) ∧ (entry.state ≠ MediaDelivery.CasBlobState.evicted → (MediaDelivery.unlinkCasBlob entry).state = MediaDelivery.CasBlobState.evicted → entry.state = MediaDelivery.CasBlobState.published ∧ entry.leaseCount = 0 ∧ entry.activeStreams = 0 ∧ entry.availableDbRefCount = 0 ∧ entry.evictionEventRecorded = true)`
  Library: Bool.and_eq_true, Bool.and_false, Bool.false_and, Bool.false_eq_true, Eq.symm, Eq.trans, Nat.instLawfulBEq, Nat.ne_of_gt, beq_eq_false_iff_ne._simp_1, beq_iff_eq, congr, congrArg, congrFun', eq_false, eq_self, instLawfulBEq, ite_eq_right_of_eq_false, not_false_eq_true, of_eq_true
- `MediaDelivery.e2ee_never_issues_plaintext_ticket` (theorem, MediaDeliveryAndProvenance:76)
  `∀ (session : MediaDelivery.ClientSession) (targetExists targetHidden : Bool), session.deliveryTransport = MediaDelivery.DeliveryTransport.e2ee → MediaDelivery.issueMediaTicket session targetExists targetHidden = MediaDelivery.TicketResponse.errorForbidden ∧ MediaDelivery.isPlaintextTicketIssued (MediaDelivery.issueMediaTicket session targetExists targetHidden) = false`
  Library: BEq.rfl, Eq.trans, EquivBEq.toReflBEq, Nat.ne_of_beq_eq_false, and_self, congr, congrArg, congrFun', eq_self, instEquivBEqOfLawfulBEq, instLawfulBEq, ite_eq_left_of_eq_true, of_eq_true
- `MediaDelivery.harvest_excludes_preexisting_unchanged` (theorem, MediaDeliveryAndProvenance:184)
  `∀ (pre post : List MediaDelivery.ManifestEntry) (entry : MediaDelivery.ManifestEntry), (entry ∈ MediaDelivery.harvestDelta pre post → entry ∈ post ∧ MediaDelivery.lookupManifestHash pre entry.pathId ≠ some entry.sha256) ∧ (MediaDelivery.lookupManifestHash pre entry.pathId = some entry.sha256 → ¬entry ∈ MediaDelivery.harvestDelta pre post)`
  Library: And.left, And.right, Iff.mp, List.mem_filter
- `MediaDelivery.isNewlyCreatedOrModified_eq_true_iff` (theorem, MediaDeliveryAndProvenance:173)
  `∀ (pre : List MediaDelivery.ManifestEntry) (candidate : MediaDelivery.ManifestEntry), MediaDelivery.isNewlyCreatedOrModified pre candidate = true ↔ MediaDelivery.lookupManifestHash pre candidate.pathId ≠ some candidate.sha256`
  Library: Eq.symm, Eq.trans, Nat.instLawfulBEq, Option.some.injEq, bne_iff_ne._simp_1, congr, congrArg, eq_false', eq_self, iff_self, noConfusion_of_Nat, not_false_eq_true, of_eq_true
- `MediaDelivery.local_ticket_rejected_when_proxied` (theorem, MediaDeliveryAndProvenance:136)
  `∀ (reqMeta : MediaDelivery.HttpRequestMeta) (epoch currentBootEpoch : Nat) (deviceActive targetHidden sigValid notExpired : Bool), MediaDelivery.classifyConnection reqMeta ≠ MediaDelivery.HttpConnKind.local → MediaDelivery.authorizeMediaHttpRequest reqMeta (MediaDelivery.TicketPrincipal.local epoch) currentBootEpoch deviceActive targetHidden sigValid notExpired = false`
  Library: Bool.false_and, Bool.false_eq_true, Bool.not_false, Bool.not_true, Bool.or_false, Bool.or_self, Bool.or_true, Eq.symm, Eq.trans, congr, congrArg, congrFun', eq_self, ite_eq_left_of_eq_true, ite_eq_right_of_eq_false, of_eq_true
- `MediaDelivery.untrusted_media_zero_network_before_reveal` (theorem, MediaDeliveryAndProvenance:247)
  `∀ (transport : MediaDelivery.DeliveryTransport) (artifact : MediaDelivery.MediaArtifactSpec) (revealedIds : List Nat), artifact.trustLevel = MediaDelivery.TrustLevel.untrusted → ¬artifact.id ∈ revealedIds → MediaDelivery.canAutoLoadMediaArtifact artifact revealedIds = false ∧ MediaDelivery.computeInitialMediaFetch transport artifact revealedIds = MediaDelivery.MediaFetchEffect.none`
  Library: Bool.and_false, Bool.not_false, Decidable.decide.congr_simp, Eq.symm, Eq.trans, Iff.mp, List.contains_eq_mem, List.contains_iff_mem, Nat.instLawfulBEq, congrArg, congrFun', decide_false, eq_false, eq_self, ite_eq_left_of_eq_true, of_eq_true
