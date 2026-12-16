package dev.mbui;

import android.content.ComponentName;
import android.content.Context;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.os.Build;
import dev.invar.Host;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * The app's icon on Android: the native half of sfbase's app_icon_choice.pion, asked through
 * stillfail_app_icon_android.c ({@code appIcon.state}, {@code appIcon.set}) and saying what it made of a change on the
 * {@code app_icon} channel ({@link #said}). The icons are the launcher entries monoid's APKs carry
 * ({@code dev.mbui.AppIcon<id>}, activity aliases of the app's activity, off at first: scripts/android-pion.sh puts them
 * in monoid's variants alone, however many pion/app/assets/app-icons/icons.json lists); the default is
 * {@code dev.mbui.MainActivity}'s, the entry installed apps had, its links and sign-in's way back on another alias that
 * is never turned off. One icon is the launcher's at a time: the one chosen turned on, the rest off, in one change where
 * the system takes several at once (Android 13's {@code setComponentEnabledSettings}), else the one chosen first, so
 * the app always has an entry in the launcher. {@code DONT_KILL_APP}: the app goes on as it is. What the launcher shows
 * is the system's to keep across restarts and updates.
 */
final class AppIcons {
    private AppIcons() {}

    /** What is said on the {@code app_icon} channel: its JSON (UTF-8). */
    static native void said(byte[] json);

    private static final String PREFIX = "dev.mbui.AppIcon";
    private static final String DEFAULT = "dev.mbui.MainActivity";

    private static Context context() {
        StillfailApp app = StillfailApp.app;
        if (app != null) return app;
        return Host.activity();
    }

    /** The icons' ids, as the APK's aliases name them, sorted. */
    private static List<String> ids(Context c) {
        List<String> out = new ArrayList<>();
        try {
            PackageInfo info = c.getPackageManager().getPackageInfo(c.getPackageName(),
                    PackageManager.GET_ACTIVITIES | PackageManager.MATCH_DISABLED_COMPONENTS);
            if (info.activities != null) {
                for (ActivityInfo a : info.activities) {
                    if (a.name != null && a.name.startsWith(PREFIX) && a.name.length() > PREFIX.length()) {
                        out.add(a.name.substring(PREFIX.length()));
                    }
                }
            }
        } catch (PackageManager.NameNotFoundException e) {
            return out;
        }
        Collections.sort(out);
        return out;
    }

    private static boolean on(PackageManager pm, ComponentName c, boolean byDefault) {
        int s = pm.getComponentEnabledSetting(c);
        if (s == PackageManager.COMPONENT_ENABLED_STATE_DEFAULT) return byDefault;
        return s == PackageManager.COMPONENT_ENABLED_STATE_ENABLED;
    }

    /** The one the launcher shows ("" the default's). */
    private static String current(Context c, List<String> ids) {
        PackageManager pm = c.getPackageManager();
        for (String id : ids) {
            if (on(pm, new ComponentName(c, PREFIX + id), false)) return id;
        }
        return "";
    }

    /** {@code appIcon.state}: what the app is offered ("" none: still.fail's APKs). */
    static String state() {
        Context c = context();
        if (c == null) return "";
        List<String> ids = ids(c);
        if (ids.isEmpty()) return "";
        try {
            JSONObject o = new JSONObject();
            o.put("icons", new JSONArray(ids));
            o.put("current", current(c, ids));
            o.put("way", "launcher");
            o.put("face", c.getPackageName().endsWith(".beta") ? "beta" : "stable");
            return o.toString();
        } catch (Exception e) {
            return "";
        }
    }

    private static void tell(String current, String error) {
        try {
            JSONObject o = new JSONObject();
            o.put("current", current);
            if (error != null) o.put("error", error);
            said(o.toString().getBytes(StandardCharsets.UTF_8));
        } catch (Throwable e) {
            // (nothing to say it with: the app reads the state again as its page shows)
        }
    }

    /** {@code appIcon.set <id>} ("" the default's): turned on, the rest off, on a thread of its own. */
    static void set(String id) {
        Context c = context();
        if (c == null) {
            tell("", "unbound");
            return;
        }
        try {
            new Thread(() -> {
                try {
                    change(c, id);
                } catch (Throwable e) {
                    // (whatever failed: the app reads the icon again, as it was, and may ask again)
                    tell("", e.getClass().getSimpleName());
                }
            }, "app-icon").start();
        } catch (Throwable e) {
            tell("", e.getClass().getSimpleName());
        }
    }

    private static void change(Context c, String id) {
        List<String> ids = ids(c);
        String before = current(c, ids);
        if (ids.isEmpty() || (!id.isEmpty() && !ids.contains(id))) {
            tell(before, "unknown");
            return;
        }
        PackageManager pm = c.getPackageManager();
        ComponentName want = new ComponentName(c, id.isEmpty() ? DEFAULT : PREFIX + id);
        List<ComponentName> off = new ArrayList<>();
        if (!id.isEmpty()) off.add(new ComponentName(c, DEFAULT));
        for (String other : ids) {
            if (!other.equals(id)) off.add(new ComponentName(c, PREFIX + other));
        }
        int flags = PackageManager.DONT_KILL_APP;
        try {
            if (Build.VERSION.SDK_INT >= 33) {
                List<PackageManager.ComponentEnabledSetting> all = new ArrayList<>();
                all.add(new PackageManager.ComponentEnabledSetting(want,
                        id.isEmpty() ? PackageManager.COMPONENT_ENABLED_STATE_DEFAULT
                                     : PackageManager.COMPONENT_ENABLED_STATE_ENABLED, flags));
                for (ComponentName o : off) {
                    all.add(new PackageManager.ComponentEnabledSetting(o,
                            o.getClassName().equals(DEFAULT) ? PackageManager.COMPONENT_ENABLED_STATE_DISABLED
                                                             : PackageManager.COMPONENT_ENABLED_STATE_DEFAULT, flags));
                }
                pm.setComponentEnabledSettings(all);
            } else {
                // (the one chosen first: never a moment with no entry in the launcher)
                pm.setComponentEnabledSetting(want, id.isEmpty() ? PackageManager.COMPONENT_ENABLED_STATE_DEFAULT
                                                                 : PackageManager.COMPONENT_ENABLED_STATE_ENABLED, flags);
                for (ComponentName o : off) {
                    pm.setComponentEnabledSetting(o, o.getClassName().equals(DEFAULT)
                            ? PackageManager.COMPONENT_ENABLED_STATE_DISABLED
                            : PackageManager.COMPONENT_ENABLED_STATE_DEFAULT, flags);
                }
            }
        } catch (RuntimeException e) {
            tell(current(c, ids), e.getClass().getSimpleName());
            return;
        }
        String now = current(c, ids);
        tell(now, now.equals(id) ? null : "unchanged");
    }
}
