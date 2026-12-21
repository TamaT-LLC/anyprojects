[English](../mobile-companion.md) | 日本語

# モバイル連携（Android・iOS の E2EE シェル）

## 機能の詳細

- `companion-3-routes` では **設定と状態 → リモート接続**（`RemoteAccessPanel`）で独立した3経路を設定できる。初期状態ではすべて無効。
  - **LAN 直接接続（mDNS）**　ローカル Wi-Fi の WebSocket 接続先を `_anyprojects._tcp` として macOS の `dns-sd` で公開する。TXT レコードには秘密情報や個人情報を含めない。
  - **Tailscale**　Tailnet の `wss://` 経路に `tailscale serve` を使う。
  - **Cloudflare Tunnel**　`cloudflared` で **一時トンネル**（`*.trycloudflare.com`）と **名前付きトンネル** に対応する。後者では `auth: { kind: "token" } | { kind: "name" }` を環境変数 `TUNNEL_TOKEN` またはローカルのトンネル名で指定し、`publicHostname` と任意の `tunnelPort` を渡す。
- `companion-sleep-policy` の **Mac のスリープ設定**（`ac_only` は電源接続時のみで推奨、ほかに `always` と `off`）で macOS の `caffeinate` を制御する。ターン実行中は `-i`、リモート経路が有効なら電源接続時または常時 `-s` を使う。現在の状態は `caffeinateActive` に表示する。
- `companion-qr-pairing` では **モバイルアプリをペアリング（QR）** は `activeRoutes` が空の間は無効になり、`data-pairing-readiness="no_transports" | "starting"` のバナーが現れる。LAN が無効で連携設定が許可されていれば、**LAN 直接接続を有効化**（`aria-label="Enable LAN Direct"`）を1回押して設定できる。1経路以上が有効になると、有効期間5分、1回限りの `MobilePairingTicketQrPayload`（`v: 1`、`hostPubKey`、`ticketId`、`ticketSecret`、`expiresAt`、`scope`、`routes`）を `IssueMobilePairingTicket` → `mobile.pairingTicketIssued` で発行する。画面にはインライン SVG の QR コード（`qr-svg.ts`）、`QR Code Routes` のバッジ（`aria-label="QR Code Routes"`）、`data-pairing-qr-route-state="empty" | "stale"` の警告（チケットに経路がない場合や発行後に `activeRoutes` が変わった場合）、`anyprojects://pair?p=<base64url>` のディープリンク、有効期限までの残り時間が表示され、`DeviceTokenIssued` を受信すると自動で閉じる。**LAN 直接接続（mDNS）** には `lanError`／`mdnsError` も表示する。モバイルでは `scanPairingQr` と `onPairingDeepLink` が QR の経路と mDNS キャッシュを調べる。到達可能な候補がなければ `PAIRING_NO_ROUTES_ERROR` で拒否し、黙って `pendingPairing` を保存することはない。**ペアリング済み端末** では `E2EE Key`（`authMethod: "e2ee_key"`）と従来の `Token`（`authMethod: "token"`）を区別し、`publicKeyFingerprint` を表示する。準備状態、発行ボタン、QR 表示の順に確認するときは `[data-pairing-readiness]`、`[data-pair-mobile-qr]`、`[data-mobile-pairing-qr]` を使う。
- `mobile-bottom-nav-and-hosts` は Capacitor のモバイルシェル（`isMobileShell()` が `window.__ANYPROJECTS_MOBILE__` で判定）に `<nav aria-label="Mobile workspace navigation" class="ap-mobile-nav">` を表示する。`<aside>` を使わず、2つの `<aside>` という Bombadil の不変条件を `390x844` でも守る。タブは `Chat`、`Projects`、`Inbox`（バッジ付き）、`Work`、`Hosts`。`MobileHostsSheet` にはホスト切り替え、現在の経路バッジ（`LAN E2EE`／`Tailscale E2EE`／`Cloudflare E2EE`）、`Connection Routes` 欄がある。`Preferred Route` で `Auto`／`LAN`／`Tailscale`／`Cloudflare`／`Custom` を選べ、`Saved Routes` の一覧には `Active`／`Selected` のバッジが付く。QR 読み取り、生体認証の切り替え、プッシュ通知のプライバシーと絞り込みも設定できる。`Auto` モードでは `RouteManager` が携帯回線で LAN より先にリモート経路を試す。ブロックされていない LAN 以外の代替経路がある間だけ、LAN のハンドシェイク待ちを2.5秒（`LAN_FAILOVER_HANDSHAKE_TIMEOUT_MS`）に短縮する。`serverHello` を検証後、`e2ee.auth.*` の送信前に既定の制限時間に戻す。接続中または認証直後の代替経路は `onAuthOk`、Wi-Fi 以外での重複した `networkStatusChange`、60秒未満でのフォアグラウンド復帰でも維持する。`wifi` への切り替え、携帯回線以外で時間を置いて復帰したとき、mDNS での検出時には LAN を再探索する。
- `mobile-workspace-sync` ではモバイルのチャットと受信トレイに `[data-mobile-sync-notice]` を表示するのは切断中か最新スナップショットの受信待ちに限る。キャッシュ済みの履歴は残す。ソケット接続時やフォアグラウンド復帰後は、選択した範囲のスナップショットが届くまで **作業中** の表示と送信・承認を保留する。時刻は端末が最後に受信した確定済みの状態を示し、エージェントの最終出力時刻とは区別する。再接続時は再購読だけを行い、依頼や承認は再送しない。
- `mobile-scope-landing` では `Full` 権限ならチャット（`@chats`）を最初に開く。`Supervisor` 権限なら承認とレビューをすぐ行えるよう **受信トレイ** を自動で開く。
- `mobile-ram-only` では `isMobileShell()` が真の場合、`ui-session-storage.ts` が下書きをメモリ内だけに保持する。会話、目標、PR、設計、Context の下書きを `localStorage`／`sessionStorage` に書き込まない。任意で保存できるのは `hostId` ごとの最近のモデル設定（`anyprojects.mobile.models.v1:<hostId>`）だけである。

## 利用者の操作手順

1. デスクトップまたはローカルの Web で **設定と状態 → リモート接続** を開く。
2. 3つの経路（**LAN 直接接続**、**Tailscale**、**Cloudflare Tunnel**）を任意に切り替え、**Mac のスリープ設定** を選ぶ。
3. **有効な E2EE 経路** に1件以上表示されたら `supervisor` または `full` を選び、**モバイルアプリをペアリング（QR）** を押す。iOS／Android のアプリで QR を読み取るか `anyprojects://pair` リンクを開く。
4. モバイルでは、ホストの切り替えや、プッシュ通知の表示範囲（`summary` または `redacted`）と通知対象イベントの設定を **ホスト** タブ（`MobileHostsSheet`）で行う。

## 検証環境での操作手順

- **前提条件**
  - `verification/bombadil/harness-server.mjs` は `companionStatus` の初期値に `hostId`、`hostName`、`hostPublicKeyBase64Url`、`hostKeyFingerprint` を含める。3経路はすべて `false` で、残りの初期設定は `sleepPolicy: "ac_only"`、`caffeinateActive: false`、`activeRoutes: []`。
  - `harness-server.mjs` は `IssueMobilePairingTicket`（`mobile.pairingTicketIssued` を発行）、`ConfigureCompanionTransports`（`companionStatus` を更新して `CompanionTransportStatusUpdated`／`CompanionRoutesUpdated` を配信）、`RegisterPushSubscription`、`UnregisterPushSubscription`、`clientPresence` の各フレームを処理する。
- **検証方法**
  - `pnpm verify:ui:typecheck` で `verification/bombadil/web.spec.ts` がエラーなくコンパイルできることを確認する。
  - `pnpm verify:ui -- --width 390 --height 844 --time-limit 45s` でモバイル幅の `hasThreePanes`（`aside` は2つ）とリモート接続・モバイル連携パネルの操作を検査する。

## 不変条件と注意点

- **Bombadil の `<aside>` は2つ**　`MobileBottomNav` には必ず `<nav>` を使い、`<aside>` は使わない。`#ap-left` と `#ap-right` は `390x844` を含むすべての画面サイズでマウントしたままにする。
- **E2EE の通信境界**　`E2eeCompanionGateway` が受け付けるのは `ap-e2ee-v1` のハンドシェイクと鍵だけである。生の `apd_` ベアラートークンは受け付けず、`local` 権限も付与しない。
- **ペアリングチケット**　`PAIRING_TICKET_TTL_MS`（5分）で失効し、1回だけ使用できる。
- **`setTimeout` と `setInterval` の使用禁止（`apps/web/src` と `apps/mobile/src`）**　`apps/web/.oxlintrc.json` と `pnpm lint:oxlint` で検査する。例外は `ws-client.ts` の指数バックオフだけである。
- **経路切り替え時のちらつき防止**　`clearPendingStreams()` の後に `subscribe(epoch, lastSeq, liveThreads)` を呼び、既存の本文を消さない（`WsZeroFlickerSync.tla`）。
