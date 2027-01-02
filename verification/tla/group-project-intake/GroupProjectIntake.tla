-------------------------- MODULE GroupProjectIntake --------------------------
EXTENDS Naturals, Sequences, FiniteSets, TLC

\* docs/08 §1.3–1.7. Two reusable IDs across both queues and running intakes.
\* One unit of fuel exposes both the exhausted and replenished boundary.
Projects == {"P1", "P2"}
CONSTANTS Ids, Reserved
ASSUME Reserved \notin Ids \cup {0}
ASSUME Cardinality(Ids) = 2
ASSUME 0 \notin Ids

\* ID の名前だけを入れ替える。キューの順序と Project の区別は保つ。
IdSymmetry == Permutations(Ids)
Batches == {{"P1"}, {"P2"}, Projects}
VARIABLES GroupCoordinator, turn, intakeQueue, current, workOpen, closed, autonomousFuel
projectVars == <<turn, intakeQueue, current, workOpen, closed, autonomousFuel>>
VARIABLES hold, evidence, settled, reverseWakes
reservation == <<hold, evidence, settled>>
vars == <<GroupCoordinator, projectVars, reservation, reverseWakes>>

Evidence(outcome, landed, trusted) ==
  [outcome |-> outcome, landed |-> landed, trusted |-> trusted]
Pending == Evidence("pending", FALSE, TRUE)

Init ==
  /\ hold = "none" /\ evidence = Pending /\ settled = "none"
  /\ reverseWakes = 0
  /\ GroupCoordinator = "idle"
  /\ turn = [p \in Projects |-> "idle"]
  /\ intakeQueue = [p \in Projects |-> <<>>]
  /\ current = [p \in Projects |-> 0]
  /\ workOpen = [p \in Projects |-> FALSE]
  /\ closed = [p \in Projects |-> FALSE]
  /\ autonomousFuel = [p \in Projects |-> 1]

\* 人間の新しい発話以外の全遷移で、実際に親が起きた回数を数える。
CountWake ==
  reverseWakes' = IF GroupCoordinator = "idle" /\ GroupCoordinator' /= "idle"
                  THEN reverseWakes + 1 ELSE reverseWakes

OrdinaryStep == UNCHANGED reservation /\ CountWake

\* 通常配送は両 Project、先行処理中の競合は P1 の通常配送と自律起動に絞る。
Competing(p) == hold = "held" /\ evidence = Pending /\ p = "P1"

HumanGroupPrompt ==
  /\ hold = "none"
  /\ UNCHANGED <<reservation, reverseWakes>>
  /\ GroupCoordinator = "idle"
  /\ \E p \in Projects : ~closed[p]
  /\ GroupCoordinator' = "human_turn"
  /\ UNCHANGED projectVars

EndGroupTurn ==
  /\ GroupCoordinator = "human_turn"
  /\ GroupCoordinator' = "idle"
  /\ UNCHANGED projectVars
  /\ OrdinaryStep

Free(i) ==
  \A p \in Projects :
    /\ current[p] /= i
    /\ \A k \in DOMAIN intakeQueue[p] : intakeQueue[p][k] /= i

\* i assigns the P1 slot. P2 uses the other slot, including on split dispatch.
Slot(p, i) == IF p = "P1" THEN i ELSE CHOOSE j \in Ids : j /= i
Enqueue(targets, i, refuel) ==
  /\ \A p \in targets : ~closed[p] /\ Free(Slot(p, i))
  /\ intakeQueue' = [p \in Projects |->
        IF p \in targets THEN Append(intakeQueue[p], Slot(p, i)) ELSE intakeQueue[p]]
  /\ autonomousFuel' = [p \in Projects |->
        IF p \in refuel THEN 1 ELSE autonomousFuel[p]]
  /\ UNCHANGED <<turn, current, workOpen, closed>>

HumanDirect(p, i) ==
  /\ hold = "none" \/ (Competing(p) /\ turn[p] = "idle" /\ intakeQueue[p] = <<>>)
  /\ Enqueue({p}, i, {p})
  /\ UNCHANGED GroupCoordinator
  /\ OrdinaryStep

GroupDispatch(targets, i) ==
  /\ GroupCoordinator = "human_turn"
  /\ GroupCoordinator' = "idle"
  /\ Enqueue(targets, i, targets)
  /\ OrdinaryStep

\* 1 回の分割配送で P2 を先行、P1 を予約。通常配送と同じターン境界を使う。
ReserveAfter(i) ==
  /\ GroupCoordinator = "human_turn" /\ hold = "none"
  /\ \A p \in Projects :
       ~closed[p] /\ turn[p] = "idle" /\ ~workOpen[p] /\ intakeQueue[p] = <<>>
  /\ GroupCoordinator' = "idle" /\ hold' = "held"
  /\ Enqueue({"P2"}, i, Projects)
  /\ UNCHANGED <<evidence, settled>>
  /\ CountWake

\* 予約は競合する通常配送よりも古い。解禁時に配達可能な行を受理順に並べる。
ResolveHold(status) ==
  /\ hold' = status
  /\ intakeQueue' = IF status = "released"
       THEN [intakeQueue EXCEPT !["P1"] = <<Reserved>> \o @] ELSE intakeQueue
  /\ UNCHANGED <<GroupCoordinator, turn, current, workOpen, closed, autonomousFuel>>
  /\ CountWake

\* Git 変更あり、既定 landed。着地済みでも決済までの untrusted を優先する。
Observations == {Evidence("completed", FALSE, TRUE), Evidence("completed", TRUE, TRUE),
                 Evidence("completed", TRUE, FALSE), Evidence("failed", FALSE, TRUE),
                 Evidence("cancelled", FALSE, TRUE)}
Settlement(obs) ==
  CASE ~obs.trusted -> "blocked_untrusted"
    [] obs.trusted /\ obs.outcome /= "completed" -> obs.outcome
    [] OTHER -> IF obs.landed THEN "succeeded" ELSE "none"

ObserveClosure(obs) ==
  /\ hold = "held" /\ settled = "none"
  /\ intakeQueue["P2"] = <<>> /\ turn["P2"] = "idle"
  \* 自動解禁は P1 の実行中・未配達中も調べる。人間の判断は P1 の待機時で代表する。
  /\ (obs.landed /\ obs.trusted) \/ (turn["P1"] = "idle" /\ intakeQueue["P1"] = <<>>)
  /\ evidence = Pending \/ obs.landed
  /\ evidence' = obs /\ settled' = Settlement(obs)
  /\ ResolveHold(IF Settlement(obs) = "succeeded" THEN "released" ELSE "held")

HumanResolve(status) ==
  /\ hold = "held" /\ evidence /= Pending
  /\ ResolveHold(status)
  /\ UNCHANGED <<evidence, settled>>

StartIntake(p) ==
  /\ ~closed[p] /\ turn[p] = "idle"
  /\ intakeQueue[p] /= <<>>
  /\ current' = [current EXCEPT ![p] = Head(intakeQueue[p])]
  /\ intakeQueue' = [intakeQueue EXCEPT ![p] = Tail(@)]
  /\ turn' = [turn EXCEPT ![p] = "running_intake"]
  /\ UNCHANGED <<GroupCoordinator, workOpen, closed, autonomousFuel>>
  /\ OrdinaryStep

BackgroundWake(p) ==
  /\ hold = "none" \/ Competing(p)
  /\ ~closed[p] /\ turn[p] = "idle" /\ ~workOpen[p]
  /\ intakeQueue[p] = <<>> /\ autonomousFuel[p] > 0
  /\ autonomousFuel' = [autonomousFuel EXCEPT ![p] = @ - 1]
  /\ turn' = [turn EXCEPT ![p] = "running_auto"]
  /\ UNCHANGED <<GroupCoordinator, intakeQueue, current, workOpen, closed>>
  /\ OrdinaryStep

CompleteTurn(p) ==
  /\ turn[p] /= "idle"
  /\ turn' = [turn EXCEPT ![p] = "idle"]
  /\ current' = [current EXCEPT ![p] = 0]
  /\ UNCHANGED <<GroupCoordinator, intakeQueue, workOpen, closed, autonomousFuel>>
  /\ OrdinaryStep

\* A background turn can finish with a blocker requiring a human decision.
CreateDecision(p) ==
  /\ hold = "none"
  /\ turn[p] = "running_auto"
  /\ turn' = [turn EXCEPT ![p] = "idle"]
  /\ workOpen' = [workOpen EXCEPT ![p] = TRUE]
  /\ UNCHANGED <<GroupCoordinator, intakeQueue, current, closed, autonomousFuel>>
  /\ OrdinaryStep

ResolveDecision(p) ==
  /\ workOpen[p]
  /\ workOpen' = [workOpen EXCEPT ![p] = FALSE]
  /\ UNCHANGED <<GroupCoordinator, turn, intakeQueue, current, closed, autonomousFuel>>
  /\ OrdinaryStep

\* Only the commit observes authoritative state. An earlier preview holds no lock.
CommitClose(p) ==
  /\ ~(hold = "held" /\ (p = "P1" \/ settled = "none"))
  /\ ~closed[p] /\ turn[p] = "idle" /\ ~workOpen[p]
  /\ intakeQueue[p] = <<>>
  /\ closed' = [closed EXCEPT ![p] = TRUE]
  /\ autonomousFuel' = [autonomousFuel EXCEPT ![p] = 0]
  /\ UNCHANGED <<GroupCoordinator, turn, intakeQueue, current, workOpen>>
  /\ OrdinaryStep

Done ==
  /\ GroupCoordinator = "idle" /\ \A p \in Projects : closed[p]
  /\ UNCHANGED vars

Next ==
  \/ HumanGroupPrompt
  \/ EndGroupTurn
  \/ \E p \in Projects, i \in Ids : HumanDirect(p, i)
  \/ \E t \in Batches, i \in Ids : GroupDispatch(t, i)
  \/ \E i \in Ids : ReserveAfter(i)
  \/ \E obs \in Observations : ObserveClosure(obs)
  \/ \E status \in {"released", "cancelled"} : HumanResolve(status)
  \/ \E p \in Projects : StartIntake(p)
  \/ \E p \in Projects : BackgroundWake(p)
  \/ \E p \in Projects : CompleteTurn(p)
  \/ \E p \in Projects : CreateDecision(p)
  \/ \E p \in Projects : ResolveDecision(p)
  \/ \E p \in Projects : CommitClose(p)
  \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ hold \in {"none", "held", "released", "cancelled"}
  /\ evidence \in Observations \cup {Pending}
  /\ settled \in {"none", "succeeded", "failed", "cancelled", "blocked_untrusted"}
  /\ GroupCoordinator \in {"idle", "human_turn"}
  /\ turn \in [Projects -> {"idle", "running_auto", "running_intake"}]
  /\ current \in [Projects -> Ids \cup {0, Reserved}]
  /\ \A p \in Projects :
       /\ intakeQueue[p] \in Seq(Ids \cup {Reserved})
       /\ Len(intakeQueue[p]) <= 2
       /\ (Len(intakeQueue[p]) = 2 => intakeQueue[p][1] /= intakeQueue[p][2])
  /\ workOpen \in [Projects -> BOOLEAN]
  /\ closed \in [Projects -> BOOLEAN]
  /\ autonomousFuel \in [Projects -> 0..1]
  /\ \A p \in Projects : (current[p] /= 0) <=> (turn[p] = "running_intake")

\* 判断待ちの返信は受け付ける。自律起動とクローズは引き続き禁止する。
OpenDecisionAllowsIntake ==
  \A p \in Projects :
    (workOpen[p] /\ turn[p] = "idle" /\ intakeQueue[p] /= <<>>) =>
      ENABLED StartIntake(p)

CloseRequiresQuiescenceAndDrainedIntakes ==
  \A p \in Projects : closed[p] =>
    (turn[p] = "idle" /\ intakeQueue[p] = <<>> /\ ~workOpen[p])

\* Compare actual before/after values, including the ID selected for delivery.
NoAutoTurnPreemption ==
  [][\A p \in Projects :
    LET q == intakeQueue[p] IN
    /\ (Len(intakeQueue'[p]) > Len(q) =>
         /\ UNCHANGED <<turn, current, workOpen, closed>>
         /\ \/ /\ p = "P1" /\ hold = "held" /\ hold' = "released"
               /\ Free(Reserved) /\ intakeQueue'[p] = <<Reserved>> \o q
            \/ \E i \in Ids : Free(i) /\ intakeQueue'[p] = Append(q, i))
    /\ ((intakeQueue'[p] /= q /\ Len(intakeQueue'[p]) <= Len(q)) \/
        (turn'[p] = "running_intake" /\ turn[p] /= "running_intake") =>
         /\ turn[p] = "idle" /\ turn'[p] = "running_intake"
         /\ q /= <<>> /\ current'[p] = Head(q) /\ intakeQueue'[p] = Tail(q))
  ]_vars

\* 既に走っている自律ターンは続けられる。新しい起動だけを検査する。
NoAutoWakeDuringOpenDecisionOrPendingIntake ==
  [][\A p \in Projects :
    (turn[p] /= "running_auto" /\ turn'[p] = "running_auto") =>
      /\ turn[p] = "idle"
      /\ ~workOpen[p]
      /\ intakeQueue[p] = <<>>
  ]_vars

\* 返信を配達しても、判断を確定するまでは未決のままにする。
IntakePreservesOpenDecision ==
  [][\A p \in Projects :
    (turn[p] /= "running_intake" /\ turn'[p] = "running_intake") =>
      workOpen'[p] = workOpen[p]
  ]_vars

CloseCommitGuard ==
  [][\A p \in Projects :
    /\ (closed[p] => closed'[p])
    /\ (~closed[p] /\ closed'[p] =>
          /\ turn[p] = "idle" /\ intakeQueue[p] = <<>> /\ ~workOpen[p]
          /\ (hold = "held" => p /= "P1" /\ settled /= "none"))
  ]_vars

OneWayNoCoordinatorPingPong ==
  [][
    /\ (GroupCoordinator = "idle" /\ GroupCoordinator' /= "idle" => HumanGroupPrompt)
    /\ ((\E t \in Batches, i \in Ids : GroupDispatch(t, i)) =>
         GroupCoordinator = "human_turn")
  ]_vars

AutonomousFuelResetOnlyOnHumanOrigin ==
  [][\A p \in Projects :
    autonomousFuel'[p] > autonomousFuel[p] =>
      \/ \E i \in Ids : ReserveAfter(i)
      \/ /\ Len(intakeQueue'[p]) = Len(intakeQueue[p]) + 1
         /\ (\/ \E i \in Ids : HumanDirect(p, i)
             \/ /\ GroupCoordinator = "human_turn"
                /\ \E t \in Batches, i \in Ids : p \in t /\ GroupDispatch(t, i))
  ]_vars

ZeroReverseWakes == reverseWakes = 0

HeldNeverBlocksFIFO ==
  /\ (hold /= "released" => Free(Reserved))
  /\ \A p \in Projects :
       (turn[p] = "idle" /\ intakeQueue[p] /= <<>>) => ENABLED StartIntake(p)

HeldBlocksClose ==
  hold = "held" => ~closed["P1"] /\ (settled = "none" => ~closed["P2"])

ManualChoiceAvailable ==
  hold = "held" /\ evidence /= Pending =>
    (ENABLED HumanResolve("released")) /\ (ENABLED HumanResolve("cancelled"))

\* 検査側では決済関数を再利用せず、観測と確定結果を照合する。
AtomicTrustedRelease ==
  [][
    /\ (settled /= "none" => UNCHANGED <<settled, evidence>>)
    /\ (hold \in {"released", "cancelled"} => UNCHANGED hold)
    /\ (hold = "held" =>
         /\ hold' \in {"held", "released", "cancelled"}
         /\ (hold' = "released" =>
              /\ intakeQueue'["P1"] = <<Reserved>> \o intakeQueue["P1"]
              /\ UNCHANGED autonomousFuel
              /\ (HumanResolve("released") \/
                  (settled' = "succeeded" /\ evidence'.outcome = "completed"
                    /\ evidence'.landed /\ evidence'.trusted)))
         /\ (hold' = "cancelled" => HumanResolve("cancelled"))
         /\ (evidence' /= evidence =>
              /\ (evidence'.landed /\ evidence'.trusted <=> hold' = "released")
              /\ (evidence'.outcome = "completed" /\ ~evidence'.landed => settled' = "none")
              /\ (~evidence'.trusted => settled' = "blocked_untrusted")
              /\ (evidence'.outcome \in {"failed", "cancelled"} => settled' = evidence'.outcome)))
  ]_vars
=============================================================================
