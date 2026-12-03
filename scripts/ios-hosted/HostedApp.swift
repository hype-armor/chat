import UIKit
import WebKit

#if !targetEnvironment(simulator)
#error("Hosted interoperability is Simulator-only")
#endif

@main
final class HostedApp: UIResponder, UIApplicationDelegate {
    private let storeIDs = [
        UUID(uuidString: "71CB50E9-6369-4BED-B9B8-FBA4E9FEAFF4")!,
        UUID(uuidString: "1200CFCF-4CE5-4C62-8922-3C15209A0787")!,
    ]
    private let status = UILabel()
    private var peers: [HostedViewController] = []
    private var evidence: URL?
    private var lines: [String] = []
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
        do {
            guard let resource = Bundle.main.url(forResource: "ProbeRoutes", withExtension: "json") else {
                throw ProbeFailure.invalidConfiguration
            }
            let paths = try JSONDecoder().decode([String].self, from: Data(contentsOf: resource))
            guard paths.count == 4, Set(paths).count == 4, paths.allSatisfy({
                $0.range(of: #"^/__hosted_preflight/[a-f0-9]{32}/index\.html$"#, options: .regularExpression) != nil
            }) else { throw ProbeFailure.invalidConfiguration }
            let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                      appropriateFor: nil, create: true)
            evidence = support.appendingPathComponent(relaunch ? "transport-relaunch.txt" : "transport-first.txt")
            guard let evidence, !FileManager.default.fileExists(atPath: evidence.path) else {
                throw ProbeFailure.invalidConfiguration
            }
            for (index, identifier) in storeIDs.enumerated() {
                let peer = HostedViewController(storeID: identifier, path: paths[(relaunch ? 2 : 0) + index])
                controller.addChild(peer)
                let view = peer.view!
                view.translatesAutoresizingMaskIntoConstraints = false
                container.addSubview(view)
                NSLayoutConstraint.activate([
                    view.topAnchor.constraint(equalTo: container.topAnchor),
                    view.bottomAnchor.constraint(equalTo: container.bottomAnchor),
                    view.leadingAnchor.constraint(equalTo: container.leadingAnchor),
                    view.trailingAnchor.constraint(equalTo: container.trailingAnchor),
                ])
                peer.didMove(toParent: controller)
                peers.append(peer)
            }
        } catch {
            status.text = "Failed: test resource"
            run.isEnabled = false
        }
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        self.window = window
        return true
    }

    private enum ProbeFailure: Error { case invalidConfiguration }

    private func record(_ line: String) throws {
        guard let evidence else { throw ProbeFailure.invalidConfiguration }
        guard !lines.contains(line) else { return }
        lines.append(line)
        try (lines.joined(separator: "\n") + "\n").write(to: evidence, atomically: true, encoding: .utf8)
    }

    private func waitForDocument(_ peer: HostedViewController) async throws {
        for _ in 0..<160 where !peer.finished && peer.failure == nil {
            try await Task.sleep(nanoseconds: 100_000_000)
        }
    }

    @MainActor
    private func transport(_ peer: HostedViewController, index: Int) async throws -> Bool {
        let prefix = "capacitor.peer\(index + 1)"
        try await waitForDocument(peer)
        guard let webView = peer.webView, peer.finished, peer.failure == nil else {
            try record("\(prefix).error=\(peer.failure ?? "document-timeout")")
            return false
        }
        try record("\(prefix).document=passed")
        for _ in 0..<160 {
            if let failure = peer.failure {
                try record("\(prefix).error=\(failure)")
                return false
            }
            let state: String
            do {
                state = try await webView.evaluateJavaScript("document.documentElement.dataset.transport || ''") as? String ?? ""
            } catch {
                try record("\(prefix).error=probe-script")
                return false
            }
            if ["https", "wss", "passed", "wss-error", "proof-error"].contains(state) {
                try record("\(prefix).https=passed")
            }
            if ["wss", "passed", "proof-error"].contains(state) {
                try record("\(prefix).wss=passed")
            }
            if state == "passed" && peer.failure == nil && peer.finished {
                try record("\(prefix).proof=passed")
                return true
            }
            if ["bad-origin", "https-error", "wss-error", "proof-error"].contains(state) {
                try record("\(prefix).error=\(state)")
                return false
            }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        try record("\(prefix).error=proof-timeout")
        return false
    }

    @MainActor
    private func test(relaunch: Bool) async {
        do {
            guard peers.count == 2 else { throw ProbeFailure.invalidConfiguration }
            for (index, peer) in peers.enumerated() {
                status.text = "Running: Capacitor transport peer \(index + 1)"
                peer.view.superview?.bringSubviewToFront(peer.view)
                guard try await transport(peer, index: index) else {
                    status.text = "Failed: Capacitor transport peer \(index + 1)"
                    return
                }
            }
            let script = try String(contentsOf: Bundle.main.url(forResource: "ChatProbe", withExtension: "js")!, encoding: .utf8)
            peers.forEach { $0.showChat() }
            let plan = relaunch
                ? [(0, "restored-a"), (1, "restored-b"), (0, "verify-relaunch")]
                : [(0, "signup-a"), (1, "signup-b"), (0, "send-first"), (1, "reply"), (0, "verify-reply")]
            for (index, step) in plan {
                let peer = peers[index]
                status.text = "Running: \(step)"
                peer.view.superview?.bringSubviewToFront(peer.view)
                try await waitForDocument(peer)
                guard let view = peer.webView, peer.finished, peer.failure == nil else {
                    try record("capacitor.peer\(index + 1).error=\(peer.failure ?? "chat-document-timeout")")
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
