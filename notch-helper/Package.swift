// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "CrewNotch",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "CrewNotch", targets: ["CrewNotchApp"]),
    ],
    dependencies: [],
    targets: [
        .target(
            name: "CrewNotch",
            dependencies: [],
            path: "Sources/CrewNotch"
        ),
        .executableTarget(
            name: "CrewNotchApp",
            dependencies: ["CrewNotch"],
            path: "Sources/CrewNotchApp",
            resources: [.process("crew-sprite.png")]
        ),
        .executableTarget(
            name: "CrewNotchPreview",
            dependencies: ["CrewNotch"],
            path: "Sources/CrewNotchPreview"
        ),
        .testTarget(
            name: "CrewNotchTests",
            dependencies: ["CrewNotch"],
            path: "Tests/CrewNotchTests"
        ),
    ]
)
