# ExecutionPlanBarrier

TLC reached 43 states and 106 steps. The chart draws 28 states and 83 arrows.
The chart does not draw 4 steps that stay in one chart state.

## Rules that hold
TypeOK, DownstreamNeverStartsBeforeUpstreamStageVerified, NonBlockedBranchesContinueDuringDecision, RunningOrVerifyingCrashAndRejectionTransitionToBlocked, BlockedNodeRecoversOrCancelsViaDecision, AuditRejectWaitsForReverification, NoDeadlock, CrashOrRejectTransitionValid, BlockedExitsOnlyViaRecoveryOrCancel, AuditRestartRequiresVerifiedFix
