# TurnOutboxRecovery

TLC reached 289 states and 690 steps. The chart draws 16 states and 50 arrows.
The chart does not draw 131 steps that stay in one chart state.

## Rules that hold
TypeOK, AtMostOncePromptDispatch, NoOrphanRunningAfterRecovery, NoPendingPermissionAfterTerminalOrRecovery, NoPendingElicitationDuringCheckpoint, OutboxTurnConsistent, NoDeadlock, TerminalTurnIrreversible
