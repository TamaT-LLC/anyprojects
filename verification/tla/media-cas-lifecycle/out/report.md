# MediaCasLifecycle

TLC reached 27 states and 94 steps. The chart draws 11 states and 21 arrows.
The chart does not draw 36 steps that stay in one chart state.

## Rules that hold
TypeOK, ReferencedBlobNeverMissingOnDisk, LeasedOrStreamingBlobNeverUnlinked, EvictionRequiresZeroActiveStreamsAndDurableEvent, NoDeadlock, EvictedBlobNeverResurrected
