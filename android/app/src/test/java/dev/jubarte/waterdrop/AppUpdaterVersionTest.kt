package dev.jubarte.waterdrop

import dev.jubarte.waterdrop.updater.AppUpdater
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AppUpdaterVersionTest {

    @Test
    fun isolatesTestingAndStableChannels() {
        // Testing channel only accepts newer testing builds
        assertTrue(AppUpdater.isNewerInChannel("0.1.27-testing.1", "0.1.27-testing.2", "testing"))
        assertTrue(AppUpdater.isNewerInChannel("0.1.27-testing.2", "0.1.28-testing.1", "testing"))
        assertFalse(AppUpdater.isNewerInChannel("0.1.27-testing.2", "0.1.27-testing.2", "testing"))
        assertFalse(AppUpdater.isNewerInChannel("0.1.27-testing.2", "0.1.28", "testing"))

        // Stable channel only accepts newer stable builds
        assertTrue(AppUpdater.isNewerInChannel("0.1.27", "0.1.28", "latest"))
        assertTrue(AppUpdater.isNewerInChannel("0.1.99", "0.2.0", "latest"))
        assertFalse(AppUpdater.isNewerInChannel("0.1.27", "0.1.28-testing.1", "latest"))
        assertFalse(AppUpdater.isNewerInChannel("0.1.28", "0.1.27", "latest"))
    }

    @Test
    fun formatsDisplayVersionsLikeDesktopApp() {
        assertEquals("0.1.02", AppUpdater.formatDisplayVersion("0.1.2"))
        assertEquals("0.1.28-beta.3", AppUpdater.formatDisplayVersion("0.1.28-testing.3"))
    }
}
