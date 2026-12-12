# TurnOutboxRecovery

TLC reached 44 states and 81 steps. The chart draws 13 states and 27 arrows.
The chart does not draw 19 steps that stay in one chart state.

## Rules that hold
TypeOK, AtMostOncePromptDispatch, NoOrphanRunningAfterRecovery, NoPendingPermissionAfterTerminalOrRecovery, OutboxTurnConsistent, NoDeadlock, TerminalTurnIrreversible
