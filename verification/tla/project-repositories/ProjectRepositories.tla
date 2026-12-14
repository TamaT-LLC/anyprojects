------------------------- MODULE ProjectRepositories -------------------------
EXTENDS Naturals

(* 1 Project、接続候補2件、Main chat と独立した Worker 1件で全操作順を検査する。
   workspace は Git なし、unset は Worker 作成前、idle はターン実行前を表す。 *)
VARIABLES attached, primary, mainTarget, pinned, workerTarget
vars == <<attached, primary, mainTarget, pinned, workerTarget>>
Repos == {"a", "b"}
Targets == Repos \cup {"workspace"}

Init ==
  /\ attached = {}
  /\ primary = "workspace"
  /\ mainTarget = "idle"
  /\ pinned = "unset"
  /\ workerTarget = "idle"

Attach ==
  \E r \in Repos \ attached:
    /\ attached = {} => mainTarget = "idle"
    /\ attached' = attached \cup {r}
    /\ primary' = IF attached = {} THEN r ELSE primary
    /\ UNCHANGED <<mainTarget, pinned, workerTarget>>

Detach ==
  \E r \in attached:
    /\ r # workerTarget
    /\ r = primary => mainTarget = "idle"
    /\ attached' = attached \ {r}
    /\ primary' = IF r # primary THEN primary
                  ELSE IF attached' = {} THEN "workspace"
                  ELSE CHOOSE next \in attached' : TRUE
    /\ UNCHANGED <<mainTarget, pinned, workerTarget>>

SetPrimary ==
  /\ mainTarget = "idle"
  /\ primary' \in attached \ {primary}
  /\ UNCHANGED <<attached, mainTarget, pinned, workerTarget>>

MainStart ==
  /\ mainTarget = "idle"
  /\ mainTarget' = primary
  /\ UNCHANGED <<attached, primary, pinned, workerTarget>>

MainFinish ==
  /\ mainTarget # "idle"
  /\ mainTarget' = "idle"
  /\ UNCHANGED <<attached, primary, pinned, workerTarget>>

CreateWorker ==
  /\ pinned = "unset"
  /\ pinned' \in attached \cup {"workspace"}
  /\ UNCHANGED <<attached, primary, mainTarget, workerTarget>>

WorkerStart ==
  /\ workerTarget = "idle"
  /\ pinned \in attached \cup {"workspace"}
  /\ workerTarget' = pinned
  /\ UNCHANGED <<attached, primary, mainTarget, pinned>>

WorkerFinish ==
  /\ workerTarget # "idle"
  /\ workerTarget' = "idle"
  /\ UNCHANGED <<attached, primary, mainTarget, pinned>>

Next == Attach \/ Detach \/ SetPrimary \/ MainStart \/ MainFinish
        \/ CreateWorker \/ WorkerStart \/ WorkerFinish
Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ attached \subseteq Repos
  /\ primary \in Targets
  /\ mainTarget \in Targets \cup {"idle"}
  /\ pinned \in Targets \cup {"unset"}
  /\ workerTarget \in Targets \cup {"idle"}

PrimaryMatchesConnections ==
  IF attached = {} THEN primary = "workspace" ELSE primary \in attached

MainKeepsItsTarget == mainTarget = "idle" \/ mainTarget = primary

WorkerRunsOnlyOnAssignedTarget ==
  workerTarget # "idle" => (workerTarget = pinned /\ pinned \in attached \cup {"workspace"})

AssignmentSurvivesRepositoryChanges ==
  [][pinned # "unset" => pinned' = pinned]_vars

=============================================================================
