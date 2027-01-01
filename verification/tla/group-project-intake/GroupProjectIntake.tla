-------------------------- MODULE GroupProjectIntake --------------------------
EXTENDS Naturals, Sequences, FiniteSets, TLC

\* docs/08 §1.3–1.6. Two reusable IDs across both queues and running intakes.
\* One unit of fuel exposes both the exhausted and replenished boundary.
Projects == {"P1", "P2"}
CONSTANT Ids
ASSUME Cardinality(Ids) = 2
ASSUME 0 \notin Ids

\* ID の名前だけを入れ替える。キューの順序と Project の区別は保つ。
IdSymmetry == Permutations(Ids)
Batches == {{"P1"}, {"P2"}, Projects}
VARIABLES GroupCoordinator, turn, intakeQueue, current, workOpen, closed, autonomousFuel
projectVars == <<turn, intakeQueue, current, workOpen, closed, autonomousFuel>>
vars == <<GroupCoordinator, projectVars>>

Init ==
  /\ GroupCoordinator = "idle"
  /\ turn = [p \in Projects |-> "idle"]
  /\ intakeQueue = [p \in Projects |-> <<>>]
  /\ current = [p \in Projects |-> 0]
  /\ workOpen = [p \in Projects |-> FALSE]
  /\ closed = [p \in Projects |-> FALSE]
  /\ autonomousFuel = [p \in Projects |-> 1]

HumanGroupPrompt ==
  /\ GroupCoordinator = "idle"
  /\ \E p \in Projects : ~closed[p]
  /\ GroupCoordinator' = "human_turn"
  /\ UNCHANGED projectVars

EndGroupTurn ==
  /\ GroupCoordinator = "human_turn"
  /\ GroupCoordinator' = "idle"
  /\ UNCHANGED projectVars

Free(i) ==
  \A p \in Projects :
    /\ current[p] /= i
    /\ \A k \in DOMAIN intakeQueue[p] : intakeQueue[p][k] /= i

\* i assigns the P1 slot. P2 uses the other slot, including on split dispatch.
Slot(p, i) == IF p = "P1" THEN i ELSE CHOOSE j \in Ids : j /= i
Enqueue(targets, i) ==
  /\ \A p \in targets : ~closed[p] /\ Free(Slot(p, i))
  /\ intakeQueue' = [p \in Projects |->
        IF p \in targets THEN Append(intakeQueue[p], Slot(p, i)) ELSE intakeQueue[p]]
  /\ autonomousFuel' = [p \in Projects |->
        IF p \in targets THEN 1 ELSE autonomousFuel[p]]
  /\ UNCHANGED <<turn, current, workOpen, closed>>

HumanDirect(p, i) ==
  /\ Enqueue({p}, i)
  /\ UNCHANGED GroupCoordinator

GroupDispatch(targets, i) ==
  /\ GroupCoordinator = "human_turn"
  /\ GroupCoordinator' = "idle"
  /\ Enqueue(targets, i)

StartIntake(p) ==
  /\ ~closed[p] /\ turn[p] = "idle"
  /\ intakeQueue[p] /= <<>>
  /\ current' = [current EXCEPT ![p] = Head(intakeQueue[p])]
  /\ intakeQueue' = [intakeQueue EXCEPT ![p] = Tail(@)]
  /\ turn' = [turn EXCEPT ![p] = "running_intake"]
  /\ UNCHANGED <<GroupCoordinator, workOpen, closed, autonomousFuel>>

BackgroundWake(p) ==
  /\ ~closed[p] /\ turn[p] = "idle" /\ ~workOpen[p]
  /\ intakeQueue[p] = <<>> /\ autonomousFuel[p] > 0
  /\ autonomousFuel' = [autonomousFuel EXCEPT ![p] = @ - 1]
  /\ turn' = [turn EXCEPT ![p] = "running_auto"]
  /\ UNCHANGED <<GroupCoordinator, intakeQueue, current, workOpen, closed>>

CompleteTurn(p) ==
  /\ turn[p] /= "idle"
  /\ turn' = [turn EXCEPT ![p] = "idle"]
  /\ current' = [current EXCEPT ![p] = 0]
  /\ UNCHANGED <<GroupCoordinator, intakeQueue, workOpen, closed, autonomousFuel>>

\* A background turn can finish with a blocker requiring a human decision.
CreateDecision(p) ==
  /\ turn[p] = "running_auto"
  /\ turn' = [turn EXCEPT ![p] = "idle"]
  /\ workOpen' = [workOpen EXCEPT ![p] = TRUE]
  /\ UNCHANGED <<GroupCoordinator, intakeQueue, current, closed, autonomousFuel>>

ResolveDecision(p) ==
  /\ workOpen[p]
  /\ workOpen' = [workOpen EXCEPT ![p] = FALSE]
  /\ UNCHANGED <<GroupCoordinator, turn, intakeQueue, current, closed, autonomousFuel>>

\* Only the commit observes authoritative state. An earlier preview holds no lock.
CommitClose(p) ==
  /\ ~closed[p] /\ turn[p] = "idle" /\ ~workOpen[p]
  /\ intakeQueue[p] = <<>>
  /\ closed' = [closed EXCEPT ![p] = TRUE]
  /\ autonomousFuel' = [autonomousFuel EXCEPT ![p] = 0]
  /\ UNCHANGED <<GroupCoordinator, turn, intakeQueue, current, workOpen>>

Done ==
  /\ GroupCoordinator = "idle" /\ \A p \in Projects : closed[p]
  /\ UNCHANGED vars

Next ==
  \/ HumanGroupPrompt
  \/ EndGroupTurn
  \/ \E p \in Projects, i \in Ids : HumanDirect(p, i)
  \/ \E t \in Batches, i \in Ids : GroupDispatch(t, i)
  \/ \E p \in Projects : StartIntake(p)
  \/ \E p \in Projects : BackgroundWake(p)
  \/ \E p \in Projects : CompleteTurn(p)
  \/ \E p \in Projects : CreateDecision(p)
  \/ \E p \in Projects : ResolveDecision(p)
  \/ \E p \in Projects : CommitClose(p)
  \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ GroupCoordinator \in {"idle", "human_turn"}
  /\ turn \in [Projects -> {"idle", "running_auto", "running_intake"}]
  /\ current \in [Projects -> Ids \cup {0}]
  /\ \A p \in Projects :
       /\ intakeQueue[p] \in Seq(Ids)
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
         /\ \E i \in Ids : Free(i) /\ intakeQueue'[p] = Append(q, i))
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
          turn[p] = "idle" /\ intakeQueue[p] = <<>> /\ ~workOpen[p])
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
      /\ Len(intakeQueue'[p]) = Len(intakeQueue[p]) + 1
      /\ (\/ \E i \in Ids : HumanDirect(p, i)
          \/ /\ GroupCoordinator = "human_turn"
             /\ \E t \in Batches, i \in Ids : p \in t /\ GroupDispatch(t, i))
  ]_vars
=============================================================================
