#if os(macOS)
import AppKit
import SwiftUI

/// stillfail: the 27.3 guide: what it is for, its steps with the one to do now marked (GuideProgress.swift), and the way
/// for an app in no list. A press anywhere on the panel brings System Settings back, so there is no button for it.
@available(macOS 13.0, *)
struct PickerGuideView: View {
    @ObservedObject var controller: PermissionFlowController
    let appName: String
    let paneTitle: String

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        if let guide = controller.pickerGuide {
            VStack(alignment: .leading, spacing: 0) {
                header(guide)
                steps(guide).padding(.top, GuideLook.lg)
                if let app = controller.preferredAppURL, app.isFileURL {
                    AppPathCopyView(url: app, pane: controller.currentPane, localeIdentifier: controller.localeIdentifier)
                        .id([app.path, controller.currentPane?.rawValue])
                        .padding(.top, GuideLook.md)
                }
            }
            .padding(.horizontal, GuideLook.inset)
            .padding(.top, GuideLook.inset)
            .padding(.bottom, GuideLook.lg)
            .frame(maxWidth: .infinity, alignment: .topLeading)
            .fixedSize(horizontal: false, vertical: true)
            .background(RoundedRectangle(cornerRadius: GuideLook.corner, style: .continuous).fill(GuideLook.ground))
            .overlay(
                RoundedRectangle(cornerRadius: GuideLook.corner, style: .continuous).strokeBorder(GuideLook.edge, lineWidth: 0.5)
            )
        }
    }

    private func header(_ guide: PermissionFlowPane.PickerGuide) -> some View {
        HStack(alignment: .top, spacing: GuideLook.md) {
            Group {
                if let app = controller.preferredAppURL {
                    Image(nsImage: NSWorkspace.shared.icon(forFile: app.path)).resizable().interpolation(.high)
                        .overlay {
                            // A dark icon on the dark ground: its edge is drawn, where macOS's grid for icons has it.
                            if colorScheme == .dark {
                                RoundedRectangle(cornerRadius: GuideLook.mark * 0.18, style: .continuous)
                                    .strokeBorder(GuideLook.edge, lineWidth: 1)
                                    .padding(GuideLook.mark * 100 / 1024)
                            }
                        }
                } else {
                    Color.clear
                }
            }
            .frame(width: GuideLook.mark, height: GuideLook.mark)
            .accessibilityHidden(true)
            Text(guide.title.map { String(words($0, guide).characters) } ?? paneTitle)
                .font(.system(size: GuideLook.title, weight: .semibold))
                .foregroundStyle(GuideLook.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, minHeight: GuideLook.mark, alignment: .leading)
            Button {
                controller.closePanel(returnToPreviousApp: true)
            } label: {
                Image(systemName: "xmark").font(.system(size: 11, weight: .semibold))
            }
            .buttonStyle(GuideCloseStyle())
            .accessibilityLabel(said("permission_flow.picker.close", "Close"))
            .padding(.trailing, -GuideLook.xs)
        }
    }

    private func steps(_ guide: PermissionFlowPane.PickerGuide) -> some View {
        let steps = guide.steps(appName: appName, localeIdentifier: controller.localeIdentifier)
        let progress = controller.progress
        return VStack(alignment: .leading, spacing: GuideLook.xs) {
            ForEach(steps.indices, id: \.self) { index in
                let state: GuideStepRow.State =
                    progress.isDone ? .granted : index == progress.step ? .now : progress.isPassed(index) ? .done : .ahead
                Button {
                    controller.chooseStep(index)
                } label: {
                    GuideStepRow(
                        number: steps.count > 1 ? index + 1 : nil,
                        words: steps[index],
                        other: (index == 0 ? guide.chosen : index == 1 ? guide.astray : nil).map { words($0, guide) },
                        isOther: index == 0 ? controller.hasChosenAppsOnly : progress.isAstray,
                        state: state
                    )
                }
                .buttonStyle(GuideRowStyle())
                .allowsHitTesting(!progress.isDone && steps.count > 1)
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(state == .now ? .isSelected : [])
                .accessibilityValue(state == .done || state == .granted ? said("permission_flow.picker.step_done", "Done") : "")
            }
        }
    }

    private func words(_ words: PermissionFlowPane.PickerGuide.Words, _ guide: PermissionFlowPane.PickerGuide) -> AttributedString {
        guide.text(words, appName: appName, localeIdentifier: controller.localeIdentifier)
    }

    private func said(_ key: String, _ fallback: String) -> String {
        PermissionFlowLocalizer.string(key, defaultValue: fallback, localeIdentifier: controller.localeIdentifier)
    }
}

/// A step: its number, a check mark once done, and its words, heavier while it is the one to do. It has every look it can
/// have in it, one shown, so it is as high in each, and the panel never changes its size as a person goes on.
@available(macOS 13.0, *)
struct GuideStepRow: View {
    enum State: Equatable {
        case ahead, now, done
        /// macOS has the grant.
        case granted
    }

    let number: Int?
    let words: AttributedString
    /// What to do instead: after the wrong button of this step, or before it can be done.
    let other: AttributedString?
    let isOther: Bool
    let state: State

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let isDone = state == .done || state == .granted
        let isOther = isOther && other != nil && state == .now
        HStack(alignment: .firstTextBaseline, spacing: GuideLook.md) {
            ZStack {
                Text(number.map(String.init) ?? "")
                    .font(.system(size: GuideLook.text, weight: state == .now ? .semibold : .regular).monospacedDigit())
                    .foregroundStyle(state == .now ? GuideLook.accent : GuideLook.textTertiary)
                    .opacity(isDone ? 0 : 1)
                    .animation(reduceMotion ? nil : GuideLook.change, value: state)
                Image(systemName: "checkmark")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(state == .granted ? GuideLook.granted : GuideLook.textTertiary)
                    .scaleEffect(isDone || reduceMotion ? 1 : GuideLook.checkFrom)
                    .opacity(isDone ? 1 : 0)
                    .animation(reduceMotion ? nil : GuideLook.check, value: state)
                    .accessibilityHidden(true)
            }
            .frame(width: GuideLook.mark)
            ZStack(alignment: .leading) {
                line(words, .medium, .semibold).foregroundStyle(GuideLook.textPrimary).shown(state == .now && !isOther)
                line(words, .regular, .regular)
                    .foregroundStyle(state == .ahead ? GuideLook.textSecondary : GuideLook.textTertiary)
                    .shown(state != .now)
                if let other {
                    line(other, .medium, .semibold).foregroundStyle(GuideLook.textPrimary).shown(isOther)
                }
            }
            .animation(reduceMotion ? nil : GuideLook.change, value: state)
            .animation(reduceMotion ? nil : GuideLook.change, value: isOther)
        }
        .padding(.vertical, GuideLook.xs)
    }

    private func line(_ words: AttributedString, _ weight: Font.Weight, _ named: Font.Weight) -> some View {
        Text(GuideLook.emphasized(words, weight: named))
            .font(.system(size: GuideLook.text, weight: weight))
            .tracking(GuideLook.tracking)
            .fixedSize(horizontal: false, vertical: true)
            .frame(minHeight: GuideLook.line)
    }
}

@available(macOS 13.0, *)
private extension View {
    /// Its room is kept either way.
    func shown(_ isShown: Bool) -> some View {
        opacity(isShown ? 1 : 0).accessibilityHidden(!isShown)
    }
}

/// For an app in no list: its path, and once copied where to paste it, which stays as the next step.
@available(macOS 13.0, *)
struct AppPathCopyView: View {
    let url: URL
    let pane: PermissionFlowPane?
    let localeIdentifier: String?
    @State private var copied: Bool?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Button {
            withAnimation(reduceMotion ? nil : GuideLook.change) { copied = Self.copyPath(url, to: .general) }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: GuideLook.md) {
                symbol
                    .font(.system(size: 12, weight: .medium))
                    .frame(width: GuideLook.mark)
                Text(Self.title(copied: copied, pane: pane, localeIdentifier: localeIdentifier))
                    .font(.system(size: GuideLook.text, weight: .medium))
                    .tracking(GuideLook.tracking)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(minHeight: GuideLook.line)
                    .id(copied)
                    .transition(.opacity)
            }
            .foregroundStyle(GuideLook.textTertiary)
            .padding(.vertical, 6)
        }
        .buttonStyle(GuideRowStyle())
    }

    @ViewBuilder
    private var symbol: some View {
        let image = Image(systemName: copied == true ? "checkmark" : "doc.on.doc")
        if #available(macOS 14.0, *) { image.contentTransition(.symbolEffect(.replace)) } else { image }
    }

    /// The control page's + has a menu, whose Choose App… opens the file chooser; the others' opens it at once.
    static func title(copied: Bool?, pane: PermissionFlowPane?, localeIdentifier: String?) -> String {
        // (a host without the words for this button has those of the smaller one before it)
        let (key, before, fallback) = switch copied {
        case true:
            pane == .accessibility
                ? ("permission_flow.picker.copied_control", "permission_flow.picker.paste", "+ › Choose App…, then ⇧⌘G and paste")
                : ("permission_flow.picker.copied_list", "permission_flow.picker.paste", "Click +, then ⇧⌘G and paste")
        case false: ("permission_flow.picker.failed", "permission_flow.picker.failed", "Copy Failed")
        case nil: ("permission_flow.picker.copy_missing", "permission_flow.picker.copy", "Not listed? Copy app path")
        }
        return PermissionFlowLocalizer.string(
            key,
            defaultValue: PermissionFlowLocalizer.string(before, defaultValue: fallback, localeIdentifier: localeIdentifier),
            localeIdentifier: localeIdentifier
        )
    }

    static func copyPath(_ url: URL, to pasteboard: NSPasteboard) -> Bool {
        guard url.isFileURL else { return false }
        pasteboard.clearContents()
        return pasteboard.setString(url.path, forType: .string)
    }
}
#endif
