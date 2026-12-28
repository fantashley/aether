package com.fantashley.aether.plugin

import android.app.Activity
import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.provider.DocumentsContract
import android.view.HapticFeedbackConstants
import android.webkit.MimeTypeMap
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResult
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.WindowCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.IOException
import java.util.concurrent.Executors
import kotlin.math.abs

@InvokeArg
class ExportArgs {
  lateinit var path: String
}

@InvokeArg
class ThemeArgs {
  var dark: Boolean = true
  lateinit var background: String
}

@InvokeArg
class NotifiedArgs {
  var id: Int = 0
  var about: String? = null
}

/** In place of where a save goes, until the picker has answered. */
private const val ASKING = "asking"
/** Before where a save goes, once nothing was found there: what's there later may be from the save. */
private const val BEGUN = "begun "

private const val READ_AND_WRITE = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION

@TauriPlugin
class AetherPlugin(private val activity: Activity) : Plugin(activity) {
  /**
   * The saves under way: the path of the file to save, and where to. Android
   * may close the app during one, and the next start then finishes it.
   */
  private val saves = activity.getSharedPreferences("saving", Context.MODE_PRIVATE)
  /** One at a time, so that no two write to the same place. */
  private val writer = Executors.newSingleThreadExecutor()
  private lateinit var picker: ActivityResultLauncher<Intent>
  /** Who waits for the picker's answer, unless they went with the app. */
  private var asking: Invoke? = null
  /** What each notification that's up is about, by its id, as src/native.ts puts it. */
  private val notified = activity.getSharedPreferences("notified", Context.MODE_PRIVATE)
  /** The notification tapped last, until the page asks for it. */
  private var tapped: Int? = null

  override fun load(webView: WebView) {
    super.load(webView)
    activity.runOnUiThread {
      activity.intent?.let { noteTap(it) }
      forgetCleared(null)
      forgetUnnoted()
      for ((path, to) in saves.all) {
        if (to == ASKING) continue
        val begun = (to as String).startsWith(BEGUN)
        writer.execute { finish(path, Uri.parse(to.removePrefix(BEGUN)), null, !begun) }
      }
      // By a name of its own, not through Tauri, which forgets who asked when
      // the app is closed: an answer from then is given here, or before the
      // app is back on screen.
      picker = (activity as ComponentActivity).activityResultRegistry.register(
        "aether.save", ActivityResultContracts.StartActivityForResult(), ::chosen
      )
      activity.lifecycle.addObserver(object : LifecycleEventObserver {
        override fun onStateChanged(source: androidx.lifecycle.LifecycleOwner, event: Lifecycle.Event) {
          if (event != Lifecycle.Event.ON_RESUME) return
          source.lifecycle.removeObserver(this)
          if (asking == null) forgetUnanswered()
        }
      })
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    noteTap(intent)
  }

  /** Tauri's plugin doesn't say which notification was tapped, only that one was. Its own name for the id: */
  private fun noteTap(intent: Intent) {
    val id = intent.getIntExtra("NotificationId", -1)
    if (id != -1) tapped = id
  }

  /** Keep what a notification is about, on disk before this answers: it's shown after that. */
  @Command
  fun noteNotified(invoke: Invoke) {
    val args = invoke.parseArgs(NotifiedArgs::class.java)
    forgetCleared(args.id)
    if (notified.edit().putString(args.id.toString(), args.about).commit()) invoke.resolve()
    else invoke.reject("it couldn't be kept.")
  }

  /** Which notification was tapped and what it's about, once: also one that started the app. */
  @Command
  fun takeTapped(invoke: Invoke) {
    activity.runOnUiThread {
      val id = tapped?.toString()
      val answer = JSObject()
      if (id != null) {
        answer.put("id", tapped).put("about", notified.getString(id, null))
        notified.edit().remove(id).commit()
        tapped = null
      }
      invoke.resolve(answer)
    }
  }

  /**
   * What notifications were about that are gone, but not those of about when
   * `newest` was: they may be on their way up, or tapped just now.
   */
  private fun forgetCleared(newest: Int?) {
    val manager = activity.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    val up = manager.activeNotifications.map { it.id } + tapped
    val gone = notified.all.keys.filter { it.toInt() !in up && (newest == null || abs(it.toLong() - newest) > 100) }
    if (gone.isEmpty()) return
    val edit = notified.edit()
    gone.forEach { edit.remove(it) }
    edit.commit()
  }

  /** Keep the clock, icons and buttons over the page readable, and what's behind them its color where it's kept clear of them. */
  @Command
  fun matchTheme(invoke: Invoke) {
    val args = invoke.parseArgs(ThemeArgs::class.java)
    activity.runOnUiThread {
      val window = activity.window
      window.decorView.setBackgroundColor(Color.parseColor(args.background))
      WindowCompat.getInsetsController(window, window.decorView).apply {
        isAppearanceLightStatusBars = !args.dark
        isAppearanceLightNavigationBars = !args.dark
      }
      invoke.resolve()
    }
  }

  /** Give a tap to feel, if the phone's settings allow it. This needs no permission, as vibrating does. */
  @Command
  fun haptic(invoke: Invoke) {
    activity.runOnUiThread {
      activity.window.decorView.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
      invoke.resolve()
    }
  }

  /** Ask where to put a copy of the finished file at `path`, in a folder of its own. */
  @Command
  fun exportFile(invoke: Invoke) {
    val file = File(invoke.parseArgs(ExportArgs::class.java).path)
    val type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase())
    val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
      .addCategory(Intent.CATEGORY_OPENABLE)
      .setType(type ?: "application/octet-stream")
      .putExtra(Intent.EXTRA_TITLE, file.name)
    activity.runOnUiThread {
      forgetUnanswered()
      if (!note(file.path, ASKING)) {
        forget(file.path)
        file.parentFile?.deleteRecursively()
        invoke.reject("this device's storage may be full.")
        return@runOnUiThread
      }
      asking = invoke
      try {
        picker.launch(intent)
      } catch (err: ActivityNotFoundException) {
        asking = null
        forget(file.path)
        invoke.reject("this device has no app for choosing where to save files.")
      }
    }
  }

  private fun chosen(result: ActivityResult) {
    val invoke = asking
    asking = null
    val path = saves.all.entries.firstOrNull { it.value == ASKING }?.key ?: return
    val to = result.data?.data
    if (result.resultCode != Activity.RESULT_OK || to == null) {
      forget(path)
      invoke?.resolve(JSObject().put("saved", false))
      return
    }
    if (!note(path, to.toString())) {
      forget(path)
      tell(File(path), invoke, "this device's storage may be full.")
      return
    }
    try {
      // For the next start, should the app be closed before it's written.
      activity.contentResolver.takePersistableUriPermission(to, READ_AND_WRITE)
    } catch (_: SecurityException) {
      // Not every place gives one: then it lasts as long as the app's screen.
    }
    writer.execute { finish(path, to, invoke, true) }
  }

  /** Write the file at `path` to where it was to go. `first`: nothing of it can be there yet. */
  private fun finish(path: String, to: Uri, invoke: Invoke?, first: Boolean) {
    val file = File(path)
    val problem = try {
      write(file, to, first)
      null
    } catch (err: Exception) {
      err.message ?: "it couldn't be written."
    }
    if (forget(path)) release(to)
    tell(file, invoke, problem)
  }

  /** Tell who asked how a save went, or the person if they went with the app. */
  private fun tell(file: File, invoke: Invoke?, problem: String?) {
    if (invoke == null) {
      val outcome = if (problem == null) "Saved ${file.name}" else "${file.name} wasn't saved. Save it again."
      activity.runOnUiThread { Toast.makeText(activity, outcome, Toast.LENGTH_LONG).show() }
    } else if (problem == null) {
      invoke.resolve(JSObject().put("saved", true))
    } else {
      invoke.reject(problem)
    }
  }

  /**
   * Other apps' folders have no way to swap a file in whole, so nothing that's
   * already there is written over: it could be lost, and not replaced. The
   * picker makes a new file, empty, before it answers. Once begun, there may
   * also be the start of this file, or all of it; anything else isn't from
   * this save, whatever was there before.
   */
  private fun write(file: File, to: Uri, first: Boolean) {
    if (!file.isFile) throw IOException("it's gone from the app. Save it again.")
    val files = activity.contentResolver
    val there = startOf(file, to)
    if (there == null || (first && there > 0)) throw IOException("there's already a file there. Save it with another name.")
    if (first && !note(file.path, BEGUN + to)) throw IOException("this device's storage may be full.")
    if (there == file.length()) return
    var opened = false
    try {
      file.inputStream().use { from ->
        val out = files.openOutputStream(to, "wt") ?: throw IOException("it couldn't be opened.")
        opened = true
        out.use { from.copyTo(it) }
      }
    } catch (err: Exception) {
      // Don't leave part of a file, if that's still what is there.
      try {
        if (opened && startOf(file, to) != null) DocumentsContract.deleteDocument(files, to)
      } catch (_: Exception) {
      }
      throw err
    }
  }

  /** How much of `file`, from its start, is all that's at `to`; null if something else is. */
  private fun startOf(file: File, to: Uri): Long? {
    val there = activity.contentResolver.openInputStream(to) ?: throw IOException("it couldn't be opened.")
    var length = 0L
    there.buffered().use { a ->
      file.inputStream().buffered().use { b ->
        while (true) {
          val byte = a.read()
          if (byte == -1) return length
          if (byte != b.read()) return null
          length++
        }
      }
    }
  }

  /** Whether it's on disk: what follows counts on that. */
  private fun note(path: String, to: String): Boolean = saves.edit().putString(path, to).commit()

  /** If this can't be put on disk, the file stays, and the next start finds it's already where it was to go. */
  private fun forget(path: String): Boolean {
    val forgotten = saves.edit().remove(path).commit()
    if (forgotten) File(path).parentFile?.deleteRecursively()
    return forgotten
  }

  private fun release(to: Uri) {
    try {
      activity.contentResolver.releasePersistableUriPermission(to, READ_AND_WRITE)
    } catch (_: SecurityException) {
    }
  }

  /** Files and permissions the app was closed just before noting, or just after it was done with them. */
  private fun forgetUnnoted() {
    val noted = saves.all.keys.map { File(it).parentFile }
    File(activity.dataDir, "saving").listFiles()?.forEach { if (it !in noted) it.deleteRecursively() }
    val used = saves.all.values.map { (it as String).removePrefix(BEGUN) }
    for (held in activity.contentResolver.persistedUriPermissions) if (held.uri.toString() !in used) release(held.uri)
  }

  /** Those the app was closed during before there was an answer, or before it was noted. */
  private fun forgetUnanswered() {
    for ((path, to) in saves.all) {
      if (to != ASKING) continue
      forget(path)
      tell(File(path), null, "there was no answer.")
    }
  }
}
