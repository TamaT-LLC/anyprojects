# GroupProjectIntake

TLC reached 362 states and 1889 steps. The chart draws 21 states and 71 arrows.
The chart does not draw 744 steps that stay in one chart state.
With SYMMETRY, TLC keeps one representative for each group of states that it counts as the same. An arrow can lead to the representative rather than to the state that the step reaches.

## Rules that hold
TypeOK, OpenDecisionAllowsIntake, CloseRequiresQuiescenceAndDrainedIntakes, NoDeadlock, NoAutoTurnPreemption, NoAutoWakeDuringOpenDecisionOrPendingIntake, IntakePreservesOpenDecision, OneWayNoCoordinatorPingPong, AutonomousFuelResetOnlyOnHumanOrigin, CloseCommitGuard
