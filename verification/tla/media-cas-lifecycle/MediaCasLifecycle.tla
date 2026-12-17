------------------------- MODULE MediaCasLifecycle -------------------------
EXTENDS Naturals

(*
 * AnyProjects Phase 9 Media Artifact Content-Addressed Storage (CAS)
 * Lifecycle, In-Memory Leases, Active Stream Retainers, Durable DB RefCount,
 * Quota/Retention Eviction Ordering, and Crash Sweep Model (AC-901 / AC-902).
 *
 * Reference specification:
 * - docs/02-backend-and-data-spec.md (§7.1-§7.3)
 * - docs/05-evidence-and-decision-plane-spec.md (§1.2, §8.1 AC-901)
 *
 * Key invariants verified:
 * 1. ReferencedBlobNeverMissingOnDisk: Any blob with durable DB refCount > 0
 *    (availability = "available") is always "published" on disk.
 * 2. LeasedOrStreamingBlobNeverUnlinked: Any blob with an in-memory lease or
 *    active delivery stream is never "absent" or "evicted" (and active streams
 *    only exist on "published" blobs).
 * 3. EvictionRequiresZeroActiveStreamsAndDurableEvent: Recording eviction or
 *    unlinking to "evicted" requires zero activeStreams, zero leaseCount, zero
 *    available dbRefCount, and durable evictionEventRecorded = TRUE.
 * 4. NoDeadlock: Every non-terminal state can progress to clean eviction.
 *)

CONSTANT MaxRefs

VARIABLES
  casState,              \* "absent" | "staging" | "published" | "evicted"
  leaseCount,            \* 0..MaxRefs: in-memory ingest/publish leases
  activeStreams,         \* 0..MaxRefs: in-memory HTTP/E2EE active stream retainers
  dbRefCount,            \* 0..MaxRefs: durable media_artifacts rows (availability="available")
  evictionEventRecorded  \* BOOLEAN: TRUE once MediaArtifactsEvicted committed before unlink

vars == <<casState, leaseCount, activeStreams, dbRefCount, evictionEventRecorded>>

CasStates == {"absent", "staging", "published", "evicted"}

Init ==
  /\ casState = "absent"
  /\ leaseCount = 0
  /\ activeStreams = 0
  /\ dbRefCount = 0
  /\ evictionEventRecorded = FALSE

\* Acquire an in-memory lease and write a staging .tmp file (or join concurrent staging).
BeginStageIngest ==
  /\ casState \in {"absent", "staging"}
  /\ leaseCount < MaxRefs
  /\ casState' = "staging"
  /\ leaseCount' = leaseCount + 1
  /\ evictionEventRecorded' = FALSE
  /\ UNCHANGED <<activeStreams, dbRefCount>>

\* Deduplicated ingest of an already-published sha256 acquires a lease first
\* (cancelling any pending unlinked eviction flag before DB ref insert).
AcquireLeaseOnPublished ==
  /\ casState = "published"
  /\ leaseCount < MaxRefs
  /\ leaseCount' = leaseCount + 1
  /\ evictionEventRecorded' = FALSE
  /\ UNCHANGED <<casState, activeStreams, dbRefCount>>

\* Atomic fsync + rename from staging/<ulid>.tmp to media/<sha256[0..2]>/<sha256>.
PublishStagedBlob ==
  /\ casState = "staging"
  /\ leaseCount > 0
  /\ casState' = "published"
  /\ evictionEventRecorded' = FALSE
  /\ UNCHANGED <<leaseCount, activeStreams, dbRefCount>>

\* Persist MediaArtifactsRecorded (availability="available") while holding lease.
CommitDurableRef ==
  /\ casState = "published"
  /\ leaseCount > 0
  /\ dbRefCount < MaxRefs
  /\ dbRefCount' = dbRefCount + 1
  /\ evictionEventRecorded' = FALSE
  /\ UNCHANGED <<casState, leaseCount, activeStreams>>

\* Release an in-memory lease (after DB commit or aborted staging).
ReleaseLease ==
  /\ leaseCount > 0
  /\ leaseCount' = leaseCount - 1
  /\ UNCHANGED <<casState, activeStreams, dbRefCount, evictionEventRecorded>>

\* Startup orphan sweep or abort cleanup removes unleased, unreferenced staging files.
CleanupOrphanStaging ==
  /\ casState = "staging"
  /\ leaseCount = 0
  /\ activeStreams = 0
  /\ dbRefCount = 0
  /\ casState' = "absent"
  /\ UNCHANGED <<leaseCount, activeStreams, dbRefCount, evictionEventRecorded>>

\* Open a Direct HTTP Range or E2EE chunk delivery stream on an available published blob.
OpenDeliveryStream ==
  /\ casState = "published"
  /\ dbRefCount > 0
  /\ activeStreams < MaxRefs
  /\ activeStreams' = activeStreams + 1
  /\ UNCHANGED <<casState, leaseCount, dbRefCount, evictionEventRecorded>>

\* Close or abort an active delivery stream.
CloseDeliveryStream ==
  /\ activeStreams > 0
  /\ activeStreams' = activeStreams - 1
  /\ UNCHANGED <<casState, leaseCount, dbRefCount, evictionEventRecorded>>

\* Drop one redundant available ref when multiple artifacts share the same sha256.
EvictPartialRef ==
  /\ casState = "published"
  /\ leaseCount = 0
  /\ activeStreams = 0
  /\ dbRefCount > 1
  /\ dbRefCount' = dbRefCount - 1
  /\ UNCHANGED <<casState, leaseCount, activeStreams, evictionEventRecorded>>

\* Evict the final available DB reference by committing MediaArtifactsEvicted first.
RecordFinalEvictionEvent ==
  /\ casState = "published"
  /\ leaseCount = 0
  /\ activeStreams = 0
  /\ dbRefCount = 1
  /\ dbRefCount' = 0
  /\ evictionEventRecorded' = TRUE
  /\ UNCHANGED <<casState, leaseCount, activeStreams>>

\* Mark an unreferenced published orphan (e.g. crash between publish and DB commit) as evicted.
SweepOrphanPublished ==
  /\ casState = "published"
  /\ leaseCount = 0
  /\ activeStreams = 0
  /\ dbRefCount = 0
  /\ ~evictionEventRecorded
  /\ evictionEventRecorded' = TRUE
  /\ UNCHANGED <<casState, leaseCount, activeStreams, dbRefCount>>

\* Unlink CAS blob only after re-verifying dbRefCount=0, leaseCount=0, activeStreams=0,
\* and durable evictionEventRecorded=TRUE.
UnlinkEvictedBlob ==
  /\ casState = "published"
  /\ leaseCount = 0
  /\ activeStreams = 0
  /\ dbRefCount = 0
  /\ evictionEventRecorded
  /\ casState' = "evicted"
  /\ UNCHANGED <<leaseCount, activeStreams, dbRefCount, evictionEventRecorded>>

\* Daemon crash loses in-memory leases and active streams while preserving disk & DB state.
DaemonCrash ==
  /\ (leaseCount > 0 \/ activeStreams > 0)
  /\ leaseCount' = 0
  /\ activeStreams' = 0
  /\ UNCHANGED <<casState, dbRefCount, evictionEventRecorded>>

\* Terminal stuttering once blob has been cleanly evicted and unlinked.
Done ==
  /\ casState = "evicted"
  /\ leaseCount = 0
  /\ activeStreams = 0
  /\ dbRefCount = 0
  /\ evictionEventRecorded
  /\ UNCHANGED vars

Next ==
  \/ BeginStageIngest
  \/ AcquireLeaseOnPublished
  \/ PublishStagedBlob
  \/ CommitDurableRef
  \/ ReleaseLease
  \/ CleanupOrphanStaging
  \/ OpenDeliveryStream
  \/ CloseDeliveryStream
  \/ EvictPartialRef
  \/ RecordFinalEvictionEvent
  \/ SweepOrphanPublished
  \/ UnlinkEvictedBlob
  \/ DaemonCrash
  \/ Done

Spec == Init /\ [][Next]_vars

(* ==================== Invariants ==================== *)

TypeOK ==
  /\ casState \in CasStates
  /\ leaseCount \in 0..MaxRefs
  /\ activeStreams \in 0..MaxRefs
  /\ dbRefCount \in 0..MaxRefs
  /\ evictionEventRecorded \in BOOLEAN

ReferencedBlobNeverMissingOnDisk ==
  (dbRefCount > 0) => (casState = "published")

LeasedOrStreamingBlobNeverUnlinked ==
  (leaseCount > 0 \/ activeStreams > 0) =>
    /\ casState \in {"staging", "published"}
    /\ (activeStreams > 0 => casState = "published")

EvictionRequiresZeroActiveStreamsAndDurableEvent ==
  /\ (evictionEventRecorded =>
        /\ activeStreams = 0
        /\ leaseCount = 0
        /\ dbRefCount = 0
        /\ casState \in {"published", "evicted"})
  /\ (casState = "evicted" =>
        /\ activeStreams = 0
        /\ leaseCount = 0
        /\ dbRefCount = 0
        /\ evictionEventRecorded)

(* ==================== Temporal Property ==================== *)

EvictedBlobNeverResurrected ==
  [][(casState = "evicted") => (casState' = "evicted" /\ UNCHANGED vars)]_vars

=============================================================================
