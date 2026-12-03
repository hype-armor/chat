import Capacitor
import UIKit
import WebKit

#if !os(iOS) || targetEnvironment(simulator)
#error("This target is for physical iPhone only")
#endif

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        if let origin = HostedOrigin.fromBundle() {
            window.rootViewController = ChatViewController(origin: origin)
        } else {
            let controller = UIViewController()
            controller.view.backgroundColor = .systemBackground
            let label = UILabel()
            label.text = "No beta server configured."
            label.textAlignment = .center
            label.numberOfLines = 0
            label.translatesAutoresizingMaskIntoConstraints = false
            controller.view.addSubview(label)
            let safeArea = controller.view.safeAreaLayoutGuide
            NSLayoutConstraint.activate([
                label.leadingAnchor.constraint(equalTo: safeArea.leadingAnchor, constant: 20),
                label.trailingAnchor.constraint(equalTo: safeArea.trailingAnchor, constant: -20),
                label.centerYAnchor.constraint(equalTo: safeArea.centerYAnchor),
            ])
            window.rootViewController = controller
        }
        window.makeKeyAndVisible()
        self.window = window
        return true
    }
}

final class ChatViewController: CAPBridgeViewController, WKNavigationDelegate {
    private let origin: HostedOrigin
    private weak var stockNavigation: (any WKNavigationDelegate)?

    init(origin: HostedOrigin) {
        self.origin = origin
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("Storyboard loading is not supported") }

    override func instanceDescriptor() -> InstanceDescriptor {
        let descriptor = InstanceDescriptor()
        descriptor.serverURL = origin.url.absoluteString
        descriptor.allowedNavigationHostnames = []
        descriptor.errorPath = nil
        descriptor.loggingBehavior = .none
        descriptor.isWebDebuggable = false
        descriptor.handleApplicationNotifications = false
        return descriptor
    }

    override func webViewConfiguration(for config: InstanceConfiguration) -> WKWebViewConfiguration {
        precondition(config.serverURL == origin.url && config.localURL.absoluteString == "capacitor://localhost")
        let configuration = super.webViewConfiguration(for: config)
        configuration.websiteDataStore = .default()
        precondition(configuration.websiteDataStore.isPersistent)
        return configuration
    }

    override func capacitorDidLoad() {
        guard let webView, bridge != nil else { preconditionFailure("Capacitor did not create the WebView") }
        stockNavigation = webView.navigationDelegate
        precondition(stockNavigation != nil)
        webView.navigationDelegate = self
        webView.uiDelegate = nil
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "bridge")
        // Do not implement authentication challenges. WebKit uses default trust.
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let allowed = action.targetFrame?.isMainFrame == true && origin.permits(action.request.url)
        decisionHandler(allowed ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let http = response.response as? HTTPURLResponse
        let allowed = response.isForMainFrame && origin.permits(http?.url) && http?.statusCode == 200 &&
            http?.mimeType == "text/html"
        decisionHandler(allowed ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation!) {
        webView.stopLoading()
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        stockNavigation?.webView?(webView, didStartProvisionalNavigation: navigation)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        stockNavigation?.webView?(webView, didFinish: navigation)
    }
}
