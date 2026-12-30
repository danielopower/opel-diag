OPEL DIAG  -  Astra J 1.7 CDTI (A17DTF) diagnostics for your OP-COM interface
=============================================================================

WHAT IT IS
  A clean diagnostic app that reads live data, DPF saturation, fault codes,
  and records drives with graphs and an automatic analysis. Read-only, except
  an optional "clear fault codes" button that always asks first. It never
  writes interface firmware, never codes modules, never runs actuator tests,
  so it cannot brick the interface.

FIRST TIME (one minute)
  1. Install Python from https://python.org  (tick "Add Python to PATH").
  2. Double-click  Run_Simulator.bat  -> the app opens with a FAKE car, so you
     can click around safely and see how everything looks. No interface needed.

USING IT ON THE REAL CAR
  1. Close the OP-COM program (it holds the USB port).
  2. Plug the interface into the car's OBD port. Ignition ON.
  3. Double-click  Run.bat  (or OpelDiag.exe if you built it).
  4. Press CONNECT. (Leave the "Simulator mode" switch OFF in Settings.)
  5. Dash shows live values + DPF %. Record tab logs a drive. Faults scans codes.

MAKING THE .EXE (optional, for a nice double-click app)
  Double-click  BuildExe.bat  once. It creates  dist\OpelDiag.exe .
  If the build fails because your Python is very new, just keep using Run.bat -
  it does exactly the same thing.

WHERE FILES GO
  Recordings and reports are saved in a folder called  OpelDiag  in your user
  folder (e.g. C:\Users\you\OpelDiag). After a recording, press
  "Copy report for Claude" and paste it into a chat for a deeper look.

NOTE
  The DPF/diesel codes are the Astra J community ones and may need adjusting for
  the A17DTF. The first real connect will show which the car answers; send me
  the result and I'll tune them.
