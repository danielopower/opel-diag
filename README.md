# Opel Diag (Android)

A native Android diagnostics app for the **Opel Astra J 1.7 CDTI (A17DTF)** over an
**OP-COM** interface. Shows live data and DPF saturation, reads fault codes, records drives
with graphs, and analyses them. Read-only except a guarded "clear fault codes" button — it
never writes interface firmware, never codes modules, so it cannot brick the interface.

It talks to the FTDI chip through Android's `usb-serial-for-android` library (the browser
can't see the chip on Android; a native app can).

## Get the app
The APK is built automatically by GitHub Actions. After each push, download it from the
**Releases** page (asset `app-debug.apk`), or from the latest run under **Actions → Artifacts**.

## Install on the phone/tablet
1. Download `app-debug.apk` on the device.
2. Open it; allow "install unknown apps" if prompted.
3. Plug the OP-COM interface in with a USB-C OTG adapter. Android may ask to open Opel Diag
   and grant USB access — tap OK.
4. In the app: **Test & connect**. (Try **Demo** first to explore without the interface.)

## Build locally (optional)
`gradle assembleDebug` → `app/build/outputs/apk/debug/app-debug.apk` (needs the Android SDK).

Read-only by design. The DPF/diesel parameter codes are the Astra J community ones and may
need tuning for the A17DTF.
