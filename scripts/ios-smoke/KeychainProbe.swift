#if targetEnvironment(simulator)
import CryptoKit
import Security
import UIKit

// Native-only feasibility screen. This path creates no WebView or bridge.
final class KeychainProbeViewController: UIViewController {
    private enum Failure: Error {
        case stage(String)
        case keychain(String, OSStatus)

        var status: String {
            switch self {
            case let .stage(stage): return stage
            case let .keychain(stage, code): return "\(stage) (OSStatus \(code))"
            }
        }
    }

    private static let probeFlag = "--chat-keychain-probe"
    private static let payload = Data("Synthetic iOS feasibility payload".utf8)

    static func makeIfRequested() -> KeychainProbeViewController? {
        ProcessInfo.processInfo.arguments.contains(probeFlag) ? KeychainProbeViewController() : nil
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        let status = UILabel()
        status.translatesAutoresizingMaskIntoConstraints = false
        status.numberOfLines = 0
        status.textAlignment = .center
        status.accessibilityIdentifier = "native-keychain-probe-status"
        view.addSubview(status)
        NSLayoutConstraint.activate([
            status.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            status.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
            status.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
        ])
        do {
            status.text = try run()
        } catch let failure as Failure {
            status.text = "FAIL: \(failure.status)"
        } catch {
            status.text = "FAIL: unexpected-native-error"
        }
    }

    private func run() throws -> String {
        let args = ProcessInfo.processInfo.arguments
        func value(_ flag: String) -> String? {
            guard let index = args.firstIndex(of: flag), index + 1 < args.count else { return nil }
            return args[index + 1]
        }
        guard let mode = value(Self.probeFlag), let rawID = value("--chat-keychain-run"),
              let run = UUID(uuidString: rawID) else { throw Failure.stage("invalid-arguments") }

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "org.hypearmor.chat.iossmoke.synthetic-probe",
            kSecAttrAccount as String: run.uuidString,
        ]
        let context = Data("chat-ios-smoke:v1:\(run.uuidString)".utf8)
        let directory: URL
        do {
            directory = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                    appropriateFor: nil, create: true)
        } catch { throw Failure.stage("open-probe-directory") }
        let file = directory.appendingPathComponent("keychain-probe-\(run.uuidString).sealed")

        switch mode {
        case "seed":
            try seed(query: query, context: context, file: file)
            return "PASS: seed-encrypt; decrypt-before-termination"
        case "verify":
            defer {
                _ = SecItemDelete(query as CFDictionary)
                try? FileManager.default.removeItem(at: file)
            }
            try verify(query: query, context: context, file: file)
            return "PASS: relaunch-decrypt; tamper-rejected"
        default:
            throw Failure.stage("invalid-mode")
        }
    }

    private func seed(query: [String: Any], context: Data, file: URL) throws {
        let key = SymmetricKey(size: .bits256)
        var item = query
        item[kSecValueData as String] = key.withUnsafeBytes { Data($0) }
        item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess else { throw Failure.keychain("keychain-add", status) }
        do {
            let box = try AES.GCM.seal(Self.payload, using: key, authenticating: context)
            guard let combined = box.combined else { throw Failure.stage("seal-synthetic-payload") }
            try combined.write(to: file, options: .atomic)
            _ = try openSyntheticPayload(query: query, context: context, file: file)
        } catch {
            _ = SecItemDelete(query as CFDictionary)
            try? FileManager.default.removeItem(at: file)
            throw (error as? Failure) ?? Failure.stage("seal-or-write-synthetic-payload")
        }
    }

    private func openSyntheticPayload(query: [String: Any], context: Data, file: URL)
        throws -> (SymmetricKey, AES.GCM.SealedBox, Data) {
        var read = query
        read[kSecReturnData as String] = true
        read[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(read as CFDictionary, &result)
        guard status == errSecSuccess else { throw Failure.keychain("keychain-read", status) }
        guard let bytes = result as? Data, bytes.count == 32 else { throw Failure.stage("invalid-key-size") }
        let key = SymmetricKey(data: bytes)
        let combined: Data
        let box: AES.GCM.SealedBox
        do {
            combined = try Data(contentsOf: file)
            box = try AES.GCM.SealedBox(combined: combined)
        } catch { throw Failure.stage("read-sealed-payload") }
        let opened: Data
        do {
            opened = try AES.GCM.open(box, using: key, authenticating: context)
        } catch { throw Failure.stage("authenticate-original-payload") }
        guard opened == Self.payload else { throw Failure.stage("unexpected-synthetic-payload") }
        return (key, box, combined)
    }

    private func verify(query: [String: Any], context: Data, file: URL) throws {
        let (key, box, combined) = try openSyntheticPayload(query: query, context: context, file: file)
        // Preserve the nonce and tag. Change one byte of the ciphertext.
        let nonceSize = box.nonce.withUnsafeBytes { $0.count }
        guard !box.ciphertext.isEmpty else { throw Failure.stage("empty-ciphertext") }
        var tampered = combined
        tampered[tampered.startIndex + nonceSize] ^= 1
        let modified = try AES.GCM.SealedBox(combined: tampered)
        do {
            _ = try AES.GCM.open(modified, using: key, authenticating: context)
        } catch CryptoKitError.authenticationFailure {
            return
        }
        throw Failure.stage("accepted-tampered-ciphertext")
    }
}
#endif
