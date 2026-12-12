# statechart (vendored)

TLA+ モデル検査（TLC）および Lean 4 定理証明の実行・検証・Mermaid 図生成を行う CLI ツールです。

## 出典とライセンス

- 出典リポジトリ: https://github.com/cursor/plugins (`pstack/skills/statechart/scripts/`, `pstack` v0.15.50)
- コミット SHA: `eb55343ae3a4756eb49fee9367d1e870992414b4`
- ライセンス: MIT License (`Copyright (c) 2026 Lauren Tan`) — 同梱の [LICENSE](./LICENSE) を参照

## 使い方

Node.js 23.6 以降（Diffish では Node.js 26）で直接 TypeScript エントリを実行します。出力先（`--out`）には空または新規のディレクトリを指定してください。

### TLA+ 仕様の検査

```sh
./tools/statechart/statechart SPEC.tla [--config FILE] [--view FILE] [--out DIR]
```

- 初回実行時に `mise` 経由で `tla2tools.jar`（v1.7.4）および Java（Temurin 25）を解決します（または環境変数 `TLA2TOOLS` / `JAVA` を使用）。

### Lean 4 証明の検査

```sh
./tools/statechart/statechart FILE.lean THEOREM [--view FILE] [--tactics] [--out DIR]
```

- Lean `v4.34.1` を使用します（`LEAN_SYSROOT`、`PATH` 上の `lean` / `lake`、または `mise` 経由で `v4.34.1` を解決）。

### 終了コード

- `0`: すべての規則が成立（TLA+）、または証明が標準公理のみで完結（Lean 4）
- `1`: 規則違反の反例を検出（TLA+）、または `sorry`・未解決ゴール・非標準公理等を検出（Lean 4）
- `2`: 引数・設定・ツール解決・検査自体のエラー
