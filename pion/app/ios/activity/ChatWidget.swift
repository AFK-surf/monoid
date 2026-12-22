import ActivityKit
import SwiftUI
import WidgetKit

private extension ChatActivity.Phase {
    var label: String { NSLocalizedString(rawValue, comment: "Chat state") }

    var symbol: String {
        switch self {
        case .approval: "hand.raised.fill"
        case .reply: "bubble.left.fill"
        case .attention: "exclamationmark.bubble.fill"
        case .failed: "exclamationmark.triangle.fill"
        case .running: "timer"
        case .unavailable: "wifi.slash"
        case .done: "checkmark.circle.fill"
        }
    }
}

/// Exact Monoid semantic tokens (`pion/ui/packages/sf/src/00_init_order.pion`) for OLED Island and Lock Screen.
private struct ChatPalette {
    let dark: Bool

    var ink: Color {
        dark ? Color(red: 0.953, green: 0.961, blue: 0.973) : Color(red: 0.086, green: 0.094, blue: 0.110)
    }

    var secondary: Color {
        dark ? Color(red: 0.741, green: 0.769, blue: 0.824) : Color(red: 0.243, green: 0.263, blue: 0.302)
    }

    var subtle: Color {
        dark ? Color(red: 0.557, green: 0.588, blue: 0.643) : Color(red: 0.345, green: 0.369, blue: 0.416)
    }

    var hairline: Color {
        dark ? Color.white.opacity(0.14) : Color.black.opacity(0.11)
    }

    var markEye: Color {
        dark ? Color(red: 0.953, green: 0.961, blue: 0.973) : Color(red: 0.110, green: 0.114, blue: 0.125)
    }

    var markCheek: Color {
        dark ? Color(red: 0.965, green: 0.737, blue: 0.624) : Color(red: 0.855, green: 0.525, blue: 0.376)
    }

    func accent(_ phase: ChatActivity.Phase) -> Color {
        switch phase {
        case .approval:
            dark ? Color(red: 0.898, green: 0.455, blue: 0.302) : Color(red: 0.722, green: 0.231, blue: 0.071)
        case .reply, .attention:
            dark ? Color(red: 0.933, green: 0.667, blue: 0.267) : Color(red: 0.604, green: 0.341, blue: 0.000)
        case .failed:
            dark ? Color(red: 0.996, green: 0.616, blue: 0.549) : Color(red: 0.761, green: 0.122, blue: 0.082)
        case .running:
            dark ? Color(red: 0.557, green: 0.722, blue: 0.996) : Color(red: 0.114, green: 0.353, blue: 0.780)
        case .done:
            dark ? Color(red: 0.361, green: 0.753, blue: 0.541) : Color(red: 0.090, green: 0.431, blue: 0.259)
        case .unavailable:
            dark ? Color(red: 0.557, green: 0.588, blue: 0.643) : Color(red: 0.333, green: 0.357, blue: 0.400)
        }
    }
}

/// Containerless Monoid face foreground (official `design/brand/make.py` eye and cheek geometry).
private struct MonoidFaceMark: View {
    let width: CGFloat
    let palette: ChatPalette

    var body: some View {
        let u = width / 72.0
        let height = 34.6 * u
        ZStack(alignment: .topLeading) {
            Circle()
                .fill(palette.markEye)
                .frame(width: 13.2 * u, height: 13.2 * u)
                .offset(x: 11.8 * u, y: 0)
            Circle()
                .fill(palette.markEye)
                .frame(width: 13.2 * u, height: 13.2 * u)
                .offset(x: 47.0 * u, y: 0)
            Capsule()
                .fill(palette.markCheek)
                .frame(width: 14.4 * u, height: 7.8 * u)
                .offset(x: 0, y: 26.8 * u)
            Capsule()
                .fill(palette.markCheek)
                .frame(width: 14.4 * u, height: 7.8 * u)
                .offset(x: 57.6 * u, y: 26.8 * u)
        }
        .frame(width: width, height: height, alignment: .topLeading)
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

    func mark(width: CGFloat, palette: ChatPalette) -> some View {
        MonoidFaceMark(width: width, palette: palette)
            .accessibilityLabel(Text(appName))
    }

    @ViewBuilder func timer(_ since: Int64, font: Font, color: Color) -> some View {
        Text(Date(timeIntervalSince1970: Double(since) / 1000), style: .timer)
            .font(font)
            .monospacedDigit()
            .foregroundStyle(color)
            .lineLimit(1)
            .multilineTextAlignment(.trailing)
    }

    /// Per-row status indicator (plain typographic color, never a solid button).
    @ViewBuilder func rowStatus(_ row: ChatActivity.Row, prominent: Bool, palette: ChatPalette) -> some View {
        let accent = palette.accent(row.phase)
        if row.phase == .running && row.since > 0 {
            if prominent {
                timer(row.since, font: .title3.weight(.semibold), color: accent)
                    .minimumScaleFactor(0.8)
            } else {
                timer(row.since, font: .footnote.weight(.medium), color: palette.subtle)
                    .minimumScaleFactor(0.85)
            }
        } else {
            HStack(spacing: 4) {
                if prominent {
                    Image(systemName: row.phase.symbol)
                        .font(.caption.weight(.semibold))
                        .accessibilityHidden(true)
                }
                Text(row.phase.label)
                    .font(prominent ? .subheadline.weight(.semibold) : .footnote.weight(.medium))
            }
            .foregroundStyle(prominent ? accent : palette.secondary)
            .lineLimit(1)
            .minimumScaleFactor(0.8)
            .fixedSize()
        }
    }

    /// Flat secondary row where each Link owns its full padding and hit target.
    @ViewBuilder func secondaryRow(
        _ row: ChatActivity.Row,
        palette: ChatPalette,
        leadingPadding: CGFloat,
        trailingPadding: CGFloat,
        bottomPadding: CGFloat,
        iconSlot: CGFloat,
        iconSpacing: CGFloat
    ) -> some View {
        HStack(spacing: 0) {
            if let rowURL = attributes.url(row.id) {
                Link(destination: rowURL) {
                    HStack(spacing: iconSpacing) {
                        Image(systemName: row.phase.symbol)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(row.phase == .running ? palette.accent(.running) : palette.subtle)
                            .frame(width: iconSlot, alignment: .center)
                            .accessibilityHidden(true)
                        Text(title(for: row))
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(palette.secondary)
                            .privacySensitive(row.title != nil)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Spacer(minLength: 6)
                        if row.phase == .running && row.since > 0 {
                            timer(row.since, font: .footnote.weight(.medium), color: palette.subtle)
                                .minimumScaleFactor(0.85)
                                .frame(maxWidth: 56, alignment: .trailing)
                                .layoutPriority(1)
                        } else {
                            rowStatus(row, prominent: false, palette: palette)
                                .layoutPriority(1)
                        }
                    }
                    .padding(.leading, leadingPadding)
                    .padding(.trailing, rows.count > 2 ? 10 : trailingPadding)
                    .padding(.top, 10)
                    .padding(.bottom, bottomPadding)
                    .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
                .accessibilityValue(Text(row.phase.label))
            }
            if rows.count > 2, let moreURL = attributes.url(attributes.group) {
                Rectangle()
                    .fill(palette.hairline)
                    .frame(width: 0.5, height: 14)
                    .accessibilityHidden(true)
                Link(destination: moreURL) {
                    HStack(spacing: 2) {
                        Text(String(format: NSLocalizedString("more", comment: ""), rows.count - 2))
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .opacity(0.7)
                    }
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(palette.subtle)
                    .lineLimit(1)
                    .fixedSize()
                    .padding(.leading, 10)
                    .padding(.trailing, trailingPadding)
                    .padding(.top, 10)
                    .padding(.bottom, bottomPadding)
                    .frame(minWidth: 48, minHeight: 40, alignment: .trailing)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    @ViewBuilder func expandedBottom(palette: ChatPalette) -> some View {
        VStack(spacing: 0) {
            if let first = rows.first, let firstURL = attributes.url(first.id) {
                Link(destination: firstURL) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(title(for: first))
                            .font(.headline.weight(.semibold))
                            .foregroundStyle(palette.ink)
                            .privacySensitive(first.title != nil)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .layoutPriority(1)
                        Spacer(minLength: 6)
                        if rows.count == 1 && first.phase == .running && first.since > 0 {
                            Text(first.phase.label)
                                .font(.footnote.weight(.medium))
                                .foregroundStyle(palette.accent(.running))
                                .lineLimit(1)
                                .fixedSize()
                        }
                    }
                    .padding(.horizontal, 6)
                    .padding(.top, 4)
                    .padding(.bottom, rows.count > 1 ? 10 : 6)
                    .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
            }
            if rows.count > 1 {
                Rectangle()
                    .fill(palette.hairline)
                    .frame(height: 0.5)
                    .padding(.horizontal, 6)
                    .accessibilityHidden(true)
                secondaryRow(
                    rows[1],
                    palette: palette,
                    leadingPadding: 6,
                    trailingPadding: 6,
                    bottomPadding: 10,
                    iconSlot: 16,
                    iconSpacing: 8
                )
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
    }

    @ViewBuilder func compactTrailingBody(limitedWidth: Bool, palette: ChatPalette) -> some View {
        let accent = palette.accent(phase)
        let symbolOnly = Image(systemName: phase.symbol)
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(accent)

        if limitedWidth {
            symbolOnly
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(summary))
        } else if phase == .running && rows.count == 1, let only = rows.first, only.since > 0 {
            timer(only.since, font: .system(size: 13.5, weight: .semibold), color: accent)
                .minimumScaleFactor(0.75)
                .frame(maxWidth: 58, alignment: .trailing)
                .accessibilityLabel(Text(summary))
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 3) {
                    Text(phase.label)
                        .font(.system(size: 12.5, weight: .semibold))
                        .fixedSize()
                    if rows.count > 1 {
                        Text("\(count)")
                            .font(.system(size: 12.5, weight: .semibold))
                            .monospacedDigit()
                            .opacity(0.82)
                            .fixedSize()
                    }
                }
                .foregroundStyle(accent)

                HStack(spacing: 3) {
                    Image(systemName: phase.symbol)
                        .font(.system(size: 11.5, weight: .semibold))
                    if rows.count > 1 {
                        Text("\(count)")
                            .font(.system(size: 12.5, weight: .semibold))
                            .monospacedDigit()
                            .fixedSize()
                    }
                }
                .foregroundStyle(accent)
                .fixedSize()

                symbolOnly
            }
            .frame(maxWidth: 62, alignment: .trailing)
            .lineLimit(1)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(summary))
        }
    }
}

private struct CompactTrailingView: View {
    let display: ChatDisplay
    let palette: ChatPalette

    var body: some View {
        if #available(iOS 27.0, *) {
            LimitedWidthCompactTrailing(display: display, palette: palette)
        } else {
            display.compactTrailingBody(limitedWidth: false, palette: palette)
        }
    }
}

@available(iOS 27.0, *)
private struct LimitedWidthCompactTrailing: View {
    @Environment(\.isDynamicIslandLimitedInWidth) private var limitedWidth
    let display: ChatDisplay
    let palette: ChatPalette

    var body: some View {
        display.compactTrailingBody(limitedWidth: limitedWidth, palette: palette)
    }
}

private struct LockScreenView: View {
    @Environment(\.colorScheme) private var colorScheme
    let display: ChatDisplay

    var body: some View {
        let palette = ChatPalette(dark: colorScheme == .dark)
        VStack(spacing: 0) {
            if let first = display.rows.first, let firstURL = display.attributes.url(first.id) {
                let hasSubtitle = first.phase == .running && first.since > 0
                Link(destination: firstURL) {
                    HStack(alignment: hasSubtitle ? .top : .center, spacing: 10) {
                        display.mark(width: 24, palette: palette)
                            .frame(width: 26, alignment: .center)
                            .padding(.top, hasSubtitle ? 5 : 0)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(display.title(for: first))
                                .font(.headline.weight(.semibold))
                                .foregroundStyle(palette.ink)
                                .privacySensitive(first.title != nil)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            if hasSubtitle {
                                Text(first.phase.label)
                                    .font(.footnote.weight(.medium))
                                    .foregroundStyle(palette.accent(.running))
                                    .lineLimit(1)
                            }
                        }
                        Spacer(minLength: 8)
                        display.rowStatus(first, prominent: true, palette: palette)
                            .frame(maxWidth: hasSubtitle ? 84 : nil, alignment: .trailing)
                            .layoutPriority(1)
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 14)
                    .padding(.bottom, display.rows.count > 1 ? 12 : 14)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
            }
            if display.rows.count > 1 {
                Rectangle()
                    .fill(palette.hairline)
                    .frame(height: 0.5)
                    .padding(.horizontal, 16)
                    .accessibilityHidden(true)
                display.secondaryRow(
                    display.rows[1],
                    palette: palette,
                    leadingPadding: 16,
                    trailingPadding: 16,
                    bottomPadding: 14,
                    iconSlot: 26,
                    iconSpacing: 10
                )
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
                    display.mark(width: 24, palette: islandPalette)
                        .padding(.leading, 6)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if let first = display.rows.first {
                        display.rowStatus(first, prominent: true, palette: islandPalette)
                            .padding(.trailing, 6)
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    display.expandedBottom(palette: islandPalette)
                }
            } compactLeading: {
                display.mark(width: 20, palette: islandPalette)
                    .frame(width: 22, height: 22)
            } compactTrailing: {
                CompactTrailingView(display: display, palette: islandPalette)
            } minimal: {
                Image(systemName: display.phase.symbol)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(islandPalette.accent(display.phase))
                    .accessibilityLabel(Text(display.appName))
                    .accessibilityValue(Text(display.summary))
            }
            .widgetURL(display.url)
            .keylineTint(islandPalette.accent(display.phase))
        }
    }
}
