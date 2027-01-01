[English](./en/README.md) | 日本語

# AnyProjects 仕様書一覧

本ディレクトリは **AnyProjects (`anyprojects` / `anyp`)** の正本仕様書群です。Claude Fable (5.2) との2ラウンドのアーキテクチャレビューおよび実機4エンジンの ACP プローブ結果に基づく、すべての設計決定・不変条件・スキーマ・プロトコルを収録しています。

## ドキュメント構成

1. [01-product-spec.md](./01-product-spec.md): プロダクト・機能・UI 仕様書
   - コア体験（Coordinator × Worker、`/btw`、`/fork` Arena、Reminders、Quota Handoff、Subscriptions のレシピと Cron 即時実行、Compare の権限と一括承認）
   - メイン会話、進捗・承認、資料検索、[Arena での成果物の比較](./01-product-spec.md#35-arena-での成果物の比較)、差分レビュー、[成果物メディア（画像・動画・音声）の確認](./01-product-spec.md#36-成果物メディア画像動画音声の確認)
   - セキュリティ境界（Untrusted トリガー隔離、Tailscale ペアリング権限）
2. [02-backend-and-data-spec.md](./02-backend-and-data-spec.md): バックエンド・プロセストポロジ・SQLite データ仕様書
   - macOS `launchd` 独立デーモン、`control.sock` / `mcp.sock` の物理分離、ネイティブ lifeline `process-shim`、起動時7ステップリカバリ、ACP セッション回収、デスクトップ自動更新
   - 3層永続化（Durable / Journal / Ephemeral）、Content-Addressed Media CAS、ターン状態機械
   - SQLite の主要テーブルの DDL（イベントログ、Arena、Circuit Breaker、Subscriptions、Tailscale デバイスペアリング、`media_artifacts` を含む）とイベントバージョニング
   - 一時 `GIT_INDEX_FILE` による不可視 Git Checkpoint Ref と `git merge-tree` 競合検知
   - `coordinator_inbox` スケジューラと Shared Context の構造化更新仕様
   - [ローカルとリモートのプレビュー配信](./02-backend-and-data-spec.md#6-arena-プレビューの配信)、[Media Artifact CAS と成果物メディア配信](./02-backend-and-data-spec.md#7-media-artifact-cas-と成果物メディア配信)、ファイル読み取り境界
3. [03-acp-mcp-protocol-spec.md](./03-acp-mcp-protocol-spec.md): ACP アダプタ・内蔵 MCP・プロンプト合成仕様書
   - 4エンジン（Claude / Codex / Antigravity / Grok）の実測 Capability マトリクスと起動規約
   - トランスポート層 `_` 拡張フィルタ仕様
   - `stdio <-> UDS (mcp.sock 0600)` によるロール別 MCP ブリッジと全 MCP ツールの I/O スキーマ（`attach_artifact` を含む）
   - Coordinator の4層 Read-Only 防御、Worker / Chat の3つの権限モード、`PromptComposer`、Rehydration / Handoff / Brief Packet 仕様
4. [04-frontend-sync-and-roadmap.md](./04-frontend-sync-and-roadmap.md): WebSocket 同期プロトコル・SolidJS Store・実装ロードマップ
   - サーバー配信不変条件（I1〜I5）、WebSocket フレーム定義、`ap-e2ee-v1` メディアチャンク転送と RAM-only `MediaSessionManager`
   - SolidJS `createStore` ゼロフリッカー適用アルゴリズムと Markdown/Shiki 描画規約、日英の表示設定、4層の検証ビューア
   - Phase 0 〜 Phase 6 の受け入れ条件付きロードマップ
5. [05-evidence-and-decision-plane-spec.md](./05-evidence-and-decision-plane-spec.md): Evidence Plane & 認知負荷圧縮オーケストレーター設計仕様書（Phase 7 / 7.5 / 8 / 9）
   - 人間の認知負荷 `O(N) -> O(1)` 原則と新規不変条件（`INV-EVD` / `INV-DEC` / `INV-PLN` / `INV-MED`）
   - Turn 完了境界での1段 `git merge-tree` と OS サンドボックス独立検証、Playwright 等の検証メディア自動回収、Goodhart 防御、CAS と `updateInstead` によるツリー同一性の採用判定
   - 有界自己修復ループ、単一 `Decision` キューと質問圧縮、制限付き静的 `ExecutionPlan` v1（権限エンベロープ・Verified Barrier・4点サマリ UI）、Media Artifact の段階導入（Phase 9A〜9C）
6. [06-global-home-and-portfolio-plane-spec.md](./06-global-home-and-portfolio-plane-spec.md): Global Home & 0-Token Portfolio Control Plane 設計仕様書（Phase 10A）
   - 複数プロジェクト（数 `P`）の横断認知負荷を上位 LLM なし（0トークン）で圧縮する原則と新規不変条件（`INV-PRI-001`〜`INV-PRI-005`）
   - 有界 `@global` ポートフォリオ投影（専用単調カーソル `global_portfolio_cursor`・サーバー側非表示除外）、4点サマリ横断ボード、`classifyGlobalDecisionActionMode` によるリスク別2段階の Global Decision Inbox、`ResolveDecision.projectId` による誤承認の遮断
   - Project `@alias` の部分一意スラッグ、案件間のテキスト混入を防ぐ行頭 `@alias` セクション分割パーサ、`_pendingNotifications` の漏洩を遮断した非割り込み `EnqueueProjectIntake` ターン境界配送
7. [07-space-view-spec.md](./07-space-view-spec.md) — Space View 設計仕様書
8. [08-group-and-project-lifecycle-spec.md](./08-group-and-project-lifecycle-spec.md) — グループと Project の完了、Group Coordinator による一方向の配送
9. [モバイル版のストア申請手順](./07-mobile-store-release-guide.md)
