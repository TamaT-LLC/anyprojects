-------------------------- MODULE GroupStage3Baton --------------------------
EXTENDS Naturals, FiniteSets, TLC

\* docs/08 §1.7。同じ人間発話から単独配達した先行 2 件と予約 1 件。
\* Git 変更あり、既定の landed。Inbox は後続の累計投入回数を観測する。
CONSTANT Predecessors
ASSUME Cardinality(Predecessors) = 2
\* 先行 ID の入れ替えだけを同一視する。権限と 2 件の異なる観測結果は区別する。
PredecessorSymmetry == Permutations(Predecessors)
Scopes == {"local", "full", "supervisor"}
Choices == {"released", "cancelled"}
Evidence(outcome, landed, trusted) ==
  [outcome |-> outcome, landed |-> landed, trusted |-> trusted]
Running == Evidence("running", FALSE, TRUE)
Tainted == Evidence("running", FALSE, FALSE)
Unmerged == Evidence("completed", FALSE, TRUE)
Landed == Evidence("completed", TRUE, TRUE)
ExternalCompletion == {Evidence("completed", landed, FALSE) : landed \in BOOLEAN}
Unsuccessful(trusted) == {Evidence(outcome, FALSE, trusted) : outcome \in {"failed", "cancelled"}}
Observations == {Tainted, Unmerged, Landed} \cup ExternalCompletion
                \cup Unsuccessful(TRUE) \cup Unsuccessful(FALSE)

VARIABLES evidence, settled, hold, actor, inbox
decision == <<hold, actor, inbox>>
vars == <<evidence, settled, decision>>

Init ==
  /\ evidence = [p \in Predecessors |-> Running]
  /\ settled = [p \in Predecessors |-> "none"]
  /\ hold = "held" /\ actor = "none" /\ inbox = 0

Settlement(obs) ==
  IF obs.outcome = "running" THEN "none"
  ELSE IF ~obs.trusted THEN "blocked_untrusted"
  ELSE IF obs.outcome /= "completed" THEN obs.outcome
  ELSE IF obs.landed THEN "succeeded" ELSE "none"

Resolve(who, status) ==
  /\ hold' = status /\ actor' = who
  /\ inbox' = IF status = "released" THEN inbox + 1 ELSE inbox

\* 手動操作の後も先行の観測を続け、最後の成功と解禁は同一遷移で確定する。
Observe(p, obs) ==
  /\ settled[p] = "none"
  /\ CASE evidence[p] = Running -> TRUE
       [] evidence[p] = Tainted -> ~obs.trusted /\ obs.outcome /= "running"
       [] OTHER -> obs \in ExternalCompletion \cup {Landed}
  /\ evidence' = [evidence EXCEPT ![p] = obs]
  /\ settled' = [settled EXCEPT ![p] = Settlement(obs)]
  /\ IF hold = "held" /\ (\A i \in Predecessors : settled'[i] = "succeeded")
       THEN Resolve("auto", "released")
       ELSE UNCHANGED decision

Manual(scope, status) ==
  /\ hold = "held" /\ scope \in {"local", "full"}
  /\ Resolve(scope, status)
  /\ UNCHANGED <<evidence, settled>>

Done ==
  /\ hold /= "held" /\ \A p \in Predecessors : settled[p] /= "none"
  /\ UNCHANGED vars

Next ==
  \/ \E p \in Predecessors, obs \in Observations : Observe(p, obs)
  \/ \E scope \in Scopes, status \in Choices : Manual(scope, status)
  \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ evidence \in [Predecessors -> Observations \cup {Running}]
  /\ settled \in [Predecessors -> {"none", "succeeded", "failed", "cancelled", "blocked_untrusted"}]
  /\ hold \in Choices \cup {"held"}
  /\ actor \in Scopes \cup {"auto", "none"}
  /\ inbox \in 0..1

\* 実際の Next から各権限・各操作の遷移先を検査する。先行結果に関する前提は置かない。
ManualChoiceAvailable ==
  hold = "held" =>
    \A scope \in {"local", "full"}, status \in {"released", "cancelled"} :
      ENABLED (Next /\ actor' = scope /\ hold' = status
                    /\ UNCHANGED <<evidence, settled>>
                    /\ inbox' = (IF status = "released" THEN 1 ELSE 0))

\* 取消・手動解禁で先行の成功自体が到達不能になると、不可逆性の検査が空振りする。
ObservationsAvailable ==
  \A p \in Predecessors :
    LET untrustedTerminal == ExternalCompletion \cup {Evidence("failed", FALSE, FALSE),
                                                     Evidence("cancelled", FALSE, FALSE)}
        possible == CASE evidence[p] = Running ->
                           {Tainted, Unmerged, Landed} \cup Unsuccessful(TRUE) \cup untrustedTerminal
                      [] evidence[p] = Unmerged -> ExternalCompletion \cup {Landed}
                      [] evidence[p] = Tainted -> untrustedTerminal
                      [] OTHER -> {}
    IN \A obs \in possible :
         ENABLED (Next /\ evidence' = [evidence EXCEPT ![p] = obs])

SettlementMatchesEvidence ==
  \A p \in Predecessors :
    LET e == evidence[p] IN
    /\ (settled[p] = "succeeded" <=> e.outcome = "completed" /\ e.landed /\ e.trusted)
    /\ (settled[p] = "blocked_untrusted" <=> ~e.trusted /\ e.outcome /= "running")
    /\ (settled[p] = "none" <=> e.outcome = "running" \/ e = Unmerged)
    /\ (e.trusted /\ e.outcome \in {"failed", "cancelled"} => settled[p] = e.outcome)

AuthorizedOnce ==
  /\ actor /= "supervisor"
  /\ (actor = "none" <=> hold = "held")
  /\ (actor = "auto" => hold = "released")
  /\ (inbox = 1 <=> hold = "released")

AtomicTrustedRelease ==
  [][
    /\ (hold = "held" /\ evidence' /= evidence =>
          IF \A p \in Predecessors : evidence'[p] = Landed /\ settled'[p] = "succeeded"
          THEN hold' = "released" /\ actor' = "auto" /\ inbox' = 1
          ELSE UNCHANGED decision)
    /\ (hold = "held" /\ evidence' = evidence /\ hold' /= hold =>
          actor' \in {"local", "full"})
  ]_vars

Finality ==
  [][
    /\ (hold \in {"cancelled", "released"} => UNCHANGED decision)
    /\ \A p \in Predecessors :
         /\ (settled[p] /= "none" => UNCHANGED <<settled[p], evidence[p]>>)
         /\ (~evidence[p].trusted => ~evidence'[p].trusted)
  ]_vars
=============================================================================
