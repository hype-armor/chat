import Capacitor
import UIKit
import WebKit

// This shell must not load a development server or a hosted app.
final class SmokeViewController: CAPBridgeViewController {
    #if targetEnvironment(simulator)
    private var persistence: (phase: String, run: UUID)? {
        let args = ProcessInfo.processInfo.arguments
        guard let index = args.firstIndex(of: "--chat-worker-persistence"), index + 2 < args.count,
              ["seed", "verify"].contains(args[index + 1]), let run = UUID(uuidString: args[index + 2]) else { return nil }
        return (args[index + 1], run)
    }

    override func instanceDescriptor() -> InstanceDescriptor {
        let descriptor = super.instanceDescriptor()
        if persistence != nil { descriptor.appStartPath = "worker-persistence/index.html" }
        return descriptor
    }
    #endif

    override func webViewConfiguration(for config: InstanceConfiguration) -> WKWebViewConfiguration {
        precondition(config.localURL.absoluteString == "capacitor://localhost" && config.serverURL == config.localURL)
        return super.webViewConfiguration(for: config)
    }

    override func webView(with frame: CGRect, configuration: WKWebViewConfiguration) -> WKWebView {
        precondition(configuration.websiteDataStore.isPersistent)
        // Capacitor has installed its user-content controller here.
        #if targetEnvironment(simulator)
        if let persistence {
            configuration.userContentController.addUserScript(WKUserScript(source: """
                if (location.href === 'capacitor://localhost/worker-persistence/index.html') {
                    window.chatWorkerPersistence = {phase: '\(persistence.phase)', run: '\(persistence.run.uuidString)'};
                }
                """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        #endif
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
