# PrivilegedCommandLifecycle

TLC reached 65 states and 120 steps. The chart draws 13 states and 27 arrows.
The chart does not draw 48 steps that stay in one chart state.

## Rules that hold
SpawnRequiresCommit, AtMostOnceSpawn, SingleUseSecret, SecretOnlyAfterAskpass, OwnerBoundDelivery, CancelledMeansNotRun, NoAutoReplayAfterRestart, NoPendingAfterRecovery, NoSecretInEventLog, NoDeadlock, TerminalIrreversible
