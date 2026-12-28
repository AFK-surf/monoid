import Foundation

/// stillfail: only the names' keys. The words are the host's (`PermissionFlowLocalizer.words`), so upstream's resource
/// bundle and its lookup are left out.
public enum PermissionFlowResources {
    /// Localization key for the Accessibility privacy page title on
    /// macOS versions before 27.
    public static let accessibilityNameKey = "permission_flow.pane.accessibility"

    /// Localization key for the Accessibility privacy page title on
    /// macOS 27.0 through 27.2, where System Settings labels the page
    /// "Device Control and Data Access".
    public static let deviceControlAndDataAccessNameKey = "permission_flow.pane.device_control_and_data_access"

    /// Localization key for the Accessibility privacy page title on
    /// macOS 27.3 and later, where System Settings labels the page
    /// "System & App Protection Override".
    public static let systemAndAppProtectionOverrideNameKey = "permission_flow.pane.system_and_app_protection_override"

    /// Localization key for the System Settings Accessibility page name.
    ///
    /// Returns `accessibilityNameKey` before macOS 27,
    /// `deviceControlAndDataAccessNameKey` on macOS 27.0 through 27.2,
    /// and `systemAndAppProtectionOverrideNameKey` on macOS 27.3 and later.
    /// The settings URL and `Privacy_Accessibility` anchor are unchanged.
    public static func accessibilityName(
        operatingSystemVersion: OperatingSystemVersion = ProcessInfo.processInfo.operatingSystemVersion
    ) -> String {
        if usesSystemAndAppProtectionOverrideTitle(operatingSystemVersion: operatingSystemVersion) {
            return systemAndAppProtectionOverrideNameKey
        }
        if operatingSystemVersion.majorVersion >= 27 {
            return deviceControlAndDataAccessNameKey
        }
        return accessibilityNameKey
    }

    /// Whether System Settings labels the former Accessibility privacy page
    /// "System & App Protection Override".
    ///
    /// The label starts in macOS 27.3. macOS 27.0 through 27.2 use
    /// "Device Control and Data Access". Earlier versions use "Accessibility".
    static func usesSystemAndAppProtectionOverrideTitle(
        operatingSystemVersion: OperatingSystemVersion
    ) -> Bool {
        if operatingSystemVersion.majorVersion > 27 {
            return true
        }
        return operatingSystemVersion.majorVersion == 27
            && operatingSystemVersion.minorVersion >= 3
    }
}
