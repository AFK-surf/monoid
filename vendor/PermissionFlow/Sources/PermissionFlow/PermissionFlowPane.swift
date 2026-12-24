#if os(macOS)
import Foundation
import SystemSettingsKit

@available(macOS 13.0, *)
public enum PermissionFlowPane: String, CaseIterable, Codable, Sendable {
    /// App Management permissions list.
    case appManagement
    /// Accessibility permissions list.
    ///
    /// System Settings labels this page "Accessibility" before macOS 27,
    /// "Device Control and Data Access" on macOS 27.0 through 27.2, and
    /// "System & App Protection Override" on macOS 27.3 and later.
    /// The deeplink remains `Privacy_Accessibility`.
    case accessibility
    /// Bluetooth permissions list.
    case bluetooth
    /// Calendars permissions list.
    ///
    /// Requires calendar usage description keys in the host `Info.plist`.
    /// Does not use the floating drag panel; opens System Settings only.
    case calendars
    /// Camera permissions list.
    ///
    /// Requires `NSCameraUsageDescription` in the host `Info.plist`.
    /// Does not use the floating drag panel; opens System Settings only.
    case camera
    /// Developer Tools permissions list.
    case developerTools
    /// Full Disk Access permissions list.
    case fullDiskAccess
    /// Input Monitoring permissions list.
    case inputMonitoring
    /// Media & Apple Music permissions list.
    case mediaAppleMusic
    /// Microphone permissions list.
    case microphone
    /// Reminders permissions list.
    ///
    /// Requires reminders usage description keys in the host `Info.plist`.
    /// Does not use the floating drag panel; opens System Settings only.
    case reminders
    /// Screen Recording permissions list.
    case screenRecording

    /// The matching typed Privacy & Security anchor in SystemSettingsKit.
    public var privacyAnchor: PrivacySecurityAnchor {
        switch self {
        case .appManagement: .privacyAppBundles
        case .accessibility: .privacyAccessibility
        case .bluetooth: .privacyBluetooth
        case .calendars: .privacyCalendars
        case .camera: .privacyCamera
        case .developerTools: .privacyDevTools
        case .fullDiskAccess: .privacyAllFiles
        case .inputMonitoring: .privacyListenEvent
        case .mediaAppleMusic: .privacyMedia
        case .microphone: .privacyMicrophone
        case .reminders: .privacyReminders
        case .screenRecording: .privacyScreenCapture
        }
    }

    /// Whether this pane supports the floating authorization guide.
    public var supportsFloatingAuthorizationPanel: Bool {
        switch self {
        case .calendars, .camera, .microphone, .reminders:
            false
        default:
            true
        }
    }

    struct PickerGuide {
        /// stillfail: a line of the text with its key and what it says without the host's words.
        struct Words {
            let key: String
            let fallback: String
        }

        let key: String
        let fallback: String
        /// stillfail: what the steps are for, and what to do where the app is in no list; none on a pane the host never asks.
        var title: Words?
        var missing: Words?

        /// stillfail: the text's lines, each a step a person does; they are numbered where there are several.
        func steps(appName: String, localeIdentifier: String?) -> [AttributedString] {
            PermissionFlowLocalizer.string(key, defaultValue: fallback, localeIdentifier: localeIdentifier)
                .split(separator: "\n")
                .map { Self.text(String($0), appName: appName) }
        }

        func text(_ words: Words, appName: String, localeIdentifier: String?) -> AttributedString {
            Self.text(
                PermissionFlowLocalizer.string(words.key, defaultValue: words.fallback, localeIdentifier: localeIdentifier),
                appName: appName
            )
        }

        private static func text(_ line: String, appName: String) -> AttributedString {
            // stillfail: the words mark the button to press (`**`); the name is put in after, so none of it is markup.
            var text = (try? AttributedString(
                markdown: line,
                options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
            )) ?? AttributedString(line)
            // Insert the literal name at the placeholder, even when the same
            // word occurs in the pane title or the name contains Markdown.
            if let placeholder = text.range(of: "%@") {
                var name = AttributedString(appName)
                name.inlinePresentationIntent = .stronglyEmphasized
                text.replaceSubrange(placeholder, with: name)
            }
            return text
        }
    }

    /// A nil result keeps the existing panel behavior. Keep the version
    /// boundary here so we can narrow it if Settings restores drag support.
    func pickerGuide(
        operatingSystemVersion version: OperatingSystemVersion = ProcessInfo.processInfo.operatingSystemVersion
    ) -> PickerGuide? {
        guard (version.majorVersion, version.minorVersion) >= (27, 3) else { return nil }

        switch self {
        case .appManagement:
            return PickerGuide(
                key: "permission_flow.picker.app_management",
                fallback: "Turn on %@ in App Management. If it’s missing, click + to add it."
            )
        case .accessibility:
            return PickerGuide(
                key: "permission_flow.picker.accessibility",
                fallback: """
                    Click +, then choose %@ under “Recently Requested”.
                    Click **Override System Protections**, not “Choose Apps”.
                    Click OK on each warning, then the Allow button at the bottom, and enter your password.
                    """,
                title: .init(key: "permission_flow.picker.accessibility.title", fallback: "Let %@ control this Mac"),
                missing: .init(
                    key: "permission_flow.picker.accessibility.missing",
                    fallback: "Not listed? Click “Choose App…” and drag this into the chooser:"
                )
            )
        case .bluetooth:
            return PickerGuide(
                key: "permission_flow.picker.bluetooth",
                fallback: "Turn on %@ in Bluetooth. If it’s missing, click + to add it."
            )
        case .developerTools:
            return PickerGuide(
                key: "permission_flow.picker.developer_tools",
                fallback: "Turn on %@ in Developer Tools. If it’s missing, click + to add it."
            )
        case .fullDiskAccess:
            return PickerGuide(
                key: "permission_flow.picker.full_disk_access",
                fallback: "Open Full Disk Access if needed. Select %@ or click + to add it."
            )
        case .inputMonitoring:
            return PickerGuide(
                key: "permission_flow.picker.input_monitoring",
                fallback: "Turn on %@ in Input Monitoring. If it’s missing, click + to add it."
            )
        case .mediaAppleMusic:
            return PickerGuide(
                key: "permission_flow.picker.media_apple_music",
                fallback: "Turn on %@ in Media & Apple Music. If it’s missing, click + to add it."
            )
        case .screenRecording:
            return PickerGuide(
                key: "permission_flow.picker.screen_recording",
                fallback: """
                    If macOS shows a message, click “Open System Settings”.
                    Turn on %@ in the upper list, and enter your password if asked.
                    If macOS asks to quit the app, click “Later”.
                    """,
                title: .init(key: "permission_flow.picker.screen_recording.title", fallback: "Let %@ record this screen"),
                missing: .init(
                    key: "permission_flow.picker.screen_recording.missing",
                    fallback: "Not listed? Click + under the upper list and drag this into the chooser:"
                )
            )
        default:
            return nil
        }
    }

    /// Deep link to the corresponding page inside System Settings.
    public var settingsURL: URL {
        SystemSettingsDestination.privacy(anchor: privacyAnchor).url
    }

    /// Whether System Settings labels the Accessibility privacy page
    /// "Device Control and Data Access".
    ///
    /// That label is used on macOS 27.0 through 27.2. macOS 27.3 and later
    /// use "System & App Protection Override". The settings URL and
    /// `Privacy_Accessibility` anchor did not change.
    static func usesDeviceControlAndDataAccessTitle(
        operatingSystemVersion: OperatingSystemVersion = ProcessInfo.processInfo.operatingSystemVersion
    ) -> Bool {
        PermissionFlowResources.accessibilityName(operatingSystemVersion: operatingSystemVersion)
            == PermissionFlowResources.deviceControlAndDataAccessNameKey
    }

    /// Returns the localized permission name for the requested locale.
    func localizedTitle(
        localeIdentifier: String?,
        operatingSystemVersion: OperatingSystemVersion = ProcessInfo.processInfo.operatingSystemVersion
    ) -> String {
        switch self {
        case .appManagement:
            return PermissionFlowLocalizer.string(
                "permission_flow.pane.app_management",
                defaultValue: "App Management",
                localeIdentifier: localeIdentifier
            )
        case .accessibility:
            let nameKey = PermissionFlowResources.accessibilityName(
                operatingSystemVersion: operatingSystemVersion
            )
            // stillfail: a host that names no page of macOS 27's still has its own word for Accessibility.
            let defaultValue = PermissionFlowLocalizer.string(
                PermissionFlowResources.accessibilityNameKey,
                defaultValue: Self.accessibilityTitleDefault(for: nameKey),
                localeIdentifier: localeIdentifier
            )
            return PermissionFlowLocalizer.string(
                nameKey,
                defaultValue: defaultValue,
                localeIdentifier: localeIdentifier
            )
        case .bluetooth:
            return PermissionFlowLocalizer.string(
                "permission_flow.pane.bluetooth",
                defaultValue: "Bluetooth",
                localeIdentifier: localeIdentifier
            )
        case .calendars:
            return PermissionFlowLocalizer.string(
                "permission_flow.pane.calendars",
                defaultValue: "Calendars",
                localeIdentifier: localeIdentifier
            )
        case .camera:
            return PermissionFlowLocalizer.string(
                "permission_flow.pane.camera",
                defaultValue: "Camera",
                localeIdentifier: localeIdentifier
            )
        case .developerTools:
            return PermissionFlowLocalizer.string(
                "permission_flow.pane.developer_tools",
                defaultValue: "Developer Tools",
                localeIdentifier: localeIdentifier
            )
        case .fullDiskAccess:
            return PermissionFlowLocalizer.string(
                "permission_flow.pane.full_disk_access",
                defaultValue: "Full Disk Access",
                localeIdentifier: localeIdentifier
            )
        case .inputMonitoring:
            return PermissionFlowLocalizer.string(
                "permission_flow.pane.input_monitoring",
                defaultValue: "Input Monitoring",
                localeIdentifier: localeIdentifier
            )
        case .mediaAppleMusic:
            return PermissionFlowLocalizer.string(
                "permission_flow.pane.media_apple_music",
                defaultValue: "Media & Apple Music",
                localeIdentifier: localeIdentifier
            )
        case .microphone:
            return PermissionFlowLocalizer.string(
                "permission_flow.pane.microphone",
                defaultValue: "Microphone",
                localeIdentifier: localeIdentifier
            )
        case .reminders:
            return PermissionFlowLocalizer.string(
                "permission_flow.pane.reminders",
                defaultValue: "Reminders",
                localeIdentifier: localeIdentifier
            )
        case .screenRecording:
            return PermissionFlowLocalizer.string(
                "permission_flow.pane.screen_recording",
                defaultValue: "Screen Recording",
                localeIdentifier: localeIdentifier
            )
        }
    }

    private static func accessibilityTitleDefault(for nameKey: String) -> String {
        switch nameKey {
        case PermissionFlowResources.systemAndAppProtectionOverrideNameKey:
            "System & App Protection Override"
        case PermissionFlowResources.deviceControlAndDataAccessNameKey:
            "Device Control and Data Access"
        default:
            "Accessibility"
        }
    }
}
#endif
