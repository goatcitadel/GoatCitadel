using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace GoatCitadel.MissionControl.Windows.Services;

/// <summary>A Windows-wide shortcut key, delivered on the thread that creates it.</summary>
internal sealed class TalkShortcutKey : NativeWindow, IDisposable
{
    private const int HotkeyId = 1;
    private const int HotkeyMessage = 0x0312;
    /// <summary>Holding the keys down is one press.</summary>
    private const uint NoRepeat = 0x4000;

    private readonly Action _pressed;

    /// <exception cref="Win32Exception">Another program already uses these keys.</exception>
    public TalkShortcutKey(TalkShortcutSettings settings, Action pressed)
    {
        _pressed = pressed;
        CreateHandle(new CreateParams());
        if (RegisterHotKey(Handle, HotkeyId, settings.Modifiers | NoRepeat, settings.VirtualKey)) return;
        var error = Marshal.GetLastPInvokeError();
        DestroyHandle();
        throw new Win32Exception(error);
    }

    protected override void WndProc(ref Message message)
    {
        if (message.Msg == HotkeyMessage) _pressed();
        else base.WndProc(ref message);
    }

    public void Dispose()
    {
        if (Handle == 0) return;
        _ = UnregisterHotKey(Handle, HotkeyId);
        DestroyHandle();
    }

    [DllImport("user32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool RegisterHotKey(nint window, int id, uint modifiers, uint virtualKey);

    [DllImport("user32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UnregisterHotKey(nint window, int id);
}
