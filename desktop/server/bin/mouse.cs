using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public class Mouse {
    [DllImport("user32.dll")]
    static extern bool SetCursorPos(int X, int Y);

    [DllImport("user32.dll")]
    static extern bool mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);

    [DllImport("user32.dll")]
    static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [StructLayout(LayoutKind.Sequential)]
    struct INPUT {
        public uint type;
        public InputUnion U;
    }

    [StructLayout(LayoutKind.Explicit)]
    struct InputUnion {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct HARDWAREINPUT {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    private const uint INPUT_KEYBOARD = 1;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;

    private const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_HWHEEL = 0x1000;

    // ─── Windows Core Audio COM Interop (Zero External Dependencies) ───
    [ComImport]
    [Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class MMDeviceEnumeratorComObject { }

    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceEnumerator {
        int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppDevice);
    }

    [Guid("D666063F-1587-4E43-81F1-B948E807363F")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDevice {
        int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
    }

    [Guid("5CDF2C82-841E-4546-9722-0CF74078229A")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioEndpointVolume {
        int RegisterControlChangeNotify(IntPtr pNotify);
        int UnregisterControlChangeNotify(IntPtr pNotify);
        int GetChannelCount(out uint pnChannelCount);
        int SetMasterVolumeLevel(float fLevelDB, ref Guid pguidEventContext);
        int SetMasterVolumeLevelScalar(float fLevel, ref Guid pguidEventContext);
        int GetMasterVolumeLevel(out float pfLevelDB);
        int GetMasterVolumeLevelScalar(out float pfLevel);
        int SetChannelVolumeLevel(uint nChannel, float fLevelDB, ref Guid pguidEventContext);
        int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, ref Guid pguidEventContext);
        int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
        int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
        int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, ref Guid pguidEventContext);
        int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
    }

    private static IAudioEndpointVolume GetMasterVolumeInterface() {
        IMMDeviceEnumerator enumerator = null;
        IMMDevice device = null;
        try {
            enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
            int hr = enumerator.GetDefaultAudioEndpoint(0, 1, out device); // eRender = 0, eMultimedia = 1
            if (hr != 0 || device == null) return null;

            Guid iid = typeof(IAudioEndpointVolume).GUID;
            object volObj;
            hr = device.Activate(ref iid, 23, IntPtr.Zero, out volObj); // CLSCTX_ALL = 23
            if (hr != 0 || volObj == null) return null;

            return (IAudioEndpointVolume)volObj;
        } catch {
            return null;
        } finally {
            if (device != null) Marshal.ReleaseComObject(device);
            if (enumerator != null) Marshal.ReleaseComObject(enumerator);
        }
    }

    private static void SendVolumeState(IAudioEndpointVolume vol) {
        if (vol == null) {
            Console.WriteLine("VOL 50 0");
            Console.Out.Flush();
            return;
        }
        try {
            float scalar;
            bool muted;
            vol.GetMasterVolumeLevelScalar(out scalar);
            vol.GetMute(out muted);
            int percent = (int)Math.Round(scalar * 100.0f);
            if (percent < 0) percent = 0;
            if (percent > 100) percent = 100;
            Console.WriteLine("VOL " + percent + " " + (muted ? "1" : "0"));
            Console.Out.Flush();
        } catch {
            Console.WriteLine("VOL 50 0");
            Console.Out.Flush();
        }
    }

    private static void HandleVolumeGet() {
        IAudioEndpointVolume vol = GetMasterVolumeInterface();
        try {
            SendVolumeState(vol);
        } finally {
            if (vol != null) Marshal.ReleaseComObject(vol);
        }
    }

    private static void HandleVolumeSet(int level) {
        if (level < 0) level = 0;
        if (level > 100) level = 100;
        IAudioEndpointVolume vol = GetMasterVolumeInterface();
        try {
            if (vol != null) {
                Guid ctx = Guid.Empty;
                vol.SetMasterVolumeLevelScalar(level / 100.0f, ref ctx);
            }
            SendVolumeState(vol);
        } finally {
            if (vol != null) Marshal.ReleaseComObject(vol);
        }
    }

    private static void HandleVolumeMute() {
        IAudioEndpointVolume vol = GetMasterVolumeInterface();
        try {
            if (vol != null) {
                bool muted;
                vol.GetMute(out muted);
                Guid ctx = Guid.Empty;
                vol.SetMute(!muted, ref ctx);
            }
            SendVolumeState(vol);
        } finally {
            if (vol != null) Marshal.ReleaseComObject(vol);
        }
    }

    private static void SendUnicodeText(string text) {
        if (string.IsNullOrEmpty(text)) return;
        int cbSize = Marshal.SizeOf(typeof(INPUT));

        for (int i = 0; i < text.Length; i++) {
            char ch = text[i];
            if (ch == '\r') continue;
            if (ch == '\n') {
                keybd_event(0x0D, 0, 0, UIntPtr.Zero);
                keybd_event(0x0D, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
                continue;
            }

            INPUT[] inputs = new INPUT[2];
            inputs[0].type = INPUT_KEYBOARD;
            inputs[0].U.ki.wVk = 0;
            inputs[0].U.ki.wScan = (ushort)ch;
            inputs[0].U.ki.dwFlags = KEYEVENTF_UNICODE;
            inputs[0].U.ki.time = 0;
            inputs[0].U.ki.dwExtraInfo = IntPtr.Zero;

            inputs[1].type = INPUT_KEYBOARD;
            inputs[1].U.ki.wVk = 0;
            inputs[1].U.ki.wScan = (ushort)ch;
            inputs[1].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            inputs[1].U.ki.time = 0;
            inputs[1].U.ki.dwExtraInfo = IntPtr.Zero;

            SendInput(2, inputs, cbSize);
        }
    }

    private static void HandleClipboardImage(string imagePath) {
        string errorMsg = null;
        Thread sta = new Thread(delegate() {
            try {
                using (Image img = Image.FromFile(imagePath)) {
                    using (Bitmap bmp = new Bitmap(img)) {
                        Clipboard.SetImage(bmp);
                    }
                }
            } catch (Exception ex) {
                errorMsg = ex.Message;
            }
        });
        sta.SetApartmentState(ApartmentState.STA);
        sta.Start();
        sta.Join(5000);

        if (errorMsg == null) {
            Console.WriteLine("CLIP_OK");
        } else {
            Console.WriteLine("CLIP_ERR " + errorMsg.Replace('\r', ' ').Replace('\n', ' '));
        }
        Console.Out.Flush();
    }

    [STAThread]
    public static void Main(string[] args) {
        string line;
        while ((line = Console.ReadLine()) != null) {
            string trimmed = line.Trim();
            if (trimmed.Length == 0) continue;

            int firstSpace = trimmed.IndexOf(' ');
            string command = (firstSpace >= 0 ? trimmed.Substring(0, firstSpace) : trimmed).ToLowerInvariant();
            string rest = (firstSpace >= 0 ? trimmed.Substring(firstSpace + 1).Trim() : "");

            if (command == "exit") break;

            if (command == "ping") {
                Console.WriteLine("PONG");
                Console.Out.Flush();
                continue;
            }

            if (command == "type_b64" && rest.Length > 0) {
                try {
                    byte[] raw = Convert.FromBase64String(rest);
                    string text = Encoding.UTF8.GetString(raw);
                    SendUnicodeText(text);
                } catch { }
                continue;
            }

            if (command == "clip_img_b64" && rest.Length > 0) {
                try {
                    byte[] raw = Convert.FromBase64String(rest);
                    string imgPath = Encoding.UTF8.GetString(raw);
                    HandleClipboardImage(imgPath);
                } catch (Exception ex) {
                    Console.WriteLine("CLIP_ERR " + ex.Message.Replace('\r', ' ').Replace('\n', ' '));
                    Console.Out.Flush();
                }
                continue;
            }

            if (command == "vol_get") {
                HandleVolumeGet();
                continue;
            }

            if (command == "vol_set") {
                int level;
                if (int.TryParse(rest, out level)) {
                    HandleVolumeSet(level);
                }
                continue;
            }

            if (command == "vol_mute") {
                HandleVolumeMute();
                continue;
            }

            string[] parts = trimmed.ToLowerInvariant().Split(' ');
            if (parts.Length == 0) continue;

            if (command == "move" && parts.Length >= 3) {
                int x, y;
                if (int.TryParse(parts[1], out x) && int.TryParse(parts[2], out y)) {
                    SetCursorPos(x, y);
                }
            }
            else if (command == "move_rel" && parts.Length >= 3) {
                int dx, dy;
                if (int.TryParse(parts[1], out dx) && int.TryParse(parts[2], out dy)) {
                    mouse_event(MOUSEEVENTF_MOVE, (uint)dx, (uint)dy, 0, UIntPtr.Zero);
                }
            }
            else if (command == "click" && parts.Length >= 2) {
                string button = parts[1];
                if (button == "left") {
                    mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
                    mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
                } else if (button == "right") {
                    mouse_event(MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, UIntPtr.Zero);
                    mouse_event(MOUSEEVENTF_RIGHTUP, 0, 0, 0, UIntPtr.Zero);
                }
            }
            else if (command == "scroll" && parts.Length >= 3) {
                int dx, dy;
                if (int.TryParse(parts[1], out dx) && int.TryParse(parts[2], out dy)) {
                    if (dy != 0) mouse_event(MOUSEEVENTF_WHEEL, 0, 0, dy * 120, UIntPtr.Zero);
                    if (dx != 0) mouse_event(MOUSEEVENTF_HWHEEL, 0, 0, dx * 120, UIntPtr.Zero);
                }
            }
            else if (command == "key" && parts.Length >= 3) {
                byte vk;
                if (byte.TryParse(parts[1], out vk)) {
                    string action = parts[2]; // down, up, press
                    if (action == "down" || action == "press") keybd_event(vk, 0, 0, UIntPtr.Zero);
                    if (action == "up" || action == "press") keybd_event(vk, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
                }
            }
        }
    }
}
