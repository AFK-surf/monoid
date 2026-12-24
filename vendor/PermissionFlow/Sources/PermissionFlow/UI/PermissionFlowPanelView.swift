#if os(macOS)
import AppKit
import SwiftUI

@available(macOS 13.0, *)
struct PermissionFlowPanelView: View {
    @ObservedObject var controller: PermissionFlowController

    var body: some View {
        // stillfail: the steps are read while System Settings is used: their panel lets less of what is behind through.
        let reads = controller.pickerGuide != nil && !controller.isAwaitingSettingsWindow
        content
            .padding(.top, reads ? 14 : 8)
            .padding(.bottom, reads ? 14 : 12)
            .padding(.horizontal, reads ? 14 : 12)
            .frame(maxWidth: .infinity, alignment: .topLeading)
            .fixedSize(horizontal: false, vertical: true)
            .background(
                RoundedRectangle(cornerRadius: 28, style: .continuous)
                    .fill(reads ? AnyShapeStyle(.regularMaterial) : AnyShapeStyle(.ultraThinMaterial))
                    .overlay(
                        RoundedRectangle(cornerRadius: 28, style: .continuous)
                            .strokeBorder(.primary.opacity(0.14), lineWidth: 1)
                    )
            )
    }

    @ViewBuilder
    private var content: some View {
        if controller.isAwaitingSettingsWindow {
            loadingContent
        } else if let guide = controller.pickerGuide {
            VStack(alignment: .leading, spacing: 12) {
                pickerHeader(guide)
                pickerSteps(guide)
                if let primaryApp = controller.preferredAppURL {
                    // stillfail: the card stays with the picker guide: macOS 27.3's list takes no drop, its app chooser does.
                    VStack(alignment: .leading, spacing: 6) {
                        if let missing = guide.missing {
                            Text(guide.text(missing, appName: appDisplayName, localeIdentifier: controller.localeIdentifier))
                                .font(.system(size: 12))
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        dragCard(primaryApp)
                        if primaryApp.isFileURL {
                            AppPathCopyView(url: primaryApp, localeIdentifier: controller.localeIdentifier)
                                .id(primaryApp)
                        }
                    }
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 6) {
                header
                if let primaryApp = controller.preferredAppURL { dragCard(primaryApp) }
            }
        }
    }

    private func dragCard(_ app: URL) -> some View {
        AppDragItemView(url: app, localeIdentifier: controller.localeIdentifier) { isDragging in
            controller.setPanelDragging(isDragging)
        }
        .frame(maxWidth: .infinity)
    }

    /// stillfail: what the steps are for, its arrow pointing at System Settings.
    private func pickerHeader(_ guide: PermissionFlowPane.PickerGuide) -> some View {
        HStack(alignment: .top, spacing: 8) {
            HeaderDirectionIcon(isDragging: controller.isDraggingApp, edge: controller.panelPlacementEdge)
                .frame(width: 18, height: 18)
            Group {
                if let title = guide.title {
                    Text(guide.text(title, appName: appDisplayName, localeIdentifier: controller.localeIdentifier))
                } else {
                    Text(paneDisplayTitle)
                }
            }
            .font(.system(size: 14, weight: .semibold))
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            panelButtons
        }
    }

    private func pickerSteps(_ guide: PermissionFlowPane.PickerGuide) -> some View {
        let steps = guide.steps(appName: appDisplayName, localeIdentifier: controller.localeIdentifier)
        return VStack(alignment: .leading, spacing: 8) {
            ForEach(steps.indices, id: \.self) { index in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    if steps.count > 1 {
                        Text("\(index + 1)")
                            .font(.system(size: 13, weight: .bold).monospacedDigit())
                            .foregroundStyle(.tint)
                            .frame(width: 18)
                    }
                    Text(steps[index])
                        .font(.system(size: 13))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    /// Shown from the click until System Settings' window can be tracked.
    /// The card stays at its real content size so this state is a finished
    /// loading panel, not a clipped preview of the drag guide.
    private var loadingContent: some View {
        HStack(spacing: 10) {
            ProgressView()
                .controlSize(.small)
            Text(loadingTitle)
                .font(.system(size: 14))
                .frame(maxWidth: .infinity, alignment: .leading)
            closeButton
        }
        .frame(minHeight: 36)
    }

    private var loadingTitle: String {
        PermissionFlowLocalizer.string(
            "permission_flow.panel.opening_settings",
            defaultValue: "Opening System Settings...",
            localeIdentifier: controller.localeIdentifier
        )
    }

    /// Keeps the header logic isolated from the drag card layout.
    private var header: some View {
        HStack(alignment: .top, spacing: 3) {
            VStack(alignment: .leading, spacing: 7) {
                if controller.guidanceSteps.isEmpty {
                    instructions(size: 14)
                } else {
                    ForEach(controller.guidanceSteps.indices, id: \.self) { index in
                        let step = controller.guidanceSteps[index]
                        let active = controller.currentPane == step.pane && !step.granted
                        HStack(spacing: 7) {
                            Group {
                                if step.granted {
                                    Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                                } else if active {
                                    HeaderDirectionIcon(isDragging: controller.isDraggingApp, edge: controller.panelPlacementEdge)
                                } else {
                                    Image(systemName: "circle").foregroundStyle(.secondary)
                                }
                            }
                            .frame(width: 18, height: 18)
                            Text(stepTitle(index + 1))
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(.secondary)
                                .fixedSize()
                            Text(step.pane.localizedTitle(
                                localeIdentifier: controller.localeIdentifier,
                                operatingSystemVersion: controller.operatingSystemVersion
                            ))
                                .font(.system(size: 13, weight: active ? .semibold : .regular))
                                .foregroundStyle(step.granted ? .secondary : .primary)
                                .lineLimit(1)
                                .minimumScaleFactor(0.85)
                        }
                    }
                    instructions(size: 11)
                        .foregroundStyle(.secondary)
                }
            }
            .layoutPriority(1)
            Spacer(minLength: 0)
            panelButtons
        }
    }

    private var panelButtons: some View {
        HStack(alignment: .top, spacing: 3) {
            // Changing focus doesn't move Settings or trigger a new panel measurement: its room is kept.
            reopenButton
                .opacity(controller.isSettingsFrontmost ? 0 : 1)
                .allowsHitTesting(!controller.isSettingsFrontmost)
                .accessibilityHidden(controller.isSettingsFrontmost)
            closeButton
        }
    }

    private func instructions(size: CGFloat) -> some View {
        let title = headerTitle
        return Text(title)
            .font(.system(size: size))
            .lineLimit(1)
            .minimumScaleFactor(0.85)
            .help(String(title.characters))
    }

    private func stepTitle(_ step: Int) -> String {
        let template = PermissionFlowLocalizer.string(
            "permission_flow.panel.step",
            defaultValue: "Step %d",
            localeIdentifier: controller.localeIdentifier
        )
        return String(format: template, locale: localizationLocale, step)
    }

    private var reopenButton: some View {
        Button {
            controller.reopenCurrentSettingsPane()
        } label: {
            Image(systemName: "gear")
                .font(.system(size: 15, weight: .semibold))
                .symbolRenderingMode(.palette)
                .foregroundStyle(.primary, .secondary.opacity(0.35))
        }
        .buttonStyle(.borderless)
    }

    private var closeButton: some View {
        Button {
            controller.closePanel(returnToPreviousApp: true)
        } label: {
            Image(systemName: "xmark.circle.fill")
                .font(.system(size: 18, weight: .semibold))
                .symbolRenderingMode(.palette)
                .foregroundStyle(.primary, .secondary.opacity(0.35))
        }
        .buttonStyle(.borderless)
    }

    /// Builds a markdown-backed localized title such as:
    /// "Drag **Example** to the list above to allow **Accessibility**."
    private var headerTitle: AttributedString {
        let localizedTemplate = PermissionFlowLocalizer.string(
            "permission_flow.panel.title",
            // stillfail: direction-neutral fallback since the panel may sit beside or above System Settings.
            defaultValue: "Drag the app below into System Settings' list to allow **%2$@**.",
            localeIdentifier: controller.localeIdentifier
        )

        let markdown = String(
            format: localizedTemplate,
            locale: localizationLocale,
            appDisplayName,
            paneDisplayTitle
        )

        return (try? AttributedString(
            markdown: markdown,
            options: AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        )) ?? AttributedString(markdown)
    }

    /// Prefers the Finder-style display name so the title reads naturally even
    /// when the URL contains a plain bundle filename.
    private var appDisplayName: String {
        guard let appURL = controller.preferredAppURL else {
            return PermissionFlowLocalizer.string(
                "permission_flow.app.this_app",
                defaultValue: "This App",
                localeIdentifier: controller.localeIdentifier
            )
        }

        return FileManager.default.displayName(atPath: appURL.path)
    }

    /// Uses the current pane's localized title so each permission can render a
    /// specific instruction in the shared panel title template.
    private var paneDisplayTitle: String {
        controller.currentPane?.localizedTitle(localeIdentifier: controller.localeIdentifier, operatingSystemVersion: controller.operatingSystemVersion)
            ?? PermissionFlowLocalizer.string(
                "permission_flow.pane.permission",
                defaultValue: "Permission",
                localeIdentifier: controller.localeIdentifier
            )
    }

    /// Uses the explicitly injected panel locale when available.
    private var localizationLocale: Locale {
        controller.localeIdentifier.map(Locale.init(identifier:)) ?? .current
    }
}

@available(macOS 13.0, *)
struct AppPathCopyView: View {
    let url: URL
    let localeIdentifier: String?
    @State private var copied: Bool?

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
                copyButton
                pasteHint.frame(idealWidth: 160, maxWidth: .infinity, alignment: .leading)
            }
            VStack(alignment: .leading, spacing: 4) {
                copyButton
                pasteHint
            }
            .frame(minWidth: 240, alignment: .leading)
            // The panel at its narrowest is over System Settings' sidebar, above its dialogs' buttons: this second way
            // to the app is left out there, the card above being the first.
            Color.clear.frame(height: 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task(id: copied) {
            guard copied != nil else { return }
            try? await Task.sleep(for: .seconds(2))
            if !Task.isCancelled { copied = nil }
        }
    }

    private var copyButton: some View {
        Button {
            copied = Self.copyPath(url, to: .general)
        } label: {
            Label(buttonTitle, systemImage: copied == true ? "checkmark" : "doc.on.doc")
        }
        .controlSize(.small)
        .fixedSize()
    }

    private var pasteHint: some View {
        Text(PermissionFlowLocalizer.string(
            "permission_flow.picker.paste",
            defaultValue: "In the chooser, press ⇧⌘G and paste.",
            localeIdentifier: localeIdentifier
        ))
        .font(.callout)
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
    }

    private var buttonTitle: String {
        let (key, fallback) = switch copied {
        case true: ("permission_flow.picker.copied", "Copied")
        case false: ("permission_flow.picker.failed", "Copy Failed")
        case nil: ("permission_flow.picker.copy", "Copy App Path")
        }
        return PermissionFlowLocalizer.string(key, defaultValue: fallback, localeIdentifier: localeIdentifier)
    }

    static func copyPath(_ url: URL, to pasteboard: NSPasteboard) -> Bool {
        guard url.isFileURL else { return false }
        pasteboard.clearContents()
        return pasteboard.setString(url.path, forType: .string)
    }
}

@available(macOS 13.0, *)
private struct HeaderDirectionIcon: View {
    let isDragging: Bool
    let edge: FloatingDropPanel.PlacementEdge

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var wigglePhase = false
    @State private var scalePhase = false

    private var rotationDegrees: Double {
        switch edge {
        case .below: 0
        case .right: -90
        case .left: 90
        case .above: 180
        }
    }

    var body: some View {
        Image(systemName: "arrowshape.up.fill")
            .font(.system(size: 14, weight: .bold))
            .symbolRenderingMode(.hierarchical)
            .foregroundStyle(.tint)
            .rotationEffect(.degrees(rotationDegrees))
            .offset(y: reduceMotion || isDragging ? 0 : (wigglePhase ? -2 : 1))
            .scaleEffect(!reduceMotion && isDragging ? (scalePhase ? 1.08 : 0.96) : 1)
            .animation(
                reduceMotion ? nil : isDragging
                    ? .easeInOut(duration: 0.68).repeatForever(autoreverses: true)
                    : .easeInOut(duration: 0.65).repeatForever(autoreverses: true),
                value: isDragging ? scalePhase : wigglePhase
            )
            .onAppear {
                wigglePhase = true
            }
            .onChange(of: isDragging) { dragging in
                if dragging {
                    scalePhase = true
                    wigglePhase = false
                } else {
                    scalePhase = false
                    wigglePhase = true
                }
            }
    }
}
#endif
