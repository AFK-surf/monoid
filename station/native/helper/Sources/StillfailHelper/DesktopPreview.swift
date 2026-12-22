import CoreGraphics
import Foundation
import ImageIO

enum DesktopPreview {
  static let maxWindows = 20
  static let maxBytes = 24 * 1024

  static func size(_ source: CGSize) -> (Int, Int)? {
    guard source.width.isFinite, source.height.isFinite, source.width > 0, source.height > 0 else { return nil }
    let scale = min(1, 320 / source.width, 200 / source.height)
    return (max(1, Int(source.width * scale)), max(1, Int(source.height * scale)))
  }

  static func packet(_ picture: CGImage, request: UInt32, window: Bool, id: UInt32) -> Data? {
    guard picture.width <= 320, picture.height <= 200 else { return nil }
    let jpeg = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(jpeg, "public.jpeg" as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(dest, picture, [kCGImageDestinationLossyCompressionQuality: 0.65] as CFDictionary)
    guard CGImageDestinationFinalize(dest), jpeg.length <= maxBytes else { return nil }
    var data = withUnsafeBytes(of: request.bigEndian) { Data($0) }
    data.append(window ? 1 : 0)
    data.append(withUnsafeBytes(of: id.bigEndian) { Data($0) })
    data.append(jpeg as Data)
    return data
  }
}
