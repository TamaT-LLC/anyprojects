# ExecutionPlanBarrier

TLC reached 33 states and 81 steps. The chart draws 21 states and 56 arrows.
The chart does not draw 3 steps that stay in one chart state.

## Rules that hold
TypeOK, DownstreamNeverStartsBeforeUpstreamStageVerified, NonBlockedBranchesContinueDuringDecision, RunningOrVerifyingCrashAndRejectionTransitionToBlocked, BlockedNodeRecoversOrCancelsViaDecision, NoDeadlock, CrashOrRejectTransitionValid, BlockedExitsOnlyViaRecoveryOrCancel
