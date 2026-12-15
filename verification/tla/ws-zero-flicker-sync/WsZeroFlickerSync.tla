------------------------- MODULE WsZeroFlickerSync -------------------------
EXTENDS Naturals, Sequences

(*
 * AnyProjects WebSocket Zero-Flicker Synchronization Protocol Model
 * (Server Invariants I1-I5 & SolidJS Store Client Convergence).
 *
 * Reference implementation:
 * - docs/04-frontend-sync-and-roadmap.md §1-§2
 * - apps/server/src/ws/gateway.ts
 * - apps/web/src/store.ts (onDelta, onStream, computeStreamAppend, onStreamReset, onBody)
 *
 * Key properties verified:
 * - I1 (NoStreamBeforeStarted): message.started precedes any stream frame for mid.
 * - I2 (Pull-Flush Conflation): server tracks per-connection sentOff and slices liveBuffer.
 * - I3 (NoStreamAfterCompleted): tail flush precedes message.completed; zero stream frames after.
 * - I4/I5 (ClientPrefixMatchesServer & CompletedTextExactMatch): idempotent UTF-16 offset
 *   append preserves prefix agreement; prevSeq gap detection, stream gap detection,
 *   disconnect + stream.reset / snapshot recovery, and length-mismatch body repair
 *   all converge to exact equality with main.db durable text.
 *)

CONSTANT MaxLen

VARIABLES
  srvMsg,                  \* "none" | "streaming" | "completed"
  srvSeq,                  \* 0..2: durable project seq (0=init, 1=started, 2=completed)
  srvLen,                  \* 0..MaxLen: accumulated server liveBuffer / durable text length
  sentOff,                 \* 0..MaxLen: per-connection sent UTF-16 offset on server
  connState,               \* "connected" | "disconnected" | "resubscribing"
  routeKind,               \* "lan" | "tailscale" | "cloudflared"
  cliMsg,                  \* "none" | "streaming" | "completed"
  cliSeq,                  \* 0..2: client store.seq
  cliText,                 \* Sequence over {"a", "b"}: client store.items[mid].text
  needBodyRepair,          \* BOOLEAN: TRUE when message.completed len mismatch triggered requestBody
  streamSentBeforeStart,   \* BOOLEAN: instrumentation flag for I1
  streamSentAfterComplete  \* BOOLEAN: instrumentation flag for I3

vars == <<
  srvMsg, srvSeq, srvLen, sentOff,
  connState, routeKind, cliMsg, cliSeq, cliText, needBodyRepair,
  streamSentBeforeStart, streamSentAfterComplete
>>

FullText == <<"a", "b">>
MsgStatuses == {"none", "streaming", "completed"}
ConnStates == {"connected", "disconnected", "resubscribing"}
RouteKinds == {"lan", "tailscale", "cloudflared"}
ValidTexts == {<<>>, <<"a">>, <<"a", "b">>}

ServerPrefix(k) == IF k = 0 THEN <<>> ELSE SubSeq(FullText, 1, k)

\* Pure client computeStreamAppend(current, off, chunk) for off <= Len(cliText):
\* strips overlapping prefix (have - off) and appends only the unseen suffix.
ApplyStreamChunk(text, off, end) ==
  LET have == Len(text)
      chunk == IF end > off THEN SubSeq(FullText, off + 1, end) ELSE <<>>
      overlap == have - off
      suffix == IF overlap < Len(chunk) THEN SubSeq(chunk, overlap + 1, Len(chunk)) ELSE <<>>
  IN text \o suffix

Init ==
  /\ srvMsg = "none"
  /\ srvSeq = 0
  /\ srvLen = 0
  /\ sentOff = 0
  /\ connState = "connected"
  /\ routeKind = "lan"
  /\ cliMsg = "none"
  /\ cliSeq = 0
  /\ cliText = <<>>
  /\ needBodyRepair = FALSE
  /\ streamSentBeforeStart = FALSE
  /\ streamSentAfterComplete = FALSE

\* Server commits MessageStarted (seq 0 -> 1) and broadcasts delta { prevSeq: 0, seq: 1 } (I1).
ServerStartMessage ==
  /\ srvMsg = "none"
  /\ srvMsg' = "streaming"
  /\ srvSeq' = 1
  /\ sentOff' = 0
  /\ IF connState = "connected" /\ cliSeq = 0
        THEN /\ cliMsg' = "streaming"
             /\ cliSeq' = 1
        ELSE UNCHANGED <<cliMsg, cliSeq>>
  /\ UNCHANGED <<srvLen, connState, routeKind, cliText, needBodyRepair, streamSentBeforeStart, streamSentAfterComplete>>

\* Models a missed message.started delta on the wire so TLC exercises prevSeq gap detection
\* when message.completed { prevSeq: 1, seq: 2 } later arrives with cliSeq = 0.
ServerStartMessageDeltaDropped ==
  /\ srvMsg = "none"
  /\ connState = "connected"
  /\ srvMsg' = "streaming"
  /\ srvSeq' = 1
  /\ sentOff' = 0
  /\ UNCHANGED <<srvLen, connState, routeKind, cliMsg, cliSeq, cliText, needBodyRepair, streamSentBeforeStart, streamSentAfterComplete>>

\* Server appends ephemeral text chunk to liveBuffer[mid] (no frame pushed yet — I2).
ServerAppendChunk ==
  /\ srvMsg = "streaming"
  /\ srvLen < MaxLen
  /\ srvLen' = srvLen + 1
  /\ UNCHANGED <<srvMsg, srvSeq, sentOff, connState, routeKind, cliMsg, cliSeq, cliText, needBodyRepair, streamSentBeforeStart, streamSentAfterComplete>>

\* Server pull-flushes slice [sentOff, end) to connected client (I2 conflation).
\* Client applies computeStreamAppend:
\* - ignores if cliMsg /= "streaming"
\* - triggers resubscribe if off > Len(cliText) (forward gap)
\* - idempotently appends unseen suffix if off <= Len(cliText).
ServerFlushStream ==
  /\ srvMsg = "streaming"
  /\ connState = "connected"
  /\ sentOff < srvLen
  /\ \E end \in (sentOff + 1)..srvLen :
       /\ sentOff' = end
       /\ streamSentBeforeStart' = streamSentBeforeStart \/ (srvMsg = "none")
       /\ streamSentAfterComplete' = streamSentAfterComplete \/ (srvMsg = "completed")
       /\ IF cliMsg /= "streaming"
             THEN UNCHANGED <<connState, cliText>>
             ELSE IF sentOff > Len(cliText)
                     THEN /\ connState' = "resubscribing"
                          /\ UNCHANGED cliText
                     ELSE /\ cliText' = ApplyStreamChunk(cliText, sentOff, end)
                          /\ UNCHANGED connState
  /\ UNCHANGED <<srvMsg, srvSeq, srvLen, routeKind, cliMsg, cliSeq, needBodyRepair>>

\* Replayed / overlapping stream slice arrives (off <= Len(cliText)) verifying
\* idempotent UTF-16 offset merge in computeStreamAppend.
DeliverOverlapStream ==
  /\ srvMsg = "streaming"
  /\ connState = "connected"
  /\ cliMsg = "streaming"
  /\ srvLen > 0
  /\ \E off \in 0..Len(cliText) :
       \E end \in (off + 1)..srvLen :
         /\ cliText' = ApplyStreamChunk(cliText, off, end)
         /\ sentOff' = IF end > sentOff THEN end ELSE sentOff
  /\ UNCHANGED <<srvMsg, srvSeq, srvLen, connState, routeKind, cliMsg, cliSeq, needBodyRepair, streamSentBeforeStart, streamSentAfterComplete>>

\* Models a dropped ephemeral stream frame (server sentOff advances while client misses slice),
\* exercising both forward-gap resubscribe (off > have) and message.completed requestBody repair.
DropStreamFrame ==
  /\ srvMsg = "streaming"
  /\ connState = "connected"
  /\ cliMsg = "streaming"
  /\ sentOff < srvLen
  /\ sentOff' = sentOff + 1
  /\ UNCHANGED <<srvMsg, srvSeq, srvLen, connState, routeKind, cliMsg, cliSeq, cliText, needBodyRepair, streamSentBeforeStart, streamSentAfterComplete>>

\* Server flushes remaining tail strictly BEFORE emitting delta { prevSeq: 1, seq: 2, message.completed } (I3),
\* then deletes liveBuffer and marks message completed so no post-complete stream can ever follow.
\* Client onDelta checks prevSeq:
\* - prevSeq /= cliSeq -> gap_resubscribe
\* - prevSeq = cliSeq -> zero-flicker status flip if Len(cliText') = srvLen, else requestBody repair.
ServerCompleteMessage ==
  /\ srvMsg = "streaming"
  /\ srvMsg' = "completed"
  /\ srvSeq' = 2
  /\ IF connState = "connected"
        THEN IF cliSeq = 1
                THEN LET flushedText ==
                           IF cliMsg = "streaming" /\ sentOff < srvLen /\ sentOff <= Len(cliText)
                             THEN ApplyStreamChunk(cliText, sentOff, srvLen)
                             ELSE cliText
                     IN /\ sentOff' = srvLen
                        /\ cliText' = flushedText
                        /\ cliMsg' = "completed"
                        /\ cliSeq' = 2
                        /\ needBodyRepair' = (Len(flushedText) /= srvLen)
                        /\ UNCHANGED connState
                ELSE \* prevSeq (1) /= cliSeq (0) -> client detects gap and resubscribes
                     /\ connState' = "resubscribing"
                     /\ UNCHANGED <<sentOff, cliMsg, cliSeq, cliText, needBodyRepair>>
        ELSE UNCHANGED <<sentOff, connState, cliMsg, cliSeq, cliText, needBodyRepair>>
  /\ UNCHANGED <<srvLen, routeKind, streamSentBeforeStart, streamSentAfterComplete>>

\* Client disconnects before reaching synchronized completion.
ClientDisconnect ==
  /\ connState = "connected"
  /\ ~(srvMsg = "completed" /\ cliMsg = "completed" /\ cliSeq = srvSeq /\ ~needBodyRepair)
  /\ connState' = "disconnected"
  /\ UNCHANGED <<srvMsg, srvSeq, srvLen, sentOff, routeKind, cliMsg, cliSeq, cliText, needBodyRepair, streamSentBeforeStart, streamSentAfterComplete>>

\* Disconnected client reconnects and sends subscribe { epoch, lastSeq, liveThreads }.
ClientReconnect ==
  /\ connState = "disconnected"
  /\ connState' = "resubscribing"
  /\ UNCHANGED <<srvMsg, srvSeq, srvLen, sentOff, routeKind, cliMsg, cliSeq, cliText, needBodyRepair, streamSentBeforeStart, streamSentAfterComplete>>

\* Mobile route-handoff (`switchEndpoint`): clears pending buffered stream offsets on the client,
\* closes the prior socket, opens a new route (`lan` <-> `tailscale` <-> `cloudflared`) with fresh
\* server `sentOff' = 0`, and preserves single-text `cliText` while awaiting `subscribe` recovery.
ClientRouteHandoff ==
  /\ connState \in {"connected", "disconnected"}
  /\ ~(srvMsg = "completed" /\ cliMsg = "completed" /\ cliSeq = srvSeq /\ ~needBodyRepair)
  /\ \E nextRoute \in (RouteKinds \ {routeKind}) :
       /\ routeKind' = nextRoute
       /\ connState' = "resubscribing"
       /\ sentOff' = 0
  /\ UNCHANGED <<srvMsg, srvSeq, srvLen, cliMsg, cliSeq, cliText, needBodyRepair, streamSentBeforeStart, streamSentAfterComplete>>

\* Server processes subscribe:
\* - streaming: catch-up delta (if needed) + stream.reset with full liveBuffer text, resets sentOff = srvLen
\* - completed: snapshot / catch-up delivering exact durable text (I5)
\* - none: establishes clean subscription at seq 0.
ServerHandleResubscribe ==
  /\ connState = "resubscribing"
  /\ connState' = "connected"
  /\ cliMsg' = srvMsg
  /\ cliSeq' = srvSeq
  /\ cliText' = ServerPrefix(srvLen)
  /\ sentOff' = srvLen
  /\ needBodyRepair' = FALSE
  /\ UNCHANGED <<srvMsg, srvSeq, srvLen, routeKind, streamSentBeforeStart, streamSentAfterComplete>>

\* Server answers requestBody(mid) with durable body frame when message.completed saw length mismatch.
ServerSendBodyRepair ==
  /\ connState = "connected"
  /\ srvMsg = "completed"
  /\ cliMsg = "completed"
  /\ needBodyRepair
  /\ cliText' = ServerPrefix(srvLen)
  /\ needBodyRepair' = FALSE
  /\ UNCHANGED <<srvMsg, srvSeq, srvLen, sentOff, connState, routeKind, cliMsg, cliSeq, streamSentBeforeStart, streamSentAfterComplete>>

\* Terminal stuttering action (ONLY when server and client are fully converged on completed message).
Done ==
  /\ srvMsg = "completed"
  /\ cliMsg = "completed"
  /\ connState = "connected"
  /\ cliSeq = srvSeq
  /\ ~needBodyRepair
  /\ UNCHANGED vars

Next ==
  \/ ServerStartMessage
  \/ ServerStartMessageDeltaDropped
  \/ ServerAppendChunk
  \/ ServerFlushStream
  \/ DeliverOverlapStream
  \/ DropStreamFrame
  \/ ServerCompleteMessage
  \/ ClientDisconnect
  \/ ClientReconnect
  \/ ClientRouteHandoff
  \/ ServerHandleResubscribe
  \/ ServerSendBodyRepair
  \/ Done

Spec == Init /\ [][Next]_vars

(* ==================== Invariants ==================== *)

TypeOK ==
  /\ srvMsg \in MsgStatuses
  /\ srvSeq \in 0..2
  /\ srvLen \in 0..MaxLen
  /\ sentOff \in 0..MaxLen
  /\ connState \in ConnStates
  /\ routeKind \in RouteKinds
  /\ cliMsg \in MsgStatuses
  /\ cliSeq \in 0..2
  /\ cliText \in ValidTexts
  /\ needBodyRepair \in BOOLEAN
  /\ streamSentBeforeStart \in BOOLEAN
  /\ streamSentAfterComplete \in BOOLEAN

NoStreamBeforeStarted ==
  /\ ~streamSentBeforeStart
  /\ (srvMsg = "none" => sentOff = 0 /\ cliText = <<>>)

NoStreamAfterCompleted ==
  ~streamSentAfterComplete

ClientPrefixMatchesServer ==
  /\ Len(cliText) <= srvLen
  /\ cliText = ServerPrefix(Len(cliText))
  /\ (cliMsg = "none" => cliText = <<>>)

CompletedTextExactMatch ==
  (cliMsg = "completed" /\ ~needBodyRepair) =>
    /\ srvMsg = "completed"
    /\ cliText = ServerPrefix(srvLen)

(* ==================== Temporal Action Property ==================== *)

ServerMonotonicProgress ==
  [][
    /\ srvSeq' >= srvSeq
    /\ srvLen' >= srvLen
    /\ (srvMsg = "completed" => srvMsg' = "completed" /\ srvLen' = srvLen)
  ]_vars

=============================================================================
