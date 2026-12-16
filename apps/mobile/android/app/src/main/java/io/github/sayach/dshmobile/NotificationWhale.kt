package io.github.sayach.dshmobile

import android.content.Context
import android.content.res.Configuration
import android.content.res.Resources
import android.graphics.drawable.Drawable
import android.graphics.drawable.Icon

/** Notification artwork follows SystemUI even when an Activity forces the App theme. */
internal object NotificationWhale {
    fun icon(context: Context): Icon = Icon.createWithResource(context, artworkResource(systemUiMode()))

    fun drawable(context: Context): Drawable = requireNotNull(context.getDrawable(artworkResource(systemUiMode())))

    internal fun artworkResource(systemUiMode: Int): Int =
        if (systemUiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES) {
            R.drawable.ic_notification_whale_night
        } else {
            R.drawable.ic_notification_whale_day
        }

    private fun systemUiMode(): Int = Resources.getSystem().configuration.uiMode
}
