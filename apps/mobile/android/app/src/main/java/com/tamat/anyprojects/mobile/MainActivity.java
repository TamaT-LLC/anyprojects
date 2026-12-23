package com.tamat.anyprojects.mobile;

import android.content.Context;
import android.content.Intent;
import android.provider.Settings;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginLoadException;
import com.getcapacitor.PluginManager;
import java.util.ArrayList;
import java.util.List;

public class MainActivity extends BridgeActivity {

    static final String PUSH_NOTIFICATIONS_PLUGIN_CLASS =
        "com.capacitorjs.plugins.pushnotifications.PushNotificationsPlugin";

    @CapacitorPlugin(name = "NotificationSettings")
    public static class NotificationSettingsPlugin extends Plugin {
        @PluginMethod
        public void open(PluginCall call) {
            Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
            try {
                getActivity().startActivity(intent);
                call.resolve();
            } catch (RuntimeException ex) {
                call.reject("Unable to open notification settings", ex);
            }
        }
    }

    @Override
    protected void load() {
        initialPlugins.add(NotificationSettingsPlugin.class);
        if (!isFirebaseConfigured()) {
            Logger.info(
                "Firebase is not configured (missing google-services.json); replacing PushNotificationsPlugin with safe no-op plugin."
            );
            try {
                List<Class<? extends Plugin>> discovered = new PluginManager(getAssets()).loadPluginClasses();
                bridgeBuilder.setPlugins(replacePushNotificationsPlugin(discovered));
            } catch (PluginLoadException ex) {
                Logger.error("Error filtering plugins without Firebase; registering safe push fallback.", ex);
                initialPlugins.add(DisabledPushNotificationsPlugin.class);
            }
        }
        super.load();
        bridge.setWebViewClient(new BridgeWebViewClient(bridge) {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // サブフレームの遷移は Capacitor の launchIntent に渡さない。
                if (!request.isForMainFrame()) return true;
                return super.shouldOverrideUrlLoading(view, request);
            }
        });
    }

    static List<Class<? extends Plugin>> replacePushNotificationsPlugin(
        List<Class<? extends Plugin>> discoveredPlugins
    ) {
        List<Class<? extends Plugin>> filtered = new ArrayList<>(discoveredPlugins.size() + 1);
        for (Class<? extends Plugin> pluginClass : discoveredPlugins) {
            if (
                !PUSH_NOTIFICATIONS_PLUGIN_CLASS.equals(pluginClass.getName()) &&
                !DisabledPushNotificationsPlugin.class.equals(pluginClass)
            ) {
                filtered.add(pluginClass);
            }
        }
        filtered.add(DisabledPushNotificationsPlugin.class);
        return filtered;
    }

    private boolean isFirebaseConfigured() {
        int googleAppIdRes = getResources().getIdentifier("google_app_id", "string", getPackageName());
        if (googleAppIdRes == 0) {
            return false;
        }
        try {
            Class<?> firebaseAppClass = Class.forName("com.google.firebase.FirebaseApp");
            Object apps = firebaseAppClass
                .getMethod("getApps", Context.class)
                .invoke(null, getApplicationContext());
            return apps instanceof List<?> && !((List<?>) apps).isEmpty();
        } catch (Exception ex) {
            Logger.warn("Unable to inspect FirebaseApp initialization state: " + ex.getMessage());
            return false;
        }
    }
}
