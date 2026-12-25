import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { LISTENING_DETAIL, installSpeechRecorder } from "./cockpit-chat-voice-talk-audio.mjs";
import { loadChat, openVariantPage, pressTalk, stopLeftoverTalk } from "./cockpit-chat-voice-talk-proof.mjs";
import {
  buildMicrophoneClips,
  encodeWav,
  resolveWhisper,
  synthesizeQuestion,
} from "./cockpit-talk-real-speech-audio.mjs";
import { prepareUsabilityRuntime } from "./usability-runtime-fixture.mjs";

const QUESTION = "What is on my calendar tomorrow afternoon?";
const REPLY = "You have a dentist appointment at three.";
const MICROPHONE_LOST = "The microphone disconnected, so Talk stopped. Reconnect it, then start Talk again.";
const VARIANT = { viewport: { width: 1440, height: 1024 }, theme: "light" };

/** Talk in Cockpit Chat with the installed whisper model: nothing between the microphone and the Chat turn is faked. */
export async function runCockpitTalkRealSpeechProof(context, deps) {
  const whisper = await resolveWhisper();
  let stub, stack, runtimeRoot;
  try {
    const audioDir = path.join(context.artifactRoot, "diagnostics", "talk-real-speech");
    await fs.mkdir(audioDir, { recursive: true });
    const question = await synthesizeQuestion(QUESTION, path.join(audioDir, "question.wav"));
    const clips = buildMicrophoneClips(question);
    stub = await deps.startDeterministicLlmStub({ replyText: REPLY });
    runtimeRoot = await prepareUsabilityRuntime(`${context.runId}-talk-real-speech`, stub.baseUrl);
    stack = await deps.startVerificationStack(context, {
      runtimeRoot,
      gatewayMode: "built",
      uiMode: "preview",
      gatewayEnv: {
        GOATCITADEL_AUTH_MODE: "token",
        GOATCITADEL_AUTH_TOKEN: "verification-voice-talk-operator-token",
        GOATCITADEL_AUTH_ALLOW_LOOPBACK_BYPASS: "true",
        GOATCITADEL_DISABLE_MAINTENANCE_SCHEDULER: "true",
        GOATCITADEL_VERIFY_STUB_LLM_KEY: "verification-stub-key",
        GOATCITADEL_WHISPER_CPP_BIN: whisper.binary,
        GOATCITADEL_WHISPER_CPP_MODEL_PATH: whisper.model,
        GOATCITADEL_HOME: path.join(runtimeRoot, "home"),
      },
      gatewayEnvOmit: ["GOATCITADEL_PIPER_BIN", "GOATCITADEL_PIPER_VOICE_PATH"],
    });
    await deps.ensureOnboardingComplete(stack.gatewayUrl, "talk-real-speech-fixture");
    const api = async (route, init) => {
      const response = await deps.requestJson(stack.gatewayUrl, route, init);
      assert.ok(response.ok, `${route}: ${response.status}`);
      return response.body;
    };
    const shared = { context, deps, stack, stub, api };
    // One Talk session is allowed per Gateway, so these run one at a time.
    for (const [name, title, check, start = pressTalk] of [
      ["speech", "a spoken question is written down, sent and answered aloud", expectAnswered],
      ["fan", "a spoken question over a steady fan ends on time and is answered", expectAnswered],
      ["typing", "typing sends nothing", expectNothingSent],
      ["beep", "a beep the model writes down as a sound sends nothing", expectBeepDropped],
      ["unplugged", "a disconnected microphone stops Talk and says so", expectUnpluggedStops],
      ["shortcut", "the desktop app's shortcut starts and stops Talk", expectShortcutToggles, pressShortcut],
    ]) {
      const wavPath = path.join(audioDir, `${name}.wav`);
      await fs.writeFile(wavPath, encodeWav(clips[name] ?? clips.speech));
      await deps.runScenario(
        context,
        {
          id: `talk-real-speech.${name}`,
          lane: "usability",
          subsystem: "mission-control",
          title: `Talk with the real speech model: ${title}`,
        },
        () => runTalk(shared, name, wavPath, check, start),
      );
    }
  } finally {
    if (stack || runtimeRoot) await deps.stopVerificationStack(stack ?? { runtimeRoot });
    await stub?.close();
  }
}

async function runTalk(shared, name, wavPath, check, start) {
  const { context, deps, stack, api } = shared;
  // Chromium reads its fake microphone file at launch, so each clip needs its own browser.
  const browser = await deps.chromium.launch({
    headless: true,
    channel: "chromium",
    args: [
      "--use-fake-device-for-media-stream",
      `--use-file-for-fake-audio-capture=${wavPath}`,
      "--autoplay-policy=no-user-gesture-required",
    ],
  });
  const transcripts = [];
  const screenshot = path.join(context.artifactRoot, `talk-real-speech-${name}.png`);
  let page, route;
  try {
    const opened = await openVariantPage({ ...shared, browser }, VARIANT, `Talk real speech ${name}`);
    route = opened.route;
    await opened.browserContext.grantPermissions(["microphone"], { origin: stack.uiUrl });
    await opened.browserContext.addInitScript(installSpeechRecorder);
    await opened.browserContext.addInitScript(recordMicrophone);
    if (start === pressShortcut) await opened.browserContext.addInitScript(installDesktopHost);
    page = await opened.browserContext.newPage();
    page.on("response", (response) => {
      if (new URL(response.url()).pathname !== "/api/v1/voice/transcribe") return;
      void response
        .json()
        .then((body) => transcripts.push(body.text ?? `error ${response.status()}`))
        .catch((error) => transcripts.push(`unreadable: ${error.message}`));
    });
    await loadChat(shared, page, opened.session, VARIANT.theme);
    await start(page);
    await page.getByText(LISTENING_DETAIL, { exact: true }).waitFor({ timeout: 15_000 });
    const listeningAt = Date.now();
    const metrics = await check({ page, transcripts, listeningAt, turns: () => readTurns(api, route) });
    await page.screenshot({ path: screenshot });
    return {
      status: "passed",
      notes: ["whisper.cpp ran for real. The model's reply is a stub and the browser voice is recorded, not voiced."],
      metrics: { transcripts, ...metrics },
      artifacts: { screenshots: [path.relative(context.artifactRoot, screenshot).replaceAll("\\", "/")] },
    };
  } catch (error) {
    await page?.screenshot({ path: screenshot }).catch(() => undefined);
    const turns = route ? await readTurns(api, route).catch(() => []) : [];
    return { status: "failed", error: error.stack ?? String(error), metrics: { transcripts, turns }, artifacts: {} };
  } finally {
    await browser.close();
    await stopLeftoverTalk(api);
  }
}

async function readTurns(api, route) {
  const thread = await api(`${route}/thread`);
  return thread.turns.map((turn) => ({ said: turn.userMessage.content, reply: turn.assistantMessage?.content }));
}

async function expectAnswered({ page, listeningAt, turns }) {
  await page.waitForFunction(() => window.__voiceTalkProof.spoken.length > 0, undefined, { timeout: 30_000 });
  const secondsToReply = (Date.now() - listeningAt) / 1_000;
  const sent = await turns();
  assert.equal(sent.length, 1, `One question is one message: ${JSON.stringify(sent)}`);
  const [first] = sent;
  assert.match(first.said, /calendar tomorrow afternoon/iu);
  assert.equal(first.reply.trim(), REPLY);
  assert.equal(await page.evaluate(() => window.__voiceTalkProof.spoken[0]), REPLY);
  await page.getByText(LISTENING_DETAIL, { exact: true }).waitFor({ timeout: 10_000 });
  return { secondsToReply };
}

/** Waits until whisper has judged the noise twice, so a pass means it was heard and dropped, not missed. */
async function expectNothingSent({ page, transcripts, turns }) {
  const deadline = Date.now() + 45_000;
  while (transcripts.length < 2 && Date.now() < deadline) await page.waitForTimeout(200);
  assert.ok(transcripts.length >= 2, `Talk checked the noise twice; it did ${transcripts.length} times`);
  await page.waitForTimeout(1_500);
  assert.deepEqual(await turns(), [], "Noise never becomes a message");
  await page.getByText(LISTENING_DETAIL, { exact: true }).waitFor({ timeout: 10_000 });
}

async function expectBeepDropped(input) {
  await expectNothingSent(input);
  // Without a written sound label this would pass even if labels were sent.
  assert.ok(
    input.transcripts.some((text) => /[([*♪]/u.test(text)),
    `A sound label: ${JSON.stringify(input.transcripts)}`,
  );
}

async function expectUnpluggedStops({ page }) {
  await page.evaluate(() => {
    // A real unplug ends the track and fires "ended". The fake device can't be unplugged, so both are done by hand.
    const [track] = window.__talkMicrophones.at(-1).getTracks();
    track.stop();
    track.dispatchEvent(new window.Event("ended"));
  });
  await page.getByRole("alert").filter({ hasText: MICROPHONE_LOST, visible: true }).waitFor({ timeout: 5_000 });
  assert.equal(await page.getByText("The response was interrupted", { exact: false }).count(), 0);
  await page.getByText(LISTENING_DETAIL, { exact: true }).waitFor({ state: "hidden", timeout: 5_000 });
}

/** Stands in for the Windows app (MainWindow.Talk.cs): keeps a press until Chat says it is ready, then sends it. */
function installDesktopHost() {
  const TALK = "goatcitadel.host.talk";
  const listeners = new Set();
  const post = (data) => listeners.forEach((listener) => listener(new window.MessageEvent("message", { data })));
  const host = { ready: false, waiting: window.sessionStorage.getItem("talk-press") === "waiting" };
  window.sessionStorage.removeItem("talk-press");
  const toggle = () => post({ type: TALK, version: 1, action: "toggle" });
  window.__desktopHost = {
    host,
    toggle,
    leave: () => post({ type: TALK, version: 1, action: "cancel" }),
    hide: () => post({ type: "goatcitadel.host.visibility", hidden: true }),
  };
  window.chrome = {
    ...window.chrome,
    webview: {
      addEventListener: (_type, listener) => listeners.add(listener),
      removeEventListener: (_type, listener) => listeners.delete(listener),
      postMessage: (message) => {
        if (message?.type !== TALK || message.action === "dropped") return;
        host.ready = message.action === "ready";
        if (!host.ready || !host.waiting) return;
        host.waiting = false;
        toggle();
      },
    },
  };
}

async function pressShortcut(page) {
  await page.waitForFunction(() => window.__desktopHost.host.ready, undefined, { timeout: 30_000 });
  await page.evaluate(() => window.__desktopHost.toggle());
}

async function expectShortcutToggles({ page }) {
  const listening = page.getByText(LISTENING_DETAIL, { exact: true });
  const openMicrophones = () =>
    page.evaluate(
      () => window.__talkMicrophones.flatMap((s) => s.getTracks()).filter((t) => t.readyState === "live").length,
    );
  assert.equal(await openMicrophones(), 1);
  await pressShortcut(page);
  await listening.waitFor({ state: "hidden", timeout: 10_000 });
  assert.equal(await openMicrophones(), 0, "A second press closes the microphone");

  await expectLeavingWhileConnectingCancels(page, openMicrophones);

  // The keys were pressed before Chat was open: the app opens /chat and the press waits for it.
  await page.evaluate(() => window.sessionStorage.setItem("talk-press", "waiting"));
  await page.goto(new URL("/chat", page.url()).href);
  await listening.waitFor({ timeout: 30_000 });
  await page.evaluate(() => window.__desktopHost.hide());
  await listening.waitFor({ state: "hidden", timeout: 10_000 });
  assert.equal(await openMicrophones(), 0, "Hiding the window closes the microphone");
  await pressShortcut(page);
  await listening.waitFor({ timeout: 15_000 });

  // Speech isn't available: Chat says why instead of doing nothing.
  await page.route("**/api/v1/voice/status*", (route) => route.abort());
  await page.goto(new URL("/chat", page.url()).href);
  await pressShortcut(page);
  await page.getByRole("status").filter({ hasText: "Talk didn't start.", visible: true }).waitFor({ timeout: 20_000 });
  assert.equal(await openMicrophones(), 0, "A press that can't start Talk opens no microphone");
}

/** The operator switches programs while Talk is still connecting: the microphone must not open behind their back. */
async function expectLeavingWhileConnectingCancels(page, openMicrophones) {
  const start = "**/api/v1/voice/talk/sessions";
  const openedBefore = await page.evaluate(() => window.__talkMicrophones.length);
  let connect;
  const held = new Promise((resolve) => (connect = resolve));
  await page.route(start, async (route) => {
    if (route.request().method() === "POST") await held;
    await route.continue();
  });
  const connecting = page.waitForRequest(
    (request) => request.method() === "POST" && /talk\/sessions$/u.test(request.url()),
  );
  await pressShortcut(page);
  await connecting;
  await page.evaluate(() => window.__desktopHost.leave());
  const ended = page.waitForResponse((response) => /talk\/sessions\/[^/]+\/stop$/u.test(response.url()));
  connect();
  await ended;
  await page.waitForTimeout(1_000);
  assert.equal(
    await page.evaluate(() => window.__talkMicrophones.length),
    openedBefore,
    "Leaving while Talk connects never opens the microphone",
  );
  await page.unroute(start);

  // Coming back and pressing again works, and leaving Talk that is on keeps it on.
  const listening = page.getByText(LISTENING_DETAIL, { exact: true });
  await pressShortcut(page);
  await listening.waitFor({ timeout: 15_000 });
  await page.evaluate(() => window.__desktopHost.leave());
  await page.waitForTimeout(1_000);
  assert.equal(await openMicrophones(), 1, "Talk that is on keeps going");
  await pressShortcut(page);
  await listening.waitFor({ state: "hidden", timeout: 10_000 });
}

function recordMicrophone() {
  window.__talkMicrophones = [];
  const devices = navigator.mediaDevices;
  const open = devices?.getUserMedia?.bind(devices);
  if (!open) return;
  devices.getUserMedia = async (constraints) => {
    const stream = await open(constraints);
    window.__talkMicrophones.push(stream);
    return stream;
  };
}
