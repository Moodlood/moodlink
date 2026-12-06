using System;
using System.Diagnostics;
using System.Drawing;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using System.Runtime.InteropServices;
using System.Threading;
using System.Collections.Generic;

namespace MoodLink
{
    static class Program
    {
        [DllImport("kernel32.dll")]
        static extern IntPtr GetConsoleWindow();

        [DllImport("user32.dll")]
        static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        static extern bool SetProcessDpiAwarenessContext(IntPtr dpiFlag);

        const int SW_HIDE = 0;

        static void EnableDpiAwareness()
        {
            try {
                // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
                if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) {
                    SetProcessDPIAware();
                }
            } catch {
                try { SetProcessDPIAware(); } catch { }
            }
        }

        [STAThread]
        static void Main(string[] args)
        {
            EnableDpiAwareness();

            try {
                IntPtr console = GetConsoleWindow();
                if (console != IntPtr.Zero)
                {
                    ShowWindow(console, SW_HIDE);
                }
            } catch { }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            int port = 3847;
            if (args.Length > 0) {
                int p;
                if (int.TryParse(args[0], out p)) {
                    port = p;
                }
            }

            Application.Run(new MainForm(port));
        }
    }

    public class StrokePoint
    {
        public PointF Point;
        public long Timestamp;
        public bool IsNewStroke;
        public Color Color;
    }

    public class MainForm : Form
    {
        private WebView2 webView;
        private int port;
        private NotifyIcon trayIcon;
        private LaserForm laserForm;
        private ManualResetEventSlim handleReady = new ManualResetEventSlim(false);
        private long lastClipboardCaptureTick = 0;

        public const int WM_NCLBUTTONDOWN = 0xA1;
        public const int HT_CAPTION = 0x2;
        public const int WM_CLIPBOARDUPDATE = 0x031D;

        [DllImport("user32.dll")]
        public static extern int SendMessage(IntPtr hWnd, int Msg, int wParam, int lParam);
        [DllImport("user32.dll")]
        public static extern bool ReleaseCapture();

        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool AddClipboardFormatListener(IntPtr hwnd);

        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool RemoveClipboardFormatListener(IntPtr hwnd);

        delegate void WinEventDelegate(IntPtr hWinEventHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime);

        [DllImport("user32.dll")]
        static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr hmodWinEventProc, WinEventDelegate lpfnWinEventProc, uint idProcess, uint idThread, uint dwFlags);

        [DllImport("user32.dll")]
        static extern bool UnhookWinEvent(IntPtr hWinEventHook);

        [DllImport("user32.dll")]
        static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        const uint EVENT_SYSTEM_FOREGROUND = 0x0003;
        const uint WINEVENT_OUTOFCONTEXT = 0;

        private WinEventDelegate winEventDelegate;
        private IntPtr hookHandle = IntPtr.Zero;

        public MainForm(int port)
        {
            this.port = port;
            this.Text = "MoodLink";
            this.Width = 1040;
            this.Height = 720;
            this.MinimumSize = new Size(880, 580);
            this.FormBorderStyle = FormBorderStyle.None;
            this.StartPosition = FormStartPosition.CenterScreen;
            this.BackColor = Color.FromArgb(5, 5, 5); // Strict Black

            try {
                string iconPath = System.IO.Path.Combine(System.IO.Path.GetDirectoryName(Application.ExecutablePath), "icon.ico");
                if (System.IO.File.Exists(iconPath)) {
                    this.Icon = new Icon(iconPath);
                } else {
                    this.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                }
            } catch {
                this.Icon = SystemIcons.Application;
            }

            webView = new WebView2();
            webView.Dock = DockStyle.Fill;
            webView.DefaultBackgroundColor = Color.FromArgb(5, 5, 5);
            this.Controls.Add(webView);

            InitializeTray();
            InitializeAsync();
            StartStdinReader();
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            handleReady.Set();
            InitializeNativeHooks();
        }

        private void SafeInvoke(MethodInvoker action)
        {
            try {
                if (this.IsDisposed || !this.IsHandleCreated) return;
                if (this.InvokeRequired) {
                    this.BeginInvoke(action);
                } else {
                    action();
                }
            } catch { }
        }

        private void RestoreAndFocus()
        {
            this.Show();
            if (this.WindowState == FormWindowState.Minimized) {
                this.WindowState = FormWindowState.Normal;
            }
            this.TopMost = true;
            this.TopMost = false;
            this.Activate();
            this.BringToFront();
        }

        private void InitializeNativeHooks()
        {
            try {
                AddClipboardFormatListener(this.Handle);
            } catch { }

            try {
                if (hookHandle == IntPtr.Zero) {
                    winEventDelegate = new WinEventDelegate(WinEventProc);
                    hookHandle = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, winEventDelegate, 0, 0, WINEVENT_OUTOFCONTEXT);
                }
            } catch { }
        }

        private void WinEventProc(IntPtr hWinEventHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime)
        {
            if (eventType == EVENT_SYSTEM_FOREGROUND && hwnd != IntPtr.Zero)
            {
                try {
                    uint pid;
                    GetWindowThreadProcessId(hwnd, out pid);
                    if (pid > 0) {
                        var proc = Process.GetProcessById((int)pid);
                        string procName = proc.ProcessName.ToLowerInvariant();
                        Console.WriteLine("app_foreground " + procName);
                        Console.Out.Flush();
                    }
                } catch { }
            }
        }

        protected override void WndProc(ref Message m)
        {
            base.WndProc(ref m);
            if (m.Msg == WM_CLIPBOARDUPDATE)
            {
                HandleClipboardUpdate();
            }
        }

        private void HandleClipboardUpdate()
        {
            try {
                long now = Environment.TickCount;
                if (Math.Abs(now - lastClipboardCaptureTick) < 400) return;

                if (Clipboard.ContainsImage()) {
                    Image img = Clipboard.GetImage();
                    if (img != null) {
                        lastClipboardCaptureTick = now;
                        string userDir = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                        string clipboardDir = System.IO.Path.Combine(userDir, "Downloads", "MoodLinkUploads", "clipboard");
                        if (!System.IO.Directory.Exists(clipboardDir)) {
                            System.IO.Directory.CreateDirectory(clipboardDir);
                        }
                        string filename = "pc_snip_" + DateTime.Now.Ticks + ".png";
                        string fullPath = System.IO.Path.Combine(clipboardDir, filename);
                        img.Save(fullPath, System.Drawing.Imaging.ImageFormat.Png);
                        img.Dispose();
                        Console.WriteLine("clipboard_image_captured " + filename);
                        Console.Out.Flush();
                    }
                }
            } catch { }
        }

        private void InitializeTray()
        {
            trayIcon = new NotifyIcon();
            trayIcon.Text = "MoodLink — Ready";
            trayIcon.Icon = this.Icon;
            trayIcon.Visible = true;
            trayIcon.DoubleClick += (s, e) => RestoreAndFocus();

            var contextMenu = new ContextMenu();
            contextMenu.MenuItems.Add("Open MoodLink", (s, e) => RestoreAndFocus());
            contextMenu.MenuItems.Add("-");
            contextMenu.MenuItems.Add("Quit MoodLink", (s, e) => {
                trayIcon.Visible = false;
                Application.Exit();
                Environment.Exit(0);
            });
            trayIcon.ContextMenu = contextMenu;
        }

        private void EnsureLaserForm()
        {
            if (laserForm == null || laserForm.IsDisposed)
            {
                laserForm = new LaserForm();
            }
            Rectangle primaryBounds = Screen.PrimaryScreen.Bounds;
            if (laserForm.Bounds != primaryBounds) {
                laserForm.Bounds = primaryBounds;
            }
            if (!laserForm.Visible)
            {
                laserForm.Show();
            }
        }

        private void ShowLaser(float x, float y)
        {
            EnsureLaserForm();
            laserForm.UpdatePosition(x, y);
        }

        private void HideLaser()
        {
            if (laserForm != null && !laserForm.IsDisposed)
            {
                laserForm.HidePointer();
            }
        }

        private void StartStdinReader()
        {
            Thread t = new Thread(() => {
                handleReady.Wait(5000);
                while (true)
                {
                    string line = Console.ReadLine();
                    if (line == null) break; // EOF
                    line = line.Trim();

                    try {
                        if (line == "window_focus")
                        {
                            SafeInvoke((MethodInvoker)delegate {
                                RestoreAndFocus();
                            });
                        }
                        else if (line.StartsWith("tray_status "))
                        {
                            string status = "MoodLink — " + line.Substring(12);
                            if (status.Length > 63) status = status.Substring(0, 63);
                            SafeInvoke((MethodInvoker)delegate {
                                if (trayIcon != null) trayIcon.Text = status;
                            });
                        }
                        else if (line.StartsWith("laser_move "))
                        {
                            var parts = line.Split(' ');
                            if (parts.Length == 3) {
                                float x = float.Parse(parts[1], System.Globalization.CultureInfo.InvariantCulture);
                                float y = float.Parse(parts[2], System.Globalization.CultureInfo.InvariantCulture);
                                SafeInvoke((MethodInvoker)delegate {
                                    ShowLaser(x, y);
                                });
                            }
                        }
                        else if (line == "laser_hide")
                        {
                            SafeInvoke((MethodInvoker)delegate {
                                HideLaser();
                            });
                        }
                        else if (line.StartsWith("ink_point "))
                        {
                            var parts = line.Split(' ');
                            if (parts.Length >= 5) {
                                float rx = float.Parse(parts[1], System.Globalization.CultureInfo.InvariantCulture);
                                float ry = float.Parse(parts[2], System.Globalization.CultureInfo.InvariantCulture);
                                bool isNew = parts[3] == "1";
                                int col = int.Parse(parts[4]);
                                SafeInvoke((MethodInvoker)delegate {
                                    EnsureLaserForm();
                                    laserForm.AddInkPoint(rx, ry, isNew, col);
                                });
                            }
                        }
                        else if (line == "ink_clear")
                        {
                            SafeInvoke((MethodInvoker)delegate {
                                if (laserForm != null && !laserForm.IsDisposed) laserForm.ClearInk();
                            });
                        }
                    } catch (Exception) { }
                }
            });
            t.IsBackground = true;
            t.Start();
        }

        async void InitializeAsync()
        {
            try {
                string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                string userDataFolder = System.IO.Path.Combine(localAppData, "MoodLink", "WebView2");
                if (!System.IO.Directory.Exists(userDataFolder)) {
                    System.IO.Directory.CreateDirectory(userDataFolder);
                }

                var env = await CoreWebView2Environment.CreateAsync(null, userDataFolder);
                await webView.EnsureCoreWebView2Async(env);

                webView.CoreWebView2.PermissionRequested += (s, e) => {
                    if (e.Uri != null && (e.Uri.StartsWith("http://localhost:") || e.Uri.StartsWith("http://127.0.0.1:"))) {
                        e.State = CoreWebView2PermissionState.Allow;
                    }
                };

                webView.CoreWebView2.WebMessageReceived += CoreWebView2_WebMessageReceived;

                await webView.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(@"
                    window.addEventListener('mousedown', function(e) {
                        if (e.target.closest('#btn-close') || e.target.closest('.btn-close')) {
                            window.chrome.webview.postMessage('close');
                            return;
                        }
                        if (e.target.closest('#btn-minimize') || e.target.closest('#btn-min') || e.target.closest('.btn-min')) {
                            window.chrome.webview.postMessage('minimize');
                            return;
                        }
                        if (e.target.closest('#btn-maximize') || e.target.closest('#btn-max') || e.target.closest('.btn-max')) {
                            window.chrome.webview.postMessage('maximize');
                            return;
                        }
                        if (e.target.closest('#titlebar') || e.target.closest('.titlebar') || e.target.closest('.titlebar-drag')) {
                            window.chrome.webview.postMessage('drag');
                        }
                    });
                ");

                webView.CoreWebView2.Navigate(string.Format("http://localhost:{0}", port));
            }
            catch (WebView2RuntimeNotFoundException ex)
            {
                Console.Error.WriteLine("[UI] WebView2 Runtime not found: " + ex.Message);
                Console.Error.Flush();
                var res = MessageBox.Show(
                    "MoodLink requires the Microsoft Edge WebView2 Runtime to display its desktop interface, but it is not installed on this PC.\n\nWould you like to open Microsoft's official WebView2 download page now?",
                    "MoodLink — WebView2 Runtime Required",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning
                );
                if (res == DialogResult.Yes) {
                    try { Process.Start("https://go.microsoft.com/fwlink/p/?LinkId=2124703"); } catch { }
                }
                if (trayIcon != null) trayIcon.Visible = false;
                Application.Exit();
                Environment.Exit(1);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("[UI] Failed to initialize WebView2: " + ex.ToString());
                Console.Error.Flush();
                MessageBox.Show(
                    "MoodLink could not initialize its desktop interface:\n\n" + ex.Message + "\n\nYou can still open http://localhost:" + port + " in your browser.",
                    "MoodLink — Startup Warning",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
            }
        }

        private void CoreWebView2_WebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            string msg = e.TryGetWebMessageAsString();
            if (msg == "drag")
            {
                ReleaseCapture();
                SendMessage(this.Handle, WM_NCLBUTTONDOWN, HT_CAPTION, 0);
            }
            else if (msg == "close")
            {
                this.Hide();
            }
            else if (msg == "minimize")
            {
                this.WindowState = FormWindowState.Minimized;
            }
            else if (msg == "maximize")
            {
                this.WindowState = this.WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
            }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                this.Hide();
            }
            else
            {
                try {
                    RemoveClipboardFormatListener(this.Handle);
                    if (hookHandle != IntPtr.Zero) UnhookWinEvent(hookHandle);
                } catch { }
                if (trayIcon != null) trayIcon.Visible = false;
            }
        }
    }

    public class LaserForm : Form
    {
        private PointF pointerPos;
        private bool showPointer = false;
        private List<StrokePoint> inkPoints = new List<StrokePoint>();
        private System.Windows.Forms.Timer fadeTimer;

        public LaserForm()
        {
            this.FormBorderStyle = FormBorderStyle.None;
            this.StartPosition = FormStartPosition.Manual;
            this.Bounds = Screen.PrimaryScreen.Bounds;
            this.TopMost = true;
            this.ShowInTaskbar = false;

            this.BackColor = Color.Magenta;
            this.TransparencyKey = Color.Magenta;

            fadeTimer = new System.Windows.Forms.Timer();
            fadeTimer.Interval = 40;
            fadeTimer.Tick += (s, e) => {
                bool changed = false;
                lock (inkPoints) {
                    if (inkPoints.Count > 0) {
                        long now = Environment.TickCount;
                        inkPoints.RemoveAll(p => (now - p.Timestamp) > 3500);
                        changed = true;
                    }
                }
                if (changed) this.Invalidate();
            };
            fadeTimer.Start();
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            int initialStyle = GetWindowLong(this.Handle, -20);
            SetWindowLong(this.Handle, -20, initialStyle | 0x80000 | 0x20); // WS_EX_LAYERED | WS_EX_TRANSPARENT
        }

        [DllImport("user32.dll", SetLastError = true)]
        static extern int GetWindowLong(IntPtr hWnd, int nIndex);
        [DllImport("user32.dll")]
        static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

        public void UpdatePosition(float rx, float ry)
        {
            this.pointerPos = new PointF(rx * this.Width, ry * this.Height);
            this.showPointer = true;
            this.Invalidate();
        }

        public void HidePointer()
        {
            this.showPointer = false;
            this.Invalidate();
        }

        public void AddInkPoint(float rx, float ry, bool isNewStroke, int colorType)
        {
            Color col = (colorType == 1) ? Color.FromArgb(250, 204, 21) : Color.FromArgb(34, 197, 94);
            lock (inkPoints) {
                inkPoints.Add(new StrokePoint {
                    Point = new PointF(rx * this.Width, ry * this.Height),
                    Timestamp = Environment.TickCount,
                    IsNewStroke = isNewStroke,
                    Color = col
                });
            }
            this.Invalidate();
        }

        public void ClearInk()
        {
            lock (inkPoints) {
                inkPoints.Clear();
            }
            this.Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            e.Graphics.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;

            long now = Environment.TickCount;

            lock (inkPoints)
            {
                for (int i = 1; i < inkPoints.Count; i++)
                {
                    var p1 = inkPoints[i - 1];
                    var p2 = inkPoints[i];
                    if (p2.IsNewStroke) continue;

                    long age = now - p2.Timestamp;
                    if (age >= 3500) continue;
                    int alpha = (int)(255 * (1.0f - (float)age / 3500f));
                    if (alpha < 5) continue;
                    alpha = Math.Max(0, Math.Min(255, alpha));

                    using (var pen = new Pen(Color.FromArgb(alpha, p2.Color.R, p2.Color.G, p2.Color.B), 5f))
                    {
                        pen.StartCap = System.Drawing.Drawing2D.LineCap.Round;
                        pen.EndCap = System.Drawing.Drawing2D.LineCap.Round;
                        e.Graphics.DrawLine(pen, p1.Point, p2.Point);
                    }
                }
            }

            if (showPointer)
            {
                float radius = 10f;
                using (var glowPen = new Pen(Color.FromArgb(120, 34, 197, 94), 5f))
                {
                    e.Graphics.DrawEllipse(glowPen, pointerPos.X - radius - 2, pointerPos.Y - radius - 2, (radius + 2) * 2, (radius + 2) * 2);
                }
                using (var brush = new SolidBrush(Color.FromArgb(34, 197, 94)))
                {
                    e.Graphics.FillEllipse(brush, pointerPos.X - radius, pointerPos.Y - radius, radius * 2, radius * 2);
                }
                using (var coreBrush = new SolidBrush(Color.FromArgb(220, 255, 255, 255)))
                {
                    e.Graphics.FillEllipse(coreBrush, pointerPos.X - 3, pointerPos.Y - 3, 6, 6);
                }
            }
        }
    }
}
