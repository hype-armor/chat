# Hosted iPhone development target

This is a separate `iphoneos` target. It uses one Capacitor-created WKWebView,
WebKit's persistent default store, and the ordinary hosted web client. It
excludes the Simulator fixtures, test accounts, native plugin calls, and test CA.
The existing simulator harness remains separate.

## Build-time origin

Generate `ChatOrigin.plist` beside the project resources with:

```sh
python3 -B ios/origin.py 'https://chat.invalid' /path/to/scratch/ChatOrigin.plist
```

The compile workflow passes `https://chat.invalid`. The validator makes no
network requests. This placeholder displays a local message without creating a
WebView. For a later authorized device build, explicitly supply the owner-approved
HTTPS origin as the input instead. Do not include a path, query, fragment,
credentials, or invite in the origin. Testers enter invites in the app; invites
are not build settings or project resources.

Use a stable DNS name and a publicly trusted certificate. The client pins the
main-frame navigation scheme, hostname, and effective port. It uses default
TLS validation and does not open external navigation. Navigation policy is not
a subresource firewall. The service must use a same-origin client, worker,
HTTPS API and WSS, with the normal server-side security headers. An origin change
partitions website data. The parser does not verify DNS, reachability, or TLS.

## Scope of the check

The Apple Silicon workflow builds the target once with signing disabled and
checks that the result is arm64 iPhoneOS, with no embedded provisioning or ATS
exceptions. It uploads fixed build evidence only. It does not archive, sign,
install, launch, or test against a server. `org.hypearmor.chat.iosdevice` is a
local placeholder, not a registered Apple App ID.

The Capacitor Swift package supplies binary frameworks. The compile reports any
privacy manifests found in the app bundle; it does not verify distribution SDK
signatures, privacy completeness, or App Store Connect acceptance. A future
authorized archive must check those separately.

## License notices

Stage the repository `LICENSE` next to `project.yml` before generating the
Xcode project in a scratch directory. Copy `ThirdPartyNotices/` beside it.
The compile script performs both steps and compares them with the resources
in the resulting `.app`. If you create a separate archive pipeline, preserve
these checks against the actual signed archive.

The notice directory contains the [Capacitor iOS license][cap] and the
[Capacitor Swift package license][spm] for 8.6.3. It also includes the [Apache
Cordova license and notice][cordova] for Apache-derived code in Capacitor's
Cordova compatibility framework. Check these notices when changing package
versions. This is not a complete inventory for a future release with added
plugins or a bundled web client. The hosted web client has its own release
license notice and third-party obligations.

[cap]: https://github.com/ionic-team/capacitor/blob/8.6.3/ios/LICENSE
[spm]: https://github.com/ionic-team/capacitor-swift-pm/blob/8.6.3/LICENSE.md
[cordova]: https://github.com/apache/cordova-ios/tree/a6277f77042c40eeef11ff439a4459a27c4ea681
