using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: AssemblyTitle("RouteLens")]
[assembly: AssemblyProduct("RouteLens")]
[assembly: AssemblyVersion("1.0.1.0")]
[assembly: AssemblyFileVersion("1.0.1.0")]

// Embedded, read-only HTTP server. There is no filesystem-to-URL mapping.
internal sealed class Host : IDisposable
{
    const int Capacity = 900;
    const int IdleLimit = 240000;
    const int MaxClients = 16;
    const int MaxHeaderBytes = 16384;
    const string HistoryPath = "api/history";
    const string AfterPrefix = HistoryPath + "?after=";
    const string SecurityHeaders =
        "Cache-Control: no-store, no-cache, max-age=0\r\n" +
        "Pragma: no-cache\r\n" +
        "Referrer-Policy: no-referrer\r\n" +
        "X-Content-Type-Options: nosniff\r\n" +
        "X-Frame-Options: DENY\r\n" +
        "Cross-Origin-Opener-Policy: same-origin\r\n" +
        "Cross-Origin-Resource-Policy: same-origin\r\n" +
        "Permissions-Policy: camera=(), microphone=(), geolocation=()\r\n" +
        "Content-Security-Policy: default-src 'none'; base-uri 'none'; frame-ancestors 'none'; " +
        "script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
        "connect-src 'self'; font-src 'self' data:; form-action 'none'\r\n";

    sealed class Asset
    {
        internal readonly byte[] Data;
        internal readonly string Type;
        internal Asset(string name, string type)
        {
            Type = type;
            using (Stream source = Assembly.GetExecutingAssembly().GetManifestResourceStream(name))
            using (MemoryStream dest = new MemoryStream())
            {
                if (source == null) throw new FileNotFoundException(name);
                source.CopyTo(dest);
                Data = dest.ToArray();
            }
        }
    }

    sealed class Reading
    {
        internal long Time;
        internal string Json;
    }

    readonly Dictionary<string, Asset> assets = new Dictionary<string, Asset>(StringComparer.Ordinal);
    readonly Queue<Reading> history = new Queue<Reading>(Capacity);
    readonly Stopwatch clock = Stopwatch.StartNew();
    readonly TcpListener listener = new TcpListener(IPAddress.Loopback, 0);
    readonly Collector collector = new Collector();
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    readonly string authority, prefix, url;
    volatile bool stopped;
    int clients;
    long lastRequest, lastReading, latestStamp;

    Host()
    {
        assets[""] = assets["index.html"] = new Asset("index.html", "text/html");
        assets["style.css"] = new Asset("style.css", "text/css");
        assets["app.js"] = new Asset("app.js", "application/javascript");
        assets["icon.svg"] = new Asset("icon.svg", "image/svg+xml");

        byte[] bytes = new byte[24];
        using (RandomNumberGenerator rng = RandomNumberGenerator.Create()) rng.GetBytes(bytes);
        prefix = "/" + BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant() + "/";

        listener.ExclusiveAddressUse = true;
        listener.Start(MaxClients);
        authority = listener.LocalEndpoint.ToString();
        url = "http://" + authority + prefix;

        // The first load already has a reading. Subsequent sampling is independent of tab count.
        Capture();
        new Thread(SampleLoop) { IsBackground = true }.Start();
        new Thread(AcceptLoop) { IsBackground = true }.Start();
    }

    void Capture()
    {
        try
        {
            object sample = collector.Sample();
            long stamp = Convert.ToInt64(sample.GetType().GetProperty("time").GetValue(sample, null));
            Reading entry = new Reading { Time = stamp, Json = json.Serialize(sample) };
            lock (history)
            {
                // Rebase after a backwards adjustment of the system clock.
                if (stamp < latestStamp) history.Clear();
                latestStamp = stamp;
                while (history.Count > 0 && (history.Count >= Capacity ||
                        stamp - history.Peek().Time >= Capacity * 1000L)) history.Dequeue();
                history.Enqueue(entry);
                lastReading = clock.ElapsedMilliseconds;
            }
        }
        catch (Exception)
        {
            // Retry transient failures. Never return collector errors or configuration data.
        }
    }

    void SampleLoop()
    {
        long next = clock.ElapsedMilliseconds + 1000;
        while (!stopped)
        {
            long wait = next - clock.ElapsedMilliseconds;
            if (wait > 0) Thread.Sleep((int)Math.Min(wait, 1000L));
            if (stopped) break;
            Capture();
            next += 1000;
            long now = clock.ElapsedMilliseconds;
            if (next <= now) next = now + 1000;
        }
    }

    byte[] History(long after)
    {
        Reading[] snapshot;
        lock (history)
        {
            if (history.Count == 0 || clock.ElapsedMilliseconds - lastReading > 6000) return null;
            snapshot = history.ToArray();
        }
        StringBuilder body = new StringBuilder("{\"samples\":[");
        bool comma = false;
        foreach (Reading item in snapshot)
        {
            if (item.Time <= after) continue;
            if (comma) body.Append(',');
            body.Append(item.Json);
            comma = true;
        }
        return Encoding.UTF8.GetBytes(body.Append("]}").ToString());
    }

    void AcceptLoop()
    {
        while (!stopped)
        {
            TcpClient client;
            try { client = listener.AcceptTcpClient(); }
            catch (ObjectDisposedException) { return; }
            catch (SocketException) { if (stopped) return; Thread.Sleep(100); continue; }
            catch (InvalidOperationException) { return; }
            if (Interlocked.Increment(ref clients) > MaxClients ||
                !ThreadPool.QueueUserWorkItem(Serve, client))
            {
                Interlocked.Decrement(ref clients);
                client.Close();
            }
        }
    }

    // Exactly one small, bodyless request per connection, with an absolute header deadline.
    static string ReadHeader(NetworkStream stream)
    {
        byte[] data = new byte[MaxHeaderBytes];
        int used = 0;
        Stopwatch timer = Stopwatch.StartNew();
        while (used < data.Length)
        {
            long remaining = 3500 - timer.ElapsedMilliseconds;
            if (remaining <= 0) return null;
            stream.ReadTimeout = (int)remaining;
            int count = stream.Read(data, used, data.Length - used);
            if (count == 0) return null;
            for (int i = Math.Max(3, used); i < used + count; i++)
            {
                if (data[i-3] == 13 && data[i-2] == 10 && data[i-1] == 13 && data[i] == 10)
                    return Encoding.ASCII.GetString(data, 0, i - 3);
            }
            used += count;
        }
        return null;
    }

    string ParseRoute(string header)
    {
        string[] lines = header.Split(new[] { "\r\n" }, StringSplitOptions.None);
        string[] request = lines[0].Split(' ');
        if (request.Length != 3 || request[0] != "GET" ||
            (request[2] != "HTTP/1.1" && request[2] != "HTTP/1.0") ||
            !request[1].StartsWith(prefix, StringComparison.Ordinal)) return null;

        bool hostSeen = false;
        for (int i = 1; i < lines.Length; ++i)
        {
            string line = lines[i];
            int pos = line.IndexOf(':');
            if (pos < 1 || char.IsWhiteSpace(line[0])) return null;
            string key = line.Substring(0, pos).Trim().ToLowerInvariant();
            string value = line.Substring(pos + 1).Trim();
            switch (key)
            {
                case "host":
                    if (hostSeen || value != authority) return null;
                    hostSeen = true;
                    break;
                case "origin": if (value != "http://" + authority) return null; break;
                case "sec-fetch-site": if (value != "same-origin" && value != "none") return null; break;
                case "content-length": if (value != "0") return null; break;
                case "transfer-encoding": return null;
            }
        }
        return hostSeen ? request[1].Substring(prefix.Length) : null;
    }

    static void Respond(NetworkStream stream, string status, string type, byte[] body)
    {
        string header = "HTTP/1.1 " + status + "\r\nContent-Type: " + type + "; charset=utf-8\r\n" +
            "Content-Length: " + body.Length.ToString(CultureInfo.InvariantCulture) +
            "\r\nConnection: close\r\n" + SecurityHeaders + "\r\n";
        byte[] bytes = Encoding.ASCII.GetBytes(header);
        stream.Write(bytes, 0, bytes.Length);
        stream.Write(body, 0, body.Length);
    }

    void Serve(object state)
    {
        try
        {
            using (TcpClient client = (TcpClient)state)
            {
                IPEndPoint remote = client.Client.RemoteEndPoint as IPEndPoint;
                if (remote == null || !IPAddress.IsLoopback(remote.Address)) return;
                client.NoDelay = true;
                using (NetworkStream stream = client.GetStream())
                {
                    stream.WriteTimeout = 5000;
                    string header = ReadHeader(stream);
                    if (header == null) return;
                    string route = ParseRoute(header);
                    Asset asset;
                    long after = -1;
                    if (route != null && assets.TryGetValue(route, out asset))
                    {
                        Touch();
                        Respond(stream, "200 OK", asset.Type, asset.Data);
                    }
                    else if (route == HistoryPath || (route != null &&
                             route.StartsWith(AfterPrefix, StringComparison.Ordinal) &&
                             long.TryParse(route.Substring(AfterPrefix.Length), NumberStyles.None,
                                           CultureInfo.InvariantCulture, out after)))
                    {
                        Touch();
                        byte[] body = History(after);
                        if (body != null) Respond(stream, "200 OK", "application/json", body);
                        else Respond(stream, "503 Service Unavailable", "application/json",
                                     Encoding.UTF8.GetBytes("{\"samples\":[]}"));
                    }
                    else Respond(stream, "404 Not Found", "text/plain", new byte[0]);
                }
            }
        }
        catch (IOException) { }
        catch (SocketException) { }
        catch (ObjectDisposedException) { }
        catch (InvalidOperationException) { }
        finally { Interlocked.Decrement(ref clients); }
    }

    void Touch() { Interlocked.Exchange(ref lastRequest, clock.ElapsedMilliseconds); }

    void OpenPanel()
    {
        Touch();
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); }
        catch (Exception)
        {
            MessageBox.Show("无法启动默认浏览器。请在本机浏览器中打开以下地址。\r\n\r\n" + url,
                            "RouteLens", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
    }

    void RunTray(EventWaitHandle reopen)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (Icon appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath))
        using (NotifyIcon tray = new NotifyIcon())
        using (ContextMenuStrip menu = new ContextMenuStrip())
        using (System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer())
        {
            menu.Items.Add("打开面板", null, delegate { OpenPanel(); });
            menu.Items.Add("退出 RouteLens", null, delegate { Application.ExitThread(); });
            tray.Icon = appIcon ?? SystemIcons.Application;
            tray.Text = "RouteLens";
            tray.ContextMenuStrip = menu;
            tray.DoubleClick += delegate { OpenPanel(); };
            tray.Visible = true;
            timer.Interval = 500;
            timer.Tick += delegate
            {
                if (reopen.WaitOne(0)) OpenPanel();
                if (clock.ElapsedMilliseconds - Interlocked.Read(ref lastRequest) >= IdleLimit)
                    Application.ExitThread();
            };
            OpenPanel();
            timer.Start();
            try { Application.Run(); }
            finally { tray.Visible = false; }
        }
    }

    public void Dispose()
    {
        stopped = true;
        listener.Stop();
    }

    static void Print(string value)
    {
        byte[] bytes = Encoding.UTF8.GetBytes(value + "\n");
        using (Stream output = Console.OpenStandardOutput()) output.Write(bytes, 0, bytes.Length);
    }

    [STAThread]
    static int Main(string[] args)
    {
        try
        {
            if (args.Length == 1 && args[0] == "--sample")
            {
                Print(new JavaScriptSerializer().Serialize(new Collector().Sample()));
                return 0;
            }
            if (args.Length > 0 && args[0] == "--headless")
            {
                int seconds = 300;
                if (args.Length > 2 || (args.Length == 2 && !int.TryParse(args[1], out seconds))
                    || seconds < 1 || seconds > 86400) return 2;
                using (Host host = new Host())
                {
                    Print(host.url);
                    Thread.Sleep(seconds * 1000);
                }
                return 0;
            }
            if (args.Length != 0) return 2;

            bool first;
            string name = @"Local\RouteLens.Open." + WindowsIdentity.GetCurrent().User.Value;
            using (EventWaitHandle reopen = new EventWaitHandle(false, EventResetMode.AutoReset, name, out first))
            {
                if (!first) { reopen.Set(); return 0; }
                using (Host host = new Host()) host.RunTray(reopen);
            }
            return 0;
        }
        catch (Exception ex)
        {
            if (args.Length == 0)
                MessageBox.Show("RouteLens 启动失败，请重新打开。\r\n" + ex.GetType().Name,
                                "RouteLens", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            else Print(ex.GetType().Name);
            return 1;
        }
    }
}
