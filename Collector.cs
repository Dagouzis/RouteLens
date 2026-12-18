using System;
using System.Collections.Generic;
using System.Diagnostics;
using Microsoft.Win32.SafeHandles;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using Map = System.Collections.Generic.Dictionary<string, object>;

// No network probes. The only outputs are the anonymous aggregates in Sample().
internal sealed class Collector
{
    private sealed class Node
    {
        public string Name, Address;
        public int Port;
        public bool Numeric;
    }

    private sealed class Route
    {
        public string Rule = "unknown", Target = "unknown", Tag;
    }

    private sealed class Plan
    {
        public bool Ready;
        public string Issue = "inactive";
        public bool? Tun;
        public int Port;
        public Route Codex = new Route(), Agy = new Route();
        public Node Custom, Default;
    }

    private Plan plan = new Plan();
    private string signature;
    private readonly Rates rates = new Rates();
    private static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

    // PROCESS_QUERY_LIMITED_INFORMATION works across integrity levels on
    // normal Windows applications. Module enumeration requires extra access.
    [DllImport("kernel32.dll", SetLastError = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern SafeProcessHandle OpenProcess(uint access, bool inherit, int processId);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern bool QueryFullProcessImageName(SafeProcessHandle handle,
        uint flags, StringBuilder image, ref int capacity);

    private static string ImagePath(int processId)
    {
        const uint LimitedQuery = 0x1000;
        using (var handle = OpenProcess(LimitedQuery, false, processId))
        {
            if (handle.IsInvalid) return null;
            int size = 512;
            StringBuilder path = new StringBuilder(size);
            if (QueryFullProcessImageName(handle, 0, path, ref size)) return path.ToString();
            if (Marshal.GetLastWin32Error() != 122) return null; // insufficient buffer
            size = 32768;
            path = new StringBuilder(size);
            return QueryFullProcessImageName(handle, 0, path, ref size) ? path.ToString() : null;
        }
    }

    public object Sample()
    {
        var codex = new HashSet<int>();
        var agy = new HashSet<int>();
        var cores = new HashSet<int>();
        string root = null;
        bool client = false;
        foreach (var p in Process.GetProcesses())
        {
            using (p)
            {
                try
                {
                    switch (p.ProcessName.ToLowerInvariant())
                    {
                        case "v2rayn":
                            client = true;
                            string image = ImagePath(p.Id);
                            if (!String.IsNullOrEmpty(image)) root = Path.GetDirectoryName(image);
                            break;
                        case "xray": cores.Add(p.Id); break;
                        case "codex": codex.Add(p.Id); break;
                        case "antigravity": agy.Add(p.Id); break;
                        case "language_server":
                        case "language_server_windows_x64":
                            if ((ImagePath(p.Id) ?? "").IndexOf(@"\Antigravity\", StringComparison.OrdinalIgnoreCase) >= 0)
                                agy.Add(p.Id);
                            break;
                    }
                }
                catch { /* Some process paths are protected; the process may also have exited. */ }
            }
        }
        RefreshPlan(root, client);
        var tcp = new TcpSnapshot();
        if (client && cores.Count > 0)
            tcp.Capture(plan.Ready ? plan.Port : 0, cores, codex, agy, plan.Custom, plan.Default);
        bool active = tcp.Owners.Count > 0;
        var a = plan.Codex;
        var b = plan.Agy;
        bool sameEndpoint = plan.Custom != null && plan.Default != null &&
            plan.Custom.Port > 0 && plan.Custom.Port == plan.Default.Port &&
            !String.IsNullOrEmpty(plan.Custom.Address) &&
            String.Equals(plan.Custom.Address, plan.Default.Address, StringComparison.OrdinalIgnoreCase);
        bool shared = (a.Target == "default" || a.Target == "codex") &&
                      (b.Target == "default" || b.Target == "codex") &&
                      (a.Target == b.Target || sameEndpoint);
        rates.Update();
        return new
        {
            time = (long)(DateTime.UtcNow - Epoch).TotalMilliseconds,
            core = active, client = client, tun = plan.Tun,
            port = plan.Ready ? plan.Port : tcp.Port, conf = plan.Ready, configIssue = plan.Issue,
            apps = new[]
            {
                new { key = "codex", running = codex.Count > 0, connections = tcp.Codex,
                      rule = a.Rule, target = a.Target },
                new { key = "agy", running = agy.Count > 0, connections = tcp.Agy,
                      rule = b.Rule, target = b.Target }
            },
            nodes = new[]
            {
                new { key = "codex", name = plan.Custom == null ? "专用节点" : plan.Custom.Name,
                      connections = active && plan.Custom != null && plan.Custom.Numeric && tcp.Observable(plan.Custom)
                        ? tcp.Custom : -1, known = plan.Custom != null },
                new { key = "default", name = plan.Default == null ? "默认节点" : plan.Default.Name,
                      connections = active && plan.Default != null && plan.Default.Numeric && tcp.Observable(plan.Default)
                        ? tcp.Default : -1, known = plan.Default != null }
            },
            rx = rates.Rx, tx = rates.Tx, shared = shared
        };
    }

    private void RefreshPlan(string root, bool client)
    {
        string problem = client ? "path" : "inactive";
        try
        {
            if (!String.IsNullOrEmpty(root) && !root.StartsWith(@"\\", StringComparison.Ordinal))
            {
                string config = Path.Combine(root, @"binConfigs\config.json");
                string prefs = Path.Combine(root, @"guiConfigs\guiNConfig.json");
                string db = Path.Combine(root, @"guiConfigs\guiNDB.db");
                string key = root + "|" + File.GetLastWriteTimeUtc(config).Ticks + "|" + File.GetLastWriteTimeUtc(prefs).Ticks;
                if (signature == key) return;
                problem = "read";
                var raw = Read(config);
                Map gui = null;
                try { gui = Read(prefs); } catch { }
                plan = Parse(raw, gui, db);
                signature = plan.Ready ? key : null;
                return;
            }
        }
        catch (UnauthorizedAccessException) { problem = "access"; }
        catch (FileNotFoundException) { problem = "missing"; }
        catch (DirectoryNotFoundException) { problem = "missing"; }
        catch (Exception) { /* Retry transient file or parse errors next tick. */ }
        signature = null;
        plan = new Plan { Issue = problem };
    }

    private static Map Read(string path)
    {
        const int Max = 8 * 1024 * 1024;
        using (var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        using (var reader = new StreamReader(file, Encoding.UTF8))
        {
            if (file.Length > Max) return null;
            return new JavaScriptSerializer { MaxJsonLength = Max, RecursionLimit = 64 }
                .DeserializeObject(reader.ReadToEnd()) as Map;
        }
    }

    private static object Get(Map d, string key)
    {
        object value;
        return d != null && d.TryGetValue(key, out value) ? value : null;
    }
    private static string Str(Map d, string key) { return Convert.ToString(Get(d, key), CultureInfo.InvariantCulture); }
    private static object[] List(Map d, string key) { return Get(d, key) as object[] ?? new object[0]; }
    private static int Port(Map m)
    {
        int n;
        return Int32.TryParse(Str(m, "port"), out n) && n > 0 && n < 65536 ? n : 0;
    }

    private static Plan Parse(Map root, Map gui, string db)
    {
        var p = new Plan { Issue = "format" };
        p.Tun = Get(Get(gui, "TunModeItem") as Map, "EnableTun") as bool?;
        string inbound = "";
        foreach (Map i in List(root, "inbounds"))
        {
            string type = Str(i, "protocol");
            if (type == "tun") p.Tun = true;
            if ((type == "socks" || type == "mixed" || type == "http") && Port(i) > 0 &&
                (p.Port == 0 || Str(i, "tag") == "socks"))
            {
                p.Port = Port(i);
                inbound = Str(i, "tag");
            }
        }
        var outbounds = List(root, "outbounds");
        if (p.Port == 0 || outbounds.Length == 0) return p;
        var byTag = new Dictionary<string, Map>();
        foreach (Map o in outbounds) byTag[Str(o, "tag")] = o;
        p.Ready = true;
        p.Issue = null;
        string first = Str(outbounds[0] as Map, "tag");
        var rules = List(Get(root, "routing") as Map, "rules");
        p.Codex = Resolve(rules, inbound, first, new[] { "codex" });
        p.Agy = Resolve(rules, inbound, first, new[] { "Antigravity" });
        var worker = Resolve(rules, inbound, first, new[] { "language_server", "language_server_windows_x64" });
        // Antigravity's UI and worker can be routed separately. Only surface
        // one destination if they agree.
        if (p.Agy.Tag != worker.Tag) p.Agy = new Route();
        string custom = null;
        foreach (Route route in new[] { p.Codex, p.Agy })
        {
            if (String.IsNullOrEmpty(route.Tag) || !byTag.ContainsKey(route.Tag)) continue;
            if (route.Tag == "proxy")
                route.Target = "default";
            else if (route.Tag == "direct" || route.Tag == "block" || route.Tag == "dns")
                route.Target = "other";
            else
            {
                if (custom == null) custom = route.Tag;
                route.Target = route.Tag == custom ? "codex" : "other";
            }
        }
        if (byTag.ContainsKey("proxy"))
        {
            p.Default = Describe(byTag["proxy"], "默认节点");
            string alias = ProfileName.Lookup(db, Str(gui, "IndexId"), p.Default);
            p.Default.Name = SafeAlias(alias, "默认节点", p.Default.Address);
        }
        if (custom != null)
        {
            int cut = custom.IndexOf("-proxy-", StringComparison.Ordinal);
            var alias = cut >= 0 ? custom.Substring(cut + 7) : "";
            p.Custom = Describe(byTag[custom], "专用节点");
            p.Custom.Name = SafeAlias(alias, "专用节点", p.Custom.Address);
        }
        return p;
    }

    // The predicted route is for normal proxied TCP/443. Domain, IP and other
    // request-specific exceptions cannot be inferred from the TCP table.
    private static Route Resolve(object[] rules, string inbound, string fallback, string[] names)
    {
        foreach (Map r in rules)
        {
            object[] tags = List(r, "inboundTag");
            if (tags.Length > 0 && Array.IndexOf(tags, inbound) < 0) continue;
            string network = Str(r, "network");
            if (network != "" && !network.Contains("tcp")) continue;
            object[] processes = List(r, "process");
            bool match = false;
            foreach (string value in processes)
            {
                string exe = (value ?? "").Replace('\\', '/');
                if (exe.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                    exe = exe.Substring(0, exe.Length - 4);
                if (Array.IndexOf(names, exe.Substring(exe.LastIndexOf('/') + 1)) >= 0) match = true;
            }
            if (processes.Length != 0 && !match) continue;
            bool restricted = List(r, "domain").Length > 0 || List(r, "ip").Length > 0 ||
                List(r, "protocol").Length > 0 || List(r, "user").Length > 0 ||
                List(r, "source").Length > 0 || Get(r, "attrs") != null ||
                (Str(r, "port") != "" && Str(r, "port") != "443" && Str(r, "port") != "0-65535" && Str(r, "port") != "1-65535");
            if (restricted && !match) continue;
            if (restricted || !String.IsNullOrEmpty(Str(r, "balancerTag"))) return new Route();
            string tag = Str(r, "outboundTag");
            return new Route { Tag = tag, Rule = match ? "process" : (tag == "proxy" ? "default" : "other") };
        }
        return new Route { Tag = fallback, Rule = fallback == "proxy" ? "default" : "other" };
    }

    private static Node Describe(Map outbound, string name)
    {
        var settings = Get(outbound, "settings") as Map;
        foreach (string key in new[] { "vnext", "servers" })
        {
            var entries = List(settings, key);
            if (entries.Length == 1) settings = entries[0] as Map;
            if (entries.Length > 1) return new Node { Name = name };
        }
        IPAddress ip;
        string addr = Str(settings, "address");
        int port = Port(settings);
        bool numeric = IPAddress.TryParse(addr, out ip) && port > 0;
        return new Node { Name = name, Address = numeric ? ip.ToString() : addr, Port = port, Numeric = numeric };
    }

    private static string SafeAlias(string s, string fallback, string address)
    {
        if (String.IsNullOrWhiteSpace(s) || s.Length > 64 ||
            (!String.IsNullOrEmpty(address) && s.IndexOf(address, StringComparison.OrdinalIgnoreCase) >= 0) ||
            Regex.IsMatch(s, @"[\p{C}/\\:@<>]|(?:\d{1,3}\.){3}\d{1,3}|[a-fA-F0-9-]{31,}"))
            return fallback;
        return s.Trim();
    }

    // Ask the Windows SQLite library for only the matching profile's display
    // name. No secrets are selected. Immutable read-only mode avoids sidecars.
    private static class ProfileName
    {
        private const string Library = "winsqlite3.dll";
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        private static extern int sqlite3_open_v2(byte[] path, out IntPtr db, int flags, IntPtr vfs);
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        private static extern int sqlite3_prepare_v2(IntPtr db, byte[] sql, int count, out IntPtr stmt, IntPtr tail);
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        private static extern int sqlite3_bind_text16(IntPtr stmt, int index, [MarshalAs(UnmanagedType.LPWStr)] string value, int count, IntPtr transient);
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        private static extern int sqlite3_bind_int(IntPtr stmt, int index, int value);
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        private static extern int sqlite3_step(IntPtr stmt);
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        private static extern IntPtr sqlite3_column_text16(IntPtr stmt, int index);
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        private static extern int sqlite3_finalize(IntPtr stmt);
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        private static extern int sqlite3_close(IntPtr db);

        public static string Lookup(string path, string index, Node node)
        {
            if (String.IsNullOrEmpty(index) || String.IsNullOrEmpty(node.Address) || node.Port <= 0 || !File.Exists(path)) return null;
            IntPtr db = IntPtr.Zero, stmt = IntPtr.Zero;
            try
            {
                string uri = new Uri(path).AbsoluteUri + "?mode=ro&immutable=1";
                if (sqlite3_open_v2(Encoding.UTF8.GetBytes(uri + "\0"), out db, 0x41, IntPtr.Zero) != 0) return null;
                const string Sql = "SELECT Remarks FROM ProfileItem WHERE IndexId=? AND Address=? AND Port=? LIMIT 1";
                if (sqlite3_prepare_v2(db, Encoding.UTF8.GetBytes(Sql + "\0"), -1, out stmt, IntPtr.Zero) != 0) return null;
                if (sqlite3_bind_text16(stmt, 1, index, -1, new IntPtr(-1)) != 0 ||
                    sqlite3_bind_text16(stmt, 2, node.Address, -1, new IntPtr(-1)) != 0 ||
                    sqlite3_bind_int(stmt, 3, node.Port) != 0 || sqlite3_step(stmt) != 100) return null;
                return Marshal.PtrToStringUni(sqlite3_column_text16(stmt, 0));
            }
            catch { return null; }
            finally
            {
                if (stmt != IntPtr.Zero) sqlite3_finalize(stmt);
                if (db != IntPtr.Zero) sqlite3_close(db);
            }
        }
    }

    // No configuration: count only a uniquely matched Xray listener already
    // used by a monitored app. Never infer node names or the TUN flag here.
    private static int SelectPort(int configured, HashSet<int> listeners, HashSet<int> used)
    {
        if (configured > 0) return configured;
        int selected = 0;
        foreach (int port in listeners)
        {
            if (!used.Contains(port)) continue;
            if (selected != 0) return 0;
            selected = port;
        }
        return selected;
    }

    private sealed class TcpSnapshot
    {
        [DllImport("iphlpapi.dll")]
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        private static extern uint GetExtendedTcpTable(IntPtr buffer, ref int size, bool sorted, int family, int tableClass, int reserved);
        public readonly HashSet<int> Owners = new HashSet<int>();
        public int Codex, Agy, Custom, Default, Port;
        private readonly Dictionary<int, HashSet<int>> listeners = new Dictionary<int, HashSet<int>>();
        private bool v4, v6;
        private sealed class Row
        {
            public int Pid, Port;
            public IPAddress Ip;
        }
        public bool Observable(Node n) { return n.Address.Contains(":") ? v6 : v4; }
        public void Capture(int port, HashSet<int> cores, HashSet<int> codex, HashSet<int> agy, Node custom, Node normal)
        {
            var rows = new List<Row>();
            var ids = new HashSet<int>(cores);
            ids.UnionWith(codex);
            ids.UnionWith(agy);
            v4 = ReadTable(false, ids, cores, rows);
            v6 = ReadTable(true, ids, cores, rows);
            var used = new HashSet<int>();
            if (port == 0)
                foreach (Row row in rows)
                    if ((codex.Contains(row.Pid) || agy.Contains(row.Pid)) && IPAddress.IsLoopback(row.Ip))
                        used.Add(row.Port);
            Port = port = SelectPort(port, new HashSet<int>(listeners.Keys), used);
            HashSet<int> owners;
            if (port == 0 || !listeners.TryGetValue(port, out owners)) return;
            Owners.UnionWith(owners);
            foreach (Row r in rows)
            {
                if (IPAddress.IsLoopback(r.Ip) && r.Port == port)
                {
                    if (codex.Contains(r.Pid)) Codex++;
                    if (agy.Contains(r.Pid)) Agy++;
                }
                if (!Owners.Contains(r.Pid)) continue;
                if (custom != null && r.Port == custom.Port && r.Ip.ToString() == custom.Address) Custom++;
                if (normal != null && r.Port == normal.Port && r.Ip.ToString() == normal.Address) Default++;
            }
        }
        private static int PortAt(IntPtr row, int offset)
        {
            return 256 * Marshal.ReadByte(row, offset) + Marshal.ReadByte(row, offset + 1);
        }
        private bool ReadTable(bool ipv6, HashSet<int> ids, HashSet<int> cores, List<Row> rows)
        {
            // MIB_TCP{,6}ROW_OWNER_PID with TCP_TABLE_OWNER_PID_ALL. A table can
            // grow between calls, so retry on ERROR_INSUFFICIENT_BUFFER.
            int capacity = 65536;
            for (int attempt = 0; attempt < 3 && capacity > 0 && capacity <= 16 * 1024 * 1024; attempt++)
            {
                IntPtr mem = Marshal.AllocHGlobal(capacity);
                try
                {
                    int size = capacity;
                    uint result = GetExtendedTcpTable(mem, ref size, false, ipv6 ? 23 : 2, 5, 0);
                    if (result == 122) { capacity = size + 4096; continue; }
                    if (result != 0 || size < 4 || size > capacity) return false;
                    int count = Marshal.ReadInt32(mem), stride = ipv6 ? 56 : 24;
                    if (count < 0 || count > (size - 4) / stride) return false;
                    for (int n = 0; n < count; n++)
                    {
                        IntPtr row = IntPtr.Add(mem, 4 + n * stride);
                        int id = Marshal.ReadInt32(row, stride - 4);
                        if (!ids.Contains(id)) continue;
                        int state = Marshal.ReadInt32(row, ipv6 ? 48 : 0);
                        if (state == 2 && cores.Contains(id))
                        {
                            int port = PortAt(row, ipv6 ? 20 : 8);
                            HashSet<int> owners;
                            if (!listeners.TryGetValue(port, out owners))
                                listeners[port] = owners = new HashSet<int>();
                            owners.Add(id);
                        }
                        if (state != 5) continue;
                        byte[] addr = new byte[ipv6 ? 16 : 4];
                        Marshal.Copy(IntPtr.Add(row, ipv6 ? 24 : 12), addr, 0, addr.Length);
                        var ip = new IPAddress(addr);
                        if (ipv6 && ip.IsIPv4MappedToIPv6) ip = ip.MapToIPv4();
                        rows.Add(new Row { Pid = id, Port = PortAt(row, ipv6 ? 44 : 16), Ip = ip });
                    }
                    return true;
                }
                catch { return false; }
                finally { Marshal.FreeHGlobal(mem); }
            }
            return false;
        }
    }

    private sealed class Rates
    {
        private readonly Stopwatch watch = Stopwatch.StartNew();
        private Dictionary<string, long[]> previous = new Dictionary<string, long[]>();
        private readonly List<NetworkInterface> adapters = new List<NetworkInterface>();
        private double refreshAt;
        private double last;
        public long Rx = -1, Tx = -1;
        public void Update()
        {
            Rx = Tx = -1;
            double now = watch.Elapsed.TotalSeconds;
            var current = new Dictionary<string, long[]>();
            long down = 0, up = 0;
            bool measured = false;
            try
            {
                // Adapter discovery is comparatively expensive on multi-adapter
                // Windows systems; IP statistics are still fetched on every tick.
                if (now >= refreshAt)
                {
                    refreshAt = now + 8;
                    adapters.Clear();
                    foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
                    {
                        if (nic.OperationalStatus != OperationalStatus.Up ||
                            nic.NetworkInterfaceType == NetworkInterfaceType.Loopback ||
                            nic.NetworkInterfaceType == NetworkInterfaceType.Tunnel ||
                            Regex.IsMatch(nic.Description, @"virtual|vmware|vpn|hyper-v|wireguard|wintun|tap-windows|tailscale|zerotier|loopback|tunnel|虚拟", RegexOptions.IgnoreCase))
                            continue;
                        adapters.Add(nic);
                    }
                }
                foreach (var nic in adapters)
                {
                    try
                    {
                        var s = nic.GetIPStatistics();
                        long[] counters = new[] { s.BytesReceived, s.BytesSent };
                        current[nic.Id] = counters;
                        long[] before;
                        if (!previous.TryGetValue(nic.Id, out before) ||
                            counters[0] < before[0] || counters[1] < before[1]) continue;
                        down += counters[0] - before[0];
                        up += counters[1] - before[1];
                        measured = true;
                    }
                    catch { }
                }
                if (measured && now - last > 0.05)
                {
                    Rx = (long)Math.Round(down / (now - last));
                    Tx = (long)Math.Round(up / (now - last));
                }
            }
            catch { }
            previous = current;
            last = now;
        }
    }
}
