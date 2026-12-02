#if targetEnvironment(simulator) && CHAT_SYNTHETIC_COMPOSITION
import XCTest

final class CompositionTests: XCTestCase {
    func testWorkerStoreUsesNativeSyntheticCipher() {
        let app = XCUIApplication()
        let run = UUID().uuidString
        defer { app.terminate() }
        let phases = [
            ("seed", "COMPOSITION: PASS engine WASM/MLS; commit and open; account and core denied"),
            ("verify", "COMPOSITION: PASS fresh process open; tamper and substitution rejected"),
            ("missing", "COMPOSITION: PASS missing key; no replacement or fallback; stale document denied"),
        ]
        for (phase, expected) in phases {
            app.launchArguments = ["--chat-synthetic-composition", phase, run]
            app.launch()
            let web = app.webViews.firstMatch
            let ready = web.staticTexts[expected]
            let failure = web.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@ OR label == %@ OR label == %@ OR label == %@", "COMPOSITION: fail", "COMPOSITION: denied", "COMPOSITION: timeout", "COMPOSITION: worker error")).firstMatch
            let result = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in ready.exists || failure.exists }, object: nil)
            guard XCTWaiter.wait(for: [result], timeout: 55) == .completed, ready.exists else {
                let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
                screenshot.name = "Synthetic composition failure"
                screenshot.lifetime = .keepAlways
                add(screenshot)
                let detail = failure.exists ? failure.label : "no result"
                return XCTFail("Synthetic composition phase \(phase) failed: \(detail)")
            }
            print("Synthetic composition \(phase): \(expected)")
            app.terminate()
            guard app.wait(for: .notRunning, timeout: 15) else {
                return XCTFail("Synthetic composition app did not terminate after \(phase).")
            }
        }
    }
}
#endif
