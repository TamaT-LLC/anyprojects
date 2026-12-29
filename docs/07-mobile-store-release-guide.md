[English](./en/07-mobile-store-release-guide.md) | 日本語

# AnyProjects モバイル版のストア申請

[日英の提出キット](./store/play-store-and-app-store.md)に掲載文、審査メモ、データ申告の記入例があります。GitHub Pages 公開後、[プライバシーポリシー](https://tamat-llc.github.io/anyprojects/privacy/)と[サポート](https://tamat-llc.github.io/anyprojects/support/)をログインなしで開けることを確認してください。各ページで English を選び、英語版も確認してください。

## 審査用の操作手順

Google Play の「アプリのアクセス権」と App Store Connect の「App Review に関する情報」のメモ欄に、次の手順を記入します。英語の申請には[英語版の記入例](./en/07-mobile-store-release-guide.md)を使えます。

> 初回画面か「ホスト」で「デモワークスペースを試す」を選びます。アカウント、デスクトップ、カメラ、ネット接続は不要です。「プロジェクト」→ acme-shop の Coordinator に質問します。再び「プロジェクト」を開き、「Cart quantity limit」→「作業」→「証拠」→「src/cart.ts」で差分を確認します。「受信トレイ」を開き、「要対応」の「Run pnpm test cart? (simulation)」で「Approve」か「Deny」を選びます。「チャット」で結果を確認できます。返信とテストはシミュレーションです。「ホスト」→「デモを終了」で戻ります。

実機で接続する場合は Mac の Remote Access で接続経路を有効にして QR を発行します。スマートフォンで読み取るか「ペアリングリンクまたはコードを貼り付け」に `anyprojects://pair?...` または QR の JSON を入力します。審査メモに実際のチケットを載せないでください。

## Google Play Console

### 開発環境とバージョン

Node 24 で `pnpm install --frozen-lockfile` を実行します。JDK 21 と Android SDK 36 を用意し、更新時は `apps/mobile/android/app/build.gradle` の `versionCode` を増やして `versionName` を合わせます。

### 署名鍵とビルド

GitHub Actions の Secrets にアップロード鍵の `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD` を登録します。FCM を使う場合は `ANDROID_GOOGLE_SERVICES_JSON_BASE64` も登録します。ローカルでは Base64 の鍵の代わりに `ANDROID_KEYSTORE_PATH` に絶対パスを指定してください。`pnpm build:android --bundle --no-daemon` を実行し、Firebase 設定を省く場合は `--allow-missing-google-services` を付けます。

### 内部テスト

Play Console でアプリを作成し、Play アプリ署名を設定します。[内部テストでリリースを作成](https://support.google.com/googleplay/android-developer/answer/9859348?hl=ja)し、GitHub Release の `AnyProjects-<version>-android.aab` をアップロードします。`-unsigned.aab` は申請できません。パッケージ名 `com.tamat.anyprojects.mobile`、署名、バージョンを確認します。

### 製品版の提出

ストア掲載情報、スクリーンショット、プライバシーポリシー、アプリのコンテンツ、対象年齢、レーティングを入力します。内部テストで上記の操作と実機接続を確認し、必要なテスト要件を満たしてから製品版を審査に送ります。

## App Store Connect と TestFlight

### App ID と権限

Apple Developer で明示的な App ID `com.tamat.anyprojects.mobile` に Push Notifications と Time Sensitive Notifications を設定します。Xcode の App ターゲットで Background Modes の Remote notifications と署名チームを確認します。Apple Distribution 証明書と対応する App Store Connect 配布プロファイルが必要です。

### Xcode での検証

Xcode と CocoaPods を用意し、`pnpm build:ios --sync-only` で同期します。最低対応は iOS 15.5 です。`pnpm build:ios` で端末向け、`pnpm build:ios --simulator` でシミュレーター向けに署名なしでコンパイルします。v0.6.0 のビルド番号は 10 です。再提出時はビルド番号を増やします。

`build-ios` と `upload-ios-testflight` は GitHub-hosted の `xcode-27` ランナーで動きます。`build-ios` はランナー上の最新の安定版 Xcode を選び、Xcode と iOS SDK のバージョンを記録します。安定版が見つからない場合や、どちらかが 27 未満の場合は、アーカイブ前に失敗します。App Store Connect は 2027 年 4 月から iOS 27 SDK 以降でのビルドを必須とします（ITMS-90725）。アーカイブの Privacy Report で、[PrivacyInfo.xcprivacy](../apps/mobile/ios/App/App/PrivacyInfo.xcprivacy) と各 SDK の宣言が実際のデータ収集・API 利用に一致するか確認してください。

### 署名用の Secrets

GitHub Actions の Secrets に `IOS_CERTIFICATE_BASE64`（p12）、`IOS_CERTIFICATE_PASSWORD`、`IOS_PROVISIONING_PROFILE_BASE64`、`IOS_TEAM_ID` を登録します。`IOS_EXPORT_METHOD` は `app-store-connect` に設定します。既定の `ad-hoc` はストア提出に使えません。

### TestFlight への自動送信

`upload-ios-testflight` は `IOS_EXPORT_METHOD=app-store-connect` で署名済み IPA が生成され、`APPLE_API_KEY_BASE64`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER_ID` が揃っている場合に送信します。非ドラフト指定（`force_draft=false`）では自動送信し、ドラフト指定では手動実行時に `upload_testflight=true` を選んだ場合だけ送信します。

`altool` の出力に `UPLOAD SUCCEEDED` がなければ、終了コードが 0 でも送信失敗として扱います。

`publish-release` は独立して実行されるため、送信失敗は GitHub Release の公開を止めません。macOS の公証状況によって後から GitHub Release がドラフトになっても、TestFlight の判定には影響しません。

### アップロードと審査

App Store Connect で同じ Bundle ID のアプリを作成します。自動送信を使わない場合は、署名済み IPA を Transporter で[アップロード](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/)するか、`apps/mobile/ios/App/App.xcworkspace` を開いて Archive し、Organizer から配信します。暗号化の輸出コンプライアンスに回答し、TestFlight でデモと実機接続を確認してください。バージョンにビルドを割り当て、画像、説明、サポート URL、プライバシー情報、審査メモを入力して提出します。

## Store Publish による手動送信

GitHub Actions で **Store Publish**（`.github/workflows/store-publish.yml`、`workflow_dispatch`）を `main` から実行します。リリースタグ（例 `v0.6.0`）と対象（`both`、`ios`、`android`）を選び、`docs/store/play-store-and-app-store.md` のリリースノートがタグと一致するか確認します。既定では App Review に提出して承認後に自動公開し、Google Play は製品版トラックに `completed` で送信します。

- **iOS** — `tools/publish-app-store.mjs` は既存の Secrets `APPLE_API_KEY_BASE64`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER_ID` で App Store Connect のバージョンを作成・更新し、更新時のみ提出キットから `ja` と `en-US` の「新機能」を設定して、処理済みの TestFlight ビルドを割り当てます。保存だけなら `ios_submit_for_review` をオフにし、承認後に手動公開する場合は `MANUAL` を選びます。`ios_uses_non_exempt_encryption` が `unset` なら輸出申告は変更しません。
  - `ios_supersede_pending_review`（既定オン）は、ほかの審査項目を含まない場合に限り、審査待ち・審査中の旧版や同じ版の別ビルドを取り下げ、編集可能な下書きを再利用します。保存時に現在の審査を維持するには、`ios_submit_for_review` とこの設定の両方をオフにしてください。
- **Android** — サービスアカウントの JSON を Base64 に変換し、`GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64` に設定します。GitHub Release から `AnyProjects-<version>-android.aab` を取得し、`SHA256SUMS.txt` と SHA-256 を照合してから、`tools/publish-google-play.mjs` で指定のトラックと状態に送信します。Play がドラフトを要求した場合は Play Console で保存済みのドラフトを確認します。Secret 未設定時は `both` なら Android をスキップし、`android` なら失敗します。署名済み AAB の手動アップロードも引き続き利用できます。

## データの申告

[Google のデータ セーフティ](https://support.google.com/googleplay/android-developer/answer/10787469?hl=ja)と [Apple の App Privacy](https://developer.apple.com/app-store/app-privacy-details/) は配布するビルドの通信と保存先を確認して回答します。

端末内だけで処理する QR 画像、生体認証、デモ入力は収集対象外です。実接続ではペアリング先の Mac に会話や添付を送ります。運営者や外部サービスが取得・保持する場合は、該当するユーザーコンテンツと利用目的を申告します。

通知トークンや端末 ID を運営者が保持する場合、Google は「デバイスまたはその他の ID」、Apple は「識別子」の「デバイス ID」を選び、目的はアプリの機能とします。任意性、ユーザーとの関連付け、通知本文、第三者共有、削除方法をリレーの運用と照合します。

[Android](https://developers.google.com/ml-kit/android-data-disclosure) と [iOS](https://developers.google.com/ml-kit/ios-data-disclosure) の ML Kit、FCM などの SDK が送信する識別子や診断情報を含めます。分析に使う場合は分析目的も選びます。全経路で暗号化を確認してから転送時の暗号化に「はい」と答えてください。広告目的の追跡などがない場合は Apple のトラッキングに「いいえ」と答えます。
