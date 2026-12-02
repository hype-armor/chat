import XCTest

final class KeychainProbeTests: XCTestCase {
    func testNativeKeychainRelaunchAndTamperRejection() {
        let app = XCUIApplication()
        let run = UUID().uuidString
        defer {
            let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            screenshot.name = "Native Keychain feasibility probe"
            screenshot.lifetime = .keepAlways
            add(screenshot)
            app.terminate()
        }

        app.launchArguments = ["--chat-keychain-probe", "seed", "--chat-keychain-run", run]
        app.launch()
        guard check(app, expected: "PASS: seed-encrypt; decrypt-before-termination") else { return }
        app.terminate()
        guard app.wait(for: .notRunning, timeout: 15) else {
            return XCTFail("Native probe app did not terminate before verification.")
        }

        app.launchArguments = ["--chat-keychain-probe", "verify", "--chat-keychain-run", run]
        app.launch()
        _ = check(app, expected: "PASS: relaunch-decrypt; tamper-rejected")
    }

    private func check(_ app: XCUIApplication, expected: String) -> Bool {
        let status = app.staticTexts["native-keychain-probe-status"]
        guard status.waitForExistence(timeout: 30) else {
            XCTFail("Native Keychain probe did not report a result.")
            return false
        }
        guard !app.webViews.firstMatch.exists else {
            XCTFail("Native Keychain probe must not instantiate a WebView.")
            return false
        }
        guard status.label == expected else {
            XCTFail("Expected native probe result '\(expected)', got '\(status.label)'.")
            return false
        }
        print("Native Keychain probe: \(expected)")
        return true
    }
}
