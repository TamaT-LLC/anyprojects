# ExecutionPlanBarrier

TLC reached 430 states and 1328 steps. The chart draws 40 states and 116 arrows.
The chart does not draw 157 steps that stay in one chart state.

## Rules that hold
TypeOK, DownstreamNeverStartsBeforeUpstreamStageVerified, NonBlockedBranchesContinueDuringDecision, RunningOrVerifyingCrashAndRejectionTransitionToBlocked, BlockedNodeRecoversOrCancelsViaDecision, AuditRejectWaitsForReverification, ReviewBatonSafety, NoDeadlock, CrashOrRejectTransitionValid, BlockedExitsOnlyViaRecoveryOrCancel, AuditRestartRequiresVerifiedFix, ReviewBatonTransitions
