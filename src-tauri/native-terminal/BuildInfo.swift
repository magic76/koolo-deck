// Stand-in for the symbol SwiftTerm's SwiftPM build plugin normally generates
// (Sources/SwiftTermBuildInfoGenerator). We compile SwiftTerm with plain
// swiftc, so the plugin never runs — provide the same shape here.
public enum SwiftTermBuildInfo {
    public static let branch: String? = "crew-deck-spike"
    public static let tag: String? = "v1.20.0"
    public static let commit: String? = nil
    public static let hasUncommittedChanges: Bool? = false
    public static let version: String = "v1.20.0"
}
