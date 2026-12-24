# PrivilegedCommandLifecycle

TLC reached 171 states and 454 steps. The chart draws 21 states and 80 arrows.
The chart does not draw 88 steps that stay in one chart state.

## Rules that hold
SpawnRequiresCommit, AtMostOnceSpawn, SingleUseSecret, SecretOnlyAfterAskpass, OwnerBoundDelivery, CancelledMeansNotRun, NoAutoReplayAfterRestart, NoPendingAfterRecovery, NoSecretInEventLog, LockUntilExit, NoDeadlock, RetryOnlyTerminal, TerminalIrreversible
