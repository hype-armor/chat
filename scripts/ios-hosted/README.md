# Disposable hosted Capacitor interoperability

This one-shot branch experiment uses Apple Silicon, Xcode Simulator signing,
and an isolated iOS 26.5 Simulator. It can run only on the first attempt of the
non-force push from the approved baseline. The historical bundled smoke workflow
does not run for this change.

The runner serves the verified ordinary web assets, a real relay, and disposable
PostgreSQL only from loopback. Before Xcode builds the app, the runner verifies
its live certificate and the exact Caddy-to-Unix-socket probe document, script,
HTTPS response and WSS echo. The runner uses its own proof route. It does not
change host trust. Linux separately checked rejection of an untrusted test CA
and a wrong name; neither check is an iOS result.

The runner installs the short-lived test CA only in the disposable Simulator.
One Xcode build creates the actual Capacitor bridge with a pinned test-only
origin. The shell uses the stock bridge-created WebViews, worker and named
persistent stores. Its restricted navigation delegate uses WebKit's default
trust handling. The shell disables page-to-native plugin calls; this does not
test native plugins, bundled startup or physical-device behavior.

Each peer loads an independent private fixture in the Capacitor WebView. Both
peers must confirm document navigation, a same-origin HTTPS response, and a WSS
echo before they load the chat app or sign up. The existing UI test checks
receipt in both directions. It terminates the installed app, relaunches it,
repeats transport checks, then verifies restored identities, history and new
receipt. This is process restart, not live socket recovery after an outage.

Artifacts contain the ordinary web build and allowlisted fixed stage and error
results. They exclude the private URLs, keys, database, raw logs, account data,
Simulator files and XCTest bundle. The test runner deletes its scratch resources
and Simulator. The files named `safari-gate` are inactive historical diagnostics.
