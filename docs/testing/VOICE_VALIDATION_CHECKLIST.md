# Voice validation

Voice in 1.0 is speech to text with the managed whisper.cpp runtime, spoken replies with a voice that runs on the Gateway's computer (a chosen Kokoro voice on Windows x64, otherwise the basic Piper voice, and the browser's own speech when neither can speak), hands-free Talk in Chat, spoken replies on messaging channels, and OpenAI Realtime live voice that asks GoatCitadel through Chat. There is no wake word in 1.0.

## Automated proof

- Run `pnpm verify:cockpit:chat-voice-talk` (about 8 minutes; it builds the Gateway and a preview UI). Chromium reads a generated tone file as its microphone. Talk captures it, ends the turn after the silence, sends the transcript as an ordinary Chat turn, and hands the deterministic model's reply to the speaker. It also checks the microphone-denied message ("Microphone blocked") and captures the talk strip while listening, after the reply and when denied, on desktop and phone in light and dark.
- The proof needs no model download. The Gateway's whisper paths point at empty placeholder files, so its voice runtime reads ready, and the browser answers `/api/v1/voice/transcribe` itself after checking that the request carried the captured audio (16-bit mono WAV with speech-level frames). Transcription by the real runtime is covered by the Gateway voice tests and by the manual pass below. Neither Kokoro nor Piper is installed in the proof, so the reply goes to the browser voice.
- Run `pnpm verify:cockpit:talk-real-speech` on Windows with the speech-to-text runtime installed. It uses the real whisper model: a spoken question (Windows' built-in voice, in a quiet room and over a steady fan) must become a Chat turn and be answered; typing and a beep must send nothing; a disconnected microphone must stop Talk and say so. The model's reply is a stub, playback is recorded rather than voiced, and the microphone is Chromium's fake device, so real microphones, speakers and echo still need the manual pass.
- The talk strip's "Microphone on" line is the only microphone indicator in Chat.
- Run the package tests: `packages/threaded-surface-core` (talk loop, live voice consult, pause while hidden) and the Gateway voice route and service tests.
- Run the Windows host tests: `WebPermissionPolicyTests` covers the microphone rule.

## Manual pass on an installed app

1. Settings › Advanced: install the speech-to-text runtime from Voice setup. Then, under Voice for spoken replies:
   - On Windows x64, play a few samples, download Kokoro with one of them (about 363 MB) and install the basic voice. Both sections show ready. Choose another voice: the next spoken reply uses it. Restart GoatCitadel: the choice is still there. Choose Use the basic voice, hear a reply, then choose a Kokoro voice again.
   - On Windows ARM64 there is no Kokoro, so no voices to choose from. Install the basic voice and play it. Restart GoatCitadel: replies still use it. The steps below then use this voice.
2. Chat › Talk: say a short question, stop speaking, and wait. The question appears as your message, the reply is read aloud in the chosen voice without pauses between its parts, and Talk listens again. Speaking over the reply stops it.
   Try it once with a headset and once with speakers: on speakers, the reply must not interrupt itself or come back as your message. Unplug the microphone while Talk listens: Talk stops and says the microphone disconnected.
3. Ask Talk for something that needs an approval. Talk says the request needs your approval in Chat and pauses until you decide.
4. Switch conversations while Talk is on. Talk stops.
5. Chat › Speak replies: a typed message's reply is read aloud. Turn it off and confirm the next reply is silent.
6. Chat › Live voice (needs `OPENAI_API_KEY` on the Gateway): ask something beyond small talk. A Chat turn appears with your request and the answer is spoken. Ask for something that needs an approval and confirm live voice reports the wait and, after you decide, the outcome. Stop live voice and confirm nothing more is spoken. Then add the Citadel rule **Keep chats on this computer** and start live voice again: Chat says that a Citadel Ward requires chats to stay on a local model, and the microphone doesn't open.
7. Messaging: send a voice note to a connected channel that supports audio. The reply comes back as audio in the chosen voice as well as text when the connection's spoken-reply setting allows it.
8. Settings › Advanced › Features: turn Hands-free talk off. Talk falls back to a push-to-talk status only and opens no microphone.

## Windows desktop app

- On first use of Talk or Live voice the microphone is granted without a browser prompt, because the page is Mission Control's own. No other page or frame gets the microphone, and no other browser permission is granted. System notifications are allowed for that same page only when you choose Allow notifications in Settings.
- Start Talk, then close the window to the tray. Voice stops. Open the window from the tray: Chat shows "Voice paused while GoatCitadel is hidden. Start it again when you're back." Do the same with live voice.
- With another program in front, press Ctrl+Alt+T: GoatCitadel comes forward and Talk listens. Press it again: Talk stops. Repeat with the window hidden in the tray, from the tray menu's **Start or Stop Talk**, on a page other than Chat, and just after starting the app.
- Minimizing to the taskbar does not pause voice. Windows' own microphone indicator shows while it listens.
- Deny the microphone in Windows privacy settings and start Talk. Chat shows the microphone message and Talk does not start.

## Rendered checks

At 390px and 1440px in Light and Dark, check the Talk strip while listening, thinking and speaking, the microphone-denied message, the paused-while-hidden notice, and the Live voice controls. Use the keyboard to start and stop Talk and Live voice.

In Settings › Advanced on Windows x64, check Voice for spoken replies before the download, during it, after a failed one, with a voice in use, with damaged files and with the basic voice in use. Use the keyboard to choose, play and stop voices. Where Kokoro isn't available, such as on Windows ARM64, check that section before the basic voice is installed, during the install, after a failed one and once it is ready.
