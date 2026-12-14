package dev.jubarte.waterdrop

import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat

/** Android ranks this target alongside other Direct Share suggestions. */
object PcShareShortcut {
    private const val ID = "paired-pc"

    fun sync(context: Context, name: String?) {
        // Some launchers disable shortcuts. Regular SEND must keep working.
        runCatching {
            if (name == null) {
                ShortcutManagerCompat.removeLongLivedShortcuts(context, listOf(ID))
                return
            }
            val shortcut = ShortcutInfoCompat.Builder(context, ID)
                .setShortLabel(name)
                .setLongLabel("Send to $name")
                .setIcon(IconCompat.createWithResource(context, R.drawable.ic_waterdrop_logo))
                .setCategories(setOf("dev.jubarte.waterdrop.SEND_TO_PC"))
                .setLongLived(true)
                .setIntent(Intent(context, MainActivity::class.java).setAction(Intent.ACTION_MAIN))
                .build()
            ShortcutManagerCompat.addDynamicShortcuts(context, listOf(shortcut))
        }.onFailure { Log.w("WaterDrop", "Could not sync PC shortcut", it) }
    }

    fun reportShare(context: Context) {
        runCatching { ShortcutManagerCompat.reportShortcutUsed(context, ID) }
            .onFailure { Log.w("WaterDrop", "Could not report PC share", it) }
    }
}
