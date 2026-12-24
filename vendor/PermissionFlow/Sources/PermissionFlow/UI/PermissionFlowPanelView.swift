#if os(macOS)
import AppKit
import SwiftUI

@available(macOS 13.0, *)
struct PermissionFlowPanelView: View {
    @ObservedObject var controller: PermissionFlowController

    var body: some View {
        if controller.pickerGuide != nil && !controller.isAwaitingSettingsWindow {
            PickerGuideView(controller: controller, appName: appDisplayName, paneTitle: paneDisplayTitle)
        } else {
            content
                .padding(.top, 8)
                .padding([.bottom, .horizontal], 12)
                .frame(maxWidth: .infinity, alignment: .topLeading)
                .fixedSize(horizontal: false, vertical: true)
                .background(
                    RoundedRectangle(cornerRadius: 28, style: .continuous)
                        .fill(.ultraThinMaterial)
                        .overlay(
                            RoundedRectangle(cornerRadius: 28, style: .continuous)
                                .strokeBorder(.primary.opacity(0.14), lineWidth: 1)
                        )
                )
        }
    }

    @ViewBuilder
    private var content: some View {
        if controller.isAwaitingSettingsWindow {
            loadingContent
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
