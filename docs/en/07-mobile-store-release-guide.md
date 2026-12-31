English | [日本語](../07-mobile-store-release-guide.md)

# Submitting AnyProjects mobile to the stores

The [bilingual submission kit](../store/play-store-and-app-store.md) includes listing copy, review notes and data disclosure examples. After deploying GitHub Pages, check that the [privacy policy](https://tamat-llc.github.io/anyprojects/privacy/) and [support page](https://tamat-llc.github.io/anyprojects/support/) open without signing in. Select English on either page to check the localized version.

## Reviewer instructions

Use the following in Google Play App access and App Store Connect under App Review Information → Notes. For a Japanese submission, see the [Japanese example](../07-mobile-store-release-guide.md).

> Tap Try Demo Workspace on first launch or in Hosts. No account, desktop, camera or internet is needed. In Projects, tap Coordinator under acme-shop and ask a question. Return to Projects and tap Cart quantity limit > Work > Evidence > src/cart.ts to inspect the diff. Open Inbox. In Decisions, tap Approve or Deny for “Run pnpm test cart? (simulation)”. Check the result in Chat. Replies and tests are simulated. Tap Hosts > Exit Demo to leave.

To test a real connection, enable a route in Remote Access on the Mac and issue a QR code. Scan it on the phone or use Paste pairing link or code with an `anyprojects://pair?...` link or QR JSON. Keep live tickets out of review notes.

## Google Play Console

### Environment and version

Run `pnpm install --frozen-lockfile` with Node 24. Install JDK 21 and Android SDK 36. For updates, increment `versionCode` and update `versionName` in `apps/mobile/android/app/build.gradle`.

### Signing and build

Set GitHub Actions secrets `ANDROID_KEYSTORE_BASE64` for the upload key, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. Add `ANDROID_GOOGLE_SERVICES_JSON_BASE64` for FCM. Locally, replace the Base64 secret with an absolute `ANDROID_KEYSTORE_PATH`. Run `pnpm build:android --bundle --no-daemon`, adding `--allow-missing-google-services` to omit Firebase configuration.

### Internal testing

Create the app in Play Console and configure Play App Signing. [Create an internal test release](https://support.google.com/googleplay/android-developer/answer/9859348?hl=en) and upload `AnyProjects-<version>-android.aab` from GitHub Releases. Files ending in `-unsigned.aab` are ineligible. Check the package name `com.tamat.anyprojects.mobile`, signature and version.

### Production submission

Complete the listing, screenshots, privacy policy, App content, audience and content rating. Test the reviewer flow and paired operation internally. Meet applicable testing requirements before submitting the production release for review.

## App Store Connect and TestFlight

### App ID and capabilities

Enable Push Notifications and Time Sensitive Notifications for the explicit Apple Developer App ID `com.tamat.anyprojects.mobile`. Check Background Modes → Remote notifications and the signing team on the App target in Xcode. Prepare an Apple Distribution certificate and matching App Store Connect distribution profile.

### Xcode verification

Install Xcode and CocoaPods, then run `pnpm build:ios --sync-only`. Minimum deployment is iOS 15.5. Compile unsigned with `pnpm build:ios` for devices or `pnpm build:ios --simulator` for Simulator. The build number for v0.6.2 is 12. Increment the build number for subsequent uploads.

`build-ios` and `upload-ios-testflight` run on the GitHub-hosted `xcode-27` runner. `build-ios` selects the latest stable Xcode installed on the runner and logs the Xcode and iOS SDK versions. If no stable Xcode is found or either version is older than 27, the job fails before archiving. App Store Connect requires builds with the iOS 27 SDK or later starting April 2027 (ITMS-90725). Check the archive’s Privacy Report against [PrivacyInfo.xcprivacy](../../apps/mobile/ios/App/App/PrivacyInfo.xcprivacy), SDK declarations, actual data collection and API use.

### Signing secrets

Set GitHub Actions secrets `IOS_CERTIFICATE_BASE64` (p12), `IOS_CERTIFICATE_PASSWORD`, `IOS_PROVISIONING_PROFILE_BASE64` and `IOS_TEAM_ID`. Set `IOS_EXPORT_METHOD` to `app-store-connect`. The default `ad-hoc` export is ineligible for store submission.

### Automatic TestFlight upload

`upload-ios-testflight` requires a signed IPA exported with `IOS_EXPORT_METHOD=app-store-connect` and all three secrets `APPLE_API_KEY_BASE64`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER_ID`. Non-draft runs (`force_draft=false`) upload automatically. Draft runs upload only when you select `upload_testflight=true` during manual dispatch.

If the `altool` output does not contain `UPLOAD SUCCEEDED`, the job treats the upload as failed even when the exit code is 0.

The independent `publish-release` job can publish a GitHub Release even if the upload fails. A later change to draft status due to macOS notarization does not affect the TestFlight decision.

### Upload and review

Create an App Store Connect record with the same Bundle ID. If you skip automatic upload, [upload](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/) the signed IPA with Transporter or open `apps/mobile/ios/App/App.xcworkspace`, archive and distribute from Organizer. Answer encryption export compliance questions. Test the demo and paired operation in TestFlight. Assign the build to the version and submit with screenshots, description, support URL, privacy details and review notes.

## Manual submission with Store Publish

In GitHub Actions, run **Store Publish** (`.github/workflows/store-publish.yml`, `workflow_dispatch`) from `main`. Choose a release tag (for example, `v0.6.2`) and a target (`both`, `ios` or `android`). Check the release notes in `docs/store/play-store-and-app-store.md` against the tag. The defaults request App Review with automatic release after approval and a completed Google Play production release.

- **iOS** — `tools/publish-app-store.mjs` uses the existing `APPLE_API_KEY_BASE64`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER_ID` secrets to create or update the App Store Connect version, set What’s New for `ja` and `en-US` from the kit on updates only, and attach the processed TestFlight build. Turn off `ios_submit_for_review` to save without submitting, or select `MANUAL` for manual release after approval. Leave `ios_uses_non_exempt_encryption` at `unset` to preserve the export declaration.
  - `ios_supersede_pending_review` (on by default) withdraws a pending or ongoing review of an earlier version or another build of the same version only if the submission contains no other items, then reuses the editable draft. To keep the current review when saving, turn off both `ios_submit_for_review` and this option.
- **Android** — Set `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64` to the Base64-encoded service account JSON. The workflow downloads `AnyProjects-<version>-android.aab` from the GitHub Release, verifies its SHA-256 against `SHA256SUMS.txt` and runs `tools/publish-google-play.mjs` for the selected track and status. If Play requires a draft, check the saved draft in Play Console. Without the secret, `both` skips Android and `android` fails. You can still upload the signed AAB manually.

## Data disclosures

Check network traffic and retention for the shipping build before completing [Google Data safety](https://support.google.com/googleplay/android-developer/answer/10787469?hl=en) and [Apple App Privacy](https://developer.apple.com/app-store/app-privacy-details/).

QR images, biometric checks and demo inputs processed solely on device are outside collection. Paired sessions transmit conversations and attachments to the user's Mac. Declare relevant user content and purposes if the operator or external services collect and retain them.

If the operator retains push tokens or device IDs, select Device or other IDs on Google and Identifiers → Device ID on Apple for App Functionality. Check optionality, linkage to users, notification content, third-party sharing and deletion against relay operations.

Include identifiers and diagnostics sent by SDKs such as ML Kit for [Android](https://developers.google.com/ml-kit/android-data-disclosure) and [iOS](https://developers.google.com/ml-kit/ios-data-disclosure) and FCM. Select Analytics if applicable. Answer Yes to encryption in transit only after verifying every route. Answer No to Apple tracking if there is no advertising tracking or other qualifying use.
