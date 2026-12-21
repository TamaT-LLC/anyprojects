# Contributing to AnyProjects / コントリビューションガイド

[English](#english) | [日本語](#日本語)

---

## English

Thank you for your interest in contributing to **AnyProjects**!

### Issue-First Workflow

To keep changes aligned with the project's architecture and avoid wasted effort, **all external pull requests must be linked to an existing issue**.

1. **Open an issue first** using one of the issue templates (Bug Report or Feature Request) before writing code.
   - Wait for a maintainer to triage (`triage` label) and agree on the approach for non-trivial changes.
   - Small typo or documentation fixes may still open a brief issue so the change is tracked consistently.
2. **Fork & branch** from `main` and implement your change.
3. **Link the issue in your PR description** using a GitHub keyword such as:
   - `Closes #<issue-number>`
   - `Fixes #<issue-number>`
   - `Refs #<issue-number>`
   - External PRs without a valid linked issue are automatically labeled `needs-issue` and flagged by CI until an issue reference is added. Once linked, the `issue-linked` label is applied automatically.

### Architecture & Specs

Before changing core behavior, schemas, or boundaries, please review:

- [English specifications](./docs/en/README.md) / [Japanese original](./docs/README.md) — Canonical product, backend, ACP/MCP, and sync specifications
- [`AGENTS.md`](./AGENTS.md) — Architecture invariants (pure orchestrator, 3-tier persistence, invisible Git checkpoints, `mcp.sock`/`control.sock` isolation, zero-flicker SolidJS store)

### Local Development & Verification

Requires Node.js `>=24.0.0` (see `.node-version`) and `pnpm >=10`.

```bash
pnpm install
pnpm --filter @anyprojects/mcp-bridge run build:shim
pnpm check
pnpm lint --error-on-warnings
```

All PRs must pass CI (`pnpm check` and `pnpm lint --error-on-warnings`).

### Security Reports

Please **do not** report security vulnerabilities in public issues. Use [GitHub Security Advisories](https://github.com/TamaT-LLC/anyprojects/security/advisories/new) instead.

---

## 日本語

**AnyProjects** へのコントリビューションにご関心をお寄せいただきありがとうございます。

### Issue 起点（Issue-First）のフロー

設計方針との齟齬や手戻りを防ぐため、**外部からの Pull Request はすべて既存 Issue への紐づけを必須**としています。

1. **実装前に Issue を作成してください**（Bug Report / Feature Request テンプレートを使用）。
   - 機能追加や設計に関わる変更は、メンテナの確認（`triage`）と方針合意を得てから着手してください。
   - 軽微なドキュメント修正・タイポ修正であっても、履歴管理のため簡潔な Issue を立ててください。
2. **`main` からブランチを切って実装**してください。
3. **PR 本文に関連 Issue を明記してください**（以下のキーワード形式）：
   - `Closes #<issue番号>`
   - `Fixes #<issue番号>`
   - `Refs #<issue番号>`
   - 外部からの PR で有効な Issue が紐づけられていない場合、自動で `needs-issue` ラベルが付与され、案内コメントが投稿されます。PR 本文に Issue 番号を追記すると自動で `issue-linked` に切り替わります。

### 設計仕様と不変条件

コアロジック・スキーマ・境界を変更する前に、必ず以下を確認してください：

- [日本語の正本](./docs/README.md) / [英語版](./docs/en/README.md) — プロダクト・バックエンド・ACP/MCP・同期プロトコルの正本仕様書
- [`AGENTS.md`](./AGENTS.md) — アーキテクチャ不変条件（純粋 Orchestrator、3層永続化、不可視 Git Checkpoint、`mcp.sock`/`control.sock` 分離、ゼロフリッカー SolidJS Store）

### ローカル開発と検証

Node.js `>=24.0.0`（`.node-version` 参照）および `pnpm >=10` が必要です。

```bash
pnpm install
pnpm --filter @anyprojects/mcp-bridge run build:shim
pnpm check
pnpm lint --error-on-warnings
```

PR を出す前に、`pnpm check` および `pnpm lint --error-on-warnings` が通ることを確認してください。

### セキュリティ脆弱性の報告

セキュリティ上の問題は公開 Issue に投稿せず、[GitHub Security Advisories](https://github.com/TamaT-LLC/anyprojects/security/advisories/new) から非公開でご報告ください。
