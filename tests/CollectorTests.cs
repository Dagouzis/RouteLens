using System;
using System.Reflection;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Web.Script.Serialization;

// Synthetic data only. Test the private parser without invoking Sample(),
// opening a profile database, enumerating connections or contacting a server.
// ImagePath only queries this test program itself.
internal static class CollectorTests
{
    private static int checks;
    private const BindingFlags Hidden = BindingFlags.NonPublic | BindingFlags.Static;
    private const string Custom = "001-proxy-Example";

    private static object Parse(params object[] rules)
    {
        var config = new
        {
            inbounds = new[] { new { tag = "socks", protocol = "mixed", port = 32109 } },
            outbounds = new object[]
            {
                new { tag = "proxy", settings = new { address = "192.0.2.1", port = 443 } },
                new { tag = "direct" },
                new { tag = Custom, settings = new { servers = new[] { new { address = "node.invalid", port = 443 } } } }
            },
            routing = new { rules = rules }
        };
        var json = new JavaScriptSerializer();
        object root = json.DeserializeObject(json.Serialize(config));
        return typeof(Collector).GetMethod("Parse", Hidden).Invoke(null, new object[] { root, null, null });
    }

    private static void Expect(object current, string path, object expected)
    {
        foreach (string field in path.Split('.'))
            current = current.GetType().GetField(field).GetValue(current);
        if (!Object.Equals(current, expected))
            throw new Exception(path + " expected " + expected + ", got " + current);
        checks++;
    }

    private static void TestRouting()
    {
        object fallback = Parse();
        Expect(fallback, "Ready", true);
        Expect(fallback, "Port", 32109);
        Expect(fallback, "Tun", null);
        Expect(fallback, "Codex.Rule", "default");
        Expect(fallback, "Agy.Target", "default");
        Expect(fallback, "Default.Numeric", true);
        Expect(fallback, "Custom", null);

        var route = new { process = new[] { "codex.exe" }, outboundTag = Custom };
        object split = Parse(new { inboundTag = new[] { "unrelated" }, outboundTag = "direct" },
                             new { network = "udp", outboundTag = "direct" }, route);
        Expect(split, "Codex.Rule", "process");
        Expect(split, "Codex.Target", "codex");
        Expect(split, "Agy.Target", "default");
        Expect(split, "Custom.Name", "Example");
        Expect(split, "Custom.Numeric", false);

        object priority = Parse(new { process = new[] { "codex" }, outboundTag = "direct" }, route);
        Expect(priority, "Codex.Target", "other");
        Expect(priority, "Agy.Target", "default");

        object restricted = Parse(new { domain = new[] { "full:example.invalid" }, process = new[] { "codex" }, outboundTag = Custom });
        Expect(restricted, "Codex.Target", "unknown");
        Expect(Parse(new { process = new[] { "codex" }, outboundTag = "missing" }), "Codex.Target", "unknown");
        Expect(Parse(new { process = new[] { "language_server" }, outboundTag = Custom }), "Agy.Target", "unknown");
        Expect(Parse(new { process = new[] { "Antigravity", "language_server" }, outboundTag = Custom }), "Agy.Rule", "process");
    }

    private static void TestAliasPrivacy()
    {
        var clean = typeof(Collector).GetMethod("SafeAlias", Hidden);
        foreach (string value in new[] { "192.0.2.1", "https://example.invalid", "node.invalid", "<tag>", "a\r\nb", new string('x', 65) })
        {
            object result = clean.Invoke(null, new object[] { value, "fallback", "node.invalid" });
            if (!Object.Equals(result, "fallback")) throw new Exception("Unsafe alias was retained");
            checks++;
        }
    }

    private static void AssertEqual(object actual, object expected, string name)
    {
        if (!Object.Equals(actual, expected)) throw new Exception(name);
        checks++;
    }

    private static int DetectPort(int configured, int[] listeners, int[] used)
    {
        return (int)typeof(Collector).GetMethod("SelectPort", Hidden).Invoke(null,
            new object[] { configured, new HashSet<int>(listeners), new HashSet<int>(used) });
    }

    private static void TestDiscovery()
    {
        var type = typeof(Collector);
        var image = type.GetMethod("ImagePath", Hidden);
        using (Process current = Process.GetCurrentProcess())
        {
            string found = (string)image.Invoke(null, new object[] { current.Id });
            AssertEqual(Path.GetFileName(found), Path.GetFileName(Assembly.GetExecutingAssembly().Location), "limited path query");
        }
        int[] two = { 31234, 34567 };
        AssertEqual(DetectPort(0, two, new[] { 34567 }), 34567, "single matching listener");
        AssertEqual(DetectPort(0, two, two), 0, "ambiguous listeners");
        AssertEqual(DetectPort(0, two, new[] { 31235 }), 0, "unrelated port");
        AssertEqual(DetectPort(0, two, new int[0]), 0, "no application traffic");
        AssertEqual(DetectPort(31234, two, new[] { 34567 }), 31234, "configuration wins");

        var json = new JavaScriptSerializer();
        object cfg = json.DeserializeObject(json.Serialize(new {
            inbounds = new[] { new { protocol = "mixed", port = 32109, tag = "socks" } },
            outbounds = new[] { new { tag = "proxy" } }
        }));
        foreach (bool tun in new[] { false, true })
        {
            object prefs = json.DeserializeObject(json.Serialize(new { TunModeItem = new { EnableTun = tun } }));
            object p = type.GetMethod("Parse", Hidden).Invoke(null, new object[] { cfg, prefs, null });
            Expect(p, "Tun", tun);
            Expect(p, "Issue", null);
        }
        object invalid = type.GetMethod("Parse", Hidden).Invoke(null, new object[] { null, null, null });
        Expect(invalid, "Ready", false);
        Expect(invalid, "Issue", "format");
    }

    public static int Main()
    {
        try
        {
            TestRouting();
            TestAliasPrivacy();
            TestDiscovery();
            Console.WriteLine("Collector: {0} checks passed.", checks);
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("Collector test failed: " + ex.GetBaseException().Message);
            return 1;
        }
    }
}
