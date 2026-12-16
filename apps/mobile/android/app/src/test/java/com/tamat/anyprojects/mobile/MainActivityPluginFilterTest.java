package com.tamat.anyprojects.mobile;

import static org.junit.Assert.*;

import com.capacitorjs.plugins.app.AppPlugin;
import com.capacitorjs.plugins.pushnotifications.PushNotificationsPlugin;
import com.getcapacitor.Plugin;
import java.util.Arrays;
import java.util.List;
import org.junit.Test;

public class MainActivityPluginFilterTest {

    @Test
    public void replacePushNotificationsPluginSwapsFirebasePluginForSafeFallback() {
        List<Class<? extends Plugin>> input = Arrays.asList(
            AppPlugin.class,
            PushNotificationsPlugin.class
        );

        List<Class<? extends Plugin>> result = MainActivity.replacePushNotificationsPlugin(input);

        assertEquals(2, result.size());
        assertTrue(result.contains(AppPlugin.class));
        assertFalse(result.contains(PushNotificationsPlugin.class));
        assertTrue(result.contains(DisabledPushNotificationsPlugin.class));
    }
}
