---- MODULE SpaceSubscriptionAndLockSync ----
EXTENDS Naturals, FiniteSets
VARIABLES reqGen, subs, loaded, detailProject, cardGen, cardProject, approvedGen, approvedProject,
          catalogRooms, catalogSynced, epoch, lockEpoch, lockRev, locks, high,
          visible, hidden, eco, busy, transitionLeft, cameraMoving, rafActive
drawer == <<reqGen,subs,loaded,detailProject,cardGen,cardProject,approvedGen,approvedProject>>
catalog == <<catalogRooms,catalogSynced>>
sync == <<epoch,lockEpoch,lockRev,locks,high>>
motion == <<visible,hidden,eco,busy,transitionLeft,cameraMoving,rafActive>>
vars == <<drawer,catalog,sync,motion>>
Rooms == {"P1","P2"}
Project(g) == IF g = 0 THEN "none" ELSE IF g = 2 THEN "P2" ELSE "P1"
Init == /\ reqGen = 1 /\ subs = {"P1"} /\ loaded = 0 /\ detailProject = "none"
        /\ cardGen = 0 /\ cardProject = "none" /\ approvedGen = 0 /\ approvedProject = "none"
        /\ catalogRooms = {} /\ catalogSynced = FALSE
        /\ epoch = 0 /\ lockEpoch = 0 /\ lockRev = 0 /\ locks = {} /\ high = 0
        /\ visible = TRUE /\ hidden = FALSE /\ eco = FALSE /\ busy = FALSE
        /\ transitionLeft = 0 /\ cameraMoving = FALSE /\ rafActive = FALSE
SummarySync == /\ ~catalogSynced /\ catalogRooms' = Rooms /\ catalogSynced' = TRUE
               /\ UNCHANGED <<drawer,sync,motion>>
Click == /\ reqGen < 3 /\ catalogSynced
         /\ reqGen' = reqGen + 1 /\ subs' = {Project(reqGen + 1)}
         /\ approvedGen' = 0 /\ approvedProject' = "none"
         /\ UNCHANGED <<loaded,detailProject,cardGen,cardProject,catalog,sync,motion>>
Snapshot(g) == /\ loaded' = IF g = reqGen THEN g ELSE loaded
               /\ detailProject' = IF g = reqGen THEN Project(g) ELSE detailProject
               /\ cardGen' = g /\ cardProject' \in {Project(g),cardProject}
               /\ UNCHANGED <<reqGen,subs,approvedGen,approvedProject,catalog,sync,motion>>
Approve == /\ loaded = reqGen /\ cardGen = reqGen /\ cardProject = Project(reqGen)
           /\ visible /\ ~hidden /\ approvedGen = 0
           /\ approvedGen' = cardGen /\ approvedProject' = cardProject
           /\ UNCHANGED <<reqGen,subs,loaded,detailProject,cardGen,cardProject,catalog,sync,motion>>
Restart == /\ epoch = 0 /\ epoch' = 1 /\ lockEpoch' = 0 /\ lockRev' = 0 /\ locks' = {} /\ high' = 0
           /\ UNCHANGED <<drawer,catalog,motion>>
Frame == /\ \E e \in 0..epoch, r \in 1..2 :
              IF e = epoch /\ r > lockRev
              THEN /\ lockRev' = r /\ lockEpoch' = e
                   /\ locks' = IF r = 1 THEN {"holdA","waitB"} ELSE {"holdA","holdB"}
              ELSE UNCHANGED <<lockRev,lockEpoch,locks>>
         /\ high' = IF lockRev' > high THEN lockRev' ELSE high
         /\ UNCHANGED <<epoch,drawer,catalog,motion>>
HostSwitch == /\ reqGen = 3 /\ approvedGen > 0 /\ reqGen' = 1 /\ subs' = {"P1"} /\ loaded' = 0 /\ detailProject' = "none"
        /\ cardGen' = 0 /\ cardProject' = "none" /\ approvedGen' = 0 /\ approvedProject' = "none"
        /\ catalogRooms' = {} /\ catalogSynced' = FALSE
        /\ epoch' = 0 /\ lockEpoch' = 0 /\ lockRev' = 0 /\ locks' = {} /\ high' = 0
        /\ visible' = TRUE /\ hidden' = FALSE /\ eco' = FALSE /\ busy' = FALSE
        /\ transitionLeft' = 0 /\ cameraMoving' = FALSE /\ rafActive' = FALSE
\* Explore power inputs before catalog sync, then resume the product with a visible floor.
Animate == visible /\ ~hidden /\ (transitionLeft > 0 \/ cameraMoving \/ (~eco /\ busy))
Display == /\ ~catalogSynced /\ loaded = 1 /\ approvedGen = 0 /\ epoch = 0 /\ lockRev = 0 /\ transitionLeft = 0
           /\ visible' \in BOOLEAN /\ hidden' \in BOOLEAN /\ eco' \in BOOLEAN
           /\ busy' \in BOOLEAN /\ cameraMoving' \in BOOLEAN /\ transitionLeft' = 1
           /\ rafActive' = Animate' /\ UNCHANGED <<drawer,catalog,sync>>
FinishTransition == /\ transitionLeft = 1 /\ transitionLeft' = 0
                    /\ UNCHANGED <<drawer,catalog,sync,visible,hidden,eco,busy,cameraMoving>> /\ rafActive' = Animate'
ResetDisplay == /\ transitionLeft = 0 /\ motion # <<TRUE,FALSE,FALSE,FALSE,0,FALSE,FALSE>>
                /\ visible' = TRUE /\ hidden' = FALSE /\ eco' = FALSE /\ busy' = FALSE
                /\ transitionLeft' = 0 /\ cameraMoving' = FALSE /\ rafActive' = FALSE
                /\ UNCHANGED <<drawer,catalog,sync>>
Core == SummarySync \/ Click \/ (\E g \in 1..reqGen : Snapshot(g)) \/ Restart \/ Frame \/ HostSwitch
Rest == motion = <<TRUE,FALSE,FALSE,FALSE,0,FALSE,FALSE>>
Next == (Rest /\ Core) \/ Approve \/ Display \/ FinishTransition \/ ResetDisplay
Spec == Init /\ [][Next]_vars
TypeOK == /\ reqGen \in 1..3 /\ loaded \in 0..reqGen /\ cardGen \in 0..reqGen /\ approvedGen \in 0..reqGen
          /\ detailProject = Project(loaded) /\ cardProject \in Rooms \cup {"none"}
          /\ approvedProject \in Rooms \cup {"none"} /\ catalogRooms \subseteq Rooms
          /\ subs \subseteq Rooms /\ catalogSynced \in BOOLEAN /\ epoch \in 0..1 /\ lockEpoch \in 0..1
          /\ {visible,hidden,eco,busy,cameraMoving,rafActive} \subseteq BOOLEAN /\ transitionLeft \in 0..1
          /\ lockRev \in 0..2 /\ high \in 0..2 /\ locks \subseteq {"holdA","waitB","holdB"}
SingleProjectSubscription == Cardinality(subs) = 1 /\ Project(reqGen) \in subs
CrossProjectCatalogPreservedOnProjectSnapshot == catalogSynced => catalogRooms = Rooms
NoStaleCrossProjectDrawerAction == approvedGen > 0 => visible /\ ~hidden /\ approvedGen = reqGen /\ approvedProject = Project(reqGen) /\ loaded = reqGen
MonotoneLockRevisionAndEpochReset == high = lockRev /\ (lockRev = 0 <=> locks = {})
NoStaleEpochLockAccepted == locks # {} => lockEpoch = epoch
ZeroFpsWhenHiddenOrStationary == (~visible \/ hidden \/ (transitionLeft = 0 /\ ~cameraMoving /\ (eco \/ ~busy))) => ~rafActive
NoDeadlock == Rest => ENABLED (SummarySync \/ Click \/ Approve \/ HostSwitch \/
                   ((cardGen # reqGen \/ cardProject # Project(reqGen)) /\ Snapshot(reqGen) /\ cardProject' = Project(reqGen)) \/ (loaded # reqGen /\ Snapshot(reqGen)))
====
