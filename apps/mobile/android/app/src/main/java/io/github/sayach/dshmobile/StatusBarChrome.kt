package io.github.sayach.dshmobile

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.view.View
import android.view.Window

internal data class StatusBarDrawer(
    val color: Int,
    val fraction: Float,
    val scrimColor: Int,
    val leftFraction: Float = 0f,
)

/** Continue the page's two surfaces behind the system icons without moving WebView hit targets. */
internal class StatusBarBackdrop(context: Context) : View(context) {
    private val paint = Paint()
    private var drawer: StatusBarDrawer? = null
    private var insetLeft = 0
    private var insetRight = 0

    fun setHorizontalInsets(left: Int, right: Int) {
        if (insetLeft == left && insetRight == right) return
        insetLeft = left
        insetRight = right
        invalidate()
    }

    fun update(color: Int, drawer: StatusBarDrawer?) {
        setBackgroundColor(drawer?.scrimColor ?: color)
        this.drawer = drawer
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        val open = drawer ?: return
        val contentLeft = insetLeft.toFloat()
        val contentWidth = (width - insetLeft - insetRight).coerceAtLeast(0).toFloat()
        val start = if (open.leftFraction <= 0.001f) 0f else contentLeft + contentWidth * open.leftFraction
        val rightEdge = (open.leftFraction + open.fraction).coerceAtMost(1f)
        val end = if (rightEdge >= 0.999f) width.toFloat() else contentLeft + contentWidth * rightEdge
        if (end <= start) return
        paint.color = open.color
        canvas.drawRect(start, 0f, end, height.toFloat(), paint)
    }
}

/** Selects dark status-bar glyphs when the synchronized Web background is light. */
internal fun statusBarUsesDarkIcons(color: Int): Boolean {
    val red = color shr 16 and 0xff
    val green = color shr 8 and 0xff
    val blue = color and 0xff
    return red * 299 + green * 587 + blue * 114 >= 186_000
}

/** Matches status and navigation glyph contrast to the App-owned background strips. */
@Suppress("DEPRECATION")
internal fun applyStatusBarIconContrast(window: Window, color: Int, statusColor: Int = color) {
    val lightBars = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
    var flags = window.decorView.systemUiVisibility and lightBars.inv()
    if (statusBarUsesDarkIcons(statusColor)) flags = flags or View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
    if (statusBarUsesDarkIcons(color)) flags = flags or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
    window.decorView.systemUiVisibility = flags
}
