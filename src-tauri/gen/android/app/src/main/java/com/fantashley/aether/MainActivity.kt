package com.fantashley.aether

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat

class MainActivity : TauriActivity() {
  // Tauri's own goes back through the page's history, which Aether doesn't use.
  override val handleBackNavigation = false

  override fun onCreate(savedInstanceState: Bundle?) {
    // As the first theme is dark: the page says when another is chosen (AetherPlugin.kt).
    val bars = SystemBarStyle.dark(Color.TRANSPARENT)
    enableEdgeToEdge(bars, bars)
    super.onCreate(savedInstanceState)
    if (!pageKnowsInsets()) keepClearOfBars(findViewById(android.R.id.content))
  }

  /** Whether the web view tells the page how much of it the system's bars cover: from version 144, all of them. */
  private fun pageKnowsInsets(): Boolean {
    val version = WebViewCompat.getCurrentWebViewPackage(this)?.versionName ?: return false
    return (version.substringBefore('.').toIntOrNull() ?: 0) >= 144
  }

  private fun keepClearOfBars(content: View) {
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val covered = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
      )
      view.setPadding(covered.left, covered.top, covered.right, covered.bottom)
      WindowInsetsCompat.CONSUMED
    }
  }

  override fun onNewIntent(intent: Intent) {
    // Started again after Android closed it, this comes before the plugins are
    // there: they look at the activity's own intent once they are.
    setIntent(intent)
    super.onNewIntent(intent)
  }

  override fun onWebViewCreate(webView: WebView) {
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        // goBack in src/native.ts. With nothing to go back from, keep running
        // behind other apps: closed, Aether can't hear of new messages.
        webView.evaluateJavascript("window.aetherGoBack?.()") { if (it != "true") moveTaskToBack(true) }
      }
    })
  }
}
