package com.t3tools.nitrotrial

import android.content.Intent
import android.os.Bundle
import android.view.KeyEvent
import androidx.core.view.WindowCompat
import com.margelo.nitro.app.t3clerk.HybridT3Clerk
import com.margelo.nitro.app.t3platform.HybridT3Platform
import com.margelo.nitro.app.t3uikit.HybridT3UIKit
import com.margelo.nitro.navigation.AndroidNavigationChrome
import com.margelo.nitroui.runtime.NitroActivity

class MainActivity : NitroActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // Preload libghostty-vt.so before NitroUIRuntime loads so Android's linker satisfies its SONAME.
    System.loadLibrary("ghostty-vt")
    HybridT3Platform.startStartupPrefetch(applicationContext)
    val launchedFromHistory = isLaunchedFromHistory(intent)
    if (savedInstanceState != null || launchedFromHistory) {
      clearNavigationIntent()
    }
    super.onCreate(savedInstanceState)
    WindowCompat.setDecorFitsSystemWindows(window, false)
    AndroidNavigationChrome.applyWindowChrome(this)
    if (savedInstanceState == null && !launchedFromHistory) {
      forwardIntent(intent)
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    if (isLaunchedFromHistory(intent)) {
      clearNavigationIntent()
      return
    }
    forwardIntent(intent)
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (HybridT3UIKit.handleHardwareKeyEvent(event)) return true
    return super.dispatchKeyEvent(event)
  }

  private fun isLaunchedFromHistory(intent: Intent?): Boolean =
    intent != null && (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0

  private fun clearNavigationIntent() {
    setIntent(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER))
  }

  private fun forwardIntent(intent: Intent?) {
    if (intent == null) return
    if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) {
      if (HybridT3Platform.handleIncomingShareIntent(this, intent)) {
        clearNavigationIntent()
      }
      return
    }
    val shortcutHref = intent.getStringExtra(HybridT3Platform.EXTRA_SHORTCUT_HREF)
    if (!shortcutHref.isNullOrBlank()) {
      HybridT3Platform.handleAppShortcut(shortcutHref)
      clearNavigationIntent()
      return
    }
    if (HybridT3Platform.handleNotificationIntent(intent)) {
      clearNavigationIntent()
      return
    }
    var consumed = false
    val url = intent.dataString
    if (url != null) {
      if (
        (url.startsWith("t3nitro://") || url.startsWith("t3nitro-dev://")) &&
        HybridT3Clerk.handleOAuthCallback(url)
      ) {
        clearNavigationIntent()
        return
      }
      if (
        url.startsWith("t3nitro://") ||
        url.startsWith("t3nitro-dev://") ||
        url.startsWith("t3code://") ||
        url.startsWith("t3code-dev://") ||
        url.startsWith("t3code-preview://") ||
        url.startsWith("snowcode://") ||
        url.startsWith("snowcode-dev://") ||
        url.startsWith("snowcode-preview://") ||
        url.startsWith("https://app.t3.codes")
      ) {
        HybridT3Platform.handleOpenURL(url)
        consumed = true
      }
    }
    if (consumed) {
      clearNavigationIntent()
    }
  }
}
