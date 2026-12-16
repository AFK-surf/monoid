import ActivityKit
import SwiftUI
import WidgetKit

private extension ChatActivity.Phase {
    var label: String { NSLocalizedString(rawValue, comment: "Chat state") }

    var symbol: String {
        switch self {
        case .approval: "checkmark.shield.fill"
        case .reply: "bubble.left.fill"
        case .attention: "exclamationmark.bubble.fill"
        case .failed: "exclamationmark.triangle.fill"
        case .running: "timer"
        case .unavailable: "wifi.slash"
        case .done: "checkmark.circle.fill"
        }
    }
}

/// Monoid semantic tokens adapted for OLED Dynamic Island (always dark) and Lock Screen Liquid Glass (light/dark).
private struct ChatPalette {
    let dark: Bool

    var ink: Color {
        dark ? Color(red: 0.953, green: 0.961, blue: 0.973) : Color(red: 0.086, green: 0.094, blue: 0.110)
    }

    var muted: Color {
        dark ? Color(red: 0.741, green: 0.769, blue: 0.824) : Color(red: 0.286, green: 0.306, blue: 0.345)
    }

    var subtle: Color {
        dark ? Color(red: 0.600, green: 0.631, blue: 0.690) : Color(red: 0.400, green: 0.424, blue: 0.467)
    }

    var surface: Color { dark ? Color.white.opacity(0.085) : Color.black.opacity(0.05) }
    var chipSurface: Color { dark ? Color.white.opacity(0.11) : Color.black.opacity(0.065) }
    var hairline: Color { dark ? Color.white.opacity(0.11) : Color.black.opacity(0.08) }
    var markBorder: Color { dark ? Color.white.opacity(0.18) : Color.black.opacity(0.10) }

    func accent(_ phase: ChatActivity.Phase) -> Color {
        switch phase {
        case .approval:
            dark ? Color(red: 0.898, green: 0.455, blue: 0.302) : Color(red: 0.769, green: 0.267, blue: 0.094)
        case .reply, .attention:
            dark ? Color(red: 0.949, green: 0.690, blue: 0.302) : Color(red: 0.710, green: 0.408, blue: 0.000)
        case .failed:
            dark ? Color(red: 0.996, green: 0.545, blue: 0.478) : Color(red: 0.808, green: 0.145, blue: 0.094)
        case .running:
            dark ? Color(red: 0.557, green: 0.722, blue: 0.996) : Color(red: 0.165, green: 0.427, blue: 0.878)
        case .done:
            dark ? Color(red: 0.361, green: 0.753, blue: 0.541) : Color(red: 0.137, green: 0.490, blue: 0.302)
        case .unavailable:
            dark ? Color(red: 0.580, green: 0.608, blue: 0.663) : Color(red: 0.435, green: 0.459, blue: 0.506)
        }
    }
}

private struct ChatDisplay {
    let attributes: ChatActivity
    let rows: [ChatActivity.Row]
    let phase: ChatActivity.Phase

    init(_ context: ActivityViewContext<ChatActivity>) {
        attributes = context.attributes
        rows = context.state.displayed(stale: context.isStale)
        phase = rows.first?.phase ?? .unavailable
    }

    var url: URL? { attributes.url(rows.first?.id ?? attributes.group) }
    var count: Int { rows.filter { $0.phase == phase }.count }
    var appName: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "" }

    var summary: String {
        let key = "summary." + phase.rawValue
        let single = key + ".one"
        if count == 1 {
            let text = NSLocalizedString(single, comment: "")
            if text != single { return text }
        }
        return String(format: NSLocalizedString(key, comment: ""), count)
    }

    func title(for row: ChatActivity.Row) -> String {
        row.title ?? String(format: NSLocalizedString("chat", comment: ""), row.number)
    }

    func mark(size: CGFloat, palette: ChatPalette) -> some View {
        let shape = RoundedRectangle(cornerRadius: size * 0.28, style: .continuous)
        return Image("ChatMark")
            .resizable()
            .frame(width: size, height: size)
            .clipShape(shape)
            .overlay(shape.strokeBorder(palette.markBorder, lineWidth: 0.5))
            .accessibilityLabel(Text(appName))
    }

    @ViewBuilder func headerTrailing(palette: ChatPalette) -> some View {
        if rows.count > 2, let moreURL = attributes.url(attributes.group) {
            Link(destination: moreURL) {
                HStack(spacing: 3) {
                    Text(String(format: NSLocalizedString("more", comment: ""), rows.count - 2))
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .opacity(0.7)
                }
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(palette.ink.opacity(0.88))
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(
                    Capsule()
                        .fill(palette.chipSurface)
                        .overlay(Capsule().strokeBorder(palette.hairline, lineWidth: 0.5))
                )
            }
            .buttonStyle(.plain)
        } else if count > 1 {
            Text(summary)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(palette.accent(phase))
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
    }

    @ViewBuilder private func badge(_ rowPhase: ChatActivity.Phase, size: CGFloat, palette: ChatPalette) -> some View {
        let accent = palette.accent(rowPhase)
        let shape = RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
        Image(systemName: rowPhase.symbol)
            .font(.system(size: size * 0.44, weight: .semibold))
            .foregroundStyle(accent)
            .frame(width: size, height: size)
            .background(shape.fill(accent.opacity(palette.dark ? 0.18 : 0.14)))
            .accessibilityHidden(true)
    }

    @ViewBuilder private func timer(_ since: Int64, font: Font, color: Color) -> some View {
        Text(Date(timeIntervalSince1970: Double(since) / 1000), style: .timer)
            .font(font)
            .monospacedDigit()
            .foregroundStyle(color)
            .lineLimit(1)
            .multilineTextAlignment(.trailing)
    }

    @ViewBuilder private func heroSingle(_ row: ChatActivity.Row, palette: ChatPalette, corner: CGFloat) -> some View {
        let accent = palette.accent(row.phase)
        let shape = RoundedRectangle(cornerRadius: corner, style: .continuous)
        HStack(spacing: 10) {
            badge(row.phase, size: 30, palette: palette)
            VStack(alignment: .leading, spacing: 2) {
                Text(title(for: row))
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(palette.ink)
                    .privacySensitive(row.title != nil)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text(row.phase.label)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(accent)
                    .lineLimit(1)
            }
            .layoutPriority(1)
            Spacer(minLength: 8)
            if row.phase == .running && row.since > 0 {
                timer(row.since, font: .system(size: 15, weight: .medium), color: palette.ink)
            } else {
                Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(palette.subtle)
                    .accessibilityHidden(true)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(
            shape
                .fill(palette.surface)
                .overlay(shape.strokeBorder(palette.hairline, lineWidth: 0.5))
        )
        .contentShape(shape)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private func heroPrimary(_ row: ChatActivity.Row, palette: ChatPalette) -> some View {
        let accent = palette.accent(row.phase)
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        HStack(spacing: 10) {
            badge(row.phase, size: 28, palette: palette)
            Text(title(for: row))
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(palette.ink)
                .privacySensitive(row.title != nil)
                .lineLimit(1)
                .truncationMode(.middle)
                .layoutPriority(1)
            Spacer(minLength: 8)
            if row.phase == .running && row.since > 0 {
                timer(row.since, font: .system(size: 14, weight: .medium), color: palette.ink)
            } else {
                Text(row.phase.label)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(accent)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(Capsule().fill(accent.opacity(palette.dark ? 0.18 : 0.14)))
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 9)
        .background(
            shape
                .fill(palette.surface)
                .overlay(shape.strokeBorder(palette.hairline, lineWidth: 0.5))
        )
        .contentShape(shape)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private func secondaryRow(_ row: ChatActivity.Row, palette: ChatPalette) -> some View {
        let accent = palette.accent(row.phase)
        HStack(spacing: 10) {
            Image(systemName: row.phase.symbol)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(accent)
                .frame(width: 28, alignment: .center)
                .accessibilityHidden(true)
            Text(title(for: row))
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(palette.muted)
                .privacySensitive(row.title != nil)
                .lineLimit(1)
                .truncationMode(.middle)
                .layoutPriority(1)
            Spacer(minLength: 8)
            if row.phase == .running && row.since > 0 {
                timer(row.since, font: .system(size: 13, weight: .regular), color: palette.subtle)
            } else {
                Text(row.phase.label)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(accent.opacity(0.92))
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 4)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder func content(palette: ChatPalette, singleCorner: CGFloat = 16) -> some View {
        if rows.count == 1, let only = rows.first, let rowURL = attributes.url(only.id) {
            Link(destination: rowURL) {
                heroSingle(only, palette: palette, corner: singleCorner)
            }
            .buttonStyle(.plain)
            .dynamicTypeSize(...DynamicTypeSize.xxLarge)
        } else {
            VStack(spacing: 6) {
                if let first = rows.first, let rowURL = attributes.url(first.id) {
                    Link(destination: rowURL) {
                        heroPrimary(first, palette: palette)
                    }
                    .buttonStyle(.plain)
                }
                if rows.count > 1, let rowURL = attributes.url(rows[1].id) {
                    Link(destination: rowURL) {
                        secondaryRow(rows[1], palette: palette)
                    }
                    .buttonStyle(.plain)
                }
            }
            .dynamicTypeSize(...DynamicTypeSize.xxLarge)
        }
    }

    func minimalMark(palette: ChatPalette) -> some View {
        // Keep the badge inside the circular mask and clear of the eyes.
        mark(size: 20, palette: palette)
            .padding(1)
            .overlay(alignment: .topTrailing) {
                Image(systemName: phase.symbol)
                    .font(.system(size: 6, weight: .semibold))
                    .foregroundStyle(palette.accent(phase))
                    .frame(width: 9, height: 9)
                    .background(.black, in: Circle())
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(appName))
            .accessibilityValue(Text(summary))
    }

    @ViewBuilder func compactTrailing(palette: ChatPalette) -> some View {
        let accent = palette.accent(phase)
        if phase == .running && rows.count == 1, let only = rows.first, only.since > 0 {
            timer(only.since, font: .system(size: 13, weight: .semibold), color: accent)
                .frame(maxWidth: 48, alignment: .trailing)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(summary))
        } else {
            let symbolCount = HStack(spacing: 3) {
                Image(systemName: phase.symbol)
                    .font(.system(size: 11, weight: .semibold))
                if rows.count > 1 {
                    Text("\(count)")
                        .font(.system(size: 12, weight: .semibold))
                        .monospacedDigit()
                }
            }
            .foregroundStyle(accent)

            Group {
                if phase.label.count <= 3 {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 4) {
                            Circle()
                                .fill(accent)
                                .frame(width: 5.5, height: 5.5)
                            Text(phase.label)
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(accent)
                                .fixedSize()
                            if rows.count > 1 {
                                Text("\(count)")
                                    .font(.system(size: 12, weight: .semibold))
                                    .monospacedDigit()
                                    .foregroundStyle(accent.opacity(0.82))
                                    .fixedSize()
                            }
                        }
                        symbolCount
                    }
                } else {
                    symbolCount
                }
            }
            .lineLimit(1)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(summary))
        }
    }
}

private struct LockScreenView: View {
    @Environment(\.colorScheme) private var colorScheme
    let display: ChatDisplay

    var body: some View {
        let palette = ChatPalette(dark: colorScheme == .dark)
        VStack(spacing: 10) {
            HStack(spacing: 6) {
                display.mark(size: 18, palette: palette)
                Text(display.appName)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(palette.muted)
                    .lineLimit(1)
                Spacer(minLength: 8)
                display.headerTrailing(palette: palette)
            }
            display.content(palette: palette, singleCorner: 14)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .activitySystemActionForegroundColor(palette.ink)
        .widgetURL(display.url)
    }
}

@main
struct ChatWidget: Widget {
    private let islandPalette = ChatPalette(dark: true)

    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ChatActivity.self) { context in
            LockScreenView(display: ChatDisplay(context))
        } dynamicIsland: { context in
            let display = ChatDisplay(context)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        display.mark(size: 18, palette: islandPalette)
                        Text(display.appName)
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(islandPalette.muted)
                            .lineLimit(1)
                    }
                    .padding(.leading, 6)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    display.headerTrailing(palette: islandPalette)
                        .padding(.trailing, 6)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    display.content(palette: islandPalette, singleCorner: 16)
                        .padding(.horizontal, 2)
                        .padding(.top, 2)
                }
            } compactLeading: {
                display.mark(size: 20, palette: islandPalette)
            } compactTrailing: {
                display.compactTrailing(palette: islandPalette)
            } minimal: {
                display.minimalMark(palette: islandPalette)
            }
            .widgetURL(display.url)
            .keylineTint(islandPalette.accent(display.phase))
        }
    }
}
