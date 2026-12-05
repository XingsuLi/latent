// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "Latent",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(name: "Latent", path: "Sources/Latent")
    ]
)
