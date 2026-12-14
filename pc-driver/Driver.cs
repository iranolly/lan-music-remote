// mc.exe - 只读桌面状态小工具（窗口枚举、音频会话电平）
// 本工具不包含鼠标点击、键盘注入、焦点切换或无障碍按钮调用。
// Build: 见 build.cmd（Windows 自带 .NET Framework 4 编译器）
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

static class Native
{
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr v);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lp);
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
    [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr h);
    [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr h, IntPtr dc);
    [DllImport("gdi32.dll")] public static extern int GetDeviceCaps(IntPtr dc, int i);
}

static class Json
{
    public static string E(string s)
    {
        if (s == null) return "null";
        var sb = new StringBuilder("\"");
        foreach (char c in s)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20) sb.Append("\\u" + ((int)c).ToString("x4"));
                    else sb.Append(c);
                    break;
            }
        }
        sb.Append("\"");
        return sb.ToString();
    }
}

static class Program
{
    static void InitDpi()
    {
        try { Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); }
        catch { Native.SetProcessDPIAware(); }
    }

    static int Main(string[] args)
    {
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
        InitDpi();
        if (args.Length == 0) { Console.WriteLine("usage: mc <info|audio|windows>"); return 2; }
        try
        {
            switch (args[0])
            {
                case "info": Info(); return 0;
                case "audio": Console.WriteLine(McAudio.Sessions.Dump()); return 0;
                case "windows": Windows(args.Length > 1 ? args[1] : null); return 0;
                default: Console.WriteLine("unknown cmd " + args[0]); return 2;
            }
        }
        catch (Exception e)
        {
            Console.WriteLine("{\"error\":" + Json.E(e.GetType().Name + ": " + e.Message) + "}");
            return 1;
        }
    }

    static void Info()
    {
        IntPtr dc = Native.GetDC(IntPtr.Zero);
        int dpi = Native.GetDeviceCaps(dc, 88);
        Native.ReleaseDC(IntPtr.Zero, dc);
        Console.WriteLine("{\"dpi\":" + dpi + ",\"screen\":[" + Native.GetSystemMetrics(0) + "," + Native.GetSystemMetrics(1) + "],\"virtual\":[" + Native.GetSystemMetrics(76) + "," + Native.GetSystemMetrics(77) + "," + Native.GetSystemMetrics(78) + "," + Native.GetSystemMetrics(79) + "],\"foreground\":\"" + Native.GetForegroundWindow().ToInt64() + "\"}");
    }

    static void Windows(string match)
    {
        bool all = match == "--all";
        if (all) match = null;
        var list = new List<string>();
        var procCache = new Dictionary<uint, string>();
        IntPtr fg = Native.GetForegroundWindow();
        Native.EnumWindows((h, lp) =>
        {
            if (!all && !Native.IsWindowVisible(h)) return true;
            int len = Native.GetWindowTextLengthW(h);
            if (len == 0) return true;
            Native.RECT rr; Native.GetWindowRect(h, out rr);
            if (rr.Right - rr.Left < 60 || rr.Bottom - rr.Top < 40) return true;
            var sb = new StringBuilder(len + 2);
            Native.GetWindowTextW(h, sb, sb.Capacity);
            var cn = new StringBuilder(256);
            Native.GetClassNameW(h, cn, cn.Capacity);
            string title = sb.ToString();
            if (match != null && title.IndexOf(match, StringComparison.OrdinalIgnoreCase) < 0) return true;
            uint pid; Native.GetWindowThreadProcessId(h, out pid);
            Native.RECT r; Native.GetWindowRect(h, out r);
            string proc;
            if (!procCache.TryGetValue(pid, out proc)) { proc = ""; try { proc = Process.GetProcessById((int)pid).ProcessName; } catch { } procCache[pid] = proc; }
            list.Add("{\"hwnd\":\"" + h.ToInt64() + "\",\"pid\":" + pid + ",\"proc\":" + Json.E(proc) + ",\"class\":" + Json.E(cn.ToString()) + ",\"title\":" + Json.E(title) + ",\"rect\":[" + r.Left + "," + r.Top + "," + (r.Right - r.Left) + "," + (r.Bottom - r.Top) + "],\"minimized\":" + (Native.IsIconic(h) ? "true" : "false") + ",\"fg\":" + (h == fg ? "true" : "false") + "}");
            return true;
        }, IntPtr.Zero);
        Console.WriteLine("[" + string.Join(",", list) + "]");
    }
}
