using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace MemoryPanelLauncher
{
    internal static class Program
    {
        private const int DefaultPort = 18765;
        private const string MutexName = "Local\\MemoryPanel_Launcher_SingleInstance";

        [STAThread]
        private static void Main(string[] args)
        {
            if (args != null && args.Length > 0 && string.Equals(args[0], "--check", StringComparison.OrdinalIgnoreCase))
            {
                Console.WriteLine("MemoryPanel.exe OK");
                return;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool createdNew;
            using (var mutex = new Mutex(true, MutexName, out createdNew))
            {
                if (!createdNew)
                {
                    int runningPort = FindRunningPanelPort(DefaultPort);
                    if (runningPort > 0)
                    {
                        OpenBrowser("http://127.0.0.1:" + runningPort + "/");
                    }
                    else
                    {
                        MessageBox.Show(
                            "MemoryPanel 已在后台运行，请在右下角系统托盘中点击图标打开。",
                            "MemoryPanel",
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Information
                        );
                    }
                    return;
                }

                // If server.py was already started manually (e.g., via cmd), just open it
                int existingPort = FindRunningPanelPort(DefaultPort);
                if (existingPort > 0)
                {
                    OpenBrowser("http://127.0.0.1:" + existingPort + "/");
                    return;
                }

                string baseDir = AppDomain.CurrentDomain.BaseDirectory;
                string serverScript = Path.Combine(baseDir, "server.py");
                if (!File.Exists(serverScript))
                {
                    MessageBox.Show(
                        "未在当前目录找到 server.py：\n" + serverScript,
                        "MemoryPanel 启动失败",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                    return;
                }

                Application.Run(new TrayAppContext(baseDir, serverScript));
            }
        }

        internal static int FindRunningPanelPort(int startPort)
        {
            for (int port = startPort; port < startPort + 20; port++)
            {
                if (IsPanelAlive(port, 450))
                {
                    return port;
                }
            }
            return -1;
        }

        internal static int FindFreePort(int startPort)
        {
            for (int port = startPort; port < startPort + 20; port++)
            {
                TcpListener listener = null;
                try
                {
                    listener = new TcpListener(IPAddress.Loopback, port);
                    listener.Start();
                    return port;
                }
                catch
                {
                    // Port busy, try next
                }
                finally
                {
                    if (listener != null)
                    {
                        try { listener.Stop(); } catch { }
                    }
                }
            }
            return startPort;
        }

        internal static bool IsPanelAlive(int port, int timeoutMs)
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/ping");
                req.Method = "GET";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.Proxy = null;
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    string body = reader.ReadToEnd();
                    return resp.StatusCode == HttpStatusCode.OK && body.Contains("MemoryPanel");
                }
            }
            catch
            {
                return false;
            }
        }

        internal static void OpenBrowser(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo
                {
                    FileName = url,
                    UseShellExecute = true
                });
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "服务已启动，但自动打开浏览器失败，请手动访问：\n" + url + "\n\n" + ex.Message,
                    "MemoryPanel",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning
                );
            }
        }

        internal static Icon CreateAppIcon()
        {
            using (var bmp = new Bitmap(32, 32))
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);

                using (var bgBrush = new LinearGradientBrush(
                    new Rectangle(1, 1, 30, 30),
                    Color.FromArgb(79, 140, 255),
                    Color.FromArgb(16, 185, 129),
                    45f))
                {
                    using (var path = CreateRoundedRect(new Rectangle(2, 2, 28, 28), 7))
                    {
                        g.FillPath(bgBrush, path);
                    }
                }

                // Draw minimalist hexagon cube lines
                using (var pen = new Pen(Color.White, 2.0f))
                {
                    pen.LineJoin = LineJoin.Round;
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    Point[] hex = new[]
                    {
                        new Point(16, 7),
                        new Point(24, 11),
                        new Point(24, 21),
                        new Point(16, 25),
                        new Point(8, 21),
                        new Point(8, 11)
                    };
                    g.DrawPolygon(pen, hex);
                    g.DrawLine(pen, 16, 16, 24, 11);
                    g.DrawLine(pen, 16, 16, 8, 11);
                    g.DrawLine(pen, 16, 16, 16, 25);
                }

                IntPtr hIcon = bmp.GetHicon();
                return (Icon)Icon.FromHandle(hIcon).Clone();
            }
        }

        private static GraphicsPath CreateRoundedRect(Rectangle bounds, int radius)
        {
            int d = radius * 2;
            var path = new GraphicsPath();
            path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
            path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }

    internal sealed class TrayAppContext : ApplicationContext
    {
        private readonly string _baseDir;
        private readonly string _serverScript;
        private readonly NotifyIcon _trayIcon;
        private readonly ToolStripMenuItem _openMenuItem;
        private readonly StringBuilder _stderrBuf = new StringBuilder();
        private Process _serverProc;
        private int _port;
        private bool _exiting;

        public TrayAppContext(string baseDir, string serverScript)
        {
            _baseDir = baseDir;
            _serverScript = serverScript;

            var menu = new ContextMenuStrip();
            _openMenuItem = new ToolStripMenuItem("打开记忆面板");
            _openMenuItem.Font = new Font(_openMenuItem.Font, FontStyle.Bold);
            _openMenuItem.Click += (s, e) => OpenPanel();

            var restartItem = new ToolStripMenuItem("重启后台服务");
            restartItem.Click += (s, e) => RestartServer();

            var folderItem = new ToolStripMenuItem("打开项目文件夹");
            folderItem.Click += (s, e) =>
            {
                try { Process.Start("explorer.exe", _baseDir); } catch { }
            };

            var exitItem = new ToolStripMenuItem("退出 MemoryPanel");
            exitItem.Click += (s, e) => ExitApp();

            menu.Items.Add(_openMenuItem);
            menu.Items.Add(restartItem);
            menu.Items.Add(folderItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);

            _trayIcon = new NotifyIcon
            {
                Icon = Program.CreateAppIcon(),
                Text = "MemoryPanel · MCP 共享记忆库面板",
                ContextMenuStrip = menu,
                Visible = true
            };
            _trayIcon.MouseClick += (s, e) =>
            {
                if (e.Button == MouseButtons.Left)
                {
                    OpenPanel();
                }
            };

            if (!StartServerAndOpen(true))
            {
                ExitApp();
            }
        }

        private string CurrentUrl
        {
            get { return "http://127.0.0.1:" + _port + "/"; }
        }

        private void OpenPanel()
        {
            if (_serverProc == null || _serverProc.HasExited || !Program.IsPanelAlive(_port, 600))
            {
                StartServerAndOpen(true);
                return;
            }
            Program.OpenBrowser(CurrentUrl);
        }

        private void RestartServer()
        {
            StopServer();
            if (StartServerAndOpen(false))
            {
                _trayIcon.ShowBalloonTip(2000, "MemoryPanel", "后台服务已重启：" + CurrentUrl, ToolTipIcon.Info);
            }
        }

        private bool StartServerAndOpen(bool openBrowser)
        {
            StopServer();
            _stderrBuf.Clear();
            _port = Program.FindFreePort(18765);

            string pythonExe;
            string argPrefix;
            if (!ResolvePython(out pythonExe, out argPrefix))
            {
                MessageBox.Show(
                    "未检测到 Python 3 环境，请先安装 Python 3 并加入系统 PATH。",
                    "MemoryPanel 启动失败",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return false;
            }

            string args = string.Format(
                "{0}\"{1}\" --host 127.0.0.1 --port {2} --no-browser",
                argPrefix,
                _serverScript,
                _port
            );

            var psi = new ProcessStartInfo
            {
                FileName = pythonExe,
                Arguments = args,
                WorkingDirectory = _baseDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };

            try
            {
                _serverProc = new Process { StartInfo = psi, EnableRaisingEvents = true };
                _serverProc.OutputDataReceived += (s, e) => { };
                _serverProc.ErrorDataReceived += (s, e) =>
                {
                    if (!string.IsNullOrEmpty(e.Data))
                    {
                        lock (_stderrBuf)
                        {
                            if (_stderrBuf.Length < 4000) _stderrBuf.AppendLine(e.Data);
                        }
                    }
                };
                _serverProc.Start();
                _serverProc.BeginOutputReadLine();
                _serverProc.BeginErrorReadLine();
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "无法启动本地服务进程：\n" + ex.Message,
                    "MemoryPanel 启动失败",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return false;
            }

            // Wait for /api/ping up to 6 seconds
            bool ready = false;
            for (int i = 0; i < 40; i++)
            {
                if (_serverProc.HasExited) break;
                if (Program.IsPanelAlive(_port, 400))
                {
                    ready = true;
                    break;
                }
                Thread.Sleep(150);
            }

            if (!ready)
            {
                string detail;
                lock (_stderrBuf) { detail = _stderrBuf.ToString().Trim(); }
                StopServer();
                MessageBox.Show(
                    "本地服务启动超时或异常退出。\n" + (string.IsNullOrEmpty(detail) ? "请尝试双击 start_panel.cmd 查看日志。" : "\n" + detail),
                    "MemoryPanel 启动失败",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return false;
            }

            _openMenuItem.Text = "打开记忆面板 (127.0.0.1:" + _port + ")";
            _trayIcon.Text = "MemoryPanel · 运行中 (:" + _port + ")";
            if (openBrowser)
            {
                Program.OpenBrowser(CurrentUrl);
            }
            return true;
        }

        private static bool ResolvePython(out string exe, out string argPrefix)
        {
            string[] candidates = new[] { "pythonw.exe", "python.exe", "py.exe" };
            foreach (string name in candidates)
            {
                string full = FindOnPath(name);
                if (!string.IsNullOrEmpty(full))
                {
                    // Skip WindowsApps Microsoft Store stub if real python exists elsewhere
                    if (full.IndexOf("\\WindowsApps\\", StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        continue;
                    }
                    exe = full;
                    argPrefix = string.Equals(name, "py.exe", StringComparison.OrdinalIgnoreCase) ? "-3 " : "";
                    return true;
                }
            }
            exe = null;
            argPrefix = "";
            return false;
        }

        private static string FindOnPath(string fileName)
        {
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in pathEnv.Split(Path.PathSeparator))
            {
                if (string.IsNullOrWhiteSpace(dir)) continue;
                try
                {
                    string full = Path.Combine(dir.Trim(), fileName);
                    if (File.Exists(full)) return full;
                }
                catch { }
            }
            return null;
        }

        private void StopServer()
        {
            if (_serverProc != null)
            {
                try
                {
                    if (!_serverProc.HasExited)
                    {
                        _serverProc.Kill();
                        _serverProc.WaitForExit(1500);
                    }
                }
                catch { }
                try { _serverProc.Dispose(); } catch { }
                _serverProc = null;
            }
        }

        private void ExitApp()
        {
            if (_exiting) return;
            _exiting = true;
            StopServer();
            try
            {
                _trayIcon.Visible = false;
                _trayIcon.Dispose();
            }
            catch { }
            Application.Exit();
        }
    }
}
