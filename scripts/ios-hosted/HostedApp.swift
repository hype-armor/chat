import UIKit
import WebKit

#if !targetEnvironment(simulator)
#error("Hosted interoperability is Simulator-only")
#endif

@main
final class HostedApp: UIResponder, UIApplicationDelegate, WKNavigationDelegate {
    private let origin = URL(string: "https://localhost:9443/")!
    private let storeIDs = [
        UUID(uuidString: "71CB50E9-6369-4BED-B9B8-FBA4E9FEAFF4")!,
        UUID(uuidString: "1200CFCF-4CE5-4C62-8922-3C15209A0787")!,
    ]
    private let status = UILabel()
    private var views: [WKWebView] = []
    private var loaded: Set<ObjectIdentifier> = []
    private var failure = false
    var window: UIWindow?

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        let relaunch = ProcessInfo.processInfo.arguments.contains("--restore-existing")
        let controller = UIViewController()
        let run = UIButton(type: .system)
        run.setTitle("Run hosted chat test", for: .normal)
        run.addAction(UIAction { [weak self, weak run] _ in
            run?.isEnabled = false
            Task { @MainActor in await self?.test(relaunch: relaunch) }
        }, for: .touchUpInside)
        status.text = "Not started"
        status.accessibilityIdentifier = "HostedStatus"
        let container = UIView()
        let stack = UIStackView(arrangedSubviews: [run, status, container])
        stack.axis = .vertical
        stack.translatesAutoresizingMaskIntoConstraints = false
        controller.view.backgroundColor = .systemBackground
        controller.view.addSubview(stack)
        let safe = controller.view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            stack.topAnchor.constraint(equalTo: safe.topAnchor),
            stack.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
        ])
        for identifier in storeIDs {
            let config = WKWebViewConfiguration()
            config.websiteDataStore = WKWebsiteDataStore(forIdentifier: identifier)
            precondition(config.websiteDataStore.isPersistent && config.websiteDataStore.identifier == identifier)
            let view = WKWebView(frame: .zero, configuration: config)
            view.navigationDelegate = self
            view.translatesAutoresizingMaskIntoConstraints = false
            container.addSubview(view)
            NSLayoutConstraint.activate([
                view.topAnchor.constraint(equalTo: container.topAnchor),
                view.bottomAnchor.constraint(equalTo: container.bottomAnchor),
                view.leadingAnchor.constraint(equalTo: container.leadingAnchor),
                view.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            ])
            views.append(view)
            view.load(URLRequest(url: origin))
        }
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        self.window = window
        return true
    }

    private func allowed(_ url: URL?) -> Bool {
        url?.scheme == "https" && url?.host == "localhost" && url?.port == 9443 &&
        url?.user == nil && url?.password == nil
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.targetFrame?.isMainFrame == true && allowed(action.request.url) ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if allowed(webView.url) { loaded.insert(ObjectIdentifier(webView)) }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failure = true
        status.text = "Failed: page load"
    }

    @MainActor
    private func test(relaunch: Bool) async {
        do {
            let script = try String(contentsOf: Bundle.main.url(forResource: "ChatProbe", withExtension: "js")!,
                                    encoding: .utf8)
            let plan = relaunch
                ? [(0, "restored-a"), (1, "restored-b"), (0, "verify-relaunch")]
                : [(0, "signup-a"), (1, "signup-b"), (0, "send-first"), (1, "reply"), (0, "verify-reply")]
            for (index, step) in plan {
                let view = views[index]
                status.text = "Running: \(step)"
                view.superview?.bringSubviewToFront(view)
                for _ in 0..<120 where !loaded.contains(ObjectIdentifier(view)) && !failure {
                    try await Task.sleep(nanoseconds: 100_000_000)
                }
                guard !failure, loaded.contains(ObjectIdentifier(view)), allowed(view.url) else {
                    status.text = "Failed: trusted page not ready"
                    return
                }
                do {
                    let result = try await view.callAsyncJavaScript(script, arguments: ["step": step], in: nil, contentWorld: .page)
                    guard result as? Bool == true else { status.text = "Failed: \(step)"; return }
                } catch {
                    status.text = "Failed: \(step)"
                    return
                }
            }
            status.text = relaunch ? "Passed: fresh-launch delivery" : "Passed: two-way delivery"
        } catch {
            status.text = "Failed: test resource"
        }
    }
}
