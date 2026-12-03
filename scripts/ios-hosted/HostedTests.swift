import XCTest

final class HostedTests: XCTestCase {
    private func run(_ app: XCUIApplication, expecting expected: String) {
        let button = app.buttons["Run hosted chat test"]
        XCTAssertTrue(button.waitForExistence(timeout: 15))
        button.tap()
        let status = app.staticTexts["HostedStatus"]
        let completed = NSPredicate(format: "label BEGINSWITH %@ OR label BEGINSWITH %@", "Passed:", "Failed:")
        let progress = XCTNSPredicateExpectation(predicate: completed, object: status)
        // 5 steps can each take 30 seconds, plus the 2 initial page waits.
        XCTAssertEqual(XCTWaiter.wait(for: [progress], timeout: 185), .completed, status.label)
        XCTAssertEqual(status.label, expected)
    }

    func testDisposableChat() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        run(app, expecting: "Passed: two-way delivery")
        app.terminate()
        XCTAssertTrue(app.wait(for: .notRunning, timeout: 10))
        app.launchArguments = ["--restore-existing"]
        app.launch()
        run(app, expecting: "Passed: fresh-launch delivery")
    }
}
