// Fixture for check-ui-test-guards.sh: this early return must be reported.
final class BadUITests {
    func expand() {
        guard isPhone else { return }
    }
}
