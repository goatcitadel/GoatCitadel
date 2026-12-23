import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  BLOCKED_DETAIL,
  LISTENING_DETAIL,
  VOICE_PROOF_REPLY,
  VOICE_PROOF_TRANSCRIPT,
  buildFakeSpeechWav,
  inspectTranscribeBody,
  installSpeechRecorder,
  rejectMicrophone,
  summarizeChatStreamEvents,
} from "./cockpit-chat-voice-talk-audio.mjs";
import { prepareUsabilityRuntime } from "./usability-runtime-fixture.mjs";

/** F6 6.8: hands-free Talk in Cockpit Chat with a fake microphone, a real Gateway turn and browser-voice playback. */
export async function runCockpitChatVoiceTalkProof(context, deps) {
  const { chromium, startDeterministicLlmStub, startVerificationStack, stopVerificationStack } = deps;
  const { ensureOnboardingComplete, requestJson, runScenario } = deps;
  let stub, stack, runtimeRoot, browser;
  try {
    const audioDir = path.join(context.artifactRoot, "diagnostics", "voice-talk");
    await fs.mkdir(audioDir, { recursive: true });
    const wavPath = path.join(audioDir, "fake-microphone.wav");
    await fs.writeFile(wavPath, buildFakeSpeechWav());
    stub = await startDeterministicLlmStub({ replyText: VOICE_PROOF_REPLY });
    runtimeRoot = await prepareUsabilityRuntime(`${context.runId}-voice-talk`, stub.baseUrl);
    // The Gateway's own Talk gate needs a ready speech-to-text runtime. Empty placeholder files satisfy its env
    // override without downloading whisper.cpp; transcription itself is answered in the browser and never runs them.
    const placeholderDir = path.join(runtimeRoot, "voice-proof-placeholders");
    await fs.mkdir(placeholderDir, { recursive: true });
    const whisperBin = path.join(placeholderDir, "whisper-placeholder.exe");
    const whisperModel = path.join(placeholderDir, "proof-placeholder-model.bin");
    await Promise.all([fs.writeFile(whisperBin, ""), fs.writeFile(whisperModel, "")]);
    stack = await startVerificationStack(context, {
      runtimeRoot,
      gatewayMode: "built",
      uiMode: "preview",
      gatewayEnv: {
        GOATCITADEL_AUTH_MODE: "token",
        GOATCITADEL_AUTH_TOKEN: "verification-voice-talk-operator-token",
        GOATCITADEL_AUTH_ALLOW_LOOPBACK_BYPASS: "true",
        GOATCITADEL_DISABLE_MAINTENANCE_SCHEDULER: "true",
        GOATCITADEL_VERIFY_STUB_LLM_KEY: "verification-stub-key",
        GOATCITADEL_WHISPER_CPP_BIN: whisperBin,
        GOATCITADEL_WHISPER_CPP_MODEL_PATH: whisperModel,
        // Keep the voice runtime inside this run, so a Piper install on the machine can't take over playback.
        GOATCITADEL_HOME: path.join(runtimeRoot, "home"),
      },
      gatewayEnvOmit: ["GOATCITADEL_PIPER_BIN", "GOATCITADEL_PIPER_VOICE_PATH"],
    });
    await ensureOnboardingComplete(stack.gatewayUrl, "f6-voice-talk-fixture");
    const api = async (route, init) => {
      const response = await requestJson(stack.gatewayUrl, route, init);
      assert.ok(response.ok, `${route}: ${response.status}`);
      return response.body;
    };
    browser = await chromium.launch({
      headless: true,
      // The headless shell has no capture stack (getUserMedia: NotSupportedError); new headless uses the full build.
      channel: "chromium",
      args: [
        "--use-fake-device-for-media-stream",
        `--use-file-for-fake-audio-capture=${wavPath}`,
        "--autoplay-policy=no-user-gesture-required",
      ],
    });
    const shared = { context, deps, stack, stub, api, browser, wavPath };
    for (const [device, viewport] of [
      ["desktop", { width: 1440, height: 1024 }],
      ["phone", { width: 390, height: 844 }],
    ]) {
      for (const theme of ["light", "dark"]) {
        const variant = { device, viewport, theme, slug: `${device}-${theme}` };
        await runScenario(
          context,
          {
            id: `F6-6.8.voice-talk.${variant.slug}`,
            lane: "usability",
            subsystem: "mission-control",
            title: `Hands-free Talk turn in Cockpit Chat (${device}, ${theme})`,
          },
          () => runTalkTurn(shared, variant),
        );
        await runScenario(
          context,
          {
            id: `F6-6.8.voice-talk-denied.${variant.slug}`,
            lane: "usability",
            subsystem: "mission-control",
            title: `Talk shows a blocked microphone clearly (${device}, ${theme})`,
          },
          () => runDeniedMicrophone(shared, variant),
        );
      }
    }
  } finally {
    await browser?.close();
    if (stack || runtimeRoot) await stopVerificationStack(stack ?? { runtimeRoot });
    await stub?.close();
  }
}

export async function openVariantPage({ deps, api, stub, browser }, variant, title) {
  const session = await api("/api/v1/chat/sessions", { method: "POST", body: { title } });
  const route = `/api/v1/chat/sessions/${encodeURIComponent(session.sessionId)}`;
  const prefs = await api(`${route}/prefs`);
  await api(`${route}/prefs`, {
    method: "PATCH",
    body: {
      expectedRevision: prefs.revision,
      providerId: stub.providerId,
      model: stub.model,
      memoryMode: "off",
      webMode: "off",
      subagentPolicy: "off",
      orchestrationEnabled: false,
      thinkingLevel: "off",
    },
  });
  const browserContext = await browser.newContext({ viewport: variant.viewport, colorScheme: variant.theme });
  await browserContext.addInitScript((theme) => {
    window.localStorage.setItem("goatcitadel.ui.shell.v1", "cockpit");
    window.localStorage.setItem("goatcitadel.ui.theme.v1", theme);
  }, variant.theme);
  await browserContext.addInitScript(installSpeechRecorder);
  await deps.installMissionControlNextBrowserState(browserContext, session.workspaceId, session.citadelId);
  return { session, route, browserContext };
}

export async function loadChat({ deps, stack }, page, session, theme) {
  await page.goto(
    `${stack.uiUrl}/chat?shell=cockpit&theme=${theme}&sessionId=${encodeURIComponent(session.sessionId)}`,
    {
      waitUntil: "domcontentloaded",
    },
  );
  await deps.waitForVerificationRouteReady(
    page,
    { href: "/chat", readySelector: 'section[aria-label="Chat"] [aria-label="Messages"]' },
    deps.NEXT_UI_PACKAGE,
  );
  await page.waitForFunction((value) => document.documentElement.dataset.theme === value, theme);
}

// The composer helpers import built contracts, which exist only after the stack's workspace build, so load them late.
let composerHelpers;
const loadComposerHelpers = async () => (composerHelpers ??= await import("./cockpit-chat-composer-proof.mjs"));

/** Talk sits under "Voice and images" behind + on wide layouts and in the Options sheet on phones. */
export async function pressTalk(page) {
  const { closeComposerOptions, revealAttachControl } = await loadComposerHelpers();
  await revealAttachControl(page);
  const summary = page
    .locator("summary")
    .filter({ hasText: /^Voice and images$/u })
    .filter({ visible: true });
  await summary.waitFor({ state: "visible" });
  if (!(await summary.evaluate((node) => node.parentElement.open))) await summary.click();
  const talk = page.getByRole("button", { name: "Talk", exact: true }).filter({ visible: true });
  await talk.waitFor({ state: "visible" });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll("button")].some((node) => node.textContent?.trim() === "Talk" && !node.disabled),
    undefined,
    { timeout: 30_000 },
  );
  await talk.click();
  const plus = page.locator('[aria-label="Composer controls"]').getByRole("button", { name: "Add and options" });
  if ((await plus.count()) && (await plus.getAttribute("aria-expanded")) === "true") await plus.click();
  await closeComposerOptions(page);
}

/** A failed variant must not leave its Talk session running, or the next variant reads "Talk is on in another tab". */
export async function stopLeftoverTalk(api) {
  const active = (await api("/api/v1/voice/status").catch(() => undefined))?.talk?.activeSessionId;
  if (active)
    await api(`/api/v1/voice/talk/sessions/${encodeURIComponent(active)}/stop`, { method: "POST", body: {} }).catch(
      () => undefined,
    );
}

function unexpectedConsoleErrors(log) {
  // The Gateway answers synthesize with 409 while Piper is not installed; that is the browser-voice fallback path.
  const expected = /Failed to load resource: the server responded with a status of 409/u;
  const snapshot = log.getSnapshot();
  return [
    ...snapshot.consoleMessages.filter((item) => item.type === "error" && !expected.test(item.text)).map((i) => i.text),
    ...snapshot.pageErrors.map((item) => item.message),
  ].filter((text) => !/favicon\.ico|React DevTools/u.test(text));
}

async function runTalkTurn(shared, variant) {
  const { context, deps, stack, api } = shared;
  const { session, route, browserContext } = await openVariantPage(shared, variant, `F6 talk ${variant.slug}`);
  await browserContext.grantPermissions(["microphone"], { origin: stack.uiUrl });
  const transcribeEvidence = [];
  const synthesizeStatuses = [];
  await browserContext.route("**/api/v1/voice/transcribe", async (request) => {
    try {
      transcribeEvidence.push(inspectTranscribeBody(request.request().postData()));
      await request.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ text: VOICE_PROOF_TRANSCRIPT, language: "en", provider: "whisper.cpp" }),
      });
    } catch (error) {
      transcribeEvidence.push({ error: error.message });
      await request.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: error.message }),
      });
    }
  });
  const page = await browserContext.newPage();
  const log = deps.attachBrowserLogging(page);
  page.on("requestfailed", (request) => {
    if (new URL(request.url()).pathname === "/api/v1/voice/synthesize") synthesizeStatuses.push("network-failed");
  });
  // The order of each Chat send's stream events explains a reply Talk did not speak (see summarizeChatStreamEvents).
  const streamEvents = [];
  page.on("response", (response) => {
    const pathname = new URL(response.url()).pathname;
    if (pathname === "/api/v1/voice/synthesize") synthesizeStatuses.push(response.status());
    if (pathname.endsWith("/agent-send/stream"))
      void response
        .text()
        .then((text) => streamEvents.push(summarizeChatStreamEvents(text)))
        .catch((error) => streamEvents.push(`unreadable: ${error.message}`));
  });
  const artifacts = {};
  const capture = async (suffix) => {
    const result = await deps.captureBrowserArtifacts(context, {
      slug: `f6-voice-talk-${variant.slug}-${suffix}`,
      page,
      browserLog: log,
      gatewayUrl: stack.gatewayUrl,
    });
    for (const [key, paths] of Object.entries(result)) artifacts[key] = [...(artifacts[key] ?? []), ...paths];
  };
  try {
    await loadChat(shared, page, session, variant.theme);
    await pressTalk(page);
    await page.getByText(LISTENING_DETAIL, { exact: true }).waitFor({ timeout: 15_000 });
    await page
      .getByRole("status")
      .filter({ hasText: /^Listening$/u })
      .waitFor();
    await capture("listening");
    await page.waitForFunction(() => window.__voiceTalkProof.spoken.length > 0, undefined, { timeout: 90_000 });
    const stopTalking = page.getByRole("button", { name: "Stop talking", exact: true }).filter({ visible: true });
    await stopTalking.first().click();
    await page.getByText(LISTENING_DETAIL, { exact: true }).waitFor({ state: "hidden" });
    const spoken = await page.evaluate(() => ({ ...window.__voiceTalkProof }));
    assert.ok(transcribeEvidence.length >= 1, "Talk sent captured audio for transcription");
    assert.equal(transcribeEvidence[0].error, undefined, transcribeEvidence[0].error);
    assert.equal(spoken.spoken[0], VOICE_PROOF_REPLY, "The deterministic reply was handed to playback");
    assert.ok(synthesizeStatuses.length >= 1, "Talk asked the Gateway voice first");
    assert.ok(
      synthesizeStatuses.every((status) => status === 409),
      `synthesize: ${synthesizeStatuses}`,
    );
    const turns = (await api(`${route}/thread`)).turns.filter((turn) => turn.branch.isSelectedPath);
    const turn = turns.find((item) => item.userMessage.content.trim() === VOICE_PROOF_TRANSCRIPT);
    assert.ok(
      turn,
      `A Chat turn carries the transcript; turns: ${turns.map((t) => t.userMessage.content).join(" | ")}`,
    );
    assert.equal(turn.trace.status, "completed");
    assert.equal(turn.assistantMessage.content.trim(), VOICE_PROOF_REPLY);
    const messages = page.getByLabel("Messages", { exact: true });
    await messages.getByText(VOICE_PROOF_TRANSCRIPT, { exact: true }).first().waitFor();
    await messages.getByText(VOICE_PROOF_REPLY, { exact: true }).first().waitFor();
    let talkStatus;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      talkStatus = await api("/api/v1/voice/status");
      if (!talkStatus.talk?.activeSessionId) break;
      await delay(100);
    }
    assert.ok(!talkStatus.talk?.activeSessionId, "Stopping Talk ends its Gateway session");
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1),
      false,
      "No horizontal page overflow",
    );
    await capture("replied");
    const consoleErrors = unexpectedConsoleErrors(log);
    assert.deepEqual(consoleErrors, [], "No unexpected console or page errors");
    return {
      status: "passed",
      notes: [
        "Speech-to-text was STUBBED: the browser answered POST /api/v1/voice/transcribe with a fixed transcript after checking the captured WAV.",
        "The Gateway's speech-to-text runtime reads ready through empty placeholder files (GOATCITADEL_WHISPER_CPP_BIN / _MODEL_PATH); whisper.cpp never runs.",
        `Playback fell back to the browser voice after synthesize answered ${synthesizeStatuses.join(", ")}; speechSynthesis.speak was recorded, not voiced.`,
      ],
      metrics: {
        speechToText: "stubbed-in-browser",
        transcript: VOICE_PROOF_TRANSCRIPT,
        transcribeRequests: transcribeEvidence.length,
        capturedAudio: transcribeEvidence[0],
        synthesizeStatuses,
        spokenReply: spoken.spoken[0],
        nativeSpeechSynthesis: spoken.nativeSpeechSynthesis,
        turnStatus: turn.trace.status,
        micIndicator: "talk strip detail line (no separate indicator exists)",
      },
      artifacts,
    };
  } catch (error) {
    await capture("failure").catch(() => undefined);
    return {
      status: "failed",
      error: error.stack ?? String(error),
      metrics: { transcribeEvidence, synthesizeStatuses, streamEvents },
      artifacts,
    };
  } finally {
    await browserContext.close();
    await stopLeftoverTalk(api);
  }
}

async function runDeniedMicrophone(shared, variant) {
  const { context, deps, stack } = shared;
  const { session, browserContext } = await openVariantPage(shared, variant, `F6 denied ${variant.slug}`);
  await browserContext.addInitScript(rejectMicrophone);
  const page = await browserContext.newPage();
  const log = deps.attachBrowserLogging(page);
  const artifacts = {};
  try {
    await loadChat(shared, page, session, variant.theme);
    await pressTalk(page);
    await page
      .getByRole("status")
      .filter({ hasText: /^Microphone blocked$/u })
      .waitFor({ timeout: 15_000 });
    await page.getByText(BLOCKED_DETAIL, { exact: true }).waitFor();
    await page.getByRole("button", { name: "Try again", exact: true }).waitFor();
    const result = await deps.captureBrowserArtifacts(context, {
      slug: `f6-voice-talk-${variant.slug}-denied`,
      page,
      browserLog: log,
      gatewayUrl: stack.gatewayUrl,
    });
    Object.assign(artifacts, result);
    const status = await shared.api("/api/v1/voice/status");
    assert.ok(!status.talk?.activeSessionId, "A blocked microphone leaves no Talk session running");
    assert.deepEqual(unexpectedConsoleErrors(log), [], "No unexpected console or page errors");
    return {
      status: "passed",
      notes: ["Permission denial simulated: getUserMedia rejects with DOMException NotAllowedError (init script)."],
      metrics: { deniedTitle: "Microphone blocked", deniedDetail: BLOCKED_DETAIL, retryControl: "Try again" },
      artifacts,
    };
  } catch (error) {
    return { status: "failed", error: error.stack ?? String(error), artifacts };
  } finally {
    await browserContext.close();
    await stopLeftoverTalk(shared.api);
  }
}
