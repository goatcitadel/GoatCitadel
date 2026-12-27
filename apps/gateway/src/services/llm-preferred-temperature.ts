import type { ChatCompletionRequest } from "@goatcitadel/contracts";

const PREFERRED_TEMPERATURE = Symbol("goatcitadel.preferredTemperature");

type PreferredTemperatureMarked = { [PREFERRED_TEMPERATURE]?: number };

/**
 * A temperature GoatCitadel picks for one of its own calls. A model that refuses it, or refuses it while
 * thinking, gets the call without it; a temperature that a person or an API client set is refused instead.
 * Enumerable symbols survive internal request spreads but never JSON/wire output.
 */
export function preferredTemperature(value: number | undefined): Pick<ChatCompletionRequest, "temperature"> {
  if (value === undefined) return {};
  const marked: Pick<ChatCompletionRequest, "temperature"> & PreferredTemperatureMarked = {
    temperature: value,
    [PREFERRED_TEMPERATURE]: value,
  };
  return marked;
}

/** The request without a temperature GoatCitadel only preferred. One set over it by someone else stays. */
export function withoutPreferredTemperature(request: ChatCompletionRequest): ChatCompletionRequest {
  const preferred = (request as PreferredTemperatureMarked)[PREFERRED_TEMPERATURE];
  return preferred !== undefined && preferred === request.temperature
    ? { ...request, temperature: undefined }
    : request;
}

/** The same for a call to OpenAI's or Moonshot's own API, each of which refuses a temperature for some models. */
export function withoutTemperatureProviderRefuses(
  request: ChatCompletionRequest,
  providerId: string,
  model: string,
): ChatCompletionRequest {
  const provider = providerId.trim().toLowerCase();
  const name = model.trim().toLowerCase();
  // Kimi K2.5 and later run at one fixed temperature, which depends on whether they think.
  const refused = provider.includes("moonshot")
    ? name.includes("kimi")
    : provider === "openai" && openAiRefusesTemperature(request, name);
  return refused ? withoutPreferredTemperature(request) : request;
}

/**
 * GPT-5 and later models refuse a temperature while they think. The first ones always think; GPT-5.1, 5.2 and 5.4
 * think when an effort asks for it, and the others unless the effort is "none".
 */
function openAiRefusesTemperature(request: ChatCompletionRequest, name: string): boolean {
  if (!/^gpt-[5-9](?:$|[.-])/.test(name)) return false;
  if (/^gpt-5(?:$|-)/.test(name)) return true;
  const thinksOnlyWhenAsked = /^gpt-5\.[124](?:$|[.-])/.test(name);
  return (request.reasoning?.effort ?? (thinksOnlyWhenAsked ? "none" : "medium")) !== "none";
}
