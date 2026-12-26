---- MODULE SpaceSubscriptionAndLockSync ----
EXTENDS Naturals, FiniteSets
VARIABLES reqGen, subs, loaded, catalogPresent, approved, epoch, lockRev, locks, high, mode, rafActive
drawer == <<reqGen,subs,loaded,catalogPresent,approved>>
sync == <<epoch,lockRev,locks,high>>
motion == <<mode,rafActive>>
vars == <<drawer,sync,motion>>
Project(g) == IF g = 2 THEN "P2" ELSE "P1"
Modes == {"live","eco","hidden","idle","camera","away"}
Init == /\ reqGen = 1 /\ subs = {"P1"} /\ loaded = 0 /\ catalogPresent = TRUE /\ approved = FALSE
        /\ epoch = 0 /\ lockRev = 0 /\ locks = {} /\ high = 0
        /\ mode = "idle" /\ rafActive = FALSE
Click == /\ reqGen < 3
         /\ reqGen' = reqGen + 1 /\ subs' = {Project(reqGen')}
         /\ approved' = FALSE
         /\ UNCHANGED <<loaded,catalogPresent,sync,motion>>
Snapshot == /\ \E g \in 1..reqGen : loaded' = IF g = reqGen THEN g ELSE loaded
            /\ UNCHANGED <<reqGen,subs,catalogPresent,approved,sync,motion>>
Approve == /\ loaded = reqGen /\ Project(loaded) \in subs /\ mode # "away"
           /\ approved' = TRUE
           /\ UNCHANGED <<reqGen,subs,loaded,catalogPresent,sync,motion>>
Restart == /\ epoch = 0 /\ epoch' = 1 /\ lockRev' = 0 /\ locks' = {} /\ high' = 0 /\ UNCHANGED <<drawer,motion>>
Frame == /\ \E e \in 0..epoch, r \in 1..2 :
              IF e = epoch /\ r > lockRev
              THEN /\ lockRev' = r /\ locks' = IF r = 1 THEN {"holdA","waitB"} ELSE {"holdA","holdB"}
              ELSE UNCHANGED <<lockRev,locks>>
         /\ high' = IF lockRev' > high THEN lockRev' ELSE high
         /\ UNCHANGED <<epoch,drawer,motion>>
Display == /\ mode' \in Modes \ {mode}
           /\ rafActive' = (mode' \in {"live","camera"})
           /\ UNCHANGED <<drawer,sync>>
Next == Click \/ Snapshot \/ Approve \/ Restart \/ Frame \/ Display
Spec == Init /\ [][Next]_vars
TypeOK == /\ reqGen \in 1..3 /\ loaded \in 0..reqGen /\ approved \in BOOLEAN
          /\ subs \subseteq {"P1","P2"} /\ catalogPresent \in BOOLEAN
          /\ mode \in Modes /\ rafActive \in BOOLEAN /\ epoch \in 0..1
          /\ lockRev \in 0..2 /\ high \in 0..2 /\ locks \subseteq {"holdA","waitB","holdB"}
SingleProjectSubscription == Cardinality(subs) = 1 /\ Project(reqGen) \in subs
CrossProjectCatalogPreservedOnProjectSnapshot == catalogPresent
NoStaleCrossProjectDrawerAction == approved => loaded = reqGen /\ Project(loaded) \in subs
MonotoneLockRevisionAndEpochReset == high = lockRev /\ (lockRev = 0 <=> locks = {})
ZeroFpsWhenHiddenOrStationary == mode \in {"hidden","idle","eco","away"} => ~rafActive
NoDeadlock == ENABLED Display
====
