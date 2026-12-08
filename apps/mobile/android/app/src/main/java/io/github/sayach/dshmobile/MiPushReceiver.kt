package io.github.sayach.dshmobile

import android.content.Context
import android.content.Intent
import com.xiaomi.mipush.sdk.ErrorCode
import com.xiaomi.mipush.sdk.MiPushClient
import com.xiaomi.mipush.sdk.MiPushCommandMessage
import com.xiaomi.mipush.sdk.MiPushMessage
import com.xiaomi.mipush.sdk.PushMessageReceiver

/**
 * MiPush entry point.
 *
 * Registration stays off until the build carries AppID/AppKey, so this receiver
 * is inert on a build without Xiaomi credentials. A pass-through message
 * carries the same bounded task snapshot as the polling API, so the widget and
 * the island are updated by exactly one code path.
 */
class MiPushReceiver : PushMessageReceiver() {
    override fun onReceiveRegisterResult(context: Context, message: MiPushCommandMessage) {
        val regId = message.commandArguments?.firstOrNull()
        if (message.command == MiPushClient.COMMAND_REGISTER &&
            message.resultCode == ErrorCode.SUCCESS.toLong() &&
            !regId.isNullOrEmpty()
        ) {
            // An opaque Xiaomi token, not a credential. The Host needs it to
            // target this installation once the server sender exists.
            context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
                .edit().putString(KEY_REG_ID, regId).apply()
        }
    }

    override fun onReceivePassThroughMessage(context: Context, message: MiPushMessage) {
        val content = message.content ?: return
        if (TaskProgressWidgetStore(context).save(content)) {
            TaskProgressWidgetUpdater.refreshAll(context)
            TaskProgressLiveUpdate.update(context)
        }
    }

    override fun onNotificationMessageClicked(context: Context, message: MiPushMessage) {
        context.startActivity(Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
        })
    }

    private companion object {
        const val PREFERENCES = "dsh_mobile_mipush"
        const val KEY_REG_ID = "regId"
    }
}
