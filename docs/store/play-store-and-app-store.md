# AnyProjects モバイルストア提出キット v0.6.3（ビルド 13）

対象は `com.tamat.anyprojects.mobile`（iOS・Android 共通）、運営は TamaT, LLC。日英の原稿は枠内だけを貼り付ける。文字数は空白・改行込み、末尾改行を除く。申告表はリポジトリの構成を基にした入力案で、最終バイナリと運用の確認事項は末尾にまとめた。

ビルド、署名鍵、内部テストの準備は[モバイル版のストア申請手順](../07-mobile-store-release-guide.md)を参照。TestFlight の自動送信条件は本書末尾を確認する。

## 入力先と公開 URL

| 項目 | Google Play Console | App Store Connect |
| --- | --- | --- |
| 名前（日英共通） | AnyProjects | AnyProjects |
| 分類 | アプリ → 仕事効率化（Productivity） | 主 Developer Tools、副 Productivity |
| 原稿 | 短い説明、詳細説明、リリースノート | サブタイトル、プロモーション用テキスト、説明、キーワード、新機能（更新時） |
| 審査 | App access で一部制限ありを選択。英語の手順を登録 | サインイン不要。App Review Information の Notes に英語の手順を登録 |
| 著作権 | — | 2026 TamaT, LLC |

Play のタグ候補は Productivity、Task management、Developer tools。実際の候補に表示され、用途と一致するものだけを選ぶ。[Play のカテゴリとタグ](https://support.google.com/googleplay/android-developer/answer/9859673?hl=en)では Developer Tools をアプリカテゴリとして指定しない。

| ロケール | サポート / ウェブサイト | プライバシーポリシー |
| --- | --- | --- |
| ja-JP（Apple は ja） | https://tamat-llc.github.io/anyprojects/support/ | https://tamat-llc.github.io/anyprojects/privacy/ |
| en-US | https://tamat-llc.github.io/anyprojects/en/support/ | https://tamat-llc.github.io/anyprojects/en/privacy/ |

公開窓口は [GitHub Issues](https://github.com/TamaT-LLC/anyprojects/issues)。Play の連絡メールと Apple の非公開審査連絡先（氏名・電話・メール）には事業者が確認した値を使う。未確認のメールアドレスは公開していない。

## ja-JP

### Play 短い説明（34/80 文字）

```text
AIの進捗を手元で確認。コード差分を読み、テストの実行を承認・拒否。
```

### Apple サブタイトル（13/30 文字）

```text
AIの作業を手元でレビュー
```

### Apple プロモーション用テキスト（79/170 文字）

```text
テストを実行してもいいですか？ そんな依頼が届いたら、変更した行を読んでから判断できます。まずはオフラインのデモで、カートの数量制限をレビューしてみましょう。
```

### Apple キーワード（35/100 文字、UTF-8 95 バイト）

```text
プログラミング,コードレビュー,タスク管理,リモート,開発支援,自動化
```

### Play 詳細説明 / Apple 説明（562/4000 文字）

```text
外出先で「テストを実行してもいいですか？」と聞かれたら、変更したファイルを開き、差分を確認してから返事をしましょう。

AnyProjects は、自分のデスクトップで動く AI コーディングエージェントの作業を、スマートフォンやタブレットから確認するためのアプリです。

進捗を会話で確認
Coordinator に状況を聞き、各 Worker が何を進めているかを確認できます。Tasks で担当と進捗を、Shared Context で目標や決定事項を読み返せます。

実行する前にレビュー
受信トレイには、判断が必要な依頼が集まります。コマンドの内容や追加・削除された行を確認して、実行を承認または拒否できます。

自分の環境に接続
デスクトップの QR コードまたはペアリングリンクで接続します。会話、差分、承認操作は端末とデスクトップの間でエンドツーエンド暗号化されます。通知は任意で、詳細を隠せます。

まずはデモから
「デモワークスペースを試す」でサンプルの開発作業を体験できます。デモにアカウントやネット接続は不要です。

実際の作業には、起動中の AnyProjects デスクトップ、接続可能なネットワーク、デスクトップ側で設定した対応エージェントが必要です。指示を送るには Full 権限が必要です。
```

### Play リリースノート / Apple 新機能（349/500 文字）

```text
v0.6.3
・グループ内の複数のプロジェクトでリポジトリと Context を共有し、作業が済んだものから個別に閉じられます。
・グループの Coordinator から各プロジェクトへ依頼を振り分けられます。完了しても Coordinator は自動で起動しません。進捗をリアルタイムで確認し、完了カードから「結果をもとに相談」を選べます。after で次のプロジェクトへの引き継ぎも予約できます。
・Claude、Codex、Antigravity、Grok の CLI を自動更新します。設定で現在のバージョンをリアルタイムに確認し、手動でも更新できます。
・モバイルやタッチ端末の複数行入力欄では、Enter を押すと改行します。「送信」または ⌘/Ctrl+Enter で送信できます。
```

### Play App access / Apple App Review Notes（297/500 文字）

```text
初回画面か「ホスト」で「デモワークスペースを試す」を選びます。アカウント、デスクトップ、カメラ、ネット接続は不要です。「プロジェクト」→ acme-shop の Coordinator に質問します。再び「プロジェクト」を開き、「Cart quantity limit」→「作業」→「証拠」→「src/cart.ts」で差分を確認します。「受信トレイ」を開き、「要対応」の「Run pnpm test cart? (simulation)」で「Approve」か「Deny」を選びます。「チャット」で結果を確認できます。返信とテストはシミュレーションです。「ホスト」→「デモを終了」で戻ります。
```

## en-US

### Play 短い説明（76/80 文字）

```text
Review code changes and approve AI agent requests from your phone or tablet.
```

### Apple サブタイトル（24/30 文字）

```text
Review AI work on the go
```

### Apple プロモーション用テキスト（138/170 文字）

```text
See what changed before you approve a test run. Try the offline shop demo, inspect a cart fix and decide whether the agent should proceed.
```

### Apple キーワード（83/100 文字、UTF-8 83 バイト）

```text
coding,developer,git,diff,automation,remote,tasks,workflow,agents,programming,tools
```

### Play 詳細説明 / Apple 説明（1045/4000 文字）

```text
Your coding agent wants to run a test. Open the changed file, read the diff and decide whether to proceed, even when you’re away from your desk.

AnyProjects connects your phone or tablet to the coding agents running on your own desktop.

Catch up in chat
Ask the Coordinator for a progress update. Open Tasks to see who owns each change, then check Shared Context for the goals and decisions behind the work.

Review before execution
Inbox brings pending requests together. Read the proposed command, inspect added and removed lines, and approve or deny the request.

Connect to your desktop
Pair with a QR code or pairing link. Chats, diffs and approval actions are end-to-end encrypted between your devices. Notifications are optional and you can hide their details.

Try it offline
Choose Try Demo Workspace to explore a sample shop project without an account or internet connection.

Live work requires a running AnyProjects desktop, a reachable network and a supported agent configured on the desktop. Sending prompts requires Full access.
```

### Play リリースノート / Apple 新機能（499/500 文字）

```text
v0.6.3
• Groups let Projects share repositories and Context. Close each Project when done.
• The Group Coordinator assigns work to Projects and stays idle on completion. Choose “Consult with result” on live completion cards. Use “after” to schedule cross-project handoffs.
• Claude, Codex, Antigravity and Grok CLIs update automatically. Check versions live or update manually in Settings.
• On mobile and touchscreens, Enter adds a new line in multiline fields. To submit, use Send or ⌘/Ctrl+Enter.
```

### Play App access / Apple App Review Notes（444/500 文字）

```text
Tap Try Demo Workspace on first launch or in Hosts. No account, desktop, camera or internet is needed. In Projects, tap Coordinator under acme-shop and ask a question. Return to Projects and tap Cart quantity limit > Work > Evidence > src/cart.ts to inspect the diff. Open Inbox. In Decisions, tap Approve or Deny for “Run pnpm test cart? (simulation)”. Check the result in Chat. Replies and tests are simulated. Tap Hosts > Exit Demo to leave.
```

## 審査で確認できる範囲

Play の手順名は `Offline demo – acme-shop`。ユーザー名・パスワード・ワンタイムコードは不要。新規インストールから試す。日本語でもデモ内のサンプル会話や作業名は英語で表示される。実機のペアリング、外部 AI の実行、プッシュ配信はデモに含まれない。デスクトップで Remote Access → LAN Direct / Tailscale / Cloudflare Tunnel → Pair Mobile App (QR) を選択し、モバイルの Hosts で読み取る。既定の Supervisor は閲覧・判断用。指示送信には Full を使う。

実接続を審査する場合の Notes 追記用原稿（日英共通で英語を使用）。

```text
Live pairing and push delivery require a separate AnyProjects desktop. Enable a route under Remote Access and choose Pair Mobile App (QR). In Hosts, scan that QR or paste the pairing link. Supervisor allows review and approval. Choose Full to send prompts. The offline demo does not execute commands or deliver push notifications.
```

[Play のアクセス要件](https://support.google.com/googleplay/android-developer/answer/15748846?hl=en)と [Apple 審査ガイドライン 2.1](https://developer.apple.com/app-store/review/guidelines/)に沿って、実機能へのアクセスが別途必要なら、常時利用できる隔離済みの審査環境と案内を用意する。開発者の実環境の鍵や使い捨て QR は提出しない。

## Google Play の申告

### ユーザー層・コンテンツ

- 対象は成人の開発者を想定し「18歳以上」のみを選ぶ案。子ども向けではない。13〜17歳にも訴求する場合は配信責任者が [対象年齢](https://support.google.com/googleplay/android-developer/answer/9867159) を再設定する。IARC の判定年齢とは別に扱う。
- IARC は「Utility, Productivity, Communication, or Other」。同梱コンテンツの暴力、性的表現、冒とく、薬物、ギャンブル、恐怖、広告、アプリ内購入、実世界の位置情報共有、他ユーザーとの公開交流はすべて「いいえ」。アプリは端末所有者のホストで動く AI との対話を扱う。オンラインコンテンツの取得・AI 対話を問われたら「はい」。一般のウェブ閲覧を目的とするブラウザ機能はない。確定レーティングは回答後の判定を使用する。
- アプリ内で AI 出力を閲覧・指示するため、[AI 生成コンテンツの対象範囲](https://support.google.com/googleplay/android-developer/answer/13985936)を配信前に確認する。対象なら制限コンテンツ生成の防止とアプリ内報告機能が必要。外部の Issues だけでは満たさない。今回の変更には報告機能の追加を含めていない。

### Data safety

FCM 設定済み、通知中継は HTTPS、SDK と中継先は委託範囲で処理し、広告・第三者への独自目的の提供がない前提。[Play の定義](https://support.google.com/googleplay/android-developer/answer/10787469?hl=en)に従い、短時間の処理も回答対象に含める。

| 設問 | 回答案 |
| --- | --- |
| 対象データの収集・共有 | はい。収集あり。サービス提供者例外を満たす場合は共有なし |
| 通信時の暗号化 | はい。下記の経路を最終配布構成でも検証する |
| アカウント作成 | 非対応。ペアリングはアカウント登録ではない |
| データ削除リクエスト手段 | 運営者が受理・処理できる専用手段を確認するまでは「いいえ」。アプリ内のホスト削除と区別する |
| 独立セキュリティ審査・認証 | 取得を確認できないため選択しない |

| データ種別 | 収集 | 共有 | 一時処理のみ | 必須性 | 目的 |
| --- | --- | --- | --- | --- | --- |
| Device or other IDs | はい | いいえ | いいえ | 必須 | アプリ機能、分析、不正防止・セキュリティ。Firebase インストール ID、FCM トークン、ML Kit の識別子 |
| App info and performance → Diagnostics | はい | いいえ | いいえ | 必須扱い | 分析。機種、OS、アプリ版、検出時のエラーなど |
| App info and performance → Other app performance data | はい | いいえ | いいえ | 必須扱い | 分析。処理時間、入力サイズなど |
| App activity → App interactions | はい | いいえ | いいえ | 必須扱い | 分析、アプリ機能。SDK 初期化、検出イベント、通知の種類など |
| App activity → Other user-generated content | はい | いいえ | いいえ | 任意 | アプリ機能。通知の要約に含まれる依頼やメモ。配信先でキューに残り得る |

- SDK の自動初期化を全ユーザーが回避できるとは確認できないため必須扱い。通知自体は任意。QR 読み取り時だけ送信される項目は実機の送信記録で確認した上で任意とする。FCM 設定なしで出荷する場合は FCM の項目を再評価する。[Firebase](https://firebase.google.com/docs/android/play-data-disclosure)・[ML Kit](https://developers.google.com/ml-kit/android-data-disclosure) の開示とリリース版依存一覧を突き合わせる。
- 端末内限定のデモ、QR フレーム、生体情報、および両端でのみ読める会話・ファイル・差分・承認本文は選択しない。位置情報、連絡先、写真・動画、音声、金融、健康、広告 ID 用途は確認されていない。公開窓口への任意の投稿はアプリ外の操作。
- 中継は `services/push-relay` のメモリ処理。IP とトークンの SHA-256 ハッシュを別々の頻度制限キーに使う。トークン、OS、ホスト ID、種別、プライバシー設定、件名・本文、任意のプロジェクト・関連 ID、信頼区分、暗号化された経路ヒントを処理する。ホスト側には購読情報が残る。中継に永続 DB がなくても APNs・FCM・インフラの保存条件は別途確認する。
- LAN は ws:// 上でもアプリ層で暗号化する。通知本文は E2EE の対象外で、`apps/server/src/runtime/daemon-lifecycle.ts` ではコマンド、要約、エラー、リマインダーなどを含み得る。`push-dispatcher.ts` の redacted では汎用文に置換し projectId を null にする。平文の外部中継や独自のログ収集がある場合は上の回答を流用しない。

## Apple の申告

年齢区分は [Apple の定義](https://developer.apple.com/help/app-store-connect/reference/app-information/age-ratings-values-and-definitions/) に沿って、同梱の暴力・性的表現・ギャンブルなどは「なし」、広告・アプリ内購入・不特定ユーザーとのメッセージ交換は「なし」。外部 AI の応答やプロジェクトのプレビューで表示可能な内容を実機確認し、必要な制限を申告する。最終年齢はストアの算出結果に従う。

### App Privacy

[Apple の定義](https://developer.apple.com/app-store/app-privacy-details/)では、リアルタイムの依頼処理に必要な時間を超えて運営者・パートナーがアクセスできる情報を収集とする。第三者 SDK を含め「データ収集あり」、トラッキングは全項目「いいえ」。広告、他社のデータとの広告目的の照合、販売はなし。

| 種別 | 目的 | ユーザーへの関連付け | 根拠・条件 |
| --- | --- | --- | --- |
| Identifiers → Device ID | App Functionality、Analytics | いいえ（下記条件） | APNs トークンは任意通知用。ML Kit はインストール単位の ID を診断・分析に使用 |
| Usage Data → Product Interaction | Analytics | いいえ（同条件） | 機能初期化、検出イベント |
| Diagnostics → Performance Data | Analytics | いいえ（同条件） | 処理時間 |
| Diagnostics → Other Diagnostic Data | Analytics | いいえ（同条件） | 端末・アプリ・API 設定、エラーコード |
| User Content → Other User Content | App Functionality | 運用に依存 | 通知の要約を運営者・パートナーが即時処理を超えて保持・参照できる場合に選択。デバイスと関連付け可能なら「はい」 |

アプリ本体の PrivacyInfo.xcprivacy は通知用 Device ID を機能提供・非追跡・非関連付けとして宣言。上表は [iOS の ML Kit 開示](https://developers.google.com/ml-kit/ios-data-disclosure) を合算した入力案。Podfile.lock には GoogleMLKit/BarcodeScanning と MLKitVision がある。iOS の通知は APNs。最終アーカイブの Privacy Report と比較し、SDK が未申告なら必要な宣言を補う。端末 ID や通知購読と紐付けて個人を識別できる場合は、アカウントがない場合も「関連付けあり」に直し、マニフェストと整合させる。デモ、カメラ画像、生体データ、E2EE 本文は運営者が収集しない。

Required Reason API は UserDefaults（CA92.1）、FileTimestamp（C617.1）、DiskSpace（E174.1）、SystemBootTime（35F9.1）を登録した。各理由は順にアプリ固有設定、コンテナ内の時刻、書き込み可否など利用者に見える空き容量対応、経過時間の測定に限る。[Apple の理由一覧](https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacyaccessedapitypes/nsprivacyaccessedapitypereasons) と Xcode の最終レポートで実使用を照合し、該当しない宣言は提出前に除く。依存 SDK 自身の宣言も確認する。

### 輸出コンプライアンス

1. 暗号の利用は「はい」。HTTPS/TLS に加え、`apps/mobile/src/e2ee-transport.ts` は Web Crypto で ECDH P-256、ECDSA P-256、HKDF-SHA-256、AES-256-GCM を使う。鍵交換は X25519 ではない。独自の通信手順があるので、標準暗号プリミティブの利用だけで独自暗号の有無を結論付けない。
2. iOS の WKWebView / OS 提供実装だけを使用し、同梱 SDK に別の暗号実装がなく、独自暗号にも該当しないと確認できた場合、アルゴリズム選択は「None of the algorithms mentioned above」（OS 外実装なし）。Apple への暗号書類は不要。免除確定後に限り `ITSAppUsesNonExemptEncryption=false` を設定できる。
3. OS 外に標準暗号実装がある場合は「Standard encryption algorithms instead of, or in addition to, using or accessing the encryption within Apple’s operating system」。フランス配信時はフランスの暗号申告を確認する。独自・非標準暗号なら該当する選択肢（両方なら Both）を選び、米国 CCATS とフランス配信時の書類を確認する。非免除の場合は true と Apple 指定のコードを使用する。今回は未確定のためキーを追加していない。
4. [Apple の書類表](https://developer.apple.com/help/app-store-connect/reference/app-information/export-compliance-documentation-for-encryption/) と [輸出適合性の概要](https://developer.apple.com/help/app-store-connect/manage-app-information/overview-of-export-compliance/) を配信国ごとに確認する。[MIT 公開ソース](https://github.com/TamaT-LLC/anyprojects)だけでは配布バイナリの免除を確定できない。米国の [15 CFR §742.15(b)](https://www.law.cornell.edu/cfr/text/15/742.15) の公開暗号ソース、非標準暗号の通知要件、[§740.17](https://www.law.cornell.edu/cfr/text/15/740.17) の ENC は区別し、分類と必要な手続を輸出管理責任者が確認する。

## 素材の再生成と提出前確認

macOS、Node 24、pnpm、Google Chrome、ImageMagick 7 の環境でリポジトリ直下から実行する。第1引数は出力先、第2引数は一覧画像。Chrome のパスは環境変数 CHROME で変更できる。ローカルの 4189 番ポートを使用する。

```sh
node tools/capture-store-screenshots.mjs release/store-assets release/store-assets/preview.png
```

| 各言語の配置（ja/ または en/） | 寸法 | 枚数・使用先 |
| --- | --- | --- |
| iphone/ | 1320×2868 | 5、iPhone 6.9 インチ |
| ipad/ | 2064×2752 | 3、iPad 13 インチ |
| phone/ | 1080×1920 | 5、Play スマートフォン |
| tablet/ | 1600×2560 | 3、10 インチ向け説明入り素材 |
| tablet-play/ | 1440×2560 | 4、Play 大型画面提出用。縦 9:16、説明追加なし |
| feature.png | 1024×500 | 1、Play フィーチャーグラフィック |
| 共通のルート直下 icon.png | 512×512 | 1、Play アイコン |

[Apple の寸法表](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/) と [Google の大型画面ガイド](https://support.google.com/googleplay/android-developer/answer/9866151?hl=en) を参照。Chrome のモバイル版実画面で、ネイティブの OS ダイアログや実機のステータスバーは含まない。会話、受信トレイ、Tasks と Context、差分、初回ペアリングの順。デモに Compare 候補がないため実際のカートの差分を使用した。

- [ ] Pages の Source を GitHub Actions にし、main への反映後に上記 HTTPS URL をログインなしで確認。後から有効にした場合は Store website を main で実行。公開先の事業者名・連絡先を確認する。「ホスト」下部のポリシーリンクから日英それぞれのページを開けることを確認する。
- [ ] 署名済み AAB と IPA で通知、ペアリング、権限の拒否、デモ、鍵削除を確認。実機と掲載画像の相違、Play の SDK 一覧、iOS の APNs 本番 entitlement、プライバシー集計、ストア側の年齢・暗号・データ申告を確認する。
- [ ] バージョン 0.6.3、ビルド番号 13 の重複がないか確認。送信前に権限と輸出申告を確認する。
- [ ] [TestFlight の自動送信条件](../07-mobile-store-release-guide.md#testflight-への自動送信)を確認。`IOS_EXPORT_METHOD=app-store-connect` で署名済み IPA と API キー設定が揃うと、`upload-ios-testflight` は非ドラフト指定時に自動送信する。ドラフト指定時は手動実行で `upload_testflight=true` を選んだ場合だけ送信する。`publish-release` とは独立しており、macOS の公証状況に伴うドラフト化は送信条件に影響しない。
- [ ] Xcode の Validate App、Play の事前チェック、[Apple 入力制限](https://developer.apple.com/help/app-store-connect/reference/app-information/platform-version-information/) を確認する。アイコンを再生成したときは全 18 枚を再度 `sips -g hasAlpha` で点検する。
