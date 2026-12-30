package com.opeldiag.app

import android.app.Activity
import android.os.Bundle
import android.webkit.WebView

class MainActivity : Activity() {

    private lateinit var web: WebView
    private lateinit var bridge: UsbBridge

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        web = WebView(this)
        setContentView(web)

        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
        }
        WebView.setWebContentsDebuggingEnabled(true)

        bridge = UsbBridge(this)
        bridge.webView = web
        web.addJavascriptInterface(bridge, "AndroidUSB")
        web.loadUrl("file:///android_asset/index.html")
    }

    override fun onDestroy() {
        try { bridge.close() } catch (_: Exception) {}
        super.onDestroy()
    }
}
