import type {
  ReviewGuide,
  ReviewGuideError,
  ReviewGuideRevision,
  ReviewGuideState,
} from "@anyprojects/contracts";
import type { MainDb } from "../db/main-db.js";

export interface GuideKey {
  projectId: string;
  repoId: string;
  repoSlug: string;
  number: number;
  prUrl: string;
}
const whereKey =
  "repo_id=@repoId AND repo_slug=@repoSlug AND pr_number=@number AND project_id=@projectId";
const active = `${whereKey} AND attempt_id=@id AND attempt_status='generating'`;

export class ReviewGuideStore {
  constructor(private readonly db: MainDb) {}
  recover() {
    this.db.writer
      .prepare(
        "UPDATE pr_review_guides SET attempt_status='interrupted' WHERE attempt_status='generating'",
      )
      .run();
  }
  begin(key: GuideKey, id: string) {
    return (
      this.db.writer
        .prepare(`INSERT INTO pr_review_guides
                  (repo_id,repo_slug,pr_number,project_id,pr_url,attempt_id,attempt_status,attempt_started_at)
                  VALUES (@repoId,@repoSlug,@number,@projectId,@prUrl,@id,'generating',@now)
                  ON CONFLICT(repo_id,repo_slug,pr_number) DO UPDATE SET
                  pr_url=excluded.pr_url,attempt_id=excluded.attempt_id,attempt_status='generating',
                  attempt_started_at=excluded.attempt_started_at,attempt_error=NULL
                  WHERE project_id=@projectId AND attempt_status IS NOT 'generating'`)
        .run({ ...key, id, now: Date.now() }).changes === 1
    );
  }
  success(key: GuideKey, id: string, revision: ReviewGuideRevision, guide: ReviewGuide) {
    return (
      this.db.writer
        .prepare(`UPDATE pr_review_guides SET guide_json=@json,guide_attempt_id=@id,
                  head_sha=@headSha,base_sha=@baseSha,merge_base_sha=@mergeBaseSha,base_ref_name=@baseRefName,
                  generated_at=@now,attempt_id=NULL,attempt_status=NULL,attempt_error=NULL,attempt_started_at=NULL
                  WHERE ${active}`)
        .run({ ...key, ...revision, id, json: JSON.stringify(guide), now: Date.now() }).changes ===
      1
    );
  }
  failure(key: GuideKey, id: string, error: ReviewGuideError | null) {
    return (
      this.db.writer
        .prepare(
          `UPDATE pr_review_guides SET attempt_status=@status,attempt_error=@error WHERE ${active}`,
        )
        .run({ ...key, id, error, status: error === null ? "interrupted" : "failed" }).changes === 1
    );
  }
  read(key: GuideKey): ReviewGuideState {
    const row = this.db.writer
      .prepare(`SELECT guide_json as json,guide_attempt_id as guideId,generated_at as generatedAt,
                  head_sha as headSha,base_sha as baseSha,merge_base_sha as mergeBaseSha,base_ref_name as baseRefName,
                  attempt_id as id,attempt_status as status,attempt_error as error,attempt_started_at as startedAt
                  FROM pr_review_guides WHERE ${whereKey}`)
      .get(key) as
      | (ReviewGuideRevision &
          NonNullable<ReviewGuideState["attempt"]> & {
            json: string | null;
            guideId: string;
            generatedAt: number;
          })
      | undefined;
    return {
      guide: row?.json
        ? {
            content: JSON.parse(row.json),
            attemptId: row.guideId,
            generatedAt: row.generatedAt,
            headSha: row.headSha,
            baseSha: row.baseSha,
            mergeBaseSha: row.mergeBaseSha,
            baseRefName: row.baseRefName,
          }
        : null,
      attempt: row?.status
        ? { id: row.id, status: row.status, error: row.error, startedAt: row.startedAt }
        : null,
    };
  }
}
