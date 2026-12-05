// Bundled with the Cordis plugin and materialized privately for Windows PowerShell 5.1.
export const desktopSessionHelper = String.raw`
param(
    [ValidateSet('inspect','viewer','logoff','launcher','worker')][string] $Mode,
    [uint32] $SessionId = 0,
    [uint32] $ParentPid = 0,
    [string] $PipeName = ''
)
$ErrorActionPreference = 'Stop'
# The worker can also start through Task Scheduler in a different session.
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
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[ComImport, Guid("302D8188-0052-4807-806A-362B628F9AC5"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IRdpSettings {
    void Set([MarshalAs(UnmanagedType.BStr)] string name, [MarshalAs(UnmanagedType.Struct)] ref object value);
    void Get([MarshalAs(UnmanagedType.BStr)] string name, [MarshalAs(UnmanagedType.Struct)] out object value);
}

public static class MasChildDesktop {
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
        return id == uint.MaxValue ? 0 : id;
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
        Check(WTSQuerySessionInformation(IntPtr.Zero, id, 8, out data, out bytes));
        try { return bytes == sizeof(int) && Marshal.ReadInt32(data) == 0; }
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
    public static void Preview(uint expected, string password, int width, int height) {
        if (!Environment.UserInteractive || Process.GetCurrentProcess().SessionId == 0)
            throw new InvalidOperationException("请在 Windows 交互式父会话中打开应用。");
        if (Child() != expected) throw new InvalidOperationException("已有其他桌面分身。");
        if (expected != 0) RequireChild(expected, false);
        if (!Enabled()) Check(WTSEnableChildSessions(true));
        if (!AtlAxWinInit()) throw new InvalidOperationException("无法初始化 Windows RDP ActiveX。");
        using (var form = new Form { Text = "AUTO-MASC 桌面分身", ClientSize = new Size(width, height), StartPosition = FormStartPosition.CenterScreen })
        using (var host = new Panel { Dock = DockStyle.Fill })
        using (var clock = new System.Windows.Forms.Timer { Interval = 250 }) {
            form.Controls.Add(host);
            object control = null;
            var connected = false;
            var deadline = DateTime.UtcNow.AddSeconds(50);
            var watchParent = Task.Factory.StartNew(() => Console.ReadLine());
            form.Shown += delegate {
                try {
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
                    rdp.AdvancedSettings7.EnableCredSspSupport = true;
                    rdp.AdvancedSettings7.SmartSizing = true;
                    rdp.AdvancedSettings7.EnableAutoReconnect = false;
                    rdp.AdvancedSettings7.RedirectDrives = false;
                    rdp.AdvancedSettings7.RedirectClipboard = false;
                    object enabled = true;
                    ((IRdpSettings) control).Set("ConnectToChildSession", ref enabled);
                    if (!String.IsNullOrEmpty(password)) {
                        var identity = WindowsIdentity.GetCurrent().Name.Split(new[] {'\\'}, 2);
                        rdp.UserName = identity[identity.Length - 1];
                        if (identity.Length == 2) rdp.Domain = identity[0];
                        rdp.AdvancedSettings7.ClearTextPassword = password;
                    }
                    if (Child() != expected) throw new InvalidOperationException("桌面分身已由其他程序打开。");
                    rdp.Connect();
                    clock.Start();
                } catch (Exception error) { ReportError(error.Message); form.Close(); }
            };
            clock.Tick += delegate {
                if (watchParent.IsCompleted) { form.Close(); return; }
                try {
                    dynamic rdp = control;
                    var id = Child();
                    if ((int) rdp.Connected == 1 && id != 0 && Active(id) && SameUser(id)) {
                        if (!connected) {
                            if (expected != 0 && id != expected) throw new InvalidOperationException("桌面分身会话已变化。");
                            Send(Console.Out, new { type = "connected", sessionId = id });
                            connected = true;
                        }
                    } else if (connected || DateTime.UtcNow >= deadline) {
                        ReportError(connected ? "桌面分身已断开。" : "等待桌面分身连接超时。");
                        form.Close();
                    }
                } catch (Exception error) { ReportError(error.Message); form.Close(); }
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

    static string Quote(string arg) {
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
    public static void Worker(string pipeName, uint parentPid, uint sessionId) {
        if (sessionId == 0 || Process.GetCurrentProcess().SessionId != sessionId)
            throw new InvalidOperationException("工作进程会话不匹配。");
        using (var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous)) {
            pipe.Connect(12000);
            uint serverPid;
            Check(GetNamedPipeServerProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out serverPid));
            if (serverPid != parentPid) throw new InvalidOperationException("控制端 PID 不匹配。");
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
                    // The worker keeps the Job open until it exits. Every descendant inherits it.
                    var start = new ProcessStartInfo(launch.command, String.Join(" ", Array.ConvertAll(launch.args ?? new string[0], Quote))) {
                        WorkingDirectory = launch.cwd ?? "", UseShellExecute = false, RedirectStandardInput = true,
                        RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true,
                    };
                    if (launch.env != null) foreach (var pair in launch.env) start.EnvironmentVariables[pair.Key] = pair.Value;
                    using (var process = new Process { StartInfo = start }) {
                        process.OutputDataReceived += (sender, line) => Log(writer, line.Data);
                        process.ErrorDataReceived += (sender, line) => Log(writer, line.Data);
                        Check(process.Start());
                        if (launch.stdin == null) process.StandardInput.Close();
                        else { process.StandardInput.WriteLine(launch.stdin); process.StandardInput.Flush(); }
                        Send(writer, new { type = "started" });
                        process.BeginOutputReadLine();
                        process.BeginErrorReadLine();
                        var pending = Task.Factory.StartNew(() => reader.ReadLine());
                        while (!process.WaitForExit(250)) {
                            if (!pending.IsCompleted && Active(sessionId)) continue;
                            if (launch.stdin == null) return;
                            process.StandardInput.WriteLine("{\"type\":\"stop\"}");
                            process.StandardInput.Flush();
                            if (!process.WaitForExit(4000)) return;
                            break;
                        }
                        process.WaitForExit();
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
        using (var reader = new StreamReader(pipe, Utf8))
        using (var writer = new StreamWriter(pipe, Utf8)) {
            writer.WriteLine(payload);
            writer.Flush();
            var deadline = DateTime.MaxValue;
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
                if (result.Result == null) return;
                Console.WriteLine(result.Result);
            }
        }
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
            $result = @{ type = 'status'; sessionId = $child; enabled = $enabled; active = ($child -ne 0 -and [MasChildDesktop]::Active($child)); parentId = [Diagnostics.Process]::GetCurrentProcess().SessionId }
            [Console]::WriteLine(($result | ConvertTo-Json -Compress))
        }
        'viewer' {
            $request = [Console]::ReadLine() | ConvertFrom-Json
            [MasChildDesktop]::Preview($SessionId, [string]$request.password, [int]$request.width, [int]$request.height)
        }
        'logoff' { [MasChildDesktop]::Logoff($SessionId) }
        'worker' { [MasChildDesktop]::Worker($PipeName, $ParentPid, $SessionId) }
        'launcher' {
            [MasChildDesktop]::RequireChild($SessionId, $true)
            $payload = [Console]::ReadLine()
            if ($null -eq $payload) { break }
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
                    '" -Mode worker -SessionId ' + $SessionId + ' -ParentPid ' + $PID + ' -PipeName ' + $name
                $registeredTask = $folder.RegisterTaskDefinition($name, $task, 2, $identity.Name, $null, 3)
                $registered = $true
                [MasChildDesktop]::RequireChild($SessionId, $true)
                $running = $registeredTask.RunEx($null, 12, $SessionId, $identity.User.Value)
                if ([MasChildDesktop]::WaitForWorker($pipe, $stopped)) {
                    [MasChildDesktop]::CheckClient($pipe.SafePipeHandle.DangerousGetHandle(), $SessionId)
                    [MasChildDesktop]::Relay($pipe, $payload, $stopped)
                }
            } finally {
                $pipe.Dispose()
                try { if ($running) { $running.Stop() } }
                finally { if ($registered) { $folder.DeleteTask($name, 0) } }
            }
        }
    }
} catch {
    if ('MasChildDesktop' -as [type]) { [MasChildDesktop]::ReportError($_.Exception.Message) }
    else { [Console]::Error.WriteLine($_.Exception.Message) }
    exit 1
}
`
