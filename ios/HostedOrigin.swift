import Foundation

struct HostedOrigin {
    let url: URL
    let host: String
    let port: Int

    private static let reservedSuffixes: Set<String> = [
        "localhost", "local", "localdomain", "test", "example", "invalid", "internal", "onion", "lan", "arpa",
    ]

    init?(_ raw: String) {
        guard raw.range(of: #"^https://[a-z0-9.-]+(?::[1-9][0-9]{0,4})?$"#, options: .regularExpression) != nil,
              let parts = URLComponents(string: raw), let host = parts.host,
              parts.percentEncodedHost == host else { return nil }
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        let port = parts.port ?? 443
        guard labels.count >= 2, host.utf8.count <= 253, let last = labels.last,
              let first = last.first, ("a"..."z").contains(first), !Self.reservedSuffixes.contains(String(last)),
              labels.allSatisfy({ $0.range(of: #"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$"#, options: .regularExpression) != nil }),
              (1...65535).contains(port) else { return nil }
        let canonical = "https://\(host)" + (port == 443 ? "" : ":\(port)")
        guard raw == canonical, let url = URL(string: canonical + "/") else { return nil }
        self.url = url
        self.host = host
        self.port = port
    }

    static func fromBundle(_ bundle: Bundle = .main) -> Self? {
        struct Config: Decodable {
            let Origin: String
            let RuntimeEnabled: Bool
        }
        guard let file = bundle.url(forResource: "ChatOrigin", withExtension: "plist"),
              let data = try? Data(contentsOf: file),
              let config = try? PropertyListDecoder().decode(Config.self, from: data), config.RuntimeEnabled else { return nil }
        return Self(config.Origin)
    }

    func permits(_ candidate: URL?) -> Bool {
        guard let candidate, let parts = URLComponents(url: candidate, resolvingAgainstBaseURL: false) else { return false }
        return parts.scheme == "https" && parts.percentEncodedHost == host && (parts.port ?? 443) == port &&
            parts.user == nil && parts.password == nil
    }
}
