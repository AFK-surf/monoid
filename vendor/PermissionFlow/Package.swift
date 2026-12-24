// swift-tools-version: 6.2
// jaywcjlove/PermissionFlow v3.1.0 (MIT, LICENSE), its SystemSettingsKit and PermissionFlow only, changed for
// still.fail (vendor/README.md; `stillfail:` in the source).
import PackageDescription

let package = Package(
  name: "PermissionFlow",
  platforms: [.macOS(.v13)],
  products: [
    .library(name: "SystemSettingsKit", targets: ["SystemSettingsKit"]),
    .library(name: "PermissionFlow", targets: ["PermissionFlow"]),
  ],
  targets: [
    .target(name: "SystemSettingsKit"),
    .target(name: "PermissionFlow", dependencies: ["SystemSettingsKit"]),
  ]
)
