[English](./README.md) | 日本語

# AnyProjects (`anyprojects` / `anyp`)

AnyProjects は手元の CLI で契約中のコーディングエージェントを Agent Client Protocol（ACP）でまとめて使える、ローカル中心の開発環境です。Claude Projects や Cursor Projects のように、プロジェクト単位で会話と作業を管理できます。

同じプロジェクトで Claude Code、OpenAI Codex、Google Antigravity（`agy`）、xAI Grok Build（`grok`）を組み合わせられます。

![AnyProjects での並列作業と独立検証](docs/images/overview-3col.png)

<details>
<summary><b><code>/fork</code> Arena で同じチェックポイントから2〜4つのエンジンを比較</b></summary>

![Compare の設定画面](docs/images/compare-arena.png)
</details>

---

## AnyProjects の特長

- Coordinator と Worker の分担: 読み取り専用の Coordinator と会話を続けながら、Grok Build に広範な調査、Codex と Claude に並列実装、Antigravity に PR レビューを任せられます。割り当てのプリセット（`balanced`、`fast`、`thorough`）と別系統のエンジンによる独立レビューに対応します。
- `/fork` Arena とプレビュー: 同じ Git チェックポイントと Shared Context から2〜4案に分岐し、隔離したプレビュー（`<hex>.localhost`）、要約、差分を並べて比較します。選んだ案はマージまたは `gh pr create` で採用できます。
- `/btw` とリマインダー: 決まった手順で引き継ぎ情報（Brief Packet）を作り、別件の修正や読み取り専用の質問を切り出せます。修正は独立した Git Worktree で進め、指定時刻にスレッドを再表示できます。
- 並列作業の競合検出: 一時インデックスで作る Git 参照（`refs/anyprojects/checkpoints/<thread>/<turn>`）と `git merge-tree` で、Worker 間の未コミット変更も含めて検査します。
- 実行基盤と画面: TypeScript の純粋関数（`decide` / `apply`）で判断し、SQLite イベントログ、進行中の Journal、オフセット付きメモリストリームの3層で状態を管理します。ロール別 MCP 用 `mcp.sock` とデスクトップ制御用 `control.sock`（ともに `0600`）を分離します。独立した `launchd` デーモン（`ELECTRON_RUN_AS_NODE=1`）とネイティブの監視プロセスを使い、薄い Electron シェル内の SolidJS 画面でちらつきを防ぎます。
- Tailscale と外部トリガー: 端末トークンは SHA-256 ハッシュで保存します。既定の `supervisor` は閲覧と承認・拒否ができ、`full` も選べます。GitHub PR・CI や Slack Socket Mode からの `untrusted` な依頼は、Worker 起動や変更の前に人の承認を求めます。
- 権限モード: プロジェクトの既定値と個別スレッドに `standard`、`auto_worktree`、`auto_trusted` を設定できます。Compare の初期値は `auto_trusted` で、画面内での個別承認と信頼済み要求の一括承認ができます。
- 4層の検証: 右ペインの「検証」から Depgraph、TLA+、Lean 4、Bombadil と UI Map を開き、SVG の状態遷移図や証明木を拡大・移動できます。
- モバイルとリモートの Compare: 追加ポートを開かず、既存の接続で画像やサンドボックス内の操作可能な HTML（`srcdoc`）を表示します。
- 自動トリガー（Subscriptions）: スターターレシピや Cron プリセットで自動実行を設定し、Cron は「今すぐ実行」で即時実行できます。
- デスクトップの更新では macOS アプリの差し替えと Linux の deb 更新を検知します。GitHub Releases からの更新時はチェックサムに加え、macOS ではコード署名、Linux・Windows では信頼済みの Ed25519 署名を検証します。実行中の作業が終わってから再起動します。
- 日英表示: Web、モバイル、macOS・Linux・Windows のトレイと通知はシステム言語に追従します。「設定と状態 → 一般 → 表示言語」から即時に切り替えられます。

---

## チャットの始め方

初回は「メッセージ」にそのまま入力して送信できます。履歴には最初の発話から付けたタイトルが表示されます。別の話題を始めるときは「新規チャット」を押します。

あとから「プロジェクトに追加」で既存のプロジェクトを選ぶか、その場で新しく作れます。履歴とチャット専用のファイルは移動後も残ります。ローカルでファイルの保存先を確認するには「受信トレイ → チャットのファイル」を開きます。プロジェクトを離れると、前のプロジェクトでの会話を次の応答に自動で渡さなくなります。

## プロジェクトとリポジトリ

「新規プロジェクト」は名前だけで始められます。Git を使う場合は「ローカルリポジトリのパス」とベースブランチを指定します。作成後も「設定と状態 → 一般 → リポジトリ」から接続を追加、変更、切断できます。

たとえば Web と API の2件を接続し、実装はそれぞれのリポジトリに、調査は「ワークスペース · Git なし」に割り当てられます。既定を変更しても既存の Worker の作業先は変わりません。詳しくは[作業の始め方](./docs/01-product-spec.md#31-作業を始める)を参照してください。

## 対応する ACP エンジン

| エンジン | 実行ファイル・アダプター | 通信方式 |
| :--- | :--- | :--- |
| Claude Code | `@agentclientprotocol/claude-agent-acp` (`claude-agent-acp`) | 標準入出力で ACP v1 |
| OpenAI Codex | `@agentclientprotocol/codex-acp` (`codex-acp`) | 標準入出力で ACP v1 |
| Google Antigravity | `agy acp --stdio --process-per-session` | 標準入出力で ACP v1 |
| xAI Grok Build | `grok agent --no-leader stdio` | 標準入出力で ACP v1 |

---

## モノレポの構成

```text
packages/
  contracts/       # コマンド、バージョン付きイベント、投影、EngineCaps、割り当て、リモートとデーモンの IPC
  acp-adapters/    # ACP 標準入出力の拡張フィルター、機能の正規化、実機検査
apps/
  server/          # TypeScript の純粋な判断処理、SQLite EventSink と Journal、Git、WS、UDS、Tailscale、Subscriptions
  mcp-bridge/      # ロール別 MCP ブリッジ（標準入出力と mcp.sock 0600）、ネイティブの監視プロセス
  web/             # SolidJS、Vite、Tailwind CSS v4、Shiki、Lucide による操作画面
  desktop/         # Electron シェル、launchd・systemd ユーザーサービス管理、Windows タスク、独立起動、制御用 IPC、トレイ、通知、更新
verification/
  tla/             # 第2層 TLA+ と状態遷移図（ターン復旧、WS 同期、受信処理、リポジトリ）
  lean/            # 第3層 Lean 4 の証明（同期、ターン契約、Circuit Breaker と Arena）
  bombadil/        # 第4層 Chromium での性質ベースの検証と時相仕様
  feature-map/     # 画面の挙動と ARIA セレクターの対応表
```

製品、データモデル、ACP/MCP、画面同期の詳細は[仕様書一覧](./docs/README.md)を参照してください。

---

## ダウンロードと導入

[GitHub Releases](https://github.com/TamaT-LLC/anyprojects/releases/latest) からアプリをダウンロードできます。

**macOS（Apple シリコン搭載）**
`AnyProjects-<version>-darwin-arm64.zip` を展開し、`AnyProjects.app` を `/Applications` に移して起動してください。自動更新時は、チェックサムとコード署名を検証し、実行中のターンが終わるのを待ってから再起動します。

**Linux（x64 / arm64）**
ダウンロードしたファイルのチェックサムを確認してください。Debian・Ubuntu では `AnyProjects-<version>-linux-<arch>.deb`（x64 は `amd64`、arm64 は `arm64`）を選び、`sudo apt install ./AnyProjects-*.deb` でインストールします。AppImage は `chmod +x AnyProjects-*.AppImage` で実行権限を付けて起動します。FUSE を使えない場合は `.tar.gz` を展開し、`./AnyProjects/AnyProjects` を実行します。個人ファイルは展開先の外に保存してください。

Ubuntu 24.04 以降で `apparmor_restrict_unprivileged_userns=1` の場合、Chromium のサンドボックスを利用できる `.deb` を推奨します。AppArmor プロファイルがない場合、AppImage と tar.gz では `--no-sandbox` が必要になることがあり、その場合はテキスト限定プレビューモードが自動的に有効になります。

ウィンドウを閉じても通知は届きます。もう一度起動すると再表示でき、メニューから終了できます。レンダラーのサンドボックスが無効な場合はテキストとパスのみ表示します。署名検証用の公開鍵を同梱するまでは、新しいパッケージを apt で適用するか、手動で更新してください。

同じ CPU の Linux 上で、C/C++ ビルド環境、Python 3、ImageMagick、file、dpkg-deb、appimagetool を用意して `pnpm package:linux -- --arch arm64`（または `x64`）を実行すると、3 形式を `release/` に生成します。`--skip-appimage` を付けると tar.gz と deb を作成します。

**Windows（x64）**

ダウンロードしたファイルの SHA-256 を確認してください。ユーザーごとにインストールするには、`AnyProjects-<version>-win32-x64-setup.exe` を実行します。ポータブル版は `AnyProjects-<version>-win32-x64.zip` をすべて展開し、`AnyProjects.exe` を起動します。ウィンドウを閉じても通知は届きます。再度起動すると画面が開きます。終了するにはトレイのメニューを使います。署名の検証鍵が同梱されるまでは手動で更新してください。

同じ CPU の Windows 上で Visual Studio の C++ 開発環境、Python 3、Inno Setup 6 を用意し、開発者コマンドプロンプトで `pnpm package:win -- --arch x64`（Arm64 は `arm64`）を実行します。Inno Setup を使わず ZIP だけを作るには `--skip-installer` を追加します。

**Android 連携アプリ**
`AnyProjects-<version>-android.apk` をインストールしてください。デスクトップの **設定と状態 → リモート接続** で Tailscale または Cloudflare Tunnel（エンドツーエンド暗号化による中継）を有効にします。**「モバイルアプリをペアリング（QR）」** を押し、表示されたコードを Android アプリで読み取ってください。

チェックサムを確認するには、配布ファイルと同じフォルダに `SHA256SUMS.txt` を保存し、次のコマンドを実行してください。

```bash
shasum -a 256 -c SHA256SUMS.txt
```

## 開発環境の起動

Node.js `>=24.0.0`（`.node-version` 参照）と `pnpm >=10` が必要です。

```bash
# 1. 依存関係を導入し、監視プロセスをビルド
pnpm install
pnpm --filter @anyprojects/mcp-bridge run build:shim

# 2. デーモンを起動（既定は 127.0.0.1:43120）
pnpm --filter @anyprojects/server dev

# 3. デーモンを動かしたまま別の端末で Web 画面を起動
pnpm --filter @anyprojects/web dev
```

### 検証と ACP の実機確認

```bash
pnpm check                     # 静的検査、型、テスト、Web ビルド、依存関係、形式検証
pnpm lint --error-on-warnings  # CI と同様に Biome の警告もエラーにする
pnpm verify:ui                 # Bombadil で Chromium の画面を探索
pnpm probe:acp                 # 手元のエージェント CLI の ACP 対応を確認
```

---

## 開発への参加

外部からの PR には先に関連 Issue が必要です。[コントリビューションガイド](./CONTRIBUTING.md#日本語)をご覧ください。

---

## ライセンス

MIT © [TamaT LLC](https://github.com/TamaT-LLC)
