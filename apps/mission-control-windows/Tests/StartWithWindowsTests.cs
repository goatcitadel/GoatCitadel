using System.Text.Json;
using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using Microsoft.Win32;

namespace GoatCitadel.MissionControl.Windows.Tests;

[TestClass]
public sealed class StartWithWindowsTests
{
    private const string Exe = @"C:\Users\Test User\GoatCitadel\app\desktop\GoatCitadel-Mission-Control-Windows.exe";

    private string _root = "";
    private RegistryKey _registry = null!;

    [TestInitialize]
    public void CreateRegistry()
    {
        _root = @"Software\GoatCitadel.Tests\" + Guid.NewGuid();
        _registry = Registry.CurrentUser.CreateSubKey(_root);
    }

    [TestCleanup]
    public void RemoveRegistry()
    {
        _registry.Dispose();
        Registry.CurrentUser.DeleteSubKeyTree(_root, throwOnMissingSubKey: false);
    }

    private StartWithWindows Create(string exe = Exe) => new(_registry, exe);

    private void SetWindowsSwitch(byte first)
    {
        using var key = _registry.CreateSubKey(StartWithWindows.ApprovedKey);
        key.SetValue(StartWithWindows.ValueName, new byte[] { first, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 }, RegistryValueKind.Binary);
    }

    private string? Command()
    {
        using var key = _registry.OpenSubKey(StartWithWindows.RunKey);
        return key?.GetValue(StartWithWindows.ValueName) as string;
    }

    [TestMethod]
    public void IsOffUntilAsked()
    {
        Assert.AreEqual("off", Create().Read());
        Assert.IsNull(Command());
    }

    [TestMethod]
    public void StartsThisAppInTheTrayAndStopsAgain()
    {
        var startup = Create();
        startup.Set(true);
        Assert.AreEqual("on", startup.Read());
        Assert.AreEqual($"\"{Exe}\" --start-in-tray", Command());
        startup.Set(false);
        startup.Set(false);
        Assert.AreEqual("off", startup.Read());
        Assert.IsNull(Command());
    }

    [TestMethod]
    [DataRow((byte)2, "on")]
    [DataRow((byte)6, "on")]
    [DataRow((byte)3, "blocked")]
    [DataRow((byte)7, "blocked")]
    public void SaysWhenWindowsHasItsOwnSwitchOff(byte first, string expected)
    {
        Create().Set(true);
        SetWindowsSwitch(first);
        Assert.AreEqual(expected, Create().Read());
    }

    [TestMethod]
    public void NeverUndoesTheSwitchInWindows()
    {
        SetWindowsSwitch(3);
        Assert.AreEqual("off", Create().Read());
        Create().Set(true);
        Assert.AreEqual("blocked", Create().Read());
    }

    [TestMethod]
    public void AnotherCopysEntryIsNotThisOnes()
    {
        Create(@"D:\Other\app\desktop\GoatCitadel-Mission-Control-Windows.exe").Set(true);
        Assert.AreEqual("off", Create().Read());
        Create().Set(false);
        Assert.IsNotNull(Command());
        Create().Set(true);
        Assert.AreEqual("on", Create().Read());
    }

    [TestMethod]
    [DataRow("""{"type":"goatcitadel.startup.request","requestId":"6f9619ff-8b86-d011-b42d-00c04fc964ff","action":"on"}""", "on")]
    [DataRow("""{"type":"goatcitadel.startup.request","requestId":"6f9619ff-8b86-d011-b42d-00c04fc964ff","action":"status"}""", "status")]
    [DataRow("""{"type":"goatcitadel.startup.request","requestId":"6f9619ff-8b86-d011-b42d-00c04fc964ff","action":"run"}""", null)]
    [DataRow("""{"type":"goatcitadel.startup.request","requestId":"x","action":"on"}""", null)]
    [DataRow("""{"type":"goatcitadel.startup.request","action":7}""", null)]
    [DataRow("""{"type":"goatcitadel.updates.request","action":"on"}""", null)]
    [DataRow("""["goatcitadel.startup.request"]""", null)]
    public void ReadsOnlyKnownRequests(string json, string? action)
    {
        using var document = JsonDocument.Parse(json);
        Assert.AreEqual(action, StartWithWindows.ReadRequest(document.RootElement)?.Action);
    }

    [TestMethod]
    public void OnlyItsOwnArgumentStartsInTheTray()
    {
        Assert.IsTrue(StartWithWindows.IsTrayStart([Exe, "--start-in-tray"]));
        Assert.IsFalse(StartWithWindows.IsTrayStart([Exe]));
        Assert.IsFalse(StartWithWindows.IsTrayStart([Exe, "goatcitadel://open?route=/chat", "--start-in-tray"]));
    }
}
