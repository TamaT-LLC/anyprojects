--------------------------- MODULE ChatMembership ---------------------------
EXTENDS Naturals

(* 1会話、2つの Project、同時に動ける Worker は1件。
   history は発話の出所、context は再開用に残す発話の出所を集合に縮約する。
   所属変更時のセッション失効、初回の原子的な保存、移動と実行の直列化を検査する。 *)
VARIABLES scope, phase, session, worker, history, context
vars == <<scope, phase, session, worker, history, context>>
Projects == {"A", "B"}
Scopes == Projects \cup {"solo"}
Phases == {"idle", "running", "approval"}

Init ==
  /\ scope = "draft"
  /\ phase = "idle"
  /\ session = "none"
  /\ worker = "none"
  /\ history = {}
  /\ context = {}

Send ==
  /\ phase = "idle"
  /\ \E p \in Scopes:
      /\ scope = "draft" \/ scope = p
      /\ scope' = p
      /\ phase' = "running"
      /\ session' = p
      /\ history' = history \cup {p}
      /\ context' = context \cup {p}
  /\ UNCHANGED worker

RequestApproval ==
  /\ phase = "running"
  /\ phase' = "approval"
  /\ UNCHANGED <<scope, session, worker, history, context>>

ResolveApproval ==
  /\ phase = "approval"
  /\ phase' = "running"
  /\ UNCHANGED <<scope, session, worker, history, context>>

EndTurn ==
  /\ phase = "running"
  /\ phase' = "idle"
  /\ UNCHANGED <<scope, session, worker, history, context>>

Interrupt ==
  /\ phase # "idle"
  /\ phase' = "idle"
  /\ session' = "none"
  /\ UNCHANGED <<scope, worker, history, context>>

Move ==
  /\ scope \in Scopes
  /\ phase = "idle"
  /\ worker # scope
  /\ scope' \in Scopes \ {scope}
  /\ session' = "none"
  /\ context' = IF scope = "solo" THEN context ELSE {}
  /\ UNCHANGED <<phase, worker, history>>

WorkerStart ==
  /\ worker = "none"
  /\ worker' \in Projects
  /\ UNCHANGED <<scope, phase, session, history, context>>

WorkerFinish ==
  /\ worker \in Projects
  /\ worker' = "none"
  /\ UNCHANGED <<scope, phase, session, history, context>>

Next == Send \/ RequestApproval \/ ResolveApproval \/ EndTurn
        \/ Interrupt \/ Move \/ WorkerStart \/ WorkerFinish
Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ scope \in Scopes \cup {"draft"}
  /\ phase \in Phases
  /\ session \in Scopes \cup {"none"}
  /\ worker \in Projects \cup {"none"}
  /\ history \subseteq Scopes
  /\ context \subseteq history

FirstMessageCreatesChat == (scope = "draft") <=> (history = {})
NoForeignSession == session = "none" \/ session = scope
NoForeignContext == context \subseteq {"solo", scope}
MoveIsAtomic ==
  [][(scope \in Scopes /\ scope # scope') =>
      (phase = "idle" /\ worker # scope /\ history' = history /\
       session' = "none" /\ (scope \in Projects => context' = {}))]_vars

=============================================================================
