# ExecutionPlanBarrier

TLC reached 39 states and 94 steps. The chart draws 26 states and 72 arrows.
The chart does not draw 4 steps that stay in one chart state.

## Rules that hold
TypeOK, DownstreamNeverStartsBeforeUpstreamStageVerified, NonBlockedBranchesContinueDuringDecision, RunningOrVerifyingCrashAndRejectionTransitionToBlocked, BlockedNodeRecoversOrCancelsViaDecision, AuditRejectWaitsForReverification, NoDeadlock, CrashOrRejectTransitionValid, BlockedExitsOnlyViaRecoveryOrCancel, AuditRestartRequiresVerifiedFix
