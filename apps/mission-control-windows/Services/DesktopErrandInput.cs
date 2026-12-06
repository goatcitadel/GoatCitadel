using System.Runtime.InteropServices;

namespace GoatCitadel.MissionControl.Windows.Services;

internal sealed class DesktopErrandInputHooks : IDisposable
{
    private readonly Hook _keyboard;
    private readonly Hook _mouse;
    private nint _keyboardHandle, _mouseHandle;

    internal DesktopErrandInputHooks(nuint marker, Action<DesktopErrandInputEffect> signal, Action handBack)
    {
        var chord = new DesktopErrandHandBackChord();
        _keyboard = (code, message, data) =>
        {
            if (code >= 0)
            {
                var info = Marshal.PtrToStructure<KeyboardEvent>(data);
                bool down = message is 0x100 or 0x104;
                bool physical = (info.Flags & 0x12) == 0 && info.Extra != marker;
                if (physical)
                {
                    var (consume, resume) = chord.Observe(info.Key, down);
                    if (resume) handBack();
                    if (consume) return 1;
                }
                signal(DesktopErrandBoundary.InputEffect(!physical, info.Extra == marker,
                    down ? (int)info.Key : null));
            }
            return CallNextHookEx(0, code, message, data);
        };
        _mouse = (code, message, data) =>
        {
            if (code >= 0)
            {
                var info = Marshal.PtrToStructure<MouseEvent>(data);
                signal(DesktopErrandBoundary.InputEffect((info.Flags & 3) != 0, info.Extra == marker, null));
            }
            return CallNextHookEx(0, code, message, data);
        };
        nint module = GetModuleHandle(null);
        _keyboardHandle = SetWindowsHookEx(13, _keyboard, module, 0);
        _mouseHandle = SetWindowsHookEx(14, _mouse, module, 0);
        if (_keyboardHandle == 0 || _mouseHandle == 0)
        {
            Dispose();
            throw new InvalidOperationException("Desktop takeover input could not be monitored.");
        }
    }

    public void Dispose()
    {
        if (_keyboardHandle != 0) { UnhookWindowsHookEx(_keyboardHandle); _keyboardHandle = 0; }
        if (_mouseHandle != 0) { UnhookWindowsHookEx(_mouseHandle); _mouseHandle = 0; }
    }

    [StructLayout(LayoutKind.Sequential)] private struct KeyboardEvent { internal uint Key, Scan, Flags, Time; internal nuint Extra; }
    [StructLayout(LayoutKind.Sequential)] private struct MouseEvent { internal int X, Y; internal uint Data, Flags, Time; internal nuint Extra; }
    private delegate nint Hook(int code, nint message, nint data);
    [DllImport("user32.dll", EntryPoint = "SetWindowsHookExW")] private static extern nint SetWindowsHookEx(int kind, Hook hook, nint module, uint thread);
    [DllImport("user32.dll")] private static extern nint CallNextHookEx(nint hook, int code, nint message, nint data);
    [DllImport("user32.dll")] private static extern bool UnhookWindowsHookEx(nint hook);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern nint GetModuleHandle(string? module);
}

internal sealed record DesktopErrandAction(string Kind, int? X, int? Y, string? Text, string? Key,
    int Wheel = 0, string? Button = null);

internal static class DesktopErrandInput
{
    private static readonly Dictionary<string, ushort> Keys = new(StringComparer.OrdinalIgnoreCase)
    {
        ["Enter"] = 0x0D, ["Tab"] = 0x09, ["Backspace"] = 0x08, ["Delete"] = 0x2E,
        ["ArrowLeft"] = 0x25, ["ArrowUp"] = 0x26, ["ArrowRight"] = 0x27, ["ArrowDown"] = 0x28,
        ["Home"] = 0x24, ["End"] = 0x23, ["PageUp"] = 0x21, ["PageDown"] = 0x22,
    };

    internal sealed class PreparedInput
    {
        private readonly Input[] _events;

        private PreparedInput(Input[] events) => _events = events;

        internal static PreparedInput Prepare(DesktopErrandAction action, (int X, int Y)? absolute, nuint marker)
        {
            if (absolute is { } point)
            {
                var move = Mouse(0xC001, marker, point.X, point.Y);
                return new(action.Kind switch
                {
                    "move" => [move],
                    "click" => action.Button switch
                    {
                        null or "left" => [move, Mouse(2, marker), Mouse(4, marker)],
                        "right" => [move, Mouse(8, marker), Mouse(16, marker)],
                        "middle" => [move, Mouse(32, marker), Mouse(64, marker)],
                        _ => throw new InvalidOperationException("The desktop mouse button is unavailable."),
                    },
                    "double_click" => [move, Mouse(2, marker), Mouse(4, marker), Mouse(2, marker), Mouse(4, marker)],
                    "scroll" when action.Wheel is >= -1200 and <= 1200 =>
                        [move, Mouse(0x0800, marker, data: unchecked((uint)action.Wheel))],
                    _ => throw new InvalidOperationException("The desktop pointer action is unavailable."),
                });
            }

            if (action.Kind == "keypress" && action.Key is "Control+Enter" or "Shift+Delete")
            {
                bool send = action.Key == "Control+Enter";
                ushort modifier = send ? (ushort)0xA2 : (ushort)0xA0;
                ushort main = send ? Keys["Enter"] : Keys["Delete"];
                uint extended = send ? 0U : 1U;
                return new([Keyboard(modifier, 0, 0, marker), Keyboard(main, 0, extended, marker),
                    Keyboard(main, 0, extended | 2, marker), Keyboard(modifier, 0, 2, marker)]);
            }
            if (action.Kind == "keypress" && action.Key is not null && Keys.TryGetValue(action.Key, out ushort key))
            {
                uint extended = key is >= 0x21 and <= 0x2E ? 1U : 0U;
                return new([Keyboard(key, 0, extended, marker), Keyboard(key, 0, extended | 2, marker)]);
            }
            if (action.Kind != "type" || action.Text is not { Length: > 0 and <= 256 } text || text.Any(char.IsControl))
                throw new InvalidOperationException("The desktop keyboard action is unavailable.");
            return new(text.SelectMany(character => new[] { Keyboard(0, character, 4, marker), Keyboard(0, character, 6, marker) }).ToArray());
        }

        internal bool Send() => Send(events => SendInput((uint)events.Length, events, Marshal.SizeOf<Input>()));

        internal bool Send(Func<Input[], uint> send)
        {
            uint inserted = send(_events);
            if (inserted == _events.Length) return true;

            // Prepared inputs contain nested key pairs or consecutive pointer pairs.
            // Release only inputs left down by the inserted prefix, in reverse order.
            var releases = new Stack<Input>();
            for (int i = 0; i < inserted; i++)
            {
                Input entry = _events[i];
                if (entry.Kind == 1)
                {
                    var key = entry.Payload.Keyboard;
                    if ((key.Flags & 2) == 0)
                        releases.Push(Keyboard(key.Key, key.Scan, key.Flags | 2, key.Extra));
                    else
                        releases.Pop();
                }
                else
                {
                    var mouse = entry.Payload.Mouse;
                    switch (mouse.Flags)
                    {
                        case 2 or 8 or 32:
                            releases.Push(Mouse(mouse.Flags << 1, mouse.Extra));
                            break;
                        case 4 or 16 or 64:
                            releases.Pop();
                            break;
                    }
                }
            }
            if (releases.Count > 0 && send(releases.ToArray()) != releases.Count)
                System.Diagnostics.Trace.TraceWarning("Windows did not confirm desktop input cleanup.");
            return false;
        }
    }

    internal static bool HasHeldKeys() => Enumerable.Range(1, 254).Any(key => GetAsyncKeyState(key) < 0);

    private static Input Mouse(uint flags, nuint marker, int x = 0, int y = 0, uint data = 0) =>
        new() { Payload = new() { Mouse = new() { X = x, Y = y, Flags = flags, Data = data, Extra = marker } } };

    private static Input Keyboard(ushort key, ushort scan, uint flags, nuint marker) =>
        new() { Kind = 1, Payload = new() { Keyboard = new() { Key = key, Scan = scan, Flags = flags, Extra = marker } } };

    [StructLayout(LayoutKind.Sequential)] internal struct Input { internal uint Kind; internal InputPayload Payload; }
    [StructLayout(LayoutKind.Explicit)] internal struct InputPayload
    {
        [FieldOffset(0)] internal MouseInput Mouse;
        [FieldOffset(0)] internal KeyboardInput Keyboard;
    }
    [StructLayout(LayoutKind.Sequential)] internal struct MouseInput { internal int X, Y; internal uint Data, Flags, Time; internal nuint Extra; }
    [StructLayout(LayoutKind.Sequential)] internal struct KeyboardInput { internal ushort Key, Scan; internal uint Flags, Time; internal nuint Extra; }
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] private static extern uint SendInput(uint count, Input[] events, int size);
}
