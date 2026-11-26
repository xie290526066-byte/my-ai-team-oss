package com.myaiteam.shell

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (action != Intent.ACTION_BOOT_COMPLETED && action != Intent.ACTION_MY_PACKAGE_REPLACED) {
            return
        }
        val store = ConfigStore(context)
        if (!store.pushEnabled || !store.hasValidConfig()) return
        // Guard against Android 12+/15 ForegroundServiceStartNotAllowedException under OEM/Doze restrictions
        runCatching {
            PushForegroundService.start(context.applicationContext)
        }
    }
}
