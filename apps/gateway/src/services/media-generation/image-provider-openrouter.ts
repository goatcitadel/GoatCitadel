import { isRecord } from "./image-provider-results.js";
import type { ImageGenerationResponse } from "@goatcitadel/contracts";
import { dispatchPaidImage, validatePaidImageRequest } from "./image-provider-paid.js";
import type { ImageProviderContext } from "./image-providers.js";

const ASPECT_RATIOS = new Set(["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"]);

export async function generateOpenRouterImage(context: ImageProviderContext): Promise<ImageGenerationResponse> {
  const { request, model, prompt } = context;
  const count = validatePaidImageRequest(context, 1);
  if (request.outputFormat || (request.size !== undefined && !ASPECT_RATIOS.has(request.size))) {
    throw new Error("This OpenRouter model accepts a supported image aspect ratio and chooses its output format.");
  }
  return await dispatchPaidImage(
    context,
    "openrouter",
    {
      model,
      messages: [{ role: "user", content: prompt }],
      modalities: ["image", "text"],
      stream: false,
      provider: { allow_fallbacks: false },
      ...(request.size !== undefined && { image_config: { aspect_ratio: request.size } }),
    },
    count,
    (result) => {
      const choice = Array.isArray(result.choices) ? result.choices[0] : undefined;
      const message = isRecord(choice) ? choice.message : undefined;
      return isRecord(message) && Array.isArray(message.images)
        ? message.images.map((item) => (isRecord(item) && isRecord(item.image_url) ? item.image_url.url : undefined))
        : [];
    },
  );
}
