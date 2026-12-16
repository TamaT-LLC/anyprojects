package com.tamat.anyprojects.mobile;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Safe runtime stand-in for {@code PushNotificationsPlugin} when {@code google-services.json}
 * is absent and {@code FirebaseApp} is uninitialized.
 *
 * Prevents {@code FirebaseMessaging.getInstance()} from throwing an uncaught
 * {@code IllegalStateException} on the Capacitor bridge thread (which otherwise crashes
 * Android 12 and below on launch, and Android 13+ after notification permission is granted).
 */
@CapacitorPlugin(name = "PushNotifications")
public class DisabledPushNotificationsPlugin extends Plugin {

    private static final String DISABLED_MESSAGE =
        "Push notifications are unavailable because Firebase is not configured (missing google-services.json).";

    @Override
    @PluginMethod
    public void checkPermissions(PluginCall call) {
        JSObject result = new JSObject();
        result.put("receive", "denied");
        call.resolve(result);
    }

    @Override
    @PluginMethod
    public void requestPermissions(PluginCall call) {
        JSObject result = new JSObject();
        result.put("receive", "denied");
        call.resolve(result);
    }

    @PluginMethod
    public void register(PluginCall call) {
        JSObject error = new JSObject();
        error.put("error", DISABLED_MESSAGE);
        notifyListeners("registrationError", error, true);
        call.reject(DISABLED_MESSAGE);
    }

    @PluginMethod
    public void unregister(PluginCall call) {
        call.resolve();
    }

    @PluginMethod
    public void getDeliveredNotifications(PluginCall call) {
        JSObject result = new JSObject();
        result.put("notifications", new JSArray());
        call.resolve(result);
    }

    @PluginMethod
    public void removeDeliveredNotifications(PluginCall call) {
        call.resolve();
    }

    @PluginMethod
    public void removeAllDeliveredNotifications(PluginCall call) {
        call.resolve();
    }

    @PluginMethod
    public void createChannel(PluginCall call) {
        call.resolve();
    }

    @PluginMethod
    public void deleteChannel(PluginCall call) {
        call.resolve();
    }

    @PluginMethod
    public void listChannels(PluginCall call) {
        JSObject result = new JSObject();
        result.put("channels", new JSArray());
        call.resolve(result);
    }
}
