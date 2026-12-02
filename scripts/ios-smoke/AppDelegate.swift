import Capacitor
import UIKit
import WebKit

// This shell must not load a development server or a hosted app.
final class SmokeViewController: CAPBridgeViewController {
    override func webViewConfiguration(for config: InstanceConfiguration) -> WKWebViewConfiguration {
        precondition(config.localURL.absoluteString == "capacitor://localhost" && config.serverURL == config.localURL)
        return super.webViewConfiguration(for: config)
    }

    override func webView(with frame: CGRect, configuration: WKWebViewConfiguration) -> WKWebView {
        // Capacitor has installed its user-content controller here.
        configuration.userContentController.addUserScript(WKUserScript(source: """
            if (location.protocol === 'capacitor:' && location.host === 'localhost') {
                const origin = document.createElement('p');
                origin.textContent = 'Bundled Capacitor origin';
                document.body.prepend(origin);
            }
            """, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        return super.webView(with: frame, configuration: configuration)
    }
}

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        #if targetEnvironment(simulator) && CHAT_SYNTHETIC_COMPOSITION
        if let composition = CompositionViewController.makeIfRequested() {
            window.rootViewController = composition
            self.window = window
            window.makeKeyAndVisible()
            return true
        }
        #endif
        #if targetEnvironment(simulator)
        if let probe = KeychainProbeViewController.makeIfRequested() {
            window.rootViewController = probe
        } else {
            window.rootViewController = SmokeViewController()
        }
        #else
        window.rootViewController = SmokeViewController()
        #endif
        self.window = window
        window.makeKeyAndVisible()
        return true
    }
}
