# AnyProjects Specification Index

本ディレクトリは **AnyProjects (`anyprojects` / `anyp`)** の正本仕様書群です。Claude Fable (5.2) との2ラウンドのアーキテクチャレビューおよび実機4エンジンの ACP プローブ結果に基づくすべての設計決定・不変条件・スキーマ・プロトコルを収録しています。

## ドキュメント構成

1. **[01-product-spec.md](./01-product-spec.md) — プロダクト・機能・UI 仕様書**
   - コア体験（Coordinator × Worker、`/btw`、`/fork` Arena、Reminders、Quota Handoff、Subscriptions）
   - メイン会話、進捗・承認、資料検索、[Arena での成果物の比較](./01-product-spec.md#35-arena-での成果物の比較)、差分レビュー
   - セキュリティ境界（Untrusted トリガー隔離、Tailscale ペアリング権限）
2. **[02-backend-and-data-spec.md](./02-backend-and-data-spec.md) — バックエンド・プロセストポロジ・SQLite データ仕様書**
   - macOS `launchd` 独立デーモン、`control.sock` / `mcp.sock` 物理分離、ネイティブ lifeline `process-shim`、起動時7ステップリカバリ
   - 3層永続化（Durable / Journal / Ephemeral）とターン状態機械
   - SQLite 全テーブル DDL（イベントログ、Arena、Circuit Breaker、Subscriptions、Tailscale デバイスペアリング含む）とイベントバージョニング
   - 一時 `GIT_INDEX_FILE` による不可視 Git Checkpoint Ref と `git merge-tree` 競合検知
   - `coordinator_inbox` スケジューラと Shared Context 構造化更新仕様
   - [ローカル限定のプレビュー配信](./02-backend-and-data-spec.md#6-arena-プレビューの配信) とファイル読み取り境界
3. **[03-acp-mcp-protocol-spec.md](./03-acp-mcp-protocol-spec.md) — ACP アダプタ・内蔵 MCP・プロンプト合成仕様書**
   - 4エンジン（Claude / Codex / Antigravity / Grok）の実測 Capability マトリクスと起動規約
   - トランスポート層 `_` 拡張フィルタ仕様
   - `stdio <-> UDS (mcp.sock 0600)` ロール別 MCP ブリッジと全 MCP ツール I/O スキーマ
   - Coordinator 4層 Read-Only 防御、`PromptComposer`、Rehydration / Handoff / Brief Packet 仕様
4. **[04-frontend-sync-and-roadmap.md](./04-frontend-sync-and-roadmap.md) — WebSocket 同期プロトコル・SolidJS Store・実装ロードマップ**
   - サーバー配信不変条件（I1〜I5）と WebSocket フレーム定義
   - SolidJS `createStore` ゼロフリッカー適用アルゴリズムと Markdown/Shiki 描画規約
   - Phase 0 〜 Phase 5（全完了）の受け入れ条件付きロードマップ
