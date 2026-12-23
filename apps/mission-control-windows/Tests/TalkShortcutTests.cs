using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace GoatCitadel.MissionControl.Windows.Tests;

[TestClass]
public sealed class TalkShortcutSettingsTests
{
    private const uint Alt = 0x1;
    private const uint Control = 0x2;
    private const uint Shift = 0x4;

    private string _root = "";

    [TestInitialize]
    public void CreateRoot() => _root = Directory.CreateTempSubdirectory("gc-talk-shortcut-").FullName;

    [TestCleanup]
    public void RemoveRoot()
    {
        if (Directory.Exists(_root)) Directory.Delete(_root, recursive: true);
    }

    private (TalkShortcutSettings Settings, string? Problem) LoadFrom(string json)
    {
        var path = TalkShortcutSettings.PathFor(_root);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, json);
        return TalkShortcutSettings.Load(_root);
    }

    [TestMethod]
    public void UsesCtrlAltTWhenThereIsNoFile()
    {
        var (settings, problem) = TalkShortcutSettings.Load(_root);
        Assert.IsNull(problem);
        Assert.IsTrue(settings.Enabled);
        Assert.AreEqual("Ctrl+Alt+T", settings.Keys);
        Assert.AreEqual(Control | Alt, settings.Modifiers);
        Assert.AreEqual((uint)'T', settings.VirtualKey);
    }

    [TestMethod]
    public void OnlyALiteralFalseTurnsItOff()
    {
        Assert.IsFalse(LoadFrom("""{ "enabled": false }""").Settings.Enabled);
        Assert.IsTrue(LoadFrom("""{ "enabled": "false" }""").Settings.Enabled);
    }

    [TestMethod]
    [DataRow("ctrl + shift + space", "Ctrl+Shift+Space", Control | Shift, 0x20u)]
    [DataRow("Alt+F9", "Alt+F9", Alt, 0x78u)]
    [DataRow("Control+Alt+7", "Ctrl+Alt+7", Control | Alt, 0x37u)]
    public void ReadsOtherKeys(string keys, string shown, uint modifiers, uint virtualKey)
    {
        var (settings, problem) = LoadFrom($$"""{ "keys": "{{keys}}" }""");
        Assert.IsNull(problem);
        Assert.AreEqual(shown, settings.Keys);
        Assert.AreEqual(modifiers, settings.Modifiers);
        Assert.AreEqual(virtualKey, settings.VirtualKey);
    }

    [TestMethod]
    [DataRow("T")]
    [DataRow("Shift+T")]
    [DataRow("Ctrl+Alt")]
    [DataRow("Ctrl+T+G")]
    [DataRow("Ctrl+Ctrl+T")]
    [DataRow("Win+T")]
    [DataRow("Ctrl+F12")]
    [DataRow("Ctrl+F25")]
    [DataRow("")]
    public void KeysThatWouldBreakTypingOrMeanNothingFallBackAndSaySo(string keys)
    {
        var (settings, problem) = LoadFrom($$"""{ "keys": "{{keys}}" }""");
        Assert.AreEqual(TalkShortcutSettings.Defaults, settings);
        StringAssert.Contains(problem, "Ctrl+Alt+T");
    }

    [TestMethod]
    [DataRow("{ nope")]
    [DataRow("[]")]
    [DataRow("""{ "keys": 7 }""")]
    public void AnUnreadableFileFallsBackAndSaysSo(string json)
    {
        var (settings, problem) = LoadFrom(json);
        Assert.AreEqual(TalkShortcutSettings.Defaults, settings);
        Assert.IsNotNull(problem);
    }
}

[TestClass]
public sealed class TalkShortcutRequestTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 22, 9, 0, 0, TimeSpan.Zero);

    private static readonly TimeSpan Wait = TimeSpan.FromSeconds(10);

    [TestMethod]
    public void SendsAtOnceWhenChatIsReadyAndOnScreen()
    {
        var request = new TalkShortcutRequest();
        Assert.IsNull(request.ChatReady(Now));
        Assert.AreEqual(TalkShortcutStep.Toggle, request.Press(Now, chatVisible: true, Wait));
        Assert.IsNull(request.ChatReady(Now), "A sent press must not be sent again.");
    }

    [TestMethod]
    public void OnlyStopsWhenChatIsOutOfSight()
    {
        var request = new TalkShortcutRequest();
        request.ChatReady(Now);
        Assert.AreEqual(TalkShortcutStep.Stop, request.Press(Now, chatVisible: false, Wait));
        Assert.IsNull(request.ChatReady(Now), "A stop must never become a later start.");
    }

    [TestMethod]
    public void KeepsAPressUntilChatIsReady()
    {
        var request = new TalkShortcutRequest();
        Assert.AreEqual(TalkShortcutStep.Wait, request.Press(Now, chatVisible: false, Wait));
        Assert.AreEqual(TimeSpan.FromSeconds(5), request.ChatReady(Now.AddSeconds(5)), "Chat gets only what is left of the wait.");
        Assert.IsNull(request.ChatReady(Now.AddSeconds(6)));
    }

    [TestMethod]
    public void ASecondPressCancelsAWaitingOne()
    {
        var request = new TalkShortcutRequest();
        request.Press(Now, chatVisible: true, Wait);
        Assert.AreEqual(TalkShortcutStep.Cancelled, request.Press(Now.AddSeconds(1), chatVisible: true, Wait));
        Assert.IsNull(request.ChatReady(Now.AddSeconds(2)));
    }

    [TestMethod]
    public void AnOldPressNeverOpensTheMicrophone()
    {
        var request = new TalkShortcutRequest();
        request.Press(Now, chatVisible: true, Wait);
        Assert.IsNull(request.ChatReady(Now + Wait + TimeSpan.FromSeconds(1)));
        request.ChatGone();
        Assert.AreEqual(TalkShortcutStep.Wait, request.Press(Now.AddMinutes(1), chatVisible: true, Wait));
        Assert.AreEqual(TalkShortcutStep.Wait, request.Press(Now.AddMinutes(2), chatVisible: true, Wait));
    }

    [TestMethod]
    public void CancelDropsAWaitingPress()
    {
        var request = new TalkShortcutRequest();
        Assert.IsFalse(request.Cancel());
        request.Press(Now, chatVisible: true, Wait);
        Assert.IsTrue(request.Cancel());
        Assert.IsNull(request.ChatReady(Now.AddSeconds(1)));
    }

    [TestMethod]
    public void PickingTheTrayItemAgainTakesBackAPressThatTheMenuDropped()
    {
        var request = new TalkShortcutRequest();
        request.Press(Now, chatVisible: true, Wait, fromTray: true);
        request.Drop(Now.AddSeconds(1));
        Assert.AreEqual(TalkShortcutStep.Cancelled, request.Press(Now.AddSeconds(3), chatVisible: true, Wait, fromTray: true));
        Assert.IsNull(request.ChatReady(Now.AddSeconds(4)));

        request.Dropped(Now.AddSeconds(5));
        Assert.AreEqual(TalkShortcutStep.Cancelled, request.Press(Now.AddSeconds(7), chatVisible: true, Wait, fromTray: true));
        Assert.AreEqual(TalkShortcutStep.Toggle, request.Press(Now.AddSeconds(8), chatVisible: true, Wait, fromTray: true));
    }

    [TestMethod]
    public void OnlyAPromptTrayPickTakesBackADroppedPress()
    {
        var request = new TalkShortcutRequest();
        request.ChatReady(Now);
        request.Drop(Now);
        Assert.AreEqual(TalkShortcutStep.Toggle, request.Press(Now.AddSeconds(1), chatVisible: true, Wait, fromTray: true), "Nothing was waiting.");
        request.Dropped(Now);
        Assert.AreEqual(TalkShortcutStep.Toggle, request.Press(Now.AddSeconds(6), chatVisible: true, Wait, fromTray: true));
        request.Dropped(Now);
        Assert.AreEqual(TalkShortcutStep.Toggle, request.Press(Now.AddSeconds(1), chatVisible: true, Wait), "The key does not take focus.");
    }

    [TestMethod]
    [DataRow("http://127.0.0.1:4310/chat?sessionId=a", true)]
    [DataRow("http://127.0.0.1:4310/chat", true)]
    [DataRow("http://127.0.0.1:4310/chat/projects", false)]
    [DataRow("http://127.0.0.1:4310/settings/general", false)]
    [DataRow("http://127.0.0.1:9999/chat", false)]
    [DataRow("https://example.com/chat", false)]
    [DataRow("about:blank", false)]
    [DataRow(null, false)]
    public void KnowsWhenChatIsAlreadyOpen(string? page, bool open) =>
        Assert.AreEqual(open, TalkShortcutRequest.IsChatPage(page, "http://127.0.0.1:4310"));

    [TestMethod]
    [DataRow("""{"type":"goatcitadel.host.talk","version":1,"action":"ready"}""", "ready")]
    [DataRow("""{"type":"goatcitadel.host.talk","version":1,"action":"gone"}""", "gone")]
    [DataRow("""{"type":"goatcitadel.host.talk","version":1,"action":"dropped"}""", "dropped")]
    [DataRow("""{"type":"goatcitadel.host.talk","version":1,"action":"toggle"}""", null)]
    [DataRow("""{"type":"goatcitadel.host.talk","version":2,"action":"ready"}""", null)]
    [DataRow("""{"type":"goatcitadel.host.talk","version":"1","action":"ready"}""", null)]
    [DataRow("""{"type":"other","version":1,"action":"ready"}""", null)]
    [DataRow("[]", null)]
    public void ReadsOnlyChatsOwnStates(string json, string? action)
    {
        using var document = System.Text.Json.JsonDocument.Parse(json);
        Assert.AreEqual(action, TalkShortcutRequest.ReadAction(document.RootElement));
    }
}
