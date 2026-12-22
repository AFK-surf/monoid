import CoreGraphics
import Foundation
import Testing
@testable import StillfailHelper

@Test
func onlyCapturableDisplaysAreListedWithTheMainOneFirst() {
  let screens = [DesktopDisplay(id: 7, name: "Desk"), DesktopDisplay(id: 6, name: "Hidden"), DesktopDisplay(id: 8, name: "Desk")]
  let choices = DesktopDisplay.choices(screens, captured: [8, 7], main: 8)
  #expect(choices.map(\.id) == [8, 7])
  #expect(choices.map(\.name) == ["1 · Desk", "2 · Desk"])
  #expect(DesktopDisplay.resolve(7, in: choices) == 7)
  #expect(DesktopDisplay.resolve(6, in: choices) == 8)
  #expect(DesktopDisplay.resolve(7, in: []) == nil)
}

@Test
func switchingDisplaysClearsTheWindowAndMovesOnlyThisViewsInput() throws {
  let sink = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
  defer { try? sink.close() }
  let primary = CGRect(x: 0, y: 0, width: 1440, height: 900)
  let left = CGRect(x: -1920, y: -240, width: 1920, height: 1080)
  let make = {
    let view = ScreenView(channel: Channel(fd: sink.fileDescriptor), options: ["display": 1])
    view.displayBounds = { $0 == 2 ? left : primary }
    return view
  }
  let first = make(), second = make()
  first.select(1, window: 2, frame: CGRect(x: 30, y: 40, width: 300, height: 400))
  #expect(first.input.point(0, 0) == CGPoint(x: 30, y: 40))
  first.select(2, window: nil, frame: nil)
  first.moved(primary, for: 2)
  #expect(first.shownWindow().0 == nil)
  #expect(first.area() == left)
  #expect(first.input.point(0, 0) == CGPoint(x: -1920, y: -240))
  #expect(first.input.point(1, 1) == CGPoint(x: -1, y: 839))
  #expect(second.area() == primary)
  first.select(1, window: nil, frame: nil)
  #expect(first.area() == primary)
}

@Test
func pickerPreviewsFitTheBoxAndUseASeparateBoundedPacket() throws {
  #expect(DesktopPreview.size(.zero) == nil)
  let wide = try #require(DesktopPreview.size(CGSize(width: 1920, height: 1080)))
  let tall = try #require(DesktopPreview.size(CGSize(width: 900, height: 1800)))
  #expect(wide == (320, 180))
  #expect(tall == (100, 200))
  #expect(DesktopPreview.maxWindows == 20)
  let context = try #require(CGContext(data: nil, width: 320, height: 200, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
  let picture = try #require(context.makeImage())
  let packet = try #require(DesktopPreview.packet(picture, request: 7, window: true, id: 256))
  #expect(packet.count <= 9 + 24 * 1024)
  #expect(Array(packet.prefix(11)) == [0, 0, 0, 7, 1, 0, 0, 1, 0, 255, 216])
}

@Test
func windowCaptureUsesItsOwnDisplayScaleOnSelectionAndAfterCrossingScreens() throws {
  let sink = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
  defer { try? sink.close() }
  let view = ScreenView(channel: Channel(fd: sink.fileDescriptor), options: ["display": 1])
  let screens = [
    DesktopDisplay(id: 1, name: "Retina", bounds: CGRect(x: 0, y: 0, width: 1440, height: 900)),
    DesktopDisplay(id: 2, name: "External", bounds: CGRect(x: -1920, y: 0, width: 1920, height: 1080)),
  ]
  view.displayBounds = { id in screens.first { $0.id == id }!.bounds }
  let info: (CGDirectDisplayID) -> [String: Any] = { id in
    id == 1 ? ["width": 2880, "height": 1800] : ["width": 1920, "height": 1080]
  }
  let window = CGRect(x: -800, y: 100, width: 600, height: 400)
  view.select(1, window: 42, frame: window, on: screens)
  #expect(view.displayID == 2)
  #expect(view.displayPixels(info: info) == (600, 400))
  #expect(!view.moved(window.offsetBy(dx: 10, dy: 0), for: 42, on: screens))
  #expect(view.moved(window.offsetBy(dx: 900, dy: 0), for: 42, on: screens))
  #expect(view.displayID == 1)
  #expect(view.displayPixels(info: info) == (1200, 800))
}
