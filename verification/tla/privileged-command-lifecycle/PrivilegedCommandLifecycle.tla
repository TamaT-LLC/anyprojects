------------------ MODULE PrivilegedCommandLifecycle ------------------
EXTENDS Naturals

VARIABLES ran, phase, log, spawned, uses, authenticated, owner, sender, recipient, secret, restart, alive, held, retry
vars == <<ran, phase, log, spawned, uses, authenticated, owner, sender, recipient, secret, restart, alive, held, retry>>
Terminal == {"denied","finished","expired","cancelled","interrupted"}
Owners == {"local","device"}
Secret == "secret_value"

\* メモリ上の入力と永続化するイベントを分ける。送信中にも中断・復旧があり得る。
Record(kind) == log' = log \cup (({kind} \cup secret) \ {Secret})

Ready == retry = "none" /\ UNCHANGED <<alive,held,retry>>

Init ==
  /\ alive = FALSE /\ held = FALSE /\ retry = "none"
  /\ ran = FALSE
  /\ phase = "approval" /\ log = {"requested"}
  /\ spawned = 0 /\ uses = 0 /\ authenticated = FALSE
  /\ owner = "none" /\ sender = "none" /\ recipient = "none" /\ secret = {} /\ restart = {}

Approve ==
  /\ Ready
  /\ phase = "approval" /\ phase' = "approved" /\ owner' \in Owners
  /\ Record("resolved")
  /\ UNCHANGED <<ran,spawned,uses,authenticated,sender,recipient,secret,restart>>

Commit ==
  /\ Ready
  /\ phase = "approved" /\ phase' = "committed"
  /\ Record("started")
  /\ UNCHANGED <<ran,spawned,uses,authenticated,owner,sender,recipient,secret,restart>>

Spawn ==
  /\ retry = "none" /\ retry' = "none" /\ alive' = TRUE /\ held' = TRUE
  /\ phase = "committed" /\ phase' = "starting" /\ spawned' = spawned+1
  /\ UNCHANGED <<ran,log,uses,authenticated,owner,sender,recipient,secret,restart>>

\* 取消要求でソケットを閉じた後でも、入力不要ならコマンドが実行され得る。
NoPassword ==
  /\ Ready
  /\ phase \in {"starting","cancelling"} /\ ~authenticated /\ ~ran
  /\ ran' = TRUE
  /\ UNCHANGED <<phase,log,spawned,uses,authenticated,owner,sender,recipient,secret,restart>>

Askpass ==
  /\ Ready
  /\ phase = "starting" /\ ~ran /\ phase' = "secret" /\ authenticated' = TRUE
  /\ UNCHANGED <<ran,log,spawned,uses,owner,sender,recipient,secret,restart>>

\* 所有者以外も送信を試みる。拒否した後は所有者が引き続き入力できる。
Attempt(who) ==
  /\ Ready
  /\ phase = "secret" /\ sender # who
  /\ sender' = who /\ secret' = {Secret}
  /\ UNCHANGED <<ran,phase,log,spawned,uses,authenticated,owner,recipient,restart>>
TryOther == Attempt("other")
TryOwner == Attempt(owner)

Submit ==
  /\ Ready
  /\ phase = "secret" /\ secret = {Secret}
  /\ sender = owner
  /\ phase' = "submitting" /\ recipient' = sender /\ uses' = uses+1
  /\ UNCHANGED <<ran,log,spawned,authenticated,owner,sender,secret,restart>>

Delivered ==
  /\ Ready
  /\ phase = "submitting" /\ phase' = "running" /\ ran' = TRUE /\ secret' = {}
  /\ UNCHANGED <<log,spawned,uses,authenticated,owner,sender,recipient,restart>>

CloseSocket ==
  /\ Ready
  /\ phase \in {"starting","secret"} /\ phase' = "cancelling" /\ secret' = {}
  /\ UNCHANGED <<ran,log,spawned,uses,authenticated,owner,sender,recipient,restart>>

\* 初回読取前にトークンが撤去され、retry と非ゼロ終了で未実行が確認された。
RetryAfterClose ==
  /\ Ready
  /\ phase = "cancelling" /\ ~authenticated /\ ~ran /\ phase' = "retry_confirmed"
  /\ UNCHANGED <<ran,log,spawned,uses,authenticated,owner,sender,recipient,secret,restart>>

Outcomes ==
  CASE phase = "approval" -> {"denied","cancelled","expired"}
    [] phase \in {"approved","committed"} -> {"cancelled","interrupted"}
    [] phase = "cancelling" /\ authenticated -> {"cancelled","expired","finished","interrupted"}
    [] phase = "retry_confirmed" -> {"cancelled","expired","interrupted"}
    [] OTHER -> {"finished","interrupted"}

\* 終了保存が失敗した場合は中断を試みる。未確定の間は終端記録だけを再試行する。
Rollback ==
  /\ phase \notin Terminal /\ retry = "none"
  /\ retry' \in Outcomes \ {"finished","denied"} /\ secret' = {}
  /\ UNCHANGED <<phase,log,ran,spawned,uses,authenticated,owner,sender,recipient,restart,alive,held>>

End ==
  /\ phase \notin Terminal
  /\ phase' \in (IF retry = "none" THEN Outcomes ELSE {retry})
  /\ Record(IF phase' = "denied" THEN "resolved" ELSE phase')
  /\ secret' = {} /\ retry' = "none"
  /\ alive' \in (IF alive /\ phase' = "interrupted" THEN BOOLEAN ELSE {FALSE})
  /\ held' = alive'
  /\ UNCHANGED <<ran,spawned,uses,authenticated,owner,sender,recipient,restart>>

\* 強制 drain で結果不明になっても、プロセス終了までは排他を保つ。
Reap ==
  /\ phase = "interrupted" /\ alive /\ alive' = FALSE /\ held' = FALSE
  /\ UNCHANGED <<ran,phase,log,spawned,uses,authenticated,owner,sender,recipient,secret,restart,retry>>

\* クラッシュ時点の起動回数を保存し、再起動後の再送を検出する。
Recover ==
  /\ alive' = FALSE /\ held' = FALSE /\ retry' = "none"
  /\ phase \notin Terminal /\ restart = {}
  /\ restart' = {spawned}
  /\ phase' = IF phase = "approval" THEN "expired" ELSE "interrupted"
  /\ Record(phase') /\ secret' = {}
  /\ UNCHANGED <<ran,spawned,uses,authenticated,owner,sender,recipient>>

Done == phase \in Terminal /\ UNCHANGED vars
Next == Approve \/ Commit \/ Spawn \/ NoPassword \/ Askpass \/ TryOther \/ TryOwner
        \/ Submit \/ Delivered \/ CloseSocket \/ RetryAfterClose \/ Rollback \/ End \/ Reap \/ Recover \/ Done
Spec == Init /\ [][Next]_vars

SpawnRequiresCommit == spawned > 0 => {"resolved","started"} \subseteq log
AtMostOnceSpawn == spawned <= 1
SingleUseSecret == uses <= 1
SecretOnlyAfterAskpass == uses > 0 => (authenticated /\ spawned = 1)
OwnerBoundDelivery == recipient # "none" => (recipient = owner /\ owner \in Owners)
CancelledMeansNotRun == phase \in {"denied","cancelled","expired"} => (uses = 0 /\ ~ran)
NoAutoReplayAfterRestart == restart # {} => {spawned} = restart
NoPendingAfterRecovery == restart # {} => phase \in Terminal
NoSecretInEventLog ==
  /\ Secret \notin log
  /\ log \subseteq {"requested","resolved","started","finished","cancelled","expired","interrupted"}
LockUntilExit == alive => held
RetryOnlyTerminal == [][ (retry # "none") =>
  (spawned' = spawned /\ uses' = uses /\ (phase' = retry \/ restart' # {})) ]_vars
TerminalIrreversible == [][ (phase \in Terminal) => (phase' = phase) ]_vars
=====================================================================
