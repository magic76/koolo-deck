import Foundation

/// Resolves the sprite sheet path at runtime.
/// Search order: bundled resource → ~/.crew-deck/assets/ → dev fallback.
func resolveSpriteSheet() -> String {
    if let bundled = Bundle.main.path(forResource: "crew-sprite", ofType: "png"),
       FileManager.default.fileExists(atPath: bundled) {
        return bundled
    }
    let installed = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent(".crew-deck/assets/sprout.png").path
    if FileManager.default.fileExists(atPath: installed) {
        return installed
    }
    return ""
}
