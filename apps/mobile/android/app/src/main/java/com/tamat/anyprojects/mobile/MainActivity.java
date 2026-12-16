package com.tamat.anyprojects.mobile;

import android.content.Context;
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

    @Override
    protected void load() {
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
