import ActivityKit
import SwiftUI
import WidgetKit

private extension ChatActivity.Phase {
    var label: String { NSLocalizedString(rawValue, comment: "Chat state") }

    var isUrgent: Bool {
        switch self {
        case .approval, .reply, .attention, .failed: true
        case .running, .done, .unavailable: false
        }
    }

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

/// Monoid semantic tokens for OLED Dynamic Island (always dark) and Lock Screen Liquid Glass (light/dark).
private struct ChatPalette {
    let dark: Bool

    var ink: Color {
        dark ? Color(red: 0.961, green: 0.969, blue: 0.980) : Color(red: 0.086, green: 0.094, blue: 0.110)
    }

    var secondary: Color {
        dark ? Color.white.opacity(0.82) : Color(red: 0.220, green: 0.239, blue: 0.275)
    }

    var subtle: Color {
        dark ? Color.white.opacity(0.56) : Color(red: 0.400, green: 0.424, blue: 0.467)
    }

    var pillInk: Color {
        dark ? Color(red: 0.043, green: 0.047, blue: 0.055) : .white
    }

    var tonalBar: Color {
        dark ? Color.white.opacity(0.11) : Color.black.opacity(0.055)
    }

    var footerBand: Color {
        dark ? Color.white.opacity(0.085) : Color.black.opacity(0.05)
    }

    var divider: Color {
        dark ? Color.white.opacity(0.20) : Color.black.opacity(0.12)
    }

    func accent(_ phase: ChatActivity.Phase) -> Color {
        switch phase {
        case .approval:
            dark ? Color(red: 0.925, green: 0.471, blue: 0.314) : Color(red: 0.769, green: 0.267, blue: 0.094)
        case .reply, .attention:
            dark ? Color(red: 0.961, green: 0.706, blue: 0.286) : Color(red: 0.710, green: 0.408, blue: 0.000)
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

    /// Circular Monoid emblem with a concentric semantic status ring (matches Dynamic Island endcaps).
    func emblem(size: CGFloat, ring: CGFloat, palette: ChatPalette) -> some View {
        Image("ChatMark")
            .resizable()
            .frame(width: size, height: size)
            .clipShape(Circle())
            .overlay(Circle().strokeBorder(palette.accent(phase), lineWidth: ring))
            .accessibilityLabel(Text(appName))
    }

    func minimalMark(palette: ChatPalette) -> some View {
        emblem(size: 20, ring: 1.5, palette: palette)
            .padding(1)
            .overlay(alignment: .topTrailing) {
                Image(systemName: phase.symbol)
                    .font(.system(size: 6, weight: .bold))
                    .foregroundStyle(palette.accent(phase))
                    .frame(width: 9, height: 9)
                    .background(.black, in: Circle())
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(appName))
            .accessibilityValue(Text(summary))
    }

    @ViewBuilder func timer(_ since: Int64, font: Font, color: Color) -> some View {
        Text(Date(timeIntervalSince1970: Double(since) / 1000), style: .timer)
            .font(font)
            .monospacedDigit()
            .foregroundStyle(color)
            .lineLimit(1)
            .multilineTextAlignment(.trailing)
    }

    /// High-contrast solid semantic pill for urgent phases; softer tinted pill for passive states.
    @ViewBuilder func statusPill(_ rowPhase: ChatActivity.Phase, showCount: Bool, palette: ChatPalette) -> some View {
        let accent = palette.accent(rowPhase)
        let fg = rowPhase.isUrgent ? palette.pillInk : accent
        let bg = rowPhase.isUrgent ? accent : accent.opacity(palette.dark ? 0.20 : 0.14)
        HStack(spacing: 4) {
            Image(systemName: rowPhase.symbol)
                .font(.system(size: 11, weight: .bold))
            Text(rowPhase.label)
                .font(.system(size: 12.5, weight: .bold))
            if showCount {
                Text("\(count)")
                    .font(.system(size: 12.5, weight: .bold))
                    .monospacedDigit()
                    .opacity(0.85)
            }
        }
        .foregroundStyle(fg)
        .lineLimit(1)
        .fixedSize()
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(Capsule().fill(bg))
    }

    @ViewBuilder func heroTrailing(palette: ChatPalette) -> some View {
        if let first = rows.first, first.phase == .running && first.since > 0 {
            timer(first.since, font: .system(size: 22, weight: .semibold), color: palette.accent(.running))
                .frame(maxWidth: 78, alignment: .trailing)
        } else {
            statusPill(phase, showCount: count > 1, palette: palette)
        }
    }

    @ViewBuilder func secondaryContent(_ row: ChatActivity.Row, palette: ChatPalette) -> some View {
        HStack(spacing: 8) {
            if let rowURL = attributes.url(row.id) {
                Link(destination: rowURL) {
                    HStack(spacing: 6) {
                        Image(systemName: row.phase.symbol)
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(palette.accent(row.phase))
                            .accessibilityHidden(true)
                        Text(title(for: row))
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(palette.secondary)
                            .privacySensitive(row.title != nil)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .layoutPriority(1)
                        Spacer(minLength: 4)
                        if row.phase == .running && row.since > 0 {
                            timer(row.since, font: .system(size: 13.5, weight: .medium), color: palette.subtle)
                        } else {
                            Text(row.phase.label)
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(palette.accent(row.phase))
                                .lineLimit(1)
                                .fixedSize()
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
            }
            if rows.count > 2, let moreURL = attributes.url(attributes.group) {
                Rectangle()
                    .fill(palette.divider)
                    .frame(width: 0.5, height: 14)
                    .accessibilityHidden(true)
                Link(destination: moreURL) {
                    HStack(spacing: 2) {
                        Text(String(format: NSLocalizedString("more", comment: ""), rows.count - 2))
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .bold))
                            .opacity(0.75)
                    }
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(palette.ink.opacity(0.88))
                    .lineLimit(1)
                    .fixedSize()
                }
                .buttonStyle(.plain)
            }
        }
    }

    @ViewBuilder func expandedBottom(palette: ChatPalette) -> some View {
        if rows.count == 1, let only = rows.first, let rowURL = attributes.url(only.id) {
            Link(destination: rowURL) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Text(title(for: only))
                        .font(.system(size: 19, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .privacySensitive(only.title != nil)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .layoutPriority(1)
                    Spacer(minLength: 8)
                    if only.phase == .running {
                        Text(only.phase.label)
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(palette.accent(.running))
                            .lineLimit(1)
                            .fixedSize()
                    } else {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(palette.subtle)
                            .accessibilityHidden(true)
                    }
                }
                .padding(.horizontal, 6)
                .padding(.top, 4)
                .padding(.bottom, 6)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .dynamicTypeSize(...DynamicTypeSize.xxLarge)
        } else {
            VStack(spacing: 10) {
                if let first = rows.first, let firstURL = attributes.url(first.id) {
                    Link(destination: firstURL) {
                        HStack(alignment: .center, spacing: 8) {
                            Text(title(for: first))
                                .font(.system(size: 19, weight: .semibold))
                                .foregroundStyle(palette.ink)
                                .privacySensitive(first.title != nil)
                                .lineLimit(1)
                                .truncationMode(.middle)
                                .layoutPriority(1)
                            Spacer(minLength: 6)
                            Image(systemName: "chevron.right")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(palette.subtle)
                                .accessibilityHidden(true)
                        }
                        .padding(.horizontal, 6)
                        .padding(.top, 2)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityElement(children: .combine)
                }
                if rows.count > 1 {
                    secondaryContent(rows[1], palette: palette)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(Capsule().fill(palette.tonalBar))
                }
            }
            .dynamicTypeSize(...DynamicTypeSize.xxLarge)
        }
    }

    @ViewBuilder func compactTrailing(palette: ChatPalette) -> some View {
        let accent = palette.accent(phase)
        if phase == .running && rows.count == 1, let only = rows.first, only.since > 0 {
            timer(only.since, font: .system(size: 14, weight: .semibold), color: accent)
                .frame(maxWidth: 48, alignment: .trailing)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(summary))
        } else if phase.isUrgent {
            let compactBadge = HStack(spacing: 3) {
                Image(systemName: phase.symbol)
                    .font(.system(size: 10, weight: .bold))
                if rows.count > 1 {
                    Text("\(count)")
                        .font(.system(size: 11.5, weight: .bold))
                        .monospacedDigit()
                }
            }
            .foregroundStyle(palette.pillInk)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(Capsule().fill(accent))

            Group {
                if phase.label.count <= 3 {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 3) {
                            Text(phase.label)
                                .font(.system(size: 11.5, weight: .bold))
                                .fixedSize()
                            if rows.count > 1 {
                                Text("\(count)")
                                    .font(.system(size: 11.5, weight: .bold))
                                    .monospacedDigit()
                                    .opacity(0.85)
                                    .fixedSize()
                            }
                        }
                        .foregroundStyle(palette.pillInk)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(accent))

                        compactBadge
                    }
                } else {
                    compactBadge
                }
            }
            .lineLimit(1)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(summary))
        } else {
            HStack(spacing: 3) {
                Image(systemName: phase.symbol)
                    .font(.system(size: 11.5, weight: .semibold))
                if rows.count > 1 {
                    Text("\(count)")
                        .font(.system(size: 12.5, weight: .semibold))
                        .monospacedDigit()
                }
            }
            .foregroundStyle(accent)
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
        VStack(spacing: 0) {
            if let first = display.rows.first, let firstURL = display.attributes.url(first.id) {
                Link(destination: firstURL) {
                    HStack(spacing: 12) {
                        display.emblem(size: 36, ring: 1.75, palette: palette)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(display.title(for: first))
                                .font(.system(size: 17, weight: .semibold))
                                .foregroundStyle(palette.ink)
                                .privacySensitive(first.title != nil)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Text(first.phase == .running ? first.phase.label : display.appName)
                                .font(.system(size: 12.5, weight: .medium))
                                .foregroundStyle(first.phase == .running ? palette.accent(.running) : palette.subtle)
                                .lineLimit(1)
                        }
                        .layoutPriority(1)
                        Spacer(minLength: 8)
                        display.heroTrailing(palette: palette)
                    }
                    .padding(.horizontal, 18)
                    .padding(.top, 16)
                    .padding(.bottom, display.rows.count > 1 ? 14 : 16)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
            }
            if display.rows.count > 1 {
                display.secondaryContent(display.rows[1], palette: palette)
                    .padding(.horizontal, 18)
                    .padding(.vertical, 12)
                    .background(palette.footerBand)
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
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
                    display.emblem(size: 30, ring: 1.75, palette: islandPalette)
                        .padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    display.heroTrailing(palette: islandPalette)
                        .padding(.trailing, 4)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    display.expandedBottom(palette: islandPalette)
                }
            } compactLeading: {
                display.emblem(size: 22, ring: 1.75, palette: islandPalette)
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
