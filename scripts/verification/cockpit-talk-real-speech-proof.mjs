import { runCockpitTalkRealSpeechProof } from "./lib/scenarios.mjs";
import { createRunContext, finalizeRunContext, releaseRunContext } from "./lib/shared.mjs";

const context = await createRunContext("usability", { commandSelection: "cockpit-talk-real-speech" });
try {
  await runCockpitTalkRealSpeechProof(context);
  const manifest = await finalizeRunContext(context);
  console.log(`Cockpit Talk real speech proof: ${context.artifactRoot}\nStatus: ${manifest.status}`);
  if (manifest.status !== "passed") process.exitCode = 1;
} catch (error) {
  await finalizeRunContext(context, "failed");
  throw error;
} finally {
  await releaseRunContext(context);
}
