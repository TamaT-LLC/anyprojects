------------------ MODULE PrivilegedCommandLifecycle ------------------
EXTENDS Naturals

VARIABLES ran, phase, log, spawned, uses, authenticated, owner, recipient, restart
vars == <<ran, phase, log, spawned, uses, authenticated, owner, recipient, restart>>
Terminal == {"denied","finished","expired","cancelled","interrupted"}
Owners == {"local","device"}
Init ==
  /\ ran = FALSE
  /\ phase = "approval" /\ log = {"requested"}
  /\ spawned = 0 /\ uses = 0 /\ authenticated = FALSE
  /\ owner = "none" /\ recipient = "none" /\ restart = {}

Approve ==
  /\ phase = "approval" /\ phase' = "approved" /\ owner' \in Owners
  /\ log' = log \cup {"resolved"}
  /\ UNCHANGED <<ran,spawned,uses,authenticated,recipient,restart>>

Commit ==
  /\ phase = "approved" /\ phase' = "committed"
  /\ log' = log \cup {"started"}
  /\ UNCHANGED <<ran,spawned,uses,authenticated,owner,recipient,restart>>

Spawn ==
  /\ phase = "committed" /\ phase' = "starting" /\ spawned' = spawned+1
  /\ UNCHANGED <<ran,log,uses,authenticated,owner,recipient,restart>>

Askpass ==
  /\ phase = "starting" /\ phase' = "secret" /\ authenticated' = TRUE
  /\ UNCHANGED <<ran,log,spawned,uses,owner,recipient,restart>>

Submit ==
  /\ phase = "secret" /\ phase' = "submitting"
  /\ recipient' \in Owners /\ recipient' = owner /\ uses' = uses+1
  /\ UNCHANGED <<ran,log,spawned,authenticated,owner,restart>>

Delivered ==
  /\ phase = "submitting" /\ phase' = "running" /\ ran' = TRUE
  /\ UNCHANGED <<log,spawned,uses,authenticated,owner,recipient,restart>>

CloseSocket ==
  /\ phase \in {"starting","secret"} /\ phase' = "cancelling"
  /\ UNCHANGED <<ran,log,spawned,uses,authenticated,owner,recipient,restart>>

\* 開始直後は NOPASSWD の終了もあり得る。送信開始後は取り消せない。
End ==
  /\ phase \notin Terminal
  /\ phase' \in CASE phase = "approval" -> {"denied","cancelled","expired"}
                 [] phase \in {"approved","committed"} -> {"cancelled","interrupted"}
                 [] phase = "cancelling" -> {"cancelled","expired","finished"}
                 [] OTHER -> {"finished","interrupted"}
  /\ log' = log \cup {IF phase' = "denied" THEN "resolved" ELSE phase'}
  /\ ran' = (ran \/ (phase' = "finished" /\ phase \in {"starting","cancelling"} /\ ~authenticated))
  /\ UNCHANGED <<spawned,uses,authenticated,owner,recipient,restart>>

\* クラッシュ時点の起動回数を保存し、再起動後の再送を検出する。
Recover ==
  /\ phase \notin Terminal /\ restart = {}
  /\ restart' = {spawned}
  /\ phase' = IF phase = "approval" THEN "expired" ELSE "interrupted"
  /\ log' = log \cup {phase'}
  /\ UNCHANGED <<ran,spawned,uses,authenticated,owner,recipient>>

Done == phase \in Terminal /\ UNCHANGED vars
Next == Approve \/ Commit \/ Spawn \/ Askpass \/ Submit \/ Delivered
        \/ CloseSocket \/ End \/ Recover \/ Done
Spec == Init /\ [][Next]_vars

SpawnRequiresCommit == spawned > 0 => {"resolved","started"} \subseteq log
AtMostOnceSpawn == spawned <= 1
SingleUseSecret == uses <= 1
SecretOnlyAfterAskpass == uses > 0 => (authenticated /\ spawned = 1)
OwnerBoundDelivery == recipient # "none" => (recipient = owner /\ owner \in Owners)
CancelledMeansNotRun == phase \in {"denied","cancelled","expired"} => (uses = 0 /\ ~ran)
NoAutoReplayAfterRestart == restart # {} => {spawned} = restart
NoPendingAfterRecovery == restart # {} => phase \in Terminal
NoSecretInEventLog == log \subseteq {"requested","resolved","started","finished","cancelled","expired","interrupted"}
TerminalIrreversible == [][ (phase \in Terminal) => (phase' = phase) ]_vars
=====================================================================
