// Bundled with the Cordis plugin and materialized privately for Windows PowerShell 5.1.
export const desktopSessionHelper = String.raw`
param(
    [ValidateSet('inspect','check','credential','viewer','logoff','launcher','agent','worker','agent-worker')][string] $Mode,
    [uint32] $SessionId = 0,
    [uint32] $ParentPid = 0,
    [string] $PipeName = ''
)
$ErrorActionPreference = 'Stop'
# Workers start through Task Scheduler in the child session. Games started there get the original directory back.
$userTemp = $env:TEMP
$env:TEMP = $PSScriptRoot
$env:TMP = $PSScriptRoot
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$source = @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[ComImport, Guid("302D8188-0052-4807-806A-362B628F9AC5"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IRdpSettings {
    void Set([MarshalAs(UnmanagedType.BStr)] string name, [MarshalAs(UnmanagedType.Struct)] ref object value);
    void Get([MarshalAs(UnmanagedType.BStr)] string name, [MarshalAs(UnmanagedType.Struct)] out object value);
}

// Only the named members are called. The rest keep the vtable order of mstscax.dll.
[ComImport, Guid("4F6996D5-D7B1-412C-B0FF-063718566907"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IRdpNonScriptable5 {
    void a0(); void a1(); void a2(); void a3(); void a4(); void a5(); void a6(); void a7(); void a8(); void a9();
    void a10(); void a11(); void a12(); void a13(); void a14(); void a15(); void a16(); void a17(); void a18(); void a19();
    void a20(); void a21(); void a22(); void a23(); void a24(); void a25(); void a26(); void a27(); void a28(); void a29();
    void a30(); void a31(); void a32(); void a33(); void a34(); void a35(); void a36(); void a37(); void a38(); void a39();
    void a40(); void a41();
    void AllowCredentialSaving([MarshalAs(UnmanagedType.VariantBool)] bool value);
    void b0(); void b1(); void b2(); void b3(); void b4(); void b5(); void b6();
    void UseMultimon([MarshalAs(UnmanagedType.VariantBool)] bool value);
    void c0(); void c1(); void c2(); void c3(); void c4(); void c5(); void c6(); void c7(); void c8();
    void AllowPromptingForCredentials([MarshalAs(UnmanagedType.VariantBool)] bool value);
}

// The session stops rendering when its preview is minimized, so the window moves off every screen instead.
public sealed class PreviewForm : Form {
    [DllImport("user32")] static extern bool ShowWindow(IntPtr hwnd, int command);
    [DllImport("user32")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);
    [DllImport("user32")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32")] static extern IntPtr GetShellWindow();
    readonly bool background;
    bool parked, closing;
    Point visible;
    public PreviewForm(bool background) { this.background = background; }
    protected override bool ShowWithoutActivation { get { return background; } }
    // The helper process starts hidden, which also hides its first window.
    public void Reveal() {
        visible = Location;
        if (background) { ShowWindow(Handle, 4); Park(); }
        else { ShowWindow(Handle, 5); SetForegroundWindow(Handle); }
    }
    public void Finish() { closing = true; Close(); }
    public void Unpark() {
        parked = false;
        SetWindowPos(Handle, IntPtr.Zero, visible.X, visible.Y, 0, 0, 1);
        SetForegroundWindow(Handle);
    }
    void Park() {
        if (!parked) visible = Location;
        parked = true;
        var screen = SystemInformation.VirtualScreen;
        SetWindowPos(Handle, new IntPtr(1), screen.Right + 64, screen.Top, 0, 0, 0x11);
        if (GetForegroundWindow() == Handle) SetForegroundWindow(GetShellWindow());
    }
    protected override void WndProc(ref Message message) {
        if (message.Msg == 0x112 && (message.WParam.ToInt64() & 0xFFF0) == 0xF020) {
            if (parked) Unpark(); else Park();
            return;
        }
        base.WndProc(ref message);
        if (message.Msg == 0x7E && parked) Park();
    }
    protected override void OnActivated(EventArgs args) {
        base.OnActivated(args);
        if (parked) Unpark();
    }
    protected override void OnResize(EventArgs args) {
        base.OnResize(args);
        if (WindowState != FormWindowState.Minimized || !IsHandleCreated) return;
        BeginInvoke((Action) delegate { ShowWindow(Handle, 4); Park(); });
    }
    protected override void OnFormClosing(FormClosingEventArgs args) {
        if (!closing && args.CloseReason == CloseReason.UserClosing) { args.Cancel = true; Park(); }
        base.OnFormClosing(args);
    }
}

public static class MasChildDesktop {
    [DllImport("advapi32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool LogonUser(string user, string domain, string password, int type, int provider, out IntPtr token);
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref uint size);
    delegate bool WindowVisitor(IntPtr hwnd, IntPtr data);
    [DllImport("user32")] static extern bool EnumWindows(WindowVisitor visitor, IntPtr data);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32")] static extern IntPtr GetWindow(IntPtr hwnd, uint relation);
    [DllImport("user32")] static extern int GetWindowLong(IntPtr hwnd, int index);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder text, int size);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int size);
    [DllImport("user32")] static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr first, IntPtr second);
    struct Bounds { public int Left, Top, Right, Bottom; }
    [DllImport("user32")] static extern bool GetWindowRect(IntPtr hwnd, out Bounds bounds);
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 262144, RecursionLimit = 20 };
    [DllImport("wtsapi32", SetLastError = true)] static extern bool WTSGetChildSessionId(out uint id);
    [DllImport("wtsapi32", SetLastError = true)] static extern bool WTSIsChildSessionsEnabled(out bool enabled);
    [DllImport("wtsapi32", SetLastError = true)] static extern bool WTSEnableChildSessions(bool enabled);
    [DllImport("wtsapi32", SetLastError = true)] static extern bool WTSLogoffSession(IntPtr server, uint id, bool wait);
    [DllImport("wtsapi32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool WTSQuerySessionInformation(IntPtr server, uint id, int field, out IntPtr data, out uint bytes);
    [DllImport("wtsapi32")] static extern void WTSFreeMemory(IntPtr data);
    [DllImport("atl")] static extern bool AtlAxWinInit();
    [DllImport("atl", CharSet = CharSet.Unicode)]
    static extern int AtlAxCreateControlEx(string classId, IntPtr hwnd, IntPtr stream, IntPtr container, out IntPtr control, ref Guid iid, IntPtr sink);
    [DllImport("kernel32", SetLastError = true)] static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint pid);
    [DllImport("kernel32", SetLastError = true)] static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
    [DllImport("kernel32", SetLastError = true)] static extern bool ProcessIdToSessionId(uint pid, out uint session);
    [DllImport("kernel32", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("advapi32", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("kernel32", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int type, ref JobLimits limits, uint size);
    [DllImport("kernel32", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct JobLimits {
        public BasicLimits Basic;
        public ulong Read, Write, Other, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    static void Check(bool success) {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    public static uint Child() {
        uint id;
        if (!WTSGetChildSessionId(out id)) {
            if (Marshal.GetLastWin32Error() == 1168) return 0;
            Check(false);
        }
        if (id == uint.MaxValue) return 0;
        // Windows keeps returning the last id for a while after that session is gone.
        IntPtr data;
        uint bytes;
        if (WTSQuerySessionInformation(IntPtr.Zero, id, 8, out data, out bytes)) WTSFreeMemory(data);
        else if (Marshal.GetLastWin32Error() == 2) return 0;
        return id;
    }
    public static bool Enabled() {
        bool enabled;
        Check(WTSIsChildSessionsEnabled(out enabled));
        return enabled;
    }
    static string SessionName(uint id, int field) {
        IntPtr data;
        uint bytes;
        Check(WTSQuerySessionInformation(IntPtr.Zero, id, field, out data, out bytes));
        try { return Marshal.PtrToStringUni(data) ?? ""; }
        finally { WTSFreeMemory(data); }
    }
    public static bool Active(uint id) {
        IntPtr data;
        uint bytes;
        if (id == 0) return false;
        // The query fails while the session is still being created.
        if (!WTSQuerySessionInformation(IntPtr.Zero, id, 8, out data, out bytes)) return false;
        try { return bytes == sizeof(int) && Marshal.ReadInt32(data) == 0; }
        finally { WTSFreeMemory(data); }
    }
    // Windows reuses session ids, so the sign-in time tells two sessions apart. It stays the same when a session reconnects.
    public static string Logon(uint id) {
        IntPtr data;
        uint bytes;
        if (id == 0 || !WTSQuerySessionInformation(IntPtr.Zero, id, 24, out data, out bytes)) return "0";
        // LogonTime of WTSINFOW.
        try { return bytes >= 216 ? Marshal.ReadInt64(data, 200).ToString() : "0"; }
        finally { WTSFreeMemory(data); }
    }
    static bool SameUser(uint id) {
        var user = SessionName(id, 5);
        var domain = SessionName(id, 7);
        var actual = string.IsNullOrEmpty(domain) ? user : domain + "\\" + user;
        return string.Equals(WindowsIdentity.GetCurrent().Name, actual, StringComparison.OrdinalIgnoreCase);
    }
    public static void RequireChild(uint id, bool active) {
        if (id == 0 || id == (uint) Process.GetCurrentProcess().SessionId || Child() != id || !SameUser(id) || (active && !Active(id)))
            throw new InvalidOperationException("桌面分身会话已变化、未连接或属于其他帐户。");
    }
    public static void Logoff(uint id) {
        if (Child() == 0) return;
        RequireChild(id, false);
        Check(WTSLogoffSession(IntPtr.Zero, id, true));
    }
    public static void CheckClient(IntPtr pipe, uint id) {
        uint pid, session;
        Check(GetNamedPipeClientProcessId(pipe, out pid));
        Check(ProcessIdToSessionId(pid, out session));
        if (session != id) throw new InvalidOperationException("工作进程会话不匹配。");
        var process = OpenProcess(0x1000, false, pid);
        Check(process != IntPtr.Zero);
        try {
            IntPtr token;
            Check(OpenProcessToken(process, 8, out token));
            try {
                using (var client = new WindowsIdentity(token))
                    if (!WindowsIdentity.GetCurrent().User.Equals(client.User))
                        throw new InvalidOperationException("工作进程帳户不匹配。");
            } finally { CloseHandle(token); }
        } finally { CloseHandle(process); }
    }
    static void Send(TextWriter writer, object message) {
        lock (writer) { writer.WriteLine(Json.Serialize(message)); writer.Flush(); }
    }
    public static void ReportError(string message) { Send(Console.Out, new { type = "error", message = message }); }
    // 0: verified, -1: another Windows account, otherwise the Win32 error. An interactive logon also caches the password on this machine.
    public static int Verify(string account, string password) {
        var parts = account.Split(new[] {'\\'}, 2);
        IntPtr token;
        if (!LogonUser(parts[parts.Length - 1], parts.Length == 2 ? parts[0] : ".", password, 2, 0, out token)) return Marshal.GetLastWin32Error();
        try {
            using (var user = new WindowsIdentity(token)) return user.User.Equals(WindowsIdentity.GetCurrent().User) ? 0 : -1;
        } finally { CloseHandle(token); }
    }
    static Size Fit(int width, int height) {
        var area = Screen.PrimaryScreen.WorkingArea;
        var scale = Math.Min(1, Math.Min(area.Width * 0.8 / width, area.Height * 0.8 / height));
        return new Size((int) (width * scale), (int) (height * scale));
    }
    public static void Preview(uint expected, string account, string password, int width, int height, bool background) {
        if (!Environment.UserInteractive || Process.GetCurrentProcess().SessionId == 0)
            throw new InvalidOperationException("请在 Windows 交互式父会话中打开应用。");
        if (Child() != expected) throw new InvalidOperationException("已有其他桌面分身。");
        if (!Enabled()) throw new InvalidOperationException("Windows 尚未启用子会话，请先开通桌面分身。");
        if (expected != 0) RequireChild(expected, false);
        // Other codes, such as an unreachable network, do not say anything about the password.
        var code = Verify(account, password);
        if (code == -1 || code == 1326 || code == 1327 || code == 1330 || code == 1907 || code == 1909) {
            Send(Console.Out, new { type = "rejected", code = code });
            throw new InvalidOperationException("保存的 Windows 密码无法登录（" + code + "），请重新验证密码。");
        }
        if (!AtlAxWinInit()) throw new InvalidOperationException("无法初始化 Windows RDP ActiveX。");
        using (var form = new PreviewForm(background) { Text = "MASuzuran 桌面分身（关闭或最小化后继续在后台运行）", ClientSize = Fit(width, height), StartPosition = FormStartPosition.CenterScreen })
        using (var host = new Panel { Dock = DockStyle.Fill })
        using (var clock = new System.Windows.Forms.Timer { Interval = 250 }) {
            form.Controls.Add(host);
            object control = null;
            var connected = false;
            var failed = false;
            var began = DateTime.UtcNow;
            var command = Task.Factory.StartNew(() => Console.ReadLine());
            Action finish = delegate {
                clock.Stop();
                // A dialog of the RDP control can keep the window open, so the process ends on its own after a moment.
                new Thread(() => { Thread.Sleep(3000); Environment.Exit(failed ? 1 : 0); }) { IsBackground = true }.Start();
                form.Finish();
            };
            Action<string> fail = delegate(string message) {
                if (failed) return;
                failed = true;
                ReportError(message);
                finish();
            };
            form.Shown += delegate {
                try {
                    form.Reveal();
                    IntPtr unknown;
                    Guid iid = Guid.Empty;
                    Marshal.ThrowExceptionForHR(AtlAxCreateControlEx("{A0C63C30-F08D-4AB4-907C-34905D770C7D}",
                        host.Handle, IntPtr.Zero, IntPtr.Zero, out unknown, ref iid, IntPtr.Zero));
                    try { control = Marshal.GetObjectForIUnknown(unknown); }
                    finally { Marshal.Release(unknown); }
                    dynamic rdp = control;
                    rdp.Server = "localhost";
                    rdp.DesktopWidth = width;
                    rdp.DesktopHeight = height;
                    rdp.ColorDepth = 32;
                    rdp.SecuredSettings2.AudioRedirectionMode = 0;
                    var port = Microsoft.Win32.Registry.GetValue(@"HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp", "PortNumber", 3389);
                    rdp.AdvancedSettings7.RDPPort = port is int ? (int) port : 3389;
                    rdp.AdvancedSettings7.EnableCredSspSupport = true;
                    rdp.AdvancedSettings7.SmartSizing = true;
                    rdp.AdvancedSettings7.EnableAutoReconnect = false;
                    rdp.AdvancedSettings7.RedirectDrives = false;
                    rdp.AdvancedSettings7.RedirectClipboard = false;
                    rdp.AdvancedSettings7.GrabFocusOnConnect = !background;
                    // Nobody may be there to answer a password prompt: the login either works or fails.
                    var quiet = (IRdpNonScriptable5) control;
                    quiet.AllowCredentialSaving(false);
                    quiet.UseMultimon(false);
                    quiet.AllowPromptingForCredentials(false);
                    object enabled = true;
                    ((IRdpSettings) control).Set("ConnectToChildSession", ref enabled);
                    // Keeps the input method candidates of the main desktop in place. Older controls do not know this setting.
                    object disabled = false;
                    try { ((IRdpSettings) control).Set("RedirectTextProcessing", ref disabled); }
                    catch (Exception error) { if (!(error is COMException || error is ArgumentException)) throw; }
                    var identity = account.Split(new[] {'\\'}, 2);
                    rdp.UserName = identity[identity.Length - 1];
                    if (identity.Length == 2) rdp.Domain = identity[0];
                    rdp.AdvancedSettings7.ClearTextPassword = password;
                    if (Child() != expected) throw new InvalidOperationException("桌面分身已由其他程序打开。");
                    rdp.Connect();
                    Send(Console.Out, new { type = "connecting" });
                    began = DateTime.UtcNow;
                    clock.Start();
                } catch (Exception error) { fail(error.Message); }
            };
            clock.Tick += delegate {
                if (command.IsCompleted) {
                    if (command.Result != "show") { finish(); return; }
                    command = Task.Factory.StartNew(() => Console.ReadLine());
                    form.Unpark();
                }
                try {
                    dynamic rdp = control;
                    var state = (int) rdp.Connected;
                    var id = Child();
                    if (state == 1 && id != 0 && Active(id) && SameUser(id)) {
                        if (connected) return;
                        if (expected != 0 && id != expected) throw new InvalidOperationException("桌面分身会话已变化。");
                        Send(Console.Out, new { type = "connected", sessionId = id, logon = Logon(id) });
                        connected = true;
                        return;
                    }
                    var waited = (DateTime.UtcNow - began).TotalSeconds;
                    if (connected) fail("桌面分身已断开。");
                    else if (state == 0 && waited > 3) fail("Windows 拒绝了桌面分身的登录（" + (int) rdp.ExtendedDisconnectReason + "）。");
                    else if (waited > 90) fail("等待桌面分身连接超时。");
                } catch (Exception error) { fail(error.Message); }
            };
            try { Application.Run(form); }
            finally {
                clock.Stop();
                if (control != null) {
                    try { ((dynamic) control).Disconnect(); }
                    catch (COMException) {}
                    finally { Marshal.FinalReleaseComObject(control); }
                }
                Send(Console.Out, new { type = "disconnected" });
            }
        }
    }

    // Plain arguments stay unquoted, as Node passes them. cmd.exe does not accept a quoted /c.
    static string Quote(string arg) {
        if (arg.Length > 0 && arg.IndexOfAny(new[] {' ', '\t', '\n', '\v', '"'}) < 0) return arg;
        var output = new StringBuilder("\"");
        var slashes = 0;
        foreach (var ch in arg) {
            if (ch == '\\') { slashes++; continue; }
            if (ch == '"') output.Append('\\', 2 * slashes + 1);
            else output.Append('\\', slashes);
            output.Append(ch);
            slashes = 0;
        }
        output.Append('\\', 2 * slashes).Append('"');
        return output.ToString();
    }
    public sealed class Launch {
        public string command { get; set; }
        public string[] args { get; set; }
        public string cwd { get; set; }
        public Dictionary<string, string> env { get; set; }
        public string stdin { get; set; }
    }
    static NamedPipeClientStream Controller(string pipeName, uint parentPid, uint sessionId) {
        if (sessionId == 0 || Process.GetCurrentProcess().SessionId != sessionId)
            throw new InvalidOperationException("工作进程会话不匹配。");
        var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
        try {
            pipe.Connect(12000);
            uint serverPid;
            Check(GetNamedPipeServerProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out serverPid));
            if (serverPid != parentPid) throw new InvalidOperationException("控制端 PID 不匹配。");
            return pipe;
        } catch { pipe.Dispose(); throw; }
    }

    public sealed class Request {
        public int id { get; set; }
        public string op { get; set; }
        public string command { get; set; }
        public string[] args { get; set; }
        public string cwd { get; set; }
    }
    // Serves the host for as long as it is connected. Programs started here outlive the agent.
    public static void Agent(string pipeName, uint parentPid, uint sessionId, string userTemp) {
        using (var pipe = Controller(pipeName, parentPid, sessionId)) {
            var reader = new StreamReader(pipe, Utf8);
            var writer = new StreamWriter(pipe, Utf8);
            // Open handles keep Windows from reusing the ids of started programs.
            var started = new List<Process>();
            new Thread(DismissShellError) { IsBackground = true }.Start();
            Send(writer, new { type = "started", logon = Logon((uint)Process.GetCurrentProcess().SessionId) });
            try {
                string line;
                while ((line = reader.ReadLine()) != null && line != "stop") {
                    var request = Json.Deserialize<Request>(line);
                    object value = null;
                    string failure = null;
                    try {
                        if (request.op == "start") value = StartProgram(request, userTemp, started);
                        else if (request.op == "list") value = Programs(request.command, sessionId);
                        else if (request.op == "open") {
                            var scheme = request.command.Split(':')[0];
                            using (var handler = Microsoft.Win32.Registry.ClassesRoot.OpenSubKey(scheme + @"\shell\open\command")) {
                                if (handler == null) throw new InvalidOperationException("当前 Windows 用户未注册 " + scheme + " URL 协议，请在该程序的设置中启用。");
                            }
                            using (Process.Start(new ProcessStartInfo(request.command) { UseShellExecute = true })) {}
                        } else throw new InvalidOperationException("未知的分身请求。");
                    } catch (Win32Exception error) {
                        failure = error.NativeErrorCode == 740 ? "该程序需要管理员权限，请以管理员身份运行 MASuzuran。" : error.Message;
                    } catch (Exception error) { failure = error.Message; }
                    Send(writer, new { type = "reply", id = request.id, value = value, error = failure });
                }
            } catch (IOException) {}
        }
    }
    static object StartProgram(Request request, string userTemp, List<Process> started) {
        var start = new ProcessStartInfo(request.command, String.Join(" ", Array.ConvertAll(request.args ?? new string[0], Quote))) {
            WorkingDirectory = request.cwd ?? "", UseShellExecute = false, CreateNoWindow = true,
        };
        start.EnvironmentVariables["TEMP"] = userTemp;
        start.EnvironmentVariables["TMP"] = userTemp;
        var process = Process.Start(start);
        started.Add(process);
        return new { pid = process.Id };
    }
    static string ImagePath(uint pid) {
        var process = OpenProcess(0x1000, false, pid);
        if (process == IntPtr.Zero) return null;
        try {
            var size = 32768u;
            var name = new StringBuilder((int) size);
            return QueryFullProcessImageName(process, 0, name, ref size) ? name.ToString() : null;
        } finally { CloseHandle(process); }
    }
    static object Programs(string wanted, uint sessionId) {
        var windows = new Dictionary<uint, KeyValuePair<long, long>>();
        EnumWindows(delegate(IntPtr hwnd, IntPtr data) {
            // Main windows only: visible, without an owner and not a tool window.
            if (!IsWindowVisible(hwnd) || GetWindow(hwnd, 4) != IntPtr.Zero || (GetWindowLong(hwnd, -20) & 0x80) != 0) return true;
            uint pid;
            Bounds bounds;
            GetWindowThreadProcessId(hwnd, out pid);
            if (!GetWindowRect(hwnd, out bounds)) return true;
            var area = (long) (bounds.Right - bounds.Left) * (bounds.Bottom - bounds.Top);
            KeyValuePair<long, long> best;
            if (!windows.TryGetValue(pid, out best) || area > best.Key) windows[pid] = new KeyValuePair<long, long>(area, hwnd.ToInt64());
            return true;
        }, IntPtr.Zero);
        var rows = new List<object>();
        foreach (var process in Process.GetProcesses()) using (process) {
            uint session;
            var pid = (uint) process.Id;
            if (!ProcessIdToSessionId(pid, out session) || session != sessionId) continue;
            var image = ImagePath(pid);
            if (image == null) continue;
            var leaf = Path.GetFileName(image);
            // Short names are resolved by the caller.
            if (!String.Equals(leaf, wanted, StringComparison.OrdinalIgnoreCase) && leaf.IndexOf('~') < 0) continue;
            KeyValuePair<long, long> window;
            windows.TryGetValue(pid, out window);
            rows.Add(new { pid = pid, image = image, windowHandle = window.Value });
        }
        return rows;
    }
    // Windows shows this error of its own shell when a child session signs in; it would cover the game.
    static void DismissShellError() {
        var system = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        var tail = @"\SystemApps\MicrosoftWindows.Client.CBS_cw5n1h2txyewy\CrossDeviceResume.exe";
        var shell = Path.Combine(system, @"System32\sihost.exe");
        var deadline = DateTime.UtcNow.AddSeconds(60);
        while (DateTime.UtcNow < deadline) {
            EnumWindows(delegate(IntPtr hwnd, IntPtr data) {
                var text = new StringBuilder(512);
                if (!IsWindowVisible(hwnd) || GetClassName(hwnd, text, 512) == 0 || text.ToString() != "#32770") return true;
                GetWindowText(hwnd, text, 512);
                var title = text.ToString();
                if (!String.Equals(title, system + tail, StringComparison.OrdinalIgnoreCase) && !String.Equals(title, "%SystemRoot%" + tail, StringComparison.OrdinalIgnoreCase)) return true;
                uint pid;
                GetWindowThreadProcessId(hwnd, out pid);
                if (String.Equals(ImagePath(pid), shell, StringComparison.OrdinalIgnoreCase)) PostMessage(hwnd, 0x10, IntPtr.Zero, IntPtr.Zero);
                return true;
            }, IntPtr.Zero);
            Thread.Sleep(500);
        }
    }

    // Programs write UTF-8 or the system code page, sometimes both in one run.
    static void Pump(Stream stream, TextWriter writer) {
        var strict = new UTF8Encoding(false, true);
        var line = new MemoryStream();
        var buffer = new byte[8192];
        Action flush = delegate {
            var bytes = line.ToArray();
            line.SetLength(0);
            string value;
            try { value = strict.GetString(bytes); }
            catch (DecoderFallbackException) { value = Encoding.Default.GetString(bytes); }
            Log(writer, value.TrimEnd('\r'));
        };
        int count;
        while ((count = stream.Read(buffer, 0, buffer.Length)) > 0) {
            for (var index = 0; index < count; index++) {
                if (buffer[index] == '\n') flush();
                else line.WriteByte(buffer[index]);
            }
        }
        if (line.Length > 0) flush();
    }
    public static void Worker(string pipeName, uint parentPid, uint sessionId) {
        using (var pipe = Controller(pipeName, parentPid, sessionId)) {
            using (var reader = new StreamReader(pipe, Utf8))
            using (var writer = new StreamWriter(pipe, Utf8)) {
                try {
                    var launch = Json.Deserialize<Launch>(reader.ReadLine());
                    if (launch == null || String.IsNullOrWhiteSpace(launch.command)) throw new InvalidOperationException("缺少脚本程序。");
                    var job = CreateJobObject(IntPtr.Zero, null);
                    Check(job != IntPtr.Zero);
                    var limits = new JobLimits { Basic = new BasicLimits { Flags = 0x2000 } };
                    Check(SetInformationJobObject(job, 9, ref limits, (uint) Marshal.SizeOf(typeof(JobLimits))));
                    Check(AssignProcessToJobObject(job, GetCurrentProcess()));
                    // Stopping the run ends the worker, and with it every descendant. A script that exits by itself leaves them running.
                    var start = new ProcessStartInfo(launch.command, String.Join(" ", Array.ConvertAll(launch.args ?? new string[0], Quote))) {
                        WorkingDirectory = launch.cwd ?? "", UseShellExecute = false, RedirectStandardInput = true,
                        RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true,
                    };
                    if (launch.env != null) foreach (var pair in launch.env) start.EnvironmentVariables[pair.Key] = pair.Value;
                    using (var process = new Process { StartInfo = start }) {
                        Check(process.Start());
                        if (launch.stdin == null) process.StandardInput.Close();
                        else { process.StandardInput.WriteLine(launch.stdin); process.StandardInput.Flush(); }
                        Send(writer, new { type = "started" });
                        var output = new[] { process.StandardOutput, process.StandardError };
                        var pumps = Array.ConvertAll(output, source => Task.Factory.StartNew(() => Pump(source.BaseStream, writer), TaskCreationOptions.LongRunning));
                        var pending = Task.Factory.StartNew(() => reader.ReadLine());
                        while (!process.WaitForExit(250)) {
                            if (!pending.IsCompleted && Active(sessionId)) continue;
                            if (launch.stdin == null) return;
                            process.StandardInput.WriteLine("{\"type\":\"stop\"}");
                            process.StandardInput.Flush();
                            if (!process.WaitForExit(4000)) return;
                            break;
                        }
                        // Programs the script left running, such as the game, may still hold its output.
                        Task.WaitAll(pumps, 2000);
                        limits.Basic.Flags = 0;
                        Check(SetInformationJobObject(job, 9, ref limits, (uint) Marshal.SizeOf(typeof(JobLimits))));
                        Send(writer, new { type = "exit", code = process.ExitCode });
                    }
                } catch (Exception error) {
                    try { Send(writer, new { type = "error", message = error.Message }); }
                    catch (IOException) {}
                }
            }
        }
    }
    public static Task<string> WatchController() { return Task.Factory.StartNew(() => Console.ReadLine()); }
    public static bool WaitForWorker(NamedPipeServerStream pipe, Task<string> stopped) {
        var pending = pipe.WaitForConnectionAsync();
        var ready = Task.WaitAny(new Task[] { pending, stopped }, 18000);
        if (ready == 1) return false;
        if (ready != 0) throw new TimeoutException("启动分身进程超时。");
        pending.GetAwaiter().GetResult();
        return true;
    }
    public static void Relay(NamedPipeServerStream pipe, string payload, Task<string> stopped) {
        var reader = new StreamReader(pipe, Utf8);
        var writer = new StreamWriter(pipe, Utf8);
        writer.WriteLine(payload);
        writer.Flush();
        var deadline = DateTime.MaxValue;
        try {
            while (true) {
                var result = reader.ReadLineAsync();
                if (deadline == DateTime.MaxValue && Task.WaitAny(result, stopped) != 0) {
                    writer.WriteLine("stop");
                    writer.Flush();
                    deadline = DateTime.UtcNow.AddMilliseconds(4500);
                }
                if (deadline != DateTime.MaxValue) {
                    var remaining = Math.Max(0, (int)(deadline - DateTime.UtcNow).TotalMilliseconds);
                    if (!result.Wait(remaining)) return;
                }
                var line = result.GetAwaiter().GetResult();
                if (line == null) return;
                Console.WriteLine(line);
            }
        } catch (IOException) {}
        catch (AggregateException error) { if (!(error.InnerException is IOException)) throw; }
    }
    // Passes requests on to the agent and its replies back until either side ends.
    public static void RelayAgent(NamedPipeServerStream pipe, Task<string> input) {
        var reader = new StreamReader(pipe, Utf8);
        var writer = new StreamWriter(pipe, Utf8);
        try {
            var output = reader.ReadLineAsync();
            while (true) {
                if (Task.WaitAny(output, input) == 0) {
                    var line = output.GetAwaiter().GetResult();
                    if (line == null) return;
                    Console.WriteLine(line);
                    output = reader.ReadLineAsync();
                    continue;
                }
                var request = input.Result;
                writer.WriteLine(request ?? "stop");
                writer.Flush();
                if (request == null || request == "stop") { output.Wait(2000); return; }
                input = Task.Factory.StartNew(() => Console.ReadLine());
            }
        } catch (IOException) {}
        catch (AggregateException error) { if (!(error.InnerException is IOException)) throw; }
    }
    static void Log(TextWriter writer, string line) {
        if (line == null) return;
        try { Send(writer, new { type = "log", line = line.Length > 16000 ? line.Substring(0, 16000) : line }); }
        catch (IOException) {}
    }
}
'@
try {
    Add-Type -TypeDefinition $source -ReferencedAssemblies System, System.Core, System.Windows.Forms, System.Drawing, System.Web.Extensions, Microsoft.CSharp
    switch ($Mode) {
        'inspect' {
            $child = [MasChildDesktop]::Child()
            $enabled = [MasChildDesktop]::Enabled()
            $result = @{ type = 'status'; sessionId = $child; enabled = $enabled; active = ($child -ne 0 -and [MasChildDesktop]::Active($child)); logon = [MasChildDesktop]::Logon($child); parentId = [Diagnostics.Process]::GetCurrentProcess().SessionId }
            [Console]::WriteLine(($result | ConvertTo-Json -Compress))
        }
        'viewer' {
            $request = [Console]::ReadLine() | ConvertFrom-Json
            Add-Type -AssemblyName System.Security
            $saved = Get-Content -LiteralPath $request.credential -Raw -Encoding UTF8 | ConvertFrom-Json
            try { $secret = [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($saved.secret), $null, 'CurrentUser')) }
            catch { throw '保存的 Windows 密码不属于当前 Windows 用户，请重新验证密码。' }
            [MasChildDesktop]::Preview($SessionId, [string]$saved.account, $secret, [int]$request.width, [int]$request.height, [bool]$request.background)
        }
        'check' {
            $system = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'
            $read = { param($path, $name) (Get-ItemProperty -LiteralPath $path -Name $name -ErrorAction SilentlyContinue).$name }
            $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
            $service = Get-CimInstance Win32_Service -Filter "Name='TermService'"
            $policy = & $read 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services' 'fDenyTSConnections'
            $port = & $read ($system + '\WinStations\RDP-Tcp') 'PortNumber'
            if (-not $port) { $port = 3389 }
            $listening = $false
            $client = [Net.Sockets.TcpClient]::new()
            try { $listening = $client.ConnectAsync('127.0.0.1', $port).Wait(1000) } catch {} finally { $client.Dispose() }
            $user = Get-LocalUser -SID $identity.User -ErrorAction SilentlyContinue
            # Group name of the built-in "Remote Desktop" firewall rules, independent of the display language.
            $exposed = @(Get-NetFirewallRule -Group '@FirewallAPI.dll,-28752' -ErrorAction SilentlyContinue | Where-Object { $_.Enabled -eq 'True' -and $_.Action -eq 'Allow' }).Count -gt 0
            $result = @{ type = 'check'
                edition = [string](& $read 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' 'EditionID')
                build = [Environment]::OSVersion.Version.Build
                x64 = [Environment]::Is64BitOperatingSystem
                interactive = [Diagnostics.Process]::GetCurrentProcess().SessionId -ne 0
                control = Test-Path -LiteralPath (Join-Path $env:SystemRoot 'System32\mstscax.dll')
                scheduler = (Get-Service Schedule).Status -eq 'Running'
                service = [string]$service.State
                startMode = [string]$service.StartMode
                child = [MasChildDesktop]::Enabled()
                policyDenied = $policy -eq 1
                denied = $policy -ne 0 -and (& $read $system 'fDenyTSConnections') -ne 0
                localDenied = (& $read $system 'fDenyTSConnections') -ne 0
                listening = $listening
                exposed = $exposed
                microsoft = "$($user.PrincipalSource)" -eq 'MicrosoftAccount'
            }
            [Console]::WriteLine(($result | ConvertTo-Json -Compress))
        }
        'credential' {
            $request = [Console]::ReadLine() | ConvertFrom-Json
            Add-Type -AssemblyName System.Windows.Forms, System.Drawing, System.Security
            Add-Type -Namespace Mas -Name Window -MemberDefinition '[DllImport("user32")] public static extern bool ShowWindow(IntPtr hwnd, int command); [DllImport("user32")] public static extern bool SetForegroundWindow(IntPtr hwnd);'
            $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
            $account = $identity.Name
            $local = Get-LocalUser -SID $identity.User -ErrorAction SilentlyContinue
            # Windows signs a Microsoft account in by its address, not by the local user name.
            if ("$($local.PrincipalSource)" -eq 'MicrosoftAccount') {
                $mail = Get-ChildItem 'HKCU:\Software\Microsoft\IdentityCRL\UserExtendedProperties' -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty PSChildName
                if ($mail) { $account = 'MicrosoftAccount\' + $mail }
            }
            $script:saved = $false
            $form = New-Object Windows.Forms.Form -Property @{ Text = 'MASuzuran 桌面分身 - 验证 Windows 密码'; ClientSize = '440,250'; StartPosition = 'CenterScreen'; FormBorderStyle = 'FixedDialog'; MaximizeBox = $false; MinimizeBox = $false; TopMost = $true; Font = (New-Object Drawing.Font 'Microsoft YaHei UI', 9) }
            $tip = New-Object Windows.Forms.Label -Property @{ Location = '16,12'; Size = '408,40'; Text = '请输入当前 Windows 账户的密码（微软账户填网页登录的密码，不是 PIN）。验证通过后加密保存在本机，之后自动登录。' }
            $name = New-Object Windows.Forms.TextBox -Property @{ Location = '16,60'; Width = 408; Text = $account }
            $secret = New-Object Windows.Forms.TextBox -Property @{ Location = '16,94'; Width = 408; UseSystemPasswordChar = $true }
            $show = New-Object Windows.Forms.CheckBox -Property @{ Location = '16,124'; Width = 160; Text = '显示密码' }
            $note = New-Object Windows.Forms.Label -Property @{ Location = '16,152'; Size = '408,50'; ForeColor = 'Firebrick' }
            $ok = New-Object Windows.Forms.Button -Property @{ Location = '304,208'; Size = '120,30'; Text = '验证并保存' }
            $form.Controls.AddRange(@($tip, $name, $secret, $show, $note, $ok))
            $form.AcceptButton = $ok
            $show.add_CheckedChanged({ $secret.UseSystemPasswordChar = -not $show.Checked })
            $ok.add_Click({
                if (-not $secret.Text) { $note.Text = '请输入密码。'; return }
                $note.Text = '正在向 Windows 校验……'
                $form.Refresh()
                $entered = $name.Text.Trim()
                $code = [MasChildDesktop]::Verify($entered, $secret.Text)
                if ($code -eq 0) {
                    $blob = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($secret.Text), $null, 'CurrentUser')
                    [IO.File]::WriteAllText($request.file, (@{ account = $entered; secret = [Convert]::ToBase64String($blob) } | ConvertTo-Json -Compress))
                    $script:saved = $true
                    $form.Close()
                    return
                }
                $note.Text = switch ($code) {
                    -1 { '这是另一个 Windows 账户，请使用当前登录的账户。' }
                    1326 { '账户名或密码不正确。请勾选「显示密码」核对，并确认没有输入 PIN。' }
                    1327 { '账户限制阻止登录：密码为空，或登录策略有限制。' }
                    1909 { '尝试次数过多，账户已暂时锁定，请稍后再试。' }
                    default { 'Windows 返回错误 ' + $code + '：' + (New-Object ComponentModel.Win32Exception $code).Message }
                }
            })
            $form.add_Shown({ [void][Mas.Window]::ShowWindow($form.Handle, 5); [void][Mas.Window]::SetForegroundWindow($form.Handle); [void]$secret.Focus() })
            $stopped = [MasChildDesktop]::WatchController()
            $clock = New-Object Windows.Forms.Timer -Property @{ Interval = 500 }
            $clock.add_Tick({ if ($stopped.IsCompleted) { $form.Close() } })
            $clock.Start()
            [void]$form.ShowDialog()
            $clock.Stop()
            if (-not $script:saved) { throw '没有完成密码验证。' }
        }
        'logoff' { [MasChildDesktop]::Logoff($SessionId) }
        'worker' { [MasChildDesktop]::Worker($PipeName, $ParentPid, $SessionId) }
        'agent-worker' { [MasChildDesktop]::Agent($PipeName, $ParentPid, $SessionId, $userTemp) }
        { $_ -in 'launcher', 'agent' } {
            [MasChildDesktop]::RequireChild($SessionId, $true)
            if ($Mode -eq 'launcher') {
                $payload = [Console]::ReadLine()
                if ($null -eq $payload) { break }
            }
            $stopped = [MasChildDesktop]::WatchController()
            $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
            $security = [IO.Pipes.PipeSecurity]::new()
            $security.SetAccessRuleProtection($true, $false)
            $security.AddAccessRule([IO.Pipes.PipeAccessRule]::new($identity.User, [IO.Pipes.PipeAccessRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow))
            $name = 'AUTO-MASC-Desktop-' + [Guid]::NewGuid().ToString('N')
            $pipe = [IO.Pipes.NamedPipeServerStream]::new($name, [IO.Pipes.PipeDirection]::InOut, 1, [IO.Pipes.PipeTransmissionMode]::Byte,
                [IO.Pipes.PipeOptions]::Asynchronous, 4096, 4096, $security)
            $folder = $null
            $running = $null
            $registered = $false
            try {
                $service = New-Object -ComObject 'Schedule.Service'
                $service.Connect()
                $folder = $service.GetFolder('\')
                $task = $service.NewTask(0)
                $task.Principal.UserId = $identity.Name
                $task.Principal.LogonType = 3
                $principal = [Security.Principal.WindowsPrincipal]::new($identity)
                $task.Principal.RunLevel = [int]$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
                $task.Settings.AllowDemandStart = $true
                $task.Settings.DisallowStartIfOnBatteries = $false
                $task.Settings.StopIfGoingOnBatteries = $false
                $task.Settings.ExecutionTimeLimit = 'PT0S'
                $task.Settings.Hidden = $true
                $action = $task.Actions.Create(0)
                $action.Path = Join-Path $PSHOME 'powershell.exe'
                $action.Arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $PSCommandPath +
                    '" -Mode ' + $(if ($Mode -eq 'agent') { 'agent-worker' } else { 'worker' }) + ' -SessionId ' + $SessionId + ' -ParentPid ' + $PID + ' -PipeName ' + $name
                $registeredTask = $folder.RegisterTaskDefinition($name, $task, 2, $identity.Name, $null, 3)
                $registered = $true
                [MasChildDesktop]::RequireChild($SessionId, $true)
                $running = $registeredTask.RunEx($null, 12, $SessionId, $identity.User.Value)
                if ([MasChildDesktop]::WaitForWorker($pipe, $stopped)) {
                    [MasChildDesktop]::CheckClient($pipe.SafePipeHandle.DangerousGetHandle(), $SessionId)
                    if ($Mode -eq 'agent') { [MasChildDesktop]::RelayAgent($pipe, $stopped) }
                    else { [MasChildDesktop]::Relay($pipe, $payload, $stopped) }
                }
            } finally {
                $pipe.Dispose()
                # The task has usually ended by itself. Stopping an agent would also end the programs it started.
                try { if ($running -and $Mode -eq 'launcher') { $running.Stop() } } catch {}
                if ($registered) { $folder.DeleteTask($name, 0) }
            }
        }
    }
} catch {
    if ('MasChildDesktop' -as [type]) { [MasChildDesktop]::ReportError($_.Exception.Message) }
    else { [Console]::Error.WriteLine($_.Exception.Message) }
    exit 1
}
`

/**
 * Runs elevated, passed as an encoded command so that no file on disk can be swapped before the prompt is accepted.
 * `repair` switches the three settings on and puts them back when any of them fails; `restore` applies the given values.
 */
export function settingsScript(change: 'repair' | 'restore', original: { denied: boolean; startMode: string; running: boolean; child: boolean }) {
  const literal = (value: boolean) => value ? '$true' : '$false'
  const startType = original.startMode === 'Auto' ? 'Automatic' : original.startMode === 'Disabled' ? 'Disabled' : 'Manual'
  return String.raw`
$ErrorActionPreference = 'Stop'
$key = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'
Add-Type -Namespace Mas -Name Wts -MemberDefinition '[DllImport("wtsapi32", SetLastError = true)] public static extern bool WTSEnableChildSessions(bool enabled);'
function Child($enabled) { if (-not [Mas.Wts]::WTSEnableChildSessions($enabled)) { throw 'child sessions' } }
function Restore {
    Child ` + literal(original.child) + String.raw`
    Set-ItemProperty -LiteralPath $key -Name fDenyTSConnections -Type DWord -Value ` + Number(original.denied) + String.raw`
    if (-not ` + literal(original.running) + String.raw`) { Stop-Service TermService -Force }
    Set-Service TermService -StartupType ` + startType + String.raw`
}
if ('` + change + String.raw`' -eq 'restore') { try { Restore; exit 0 } catch { exit 2 } }
try {
    Set-ItemProperty -LiteralPath $key -Name fDenyTSConnections -Type DWord -Value 0
    # Automatic, so that the session still works after a restart without asking again.
    Set-Service TermService -StartupType Automatic
    Start-Service TermService
    Child $true
    $port = (Get-ItemProperty -LiteralPath ($key + '\WinStations\RDP-Tcp')).PortNumber
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        $client = [Net.Sockets.TcpClient]::new()
        try { if ($client.ConnectAsync('127.0.0.1', $port).Wait(500)) { exit 0 } } catch {} finally { $client.Dispose() }
        Start-Sleep -Milliseconds 500
    }
    throw 'listener'
} catch { try { Restore; exit 1 } catch { exit 2 } }
`
}
