import Capacitor
import UIKit
import WebKit

#if !targetEnvironment(simulator)
#error("Hosted interoperability is Simulator-only")
#endif

/// The hosted test uses Capacitor's own bridge, WKWebView, and worker storage.
/// It does not grant hosted JavaScript access to native plugin calls.
final class HostedViewController: CAPBridgeViewController, WKNavigationDelegate {
    static let origin = URL(string: "https://localhost:9443/")!
    private let storeID: UUID
    private let startPath: String
    private var allowedPath: String
    private weak var capNavigation: (any WKNavigationDelegate)?
    private var committedHTTP = false
    private(set) var finished = false
    private(set) var failure: String?

    init(storeID: UUID, path: String) {
        self.storeID = storeID
        startPath = path
        allowedPath = path
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("Storyboard loading is not supported") }

    override func instanceDescriptor() -> InstanceDescriptor {
        let descriptor = InstanceDescriptor()
        descriptor.serverURL = Self.origin.absoluteString
        descriptor.appStartPath = startPath == "/" ? nil : String(startPath.dropFirst())
        descriptor.allowedNavigationHostnames = []
        descriptor.errorPath = nil
        descriptor.loggingBehavior = .none
        descriptor.isWebDebuggable = false
        descriptor.handleApplicationNotifications = false
        return descriptor
    }

    override func webViewConfiguration(for config: InstanceConfiguration) -> WKWebViewConfiguration {
        precondition(config.serverURL == Self.origin && config.localURL.absoluteString == "capacitor://localhost")
        let webConfig = super.webViewConfiguration(for: config)
        webConfig.websiteDataStore = WKWebsiteDataStore(forIdentifier: storeID)
        precondition(webConfig.websiteDataStore.isPersistent && webConfig.websiteDataStore.identifier == storeID)
        return webConfig
    }

    override func capacitorDidLoad() {
        guard let webView, bridge != nil else { preconditionFailure("Capacitor did not create the WebView") }
        capNavigation = webView.navigationDelegate
        precondition(capNavigation != nil)
        webView.navigationDelegate = self
        webView.uiDelegate = nil // No external-window launcher or native prompts.
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "bridge")
        // Do not implement an authentication challenge callback. WebKit uses default trust.
    }

    func showChat() {
        allowedPath = "/"
        finished = false
        committedHTTP = false
        webView?.load(URLRequest(url: Self.origin))
    }

    private func allowed(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme == "https" && url.host == "localhost" && url.port == 9443 &&
            url.user == nil && url.password == nil && url.query == nil && url.fragment == nil && url.path == allowedPath
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let allow = action.targetFrame?.isMainFrame == true && allowed(action.request.url)
        if !allow { failure = "navigation-denied" }
        decisionHandler(allow ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let http = response.response as? HTTPURLResponse
        committedHTTP = response.isForMainFrame && allowed(http?.url) && http?.statusCode == 200 &&
            http?.mimeType == "text/html"
        if !committedHTTP { failure = "response-denied" }
        decisionHandler(committedHTTP ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        finished = false
        committedHTTP = false
        capNavigation?.webView?(webView, didStartProvisionalNavigation: navigation)
    }

    func webView(_ webView: WKWebView, didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation!) {
        failure = "navigation-denied"
        webView.stopLoading()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        capNavigation?.webView?(webView, didFinish: navigation)
        finished = committedHTTP && allowed(webView.url)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failNavigation(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failNavigation(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { failure = "web-process-exit" }

    private func failNavigation(_ error: Error) {
        guard failure == nil else { return }
        let err = error as NSError
        let allowedDomains = ["NSURLErrorDomain", "NSOSStatusErrorDomain", "WKErrorDomain", "NSPOSIXErrorDomain"]
        if allowedDomains.contains(err.domain), Int32(exactly: err.code) != nil {
            failure = "navigation-\(err.domain),\(err.code)"
        } else {
            failure = "navigation-unknown"
        }
    }
}
