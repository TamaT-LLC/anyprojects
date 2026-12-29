# ExecutionPlanBarrier

TLC reached 184 states and 515 steps. The chart draws 36 states and 102 arrows.
The chart does not draw 52 steps that stay in one chart state.

## Rules that hold
TypeOK, DownstreamNeverStartsBeforeUpstreamStageVerified, NonBlockedBranchesContinueDuringDecision, RunningOrVerifyingCrashAndRejectionTransitionToBlocked, BlockedNodeRecoversOrCancelsViaDecision, AuditRejectWaitsForReverification, ReviewBatonSafety, NoDeadlock, CrashOrRejectTransitionValid, BlockedExitsOnlyViaRecoveryOrCancel, AuditRestartRequiresVerifiedFix, ReviewBatonTransitions
