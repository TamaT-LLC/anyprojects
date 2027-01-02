# GroupProjectIntake

TLC reached 489 states and 2163 steps. The chart draws 26 states and 79 arrows.
The chart does not draw 934 steps that stay in one chart state.
With SYMMETRY, TLC keeps one representative for each group of states that it counts as the same. An arrow can lead to the representative rather than to the state that the step reaches.

## Rules that hold
TypeOK, OpenDecisionAllowsIntake, CloseRequiresQuiescenceAndDrainedIntakes, ZeroReverseWakes, HeldNeverBlocksFIFO, HeldBlocksClose, ReservationChoices, NoDeadlock, ReservationDelivery, NoAutoTurnPreemption, NoAutoWakeDuringOpenDecisionOrPendingIntake, IntakePreservesOpenDecision, OneWayNoCoordinatorPingPong, AutonomousFuelResetOnlyOnHumanOrigin, CloseCommitGuard
