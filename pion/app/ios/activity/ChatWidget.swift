import ActivityKit
import SwiftUI
import WidgetKit

private extension ChatActivity.Phase {
    var label: String { NSLocalizedString(rawValue, comment: "Chat state") }
    var symbol: String {
        switch self {
        case .approval: "checkmark.shield"
        case .reply: "bubble.left"
        case .attention: "exclamationmark.bubble"
        case .failed: "exclamationmark.triangle"
        case .running: "clock"
        case .unavailable: "wifi.slash"
        case .done: "checkmark.circle"
        }
    }
    var tint: Color {
        switch self {
        case .approval, .reply, .attention: .orange
        case .failed: .red
        case .running: .cyan
        case .unavailable: .secondary
        case .done: .green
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
    var compact: String { "\(phase.label) \(count)" }
    var summary: String {
        let key = "summary." + phase.rawValue
        let single = key + ".one"
        if count == 1 {
            let text = NSLocalizedString(single, comment: "")
            if text != single { return text }
        }
        return String(format: NSLocalizedString(key, comment: ""), count)
    }
    var appName: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "" }

    var icon: some View {
        Image("ChatMark").resizable().frame(width: 19, height: 19)
            .clipShape(RoundedRectangle(cornerRadius: 4)).accessibilityLabel(Text(appName))
    }

    var status: some View {
        Text(summary).font(.subheadline.bold()).foregroundStyle(phase.tint).lineLimit(1)
            .minimumScaleFactor(0.7)
    }

    @ViewBuilder func line(_ row: ChatActivity.Row) -> some View {
        HStack(spacing: 8) {
            Image(systemName: row.phase.symbol).frame(width: 18)
                .foregroundStyle(row.phase.tint).accessibilityHidden(true)
            Text(row.title ?? String(format: NSLocalizedString("chat", comment: ""), row.number))
                .privacySensitive(row.title != nil).fontWeight(.medium).lineLimit(1).truncationMode(.middle)
            Spacer(minLength: 3)
            if row.phase == .running && row.since > 0 {
                HStack(spacing: 4) {
                    Text(row.phase.label).lineLimit(1).minimumScaleFactor(0.75)
                    Text(Date(timeIntervalSince1970: Double(row.since) / 1000), style: .timer)
                        .monospacedDigit().lineLimit(1).minimumScaleFactor(0.8)
                        .frame(width: 56, alignment: .trailing)
                        .multilineTextAlignment(.trailing)
                }
                .foregroundStyle(row.phase.tint).layoutPriority(1)
            } else {
                Text(row.phase.label).font(.subheadline).foregroundStyle(row.phase.tint)
                    .lineLimit(1).minimumScaleFactor(0.7).layoutPriority(1)
            }
        }
        .font(.subheadline).frame(minHeight: 32)
        .contentShape(Rectangle()).accessibilityElement(children: .combine)
    }

    var list: some View {
        VStack(spacing: 2) {
            ForEach(rows.prefix(2)) { row in
                if let url = attributes.url(row.id) {
                    if row.id != rows.first?.id { Divider() }
                    Link(destination: url) { line(row) }.buttonStyle(.plain)
                }
            }
            if rows.count > 2, let url = attributes.url(attributes.group) {
                Link(String(format: NSLocalizedString("more", comment: ""), rows.count - 2), destination: url)
                    .font(.caption.bold()).padding(.trailing, 14).padding(.bottom, 2)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
    }
}

@main
struct ChatWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ChatActivity.self) { context in
            let display = ChatDisplay(context)
            VStack(spacing: 4) {
                HStack {
                    display.icon
                    Text(display.appName).font(.subheadline.bold())
                    Spacer()
                    display.status
                }
                display.list
            }
            .padding(.vertical, 12).padding(.horizontal, 16)
            .widgetURL(display.url)
        } dynamicIsland: { context in
            let display = ChatDisplay(context)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 5) {
                        display.icon
                        Text(display.appName).font(.caption.bold())
                    }
                    .padding(.leading, 8)
                }
                DynamicIslandExpandedRegion(.trailing) { display.status.padding(.trailing, 10) }
                DynamicIslandExpandedRegion(.bottom) { display.list }
            } compactLeading: {
                display.icon
            } compactTrailing: {
                ViewThatFits(in: .horizontal) {
                    Text(display.compact).fixedSize()
                    Label(String(display.count), systemImage: display.phase.symbol).labelStyle(.titleAndIcon)
                }
                .font(.caption.bold()).lineLimit(1).foregroundStyle(display.phase.tint)
                .accessibilityElement(children: .ignore).accessibilityLabel(Text(display.summary))
            } minimal: {
                Image(systemName: display.phase.symbol)
                    .foregroundStyle(display.phase.tint).accessibilityLabel(Text(display.summary))
            }
            .widgetURL(display.url)
            .keylineTint(display.phase.tint)
        }
    }
}
