#if os(macOS)
import AppKit
import SwiftUI

/// stillfail: how the 27.3 guide looks: on frosted glass, with the type and measures of Comma (AFK-surf/Cue), whose own
/// guide looks the same: whoever changes a value here changes it there too. There the inks are in
/// `PermissionGuideStepRow.swift` (`PermissionGuideLook`), the ground and the edge in `PermissionGuidePanel.swift`.
/// Measures and motion are those of Comma's tokens (`clients/pion/packages/comma_tokens/src/tokens_made.pion`) and of its
/// button, toast and checkbox (`comma_ui/src/{button,toast,check}.pion`). The inks, the edge and the ground under the hand
/// are chosen for the frosted ground, and not all of them are tokens. Which step a person is at is not decided here
/// (GuideProgress.swift).
@available(macOS 13.0, *)
enum GuideLook {
    /// What is behind shows through, whether the panel has the focus or not.
    static let ground = Material.regular
    static let edge = Color.primary.opacity(0.14)

    // Inks, in the light and in the dark, for a ground from #959495 to #EFEEED and from #212121 to #7F7E7D (over black
    // and over white): words 4.5 to 1 or more, marks 3 to 1. Words miss it only in the dark over a white page, where white
    // itself has 4.0.
    static let textPrimary = ink(0x1A1B1D, 0xFFFFFF)
    static let textSecondary = ink(0x2C2E31, 0xF1F1F2)
    static let accent = ink(0x092FC0, 0xC4E3FF)
    static let granted = ink(0x084C2E, 0xABEFC6)
    /// Under the hand: away from the words' ink, so that they are read no worse on it.
    static let hover = ink(0xFFFFFF, 0x000000, 0.5, 0.25)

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

    private static func ink(_ light: UInt32, _ dark: UInt32, _ lightAlpha: CGFloat = 1, _ darkAlpha: CGFloat = 1) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let (rgb, alpha) = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? (dark, darkAlpha) : (light, lightAlpha)
            return NSColor(
                srgbRed: CGFloat(rgb >> 16 & 0xFF) / 255, green: CGFloat(rgb >> 8 & 0xFF) / 255,
                blue: CGFloat(rgb & 0xFF) / 255, alpha: alpha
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
                .foregroundStyle(isHovered ? GuideLook.textPrimary : GuideLook.textSecondary)
                .frame(width: GuideLook.mark, height: GuideLook.mark)
                .background(shape.fill(GuideLook.hover).opacity(isHovered ? 1 : 0))
                .contentShape(shape)
                .onHover { isHovered = $0 }
                .animation(GuideLook.change, value: isHovered)
        }
    }
}
#endif
