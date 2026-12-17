package io.github.sayach.dshmobile

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Explicit, private deleteIntent target shared by both island publishers. */
class TaskIslandDismissReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_DISMISSED) return
        val token = intent.getStringExtra("token") ?: return
        val fingerprint = intent.getStringExtra("content") ?: return
        TaskProgressLiveUpdate.onDismissed(context, token, fingerprint)
    }

    companion object {
        const val ACTION_DISMISSED = "io.github.sayach.dshmobile.TASK_ISLAND_DISMISSED"
    }
}
