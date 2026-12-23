import type { ReviewGuideError } from "@anyprojects/contracts";

export class GuideFailure extends Error {
  constructor(readonly code: ReviewGuideError) {
    super(code);
  }
}
