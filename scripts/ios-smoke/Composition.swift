#if targetEnvironment(simulator) && CHAT_SYNTHETIC_COMPOSITION
import Capacitor
import CryptoKit
import Security
import UIKit
import WebKit

final class CompositionViewController: CAPBridgeViewController {
    private let relay: CompositionRelay

    init(phase: CompositionRelay.Phase, run: UUID) {
        relay = CompositionRelay(phase: phase, run: run)
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("Simulator composition requires explicit launch arguments") }

    static func makeIfRequested() -> UIViewController? {
        let args = ProcessInfo.processInfo.arguments
        guard let index = args.firstIndex(of: "--chat-synthetic-composition") else { return nil }
        guard index + 2 < args.count, let phase = CompositionRelay.Phase(rawValue: args[index + 1]),
              let run = UUID(uuidString: args[index + 2]) else { return UIViewController() }
        return CompositionViewController(phase: phase, run: run)
    }

    override func instanceDescriptor() -> InstanceDescriptor {
        // Do not use Capacitor's persisted asset-directory override.
        let descriptor = InstanceDescriptor()
        descriptor.appStartPath = "compose/index.html"
        return descriptor
    }

    override func webViewConfiguration(for config: InstanceConfiguration) -> WKWebViewConfiguration {
        precondition(config.localURL.absoluteString == "capacitor://localhost" && config.serverURL == config.localURL)
        return super.webViewConfiguration(for: config)
    }

    override func webView(with frame: CGRect, configuration: WKWebViewConfiguration) -> WKWebView {
        // Capacitor supplies a stock router and plugin controller. Use neither here.
        let restricted = WKWebViewConfiguration()
        restricted.setURLSchemeHandler(CompositionAssets(), forURLScheme: "capacitor")
        restricted.userContentController.addScriptMessageHandler(relay, contentWorld: .page, name: "chatSyntheticComposition")
        return WKWebView(frame: frame, configuration: restricted)
    }

    override func capacitorDidLoad() {
        guard let webView else { return }
        webView.uiDelegate = nil
        relay.view = webView
        webView.navigationDelegate = relay
    }
}

private final class CompositionAssets: NSObject, WKURLSchemeHandler {
    private static let csp = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        func deny() { task.didFailWithError(URLError(.unsupportedURL)) }
        guard task.request.httpMethod == "GET", let url = task.request.url,
              let relative = url.absoluteString.split(separator: "/", maxSplits: 4, omittingEmptySubsequences: false).last,
              url.absoluteString == "capacitor://localhost/compose/\(relative)" else { return deny() }
        let path = String(relative)
        let mime: String
        if path == "index.html" { mime = "text/html; charset=UTF-8" }
        else if path.range(of: #"^assets/[A-Za-z0-9_-]+\.[A-Za-z]+$"#, options: .regularExpression) != nil {
            if path.hasSuffix(".js") { mime = "text/javascript" }
            else if path.hasSuffix(".wasm") { mime = "application/wasm" }
            else { return deny() }
        } else { return deny() }
        guard let root = Bundle.main.resourceURL,
              let data = try? Data(contentsOf: root.appendingPathComponent("public/compose/\(path)")),
              let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [
                  "Content-Type": mime, "Content-Length": String(data.count), "Content-Security-Policy": Self.csp,
              ]) else { return deny() }
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

final class CompositionRelay: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate {
    enum Phase: String { case seed, verify, missing }
    private static let url = URL(string: "capacitor://localhost/compose/index.html")!
    private static let fixture = Data([17, 31, 59, 83])
    private let phase: Phase
    private let run: UUID
    private var setupStatus: OSStatus = errSecSuccess
    private var started = false
    private var committed = false
    private var revoked = false
    weak var view: WKWebView?

    init(phase: Phase, run: UUID) {
        self.phase = phase
        self.run = run
        super.init()
        if phase == .seed {
            let key = SymmetricKey(size: .bits256)
            var item = query
            item[kSecValueData as String] = key.withUnsafeBytes { Data($0) }
            item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            setupStatus = SecItemAdd(item as CFDictionary, nil)
        } else if phase == .missing {
            setupStatus = SecItemDelete(query as CFDictionary)
        }
    }

    private var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "org.hypearmor.chat.iossmoke.synthetic-composition.v1",
         kSecAttrAccount as String: run.uuidString]
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard webView === view, action.targetFrame?.isMainFrame == true else {
            decisionHandler(.cancel)
            return
        }
        guard !started, !revoked, action.request.url == Self.url else {
            revoked = true
            decisionHandler(.cancel)
            return
        }
        started = true
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        committed = webView === view && started && !revoked && webView.url == Self.url
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { revoked = true }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        func deny(_ code: String) { replyHandler(["ok": false, "code": code], nil) }
        let frame = message.frameInfo
        let origin = frame.securityOrigin
        guard committed, !revoked, let view, message.webView === view, view.url == Self.url,
              frame.isMainFrame, frame.request.url == Self.url,
              origin.protocol == "capacitor", origin.host == "localhost", origin.port == 0 else {
            return deny("caller")
        }
        guard setupStatus == errSecSuccess else { return deny("setup") }
        guard let body = message.body as? [String: Any], let op = body["op"] as? String else { return deny("scope") }
        if op == "phase", body.count == 1 {
            replyHandler(["ok": true, "phase": phase.rawValue], nil)
            return
        }
        guard body.count == 3, let name = body["name"] as? String, let values = body["bytes"] as? [UInt8],
              ((op == "seal" && name == "fixture-a" && values == Array(Self.fixture)) ||
               (op == "open" && (name == "fixture-a" || name == "fixture-b") && values.count == 33)) else {
            return deny("scope")
        }
        var read = query
        read[kSecReturnData as String] = true
        read[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(read as CFDictionary, &item)
        if status == errSecItemNotFound { return deny("missing-key") }
        guard status == errSecSuccess, let bytes = item as? Data, bytes.count == 32 else { return deny("keychain") }
        let key = SymmetricKey(data: bytes)
        // All components are fixed or parsed by native code, not caller-provided AAD.
        let aad = Data("chat-ios-composition:v1:kv:\(name):\(run.uuidString)".utf8)
        do {
            if op == "seal" {
                guard phase == .seed else { return deny("phase") }
                let box = try AES.GCM.seal(Self.fixture, using: key, authenticating: aad)
                guard let combined = box.combined else { return deny("crypto") }
                replyHandler(["ok": true, "bytes": [UInt8(1)] + Array(combined)], nil)
            } else {
                guard values.first == 1 else { return deny("format") }
                let box = try AES.GCM.SealedBox(combined: Data(values.dropFirst()))
                let opened = try AES.GCM.open(box, using: key, authenticating: aad)
                guard opened == Self.fixture else { return deny("scope") }
                replyHandler(["ok": true, "bytes": Array(Self.fixture)], nil)
            }
        } catch CryptoKitError.authenticationFailure {
            deny("authentication")
        } catch { deny("crypto") }
    }
}
#endif
