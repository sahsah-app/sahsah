# Manual shell refresh; does not stop Explorer or delete user files.
if (-not ('Sahsah.ShellIcons' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace Sahsah {
    public static class ShellIcons {
        [DllImport("shell32.dll")]
        public static extern void SHChangeNotify(int eventId, uint flags, IntPtr item1, IntPtr item2);
    }
}
'@
}
function shellrefresh {
    [Sahsah.ShellIcons]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)
}
shellrefresh
