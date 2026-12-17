# VerificationAdoptGate

TLC reached 421 states and 647 steps. The chart draws 18 states and 36 arrows.
The chart does not draw 215 steps that stay in one chart state.

## Rules that hold
TypeOK, NoVerificationBeforeTurnComplete, NoAdoptWithoutFullFreshMatchingEvidence, SupersededVerificationNeverTriggersRepair, NoGhostPermissionDecisionAfterRecovery, NoDeadlock, SupersededResultNeverStartsRepair, RepairStartsOnlyFromLatestFailure, PrUpdateRequiresFreshEvidence
