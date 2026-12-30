package com.opeldiag.app

import android.app.Activity
import android.app.PendingIntent
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.hardware.usb.UsbManager
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.content.FileProvider
import com.hoho.android.usbserial.driver.UsbSerialPort
import com.hoho.android.usbserial.driver.UsbSerialProber
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentLinkedQueue

/**
 * JavaScript bridge (window.AndroidUSB). Reads/writes the OP-COM interface through Android's
 * usb-serial library, which claims the FTDI chip directly — the thing the browser can't do.
 * Read-only transport; the only write the app ever issues is "clear fault codes", gated in the UI.
 */
class UsbBridge(private val activity: Activity) {

    private val ctx: Context = activity
    private val usbManager = ctx.getSystemService(Context.USB_SERVICE) as UsbManager
    var webView: WebView? = null
    private val prefs = ctx.getSharedPreferences("opeldiag", Context.MODE_PRIVATE)
    private val RELEASES = "https://api.github.com/repos/danielopower/opel-diag/releases/latest"
    private val rx = ConcurrentLinkedQueue<Byte>()
    private var port: UsbSerialPort? = null
    private var reader: Thread? = null
    @Volatile private var running = false
    private val ACTION = "com.opeldiag.app.USB_PERMISSION"

    @JavascriptInterface
    fun open(): String {
        val json = JSONObject()
        try {
            val drivers = UsbSerialProber.getDefaultProber().findAllDrivers(usbManager)
            if (drivers.isEmpty()) { json.put("ok", false); json.put("error", "No interface found. Check the OTG cable."); return json.toString() }
            val driver = drivers[0]
            val device = driver.device
            if (!usbManager.hasPermission(device)) { json.put("ok", false); json.put("error", "no_permission"); return json.toString() }
            val connection = usbManager.openDevice(device)
                ?: run { json.put("ok", false); json.put("error", "Could not open the device."); return json.toString() }
            val p = driver.ports[0]
            p.open(connection)
            p.setParameters(500000, 8, UsbSerialPort.STOPBITS_1, UsbSerialPort.PARITY_NONE)
            // reset the PIC18F458: pulse DTR/RTS low then high
            try { p.dtr = false; p.rts = false; Thread.sleep(150); p.dtr = true; p.rts = true; Thread.sleep(1000) } catch (_: Exception) {}
            port = p
            rx.clear()
            startReader(p)
            json.put("ok", true)
            json.put("name", device.productName ?: ("FTDI " + Integer.toHexString(device.vendorId)))
        } catch (e: Exception) {
            json.put("ok", false); json.put("error", e.message ?: "open failed")
        }
        return json.toString()
    }

    @JavascriptInterface
    fun requestPermission() {
        try {
            val drivers = UsbSerialProber.getDefaultProber().findAllDrivers(usbManager)
            if (drivers.isEmpty()) return
            val device = drivers[0].device
            val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
            val pi = PendingIntent.getBroadcast(ctx, 0, Intent(ACTION).setPackage(ctx.packageName), flags)
            usbManager.requestPermission(device, pi)
        } catch (_: Exception) {}
    }

    private fun startReader(p: UsbSerialPort) {
        running = true
        reader = Thread {
            val buf = ByteArray(2048)
            while (running) {
                try {
                    val n = p.read(buf, 100)
                    for (i in 0 until n) rx.add(buf[i])
                } catch (_: Exception) { try { Thread.sleep(10) } catch (_: Exception) {} }
            }
        }.also { it.isDaemon = true; it.start() }
    }

    /** Write one already-framed OP-COM packet (hex), pacing each byte by gapMs (the interface needs slow bytes). */
    @JavascriptInterface
    fun writeFrame(hexStr: String, gapMs: Int) {
        val p = port ?: return
        try {
            var i = 0
            while (i + 1 < hexStr.length) {
                val b = hexStr.substring(i, i + 2).toInt(16).toByte()
                p.write(byteArrayOf(b), 300)
                if (gapMs > 0) Thread.sleep(gapMs.toLong())
                i += 2
            }
        } catch (_: Exception) {}
    }

    /** Return and clear all buffered receive bytes as hex. */
    @JavascriptInterface
    fun read(): String {
        if (rx.isEmpty()) return ""
        val sb = StringBuilder()
        while (true) { val b = rx.poll() ?: break; sb.append(String.format("%02x", b.toInt() and 0xFF)) }
        return sb.toString()
    }

    @JavascriptInterface
    fun close() {
        running = false
        try { port?.close() } catch (_: Exception) {}
        port = null
        rx.clear()
    }

    @JavascriptInterface
    fun keepAwake(on: Boolean) {
        activity.runOnUiThread {
            if (on) activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            else activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    @JavascriptInterface
    fun copy(text: String) {
        activity.runOnUiThread {
            val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText("Opel Diag", text))
        }
    }

    /** Save a recording to Download/OpelDiag and return the file name. */
    @JavascriptInterface
    fun saveCsv(data: String): String {
        val name = "recording_" + System.currentTimeMillis() + ".csv"
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, name)
                    put(MediaStore.Downloads.MIME_TYPE, "text/csv")
                    put(MediaStore.Downloads.RELATIVE_PATH, "Download/OpelDiag")
                }
                val uri = ctx.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                uri?.let { ctx.contentResolver.openOutputStream(it)?.use { os -> os.write(data.toByteArray()) } }
            } else {
                val dir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "OpelDiag")
                dir.mkdirs(); File(dir, name).writeText(data)
            }
        } catch (e: Exception) { return "error: " + e.message }
        return name
    }

    // ---------- auto-update ----------
    @JavascriptInterface
    fun currentVersion(): String = try {
        ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName ?: ""
    } catch (e: Exception) { "" }

    @JavascriptInterface
    fun getAutoUpdate(): Boolean = prefs.getBoolean("autoUpdate", false)

    @JavascriptInterface
    fun setAutoUpdate(on: Boolean) { prefs.edit().putBoolean("autoUpdate", on).apply() }

    /** Check GitHub for a newer release on a background thread, then call window.onUpdateResult(...). */
    @JavascriptInterface
    fun checkUpdateAsync() {
        Thread {
            val out = doCheck()
            val wv = webView
            wv?.post { wv.evaluateJavascript("window.onUpdateResult && window.onUpdateResult($out)", null) }
        }.also { it.isDaemon = true; it.start() }
    }

    private fun doCheck(): String {
        val json = JSONObject()
        try {
            val c = URL(RELEASES).openConnection() as HttpURLConnection
            c.connectTimeout = 7000; c.readTimeout = 7000
            c.setRequestProperty("Accept", "application/vnd.github+json")
            c.setRequestProperty("User-Agent", "OpelDiag")
            val rel = JSONObject(c.inputStream.bufferedReader().use { it.readText() })
            val tag = rel.optString("tag_name", "").removePrefix("v").removePrefix("V")
            var apk = ""
            val assets = rel.optJSONArray("assets")
            if (assets != null) for (i in 0 until assets.length()) {
                val a = assets.getJSONObject(i)
                if (a.optString("name").endsWith(".apk")) apk = a.optString("browser_download_url")
            }
            val cur = currentVersion()
            json.put("latest", tag); json.put("current", cur); json.put("url", apk)
            json.put("available", apk.isNotEmpty() && isNewer(tag, cur))
        } catch (e: Exception) { json.put("available", false); json.put("error", e.message) }
        return json.toString()
    }

    private fun isNewer(a: String, b: String): Boolean {
        val pa = a.split("."); val pb = b.split(".")
        for (i in 0 until maxOf(pa.size, pb.size)) {
            val x = pa.getOrElse(i) { "0" }.toIntOrNull() ?: 0
            val y = pb.getOrElse(i) { "0" }.toIntOrNull() ?: 0
            if (x != y) return x > y
        }
        return false
    }

    /** Download the APK and launch the system installer. */
    @JavascriptInterface
    fun downloadAndInstall(url: String): String {
        try {
            val f = File(ctx.getExternalFilesDir(null), "update.apk")
            val c = URL(url).openConnection() as HttpURLConnection
            c.connectTimeout = 10000; c.readTimeout = 60000
            c.instanceFollowRedirects = true
            c.setRequestProperty("User-Agent", "OpelDiag")
            c.inputStream.use { ins -> f.outputStream().use { out -> ins.copyTo(out) } }
            val uri = FileProvider.getUriForFile(ctx, ctx.packageName + ".fileprovider", f)
            val i = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.runOnUiThread { activity.startActivity(i) }
            return "ok"
        } catch (e: Exception) { return "error: " + (e.message ?: "download failed") }
    }
}
