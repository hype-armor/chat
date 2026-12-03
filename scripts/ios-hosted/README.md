# Disposable hosted interoperability

This branch-only experiment uses a fresh Apple Silicon runner and iOS 26.5
Simulator. The Linux preflight checks untrusted CA and hostname rejection,
loopback confinement, same-origin HTTPS/WSS, real worker signup, two-way text,
and receipt after a browser reload. Those negative TLS checks are Linux
results, not Safari results.

`run-mac.sh` serves the ordinary Ubuntu web artifact, a real relay, and a fresh
PostgreSQL cluster from loopback. It checks the live leaf certificate without
changing host trust. It installs the disposable CA only in the Simulator. A
private Safari URL checks the secure page, an HTTPS fetch, and same-origin WSS
echo. This check relies on runner isolation and a private route, not browser
attestation. A failed gate stops before the Xcode app build. No trust exception
or certificate-validation bypass is used.

After the gate, one Xcode build makes an ad-hoc-signed Simulator-only WKWebView
shell with two persistent stores. The one UI test drives the existing web UI
with synthetic data. It verifies receipt in both directions, terminates the
app, relaunches the same installed build, checks both restored identities and
history, and verifies receipt of a new message. It does not simulate a transient
network outage or test automatic socket recovery without app relaunch. It does
not test bundled `capacitor://localhost`, a physical device, or distribution.

The workflow exports the ordinary web assets and fixed phase evidence. It does
not export the test CA, keys, DB, private URL, raw client logs, or XCTest bundle.
The owning shell stops the test processes and deletes its scratch directory and
Simulator. A hosted-only push skips the historical smoke workflow; review the
historical path filter before using this branch for more experiments.
