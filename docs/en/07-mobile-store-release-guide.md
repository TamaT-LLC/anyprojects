English | [日本語](../07-mobile-store-release-guide.md)

# Submitting AnyProjects mobile to the stores

## Reviewer instructions

Use the following in Google Play App access and App Store Connect under App Review Information → Notes.

> No Mac, account, camera or network connection is required. On first launch or under Hosts, select Try Demo Workspace. In the acme-shop Inbox, approve or deny the test request. Ask the Coordinator a question in Chat. Replies and test results are simulated. Open Work to inspect Tasks and Context. Select Hosts → Exit Demo to discard the demo session.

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

Install Xcode and CocoaPods, then run `pnpm build:ios --sync-only`. Minimum deployment is iOS 15.5. Compile unsigned with `pnpm build:ios` for devices or `pnpm build:ios --simulator` for Simulator. The initial version is 0.1.0 (1). Increment the build number for subsequent uploads.

### Signing secrets

Set GitHub Actions secrets `IOS_CERTIFICATE_BASE64` (p12), `IOS_CERTIFICATE_PASSWORD`, `IOS_PROVISIONING_PROFILE_BASE64` and `IOS_TEAM_ID`. Set `IOS_EXPORT_METHOD` to `app-store-connect`. The default `ad-hoc` export is ineligible for store submission.

### Upload and review

Create an App Store Connect record with the same Bundle ID. [Upload](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/) the signed IPA with Transporter or open `apps/mobile/ios/App/App.xcworkspace`, archive and distribute from Organizer. Answer encryption export compliance questions. Test the demo and paired operation in TestFlight. Assign the build to the version and submit with screenshots, description, support URL, privacy details and review notes.

## Data disclosures

Check network traffic and retention for the shipping build before completing [Google Data safety](https://support.google.com/googleplay/android-developer/answer/10787469?hl=en) and [Apple App Privacy](https://developer.apple.com/app-store/app-privacy-details/).

QR images, biometric checks and demo inputs processed solely on device are outside collection. Paired sessions transmit conversations and attachments to the user's Mac. Declare relevant user content and purposes if the operator or external services collect and retain them.

If the operator retains push tokens or device IDs, select Device or other IDs on Google and Identifiers → Device ID on Apple for App Functionality. Check optionality, linkage to users, notification content, third-party sharing and deletion against relay operations.

Include identifiers and diagnostics sent by SDKs such as ML Kit for [Android](https://developers.google.com/ml-kit/android-data-disclosure) and [iOS](https://developers.google.com/ml-kit/ios-data-disclosure) and FCM. Select Analytics if applicable. Answer Yes to encryption in transit only after verifying every route. Answer No to Apple tracking if there is no advertising tracking or other qualifying use.
