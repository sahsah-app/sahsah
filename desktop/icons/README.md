# Sahsah icons

The Pearl Continuum ribbon is the app icon. `source.png` is the transparent master. No cloud credentials or device configuration are part of these assets.

Run `& .\desktop\icons\generate-icons.ps1` from the repository root to reproduce the exports using Windows System.Drawing. PNGs include 16, 24, 32, 48, 64, 128, 256 (`128x128@2x.png`) and 512 pixels. `icon.png` is the 256-pixel tray/window source. `icon.ico` contains seven 32-bit frames: 16, 24, 32, 48, 64, 128 and 256. Smaller frames use BGRA DIB data; the 256 frame is PNG-compressed, with alpha preserved.

The Tauri bundle lists the ICO and standard PNG sizes. Startup explicitly applies `icon.png` to the main window and tray. NSIS uses `icon.ico` for both installer and uninstaller. Its 150x57 header uses `installer-header.bmp`: Tauri v2 supports `headerImage`, **not `headerIcon`**. An unsupported `headerIcon` field fails configuration validation. See the [Tauri NSIS configuration reference](https://v2.tauri.app/reference/config/#nsisconfig).

## Manually refresh Windows icons

Run these from PowerShell after installing/restarting the new application. They do not install the application or alter its configuration.

1. Ask Windows to clear and refresh its icon cache:

   ```powershell
   & "$env:WINDIR\System32\ie4uinit.exe" -ClearIconCache
   & "$env:WINDIR\System32\ie4uinit.exe" -show
   ```

2. Notify Explorer to refresh shell icons:

   ```powershell
   & '.\desktop\refresh-icons.ps1'   # run from the repository root
   ```

   `shellrefresh` is not a built-in Windows command. This script defines and invokes a function with that name using Microsoft's [SHChangeNotify](https://learn.microsoft.com/en-us/windows/win32/api/shlobj_core/nf-shlobj_core-shchangenotify). It does not terminate Explorer or delete files. The ie4uinit refresh commands are also documented in [HPE's release notes](https://support.hpe.com/hpesc/public/api/document/c05330584?v=1651104858000).

3. Reopen the EXE's folder and press F5. Quit the old Sahsah tray process before launching the updated installation. If a pinned shortcut still points to an older installation, unpin it and pin the newly installed app. Sign out and back in if Explorer still retains the old icon.
