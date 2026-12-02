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

        let web = app.webViews.firstMatch
        let origin = web.staticTexts["Bundled Capacitor origin"]
        guard origin.waitForExistence(timeout: 30) else {
            return XCTFail("WKWebView did not load the bundled Capacitor origin.")
        }
        let diagnostics = web.buttons["Diagnostics"]
        guard diagnostics.waitForExistence(timeout: 30) else {
            return XCTFail("Bundled React app did not expose Diagnostics.")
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
            return XCTFail("Worker did not report a WASM self-test result within 30 seconds.")
        }
        guard passed.exists else {
            return XCTFail("Worker reported a WASM failure: \(failed.label)")
        }
        XCTAssertTrue(web.staticTexts["MLS self-test"].exists)
        XCTAssertTrue(web.staticTexts["Core version"].exists)
        let version = web.staticTexts.matching(NSPredicate(format: "label MATCHES %@", #"[0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.+-]*"#)).firstMatch
        XCTAssertTrue(version.exists, "Worker did not report a Rust core version.")
    }
}
