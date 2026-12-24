#if os(macOS)
import AppKit
import SwiftUI

/// stillfail: how the 27.3 guide looks: Comma's (AFK-surf/Cue), so that the two apps' guides are of one family. Every value
/// is one of Comma's and named as it is there: its tokens (`clients/pion/packages/comma_tokens/src/tokens_made.pion`),
/// its button, toast and checkbox (`comma_ui/src/{button,toast,check}.pion`), and its own guide for the same grants
/// (`PermissionGuidePanel.swift`). Which step a person is at is not decided here (GuideProgress.swift).
@available(macOS 13.0, *)
enum GuideLook {
    // Tokens' colours, in the light and in the dark.
    static let textPrimary = ink(0x1A1B1D, 0xF6F6F7)
    static let textSecondary = ink(0x494C50, 0xD0D1D3)
    static let textTertiary = ink(0x5B5E62, 0xA3A5A9)
    static let ground = ink(0xFFFFFF, 0x1C1E21)  // bg_popup_primary
    static let edge = ink(0xDFE0E2, 0x393B3F)  // border_primary
    static let hover = ink(0xF5F5F6, 0x26282B)  // bg_secondary_hover
    static let closeHover = ink(0xF1F1F2, 0x393B3F)  // bg_quaternary
    static let accent = ink(0x205BFF, 0x3B7CFF)  // bg_brand_solid, which Comma's guide numbers its steps in
    static let granted = ink(0x079455, 0x17B26A)  // fg_success_primary

    // Type: type_regular for the title, type_small for the rest (13 on 20); its spacing is -0.01 em.
    static let title: CGFloat = 15
    static let text: CGFloat = 13
    static let tracking: CGFloat = -0.13
    static let line: CGFloat = 20

    // space_*
    static let xs: CGFloat = 4
    static let md: CGFloat = 8
    static let lg: CGFloat = 12
    static let inset: CGFloat = 20  // space_2xl

    /// Its marks (the app's icon, the numbers, the copy symbol) stand in one column, its words in the next.
    static let mark: CGFloat = 24
    static let corner: CGFloat = 28  // its guide's outerRadius
    static let rowCorner: CGFloat = 8  // radius_md, a button's
    static let closeCorner: CGFloat = 6  // radius_sm, a toast's close button's
    static let press: CGFloat = 0.98  // css_button_press_scale

    /// css_button_state_duration with ease_smooth_out: a colour under the hand, and a step's as it is reached.
    static let change = Animation.timingCurve(0.16, 1, 0.3, 1, duration: 0.15)
    /// ms_press_recoil with ease_press_recoil: a check mark coming, from 0.65 of its size.
    static let check = Animation.timingCurve(0.25, 0.3, 0.25, 1.32, duration: 0.15)
    static let checkFrom: CGFloat = 0.65

    private static func ink(_ light: UInt32, _ dark: UInt32) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let rgb = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
            return NSColor(
                srgbRed: CGFloat(rgb >> 16 & 0xFF) / 255, green: CGFloat(rgb >> 8 & 0xFF) / 255,
                blue: CGFloat(rgb & 0xFF) / 255, alpha: 1
            )
        })
    }

    /// What is to be pressed or chosen, a weight up from the words around it.
    static func emphasized(_ words: AttributedString, weight: Font.Weight) -> AttributedString {
        var words = words
        for run in words.runs where run.inlinePresentationIntent?.contains(.stronglyEmphasized) == true {
            words[run.range].inlinePresentationIntent = nil
            words[run.range].font = .system(size: text, weight: weight)
        }
        return words
    }
}

/// A row that answers the hand: its ground comes up under the pointer, past its marks and words on both sides.
@available(macOS 13.0, *)
struct GuideRowStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Face(configuration: configuration) }

    private struct Face: View {
        let configuration: Configuration
        @Environment(\.isEnabled) private var isEnabled
        @Environment(\.accessibilityReduceMotion) private var reduceMotion
        @State private var isHovered = false

        var body: some View {
            let shape = RoundedRectangle(cornerRadius: GuideLook.rowCorner, style: .continuous)
            configuration.label
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    shape.fill(GuideLook.hover).opacity(isHovered && isEnabled ? 1 : 0).padding(.horizontal, -GuideLook.md)
                )
                .contentShape(Rectangle())
                .scaleEffect(configuration.isPressed && !reduceMotion ? GuideLook.press : 1)
                .onHover { isHovered = $0 }
                .animation(GuideLook.change, value: isHovered)
                .animation(GuideLook.change, value: configuration.isPressed)
        }
    }
}

@available(macOS 13.0, *)
struct GuideCloseStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Face(configuration: configuration) }

    private struct Face: View {
        let configuration: Configuration
        @State private var isHovered = false

        var body: some View {
            let shape = RoundedRectangle(cornerRadius: GuideLook.closeCorner, style: .continuous)
            configuration.label
                .foregroundStyle(isHovered ? GuideLook.textPrimary : GuideLook.textTertiary)
                .frame(width: GuideLook.mark, height: GuideLook.mark)
                .background(shape.fill(GuideLook.closeHover).opacity(isHovered ? 1 : 0))
                .contentShape(shape)
                .onHover { isHovered = $0 }
                .animation(GuideLook.change, value: isHovered)
        }
    }
}
#endif
