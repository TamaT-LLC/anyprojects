export const VERIFICATION_PLAYBOOK_PHASES = ["assess", "implement"] as const;
export const VERIFICATION_PLAYBOOK_LAYERS = ["boundaries", "tla", "lean", "ui"] as const;
export type VerificationPlaybookPhase = (typeof VERIFICATION_PLAYBOOK_PHASES)[number];
export type VerificationPlaybookLayer = (typeof VERIFICATION_PLAYBOOK_LAYERS)[number];

type PlaybookInput = {
  phase: VerificationPlaybookPhase;
  layer?: VerificationPlaybookLayer;
};

export function isPlaybookInput(input: Record<string, unknown>): input is PlaybookInput {
  return (
    Object.keys(input).every((key) => key === "phase" || key === "layer") &&
    VERIFICATION_PLAYBOOK_PHASES.some((phase) => phase === input["phase"]) &&
    ((input["phase"] === "assess" && !("layer" in input)) ||
      VERIFICATION_PLAYBOOK_LAYERS.some((layer) => layer === input["layer"]))
  );
}

const fit = {
  boundaries:
    "Boundaries はモジュールをまたぐ禁止依存や循環、純粋関数への副作用の混入を調べる。分離すべき責務がなければ見送る。",
  tla: "TLA+ は並行処理の順序や再試行による二重処理・停止を調べる。非同期の状態機械がなければ見送る。",
  lean: "Lean 4 は計算や変換が全入力で守る条件を証明する。重要な純粋ロジックの不変条件がなければ見送る。",
  ui: "UI Map と Bombadil は画面遷移や操作の組み合わせによる表示崩れ・操作不能を調べる。Web UI がなければ見送る。",
};

const statechartSetup = `tools/statechart/statechart は一般のリポジトリには標準搭載されない。まず既存の検証・生成スクリプトと README を確認し、利用できればその手順を優先する。
新たに同梱する場合は、上流の cursor/plugins でコミットを固定し、pstack/skills/statechart/scripts/ 一式を取得する。出典と MIT ライセンスを残し、tools/statechart/ に配置する。
以下の実行例では入力を実際のパス・定理名に置き換え、--out に新規の一時ディレクトリを指定する。検査器や生成器が使えなければ out/* を未検証と明記し、CI 等で成功するまで生成済みとして扱わない。`;

const guides = {
  boundaries: {
    tools: "@tamat-llc/depgraph、Biome、Oxlint",
    steps: `実際の依存方向を図示し、逆向きの import や循環を .depgraph.toml の [[policy.rules]] で禁止する。
biome.json（または biome.jsonc）で境界を、apps/web/.oxlintrc.json または .oxlintrc.json で副作用を検査する。対象ファイルと除外範囲を明記し、警告でも失敗させる。
非 JS/TS では言語に合う依存検査器を選び、Verify が認識しない設定はその旨を伝える。表示用の空設定を置かない。`,
  },
  tla: {
    tools: "Java、TLC、tools/statechart",
    steps: `${statechartSetup}
Java と TLC は mise または JAVA と TLA2TOOLS で解決できるか確認する。
verification/tla/<model>/ に <Model>.tla、<Model>.cfg、<Model>.view.mjs を置く。実装の状態と操作を Init / Next に対応付け、有限の小さな範囲で競合・中断・再試行を探索する。
.cfg に不変条件を列挙し、終端以外のデッドロック検出を有効にする。tools/statechart/statechart Model.tla --config Model.cfg --view Model.view.mjs --out TMP を実行し、終了コード 0 を確認してから out/chart.mmd と out/report.md に反映する。状態数・遷移数と ## Rules that hold を保持し、再生成差分を検査する。`,
  },
  lean: {
    tools: "Lean 4、tools/statechart",
    steps: `${statechartSetup}
Lean 4 は LEAN_SYSROOT、PATH または mise で必要な版を解決できるか確認する。
verification/lean/ に <Module>.lean と <Module>.view.mjs を置く。実装と同じ入力範囲・境界値を定義し、明示した前提から主定理を補題に分けて証明する。
全宣言の sorry と非標準公理を監査する。tools/statechart/statechart Module.lean THEOREM --view Module.view.mjs --out TMP を実行し、終了コード 0 を確認してから out/<module>/{lemmas.mmd,proof.mmd,report.md} に反映する。File 行が元の .lean ファイルを指すことと再生成差分を検査する。`,
  },
  ui: {
    tools: "Bombadil、Chromium",
    steps: `verification/bombadil/{web.spec.ts,README.md,harness-server.mjs,run-bombadil.mjs} を用意する。ビルド済み Web UI と HTTP / WebSocket スタブを単一オリジンで配信し、本番接続を避ける。
言語に依存しない ID / data-* で操作し、操作後も守る条件を export const で定義する。Chromium で探索し、失敗を再現できるようシードを残す。
verification/feature-map/{README.md,<feature>.md} を作り、README.md の ### UI screens に分類・画面名・操作説明・セレクタ・文書名・プロパティ名の6列、### UI transitions に遷移元・操作・遷移先の3列の表を置く。`,
  },
};

export function getVerificationPlaybook(input: PlaybookInput): string {
  if (!isPlaybookInput(input)) throw new TypeError("Invalid verification phase or layer");
  const { layer } = input;
  if (input.phase === "assess") {
    return `Phase 0 — 読み取り専用の診断
対象の接続先を確認し、利用可能な読み取り専用ツールだけでマニフェスト・構成・既存の検査とコードを調べる。Coordinator や explore でシェルや execute を絶対に使わない。ホストのツール確認は合意後の実装 Worker に任せる。
coordinator-ro は main より古い場合がある。ユーザーが示した Verify の現在の件数を優先し、検出数と検査の合否は区別する。
${layer ? `指定された層だけを診断する。\n${fit[layer]}` : Object.values(fit).join("\n")}
根拠がある層だけを提案する。すべて見送りでもよい。防げる不具合、優先順、対象のモデルや規則、導入負担、見送る理由をユーザーの言葉で簡潔に示す。
提案で止めてユーザーに確認を求める。合意前の Worker 起動・ファイル変更は禁止。合意後は対象層ごとに実装 Worker に get_verification_playbook の implement を参照させる。`;
  }
  if (!layer) throw new TypeError("Implementation requires a layer");
  const guide = guides[layer];
  return `Step 0 — 合意済みの実装 Worker だけが、まずホストの ${guide.tools} の有無とバージョンを確認する。
不足時は環境に合う導入手順を提示するか、CI のみでの実行を提案する。CI のみの場合も out/{chart.mmd,report.md} や out/*/{lemmas.mmd,proof.mmd,report.md} の手書き・捏造は厳禁。実行できるまで未検証と明記する。
${guide.steps}
言語を問わず既存のビルド・検査手順に合わせる。プロダクトコードは変更しない。テスト用の分岐やモックフラグを追加しない。実装と前提のずれは verification/tla/README.md または verification/lean/README.md に記録する。
biome-ignore、oxlint-disable、eslint-disable などのインライン抑制は禁止。構造上必要な例外だけを根拠付きでファイル単位の overrides に限定する。
ミューテーション実証は必須。正常時の成功後、規則・不変条件・証明・生成物の1箇所だけを意図的に壊し、狙った理由で Exit 1 または Exit 2 になることを確認する。その変更だけを戻し、再実行の成功と一時差分が残っていないことを確認して結果を報告する。`;
}
