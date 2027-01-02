# GroupProjectIntake

TLC reached 497 states and 2122 steps. The chart draws 28 states and 88 arrows.
The chart does not draw 892 steps that stay in one chart state.
With SYMMETRY, TLC keeps one representative for each group of states that it counts as the same. An arrow can lead to the representative rather than to the state that the step reaches.

## Rules that hold
TypeOK, OpenDecisionAllowsIntake, CloseRequiresQuiescenceAndDrainedIntakes, ZeroReverseWakes, HeldNeverBlocksFIFO, HeldBlocksClose, ManualChoiceAvailable, NoDeadlock, AtomicTrustedRelease, NoAutoTurnPreemption, NoAutoWakeDuringOpenDecisionOrPendingIntake, IntakePreservesOpenDecision, OneWayNoCoordinatorPingPong, AutonomousFuelResetOnlyOnHumanOrigin, CloseCommitGuard
