import XCTest

final class WorkerSmokeTests: XCTestCase {
    func testBundledWorkerRunsWasmMlsSelfTest() {
        let app = XCUIApplication()
        app.launch()
        defer {
            let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            screenshot.name = "Chat iOS worker smoke"
            screenshot.lifetime = .keepAlways
            add(screenshot)
            let hierarchy = XCTAttachment(string: app.debugDescription)
            hierarchy.name = "Chat iOS accessibility hierarchy"
            hierarchy.lifetime = .keepAlways
            add(hierarchy)
        }

        _ = checkWorker(app)
    }

    func testWorkerOwnedStorageAcrossRelaunch() {
        let app = XCUIApplication()
        let run = UUID().uuidString
        defer { app.terminate() }
        // Verify a real engine startup before using the same origin and data store.
        app.launch()
        guard checkWorker(app), stop(app) else { return }
        let phases = [
            ("seed", "Worker persistence: PASS existing key; encrypted commit and decrypt"),
            ("verify", "Worker persistence: PASS existing key; decrypt after relaunch"),
        ]
        for (phase, expected) in phases {
            app.launchArguments = ["--chat-worker-persistence", phase, run]
            app.launch()
            let web = app.webViews.firstMatch
            let ready = web.staticTexts[expected]
            let failed = web.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Worker persistence: FAIL")).firstMatch
            let result = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in ready.exists || failed.exists }, object: nil)
            guard XCTWaiter.wait(for: [result], timeout: 40) == .completed, ready.exists else {
                let detail = failed.exists ? failed.label : "no result"
                return XCTFail("Worker persistence \(phase): \(detail)")
            }
            print(expected)
            guard stop(app) else { return }
        }
    }

    private func stop(_ app: XCUIApplication) -> Bool {
        app.terminate()
        guard app.wait(for: .notRunning, timeout: 15) else {
            XCTFail("The worker app did not terminate before the next phase.")
            return false
        }
        return true
    }

    private func checkWorker(_ app: XCUIApplication) -> Bool {
        let web = app.webViews.firstMatch
        let origin = web.staticTexts["Bundled Capacitor origin"]
        guard origin.waitForExistence(timeout: 30) else {
            XCTFail("WKWebView did not load the bundled Capacitor origin.")
            return false
        }
        let diagnostics = web.buttons["Diagnostics"]
        guard diagnostics.waitForExistence(timeout: 30) else {
            XCTFail("Bundled React app did not expose Diagnostics.")
            return false
        }
        diagnostics.tap()

        // Diagnostics uses the real CoreClient. The worker waits for Engine.start(),
        // then calls core_version() and self_test() from the bundled Rust WASM.
        let passed = web.staticTexts["passed"]
        let failed = web.staticTexts.matching(NSPredicate(format: "label == %@ OR label BEGINSWITH %@", "FAILED", "failed:")).firstMatch
        let finished = XCTNSPredicateExpectation(
            predicate: NSPredicate { _, _ in passed.exists || failed.exists },
            object: nil
        )
        guard XCTWaiter.wait(for: [finished], timeout: 30) == .completed else {
            XCTFail("Worker did not report a WASM self-test result within 30 seconds.")
            return false
        }
        guard passed.exists else {
            XCTFail("Full worker smoke failed: \(failed.label)")
            return false
        }
        XCTAssertTrue(web.staticTexts["MLS self-test"].exists)
        XCTAssertTrue(web.staticTexts["Core version"].exists)
        let version = web.staticTexts.matching(NSPredicate(format: "label MATCHES %@", #"[0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.+-]*"#)).firstMatch
        XCTAssertTrue(version.exists, "Worker did not report a Rust core version.")
        return version.exists && web.staticTexts["MLS self-test"].exists && web.staticTexts["Core version"].exists
    }
}
