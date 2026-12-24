# PrivilegedCommandLifecycle

TLC reached 105 states and 218 steps. The chart draws 19 states and 50 arrows.
The chart does not draw 74 steps that stay in one chart state.

## Rules that hold
SpawnRequiresCommit, AtMostOnceSpawn, SingleUseSecret, SecretOnlyAfterAskpass, OwnerBoundDelivery, CancelledMeansNotRun, NoAutoReplayAfterRestart, NoPendingAfterRecovery, NoSecretInEventLog, NoDeadlock, TerminalIrreversible
