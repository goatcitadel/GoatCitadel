import { isRecord } from "./image-provider-results.js";
import type { ImageGenerationResponse } from "@goatcitadel/contracts";
import { dispatchPaidImage, validatePaidImageRequest } from "./image-provider-paid.js";
import type { ImageProviderContext } from "./image-providers.js";

export async function generateFalImage(context: ImageProviderContext): Promise<ImageGenerationResponse> {
  const { request, prompt } = context;
  const count = validatePaidImageRequest(context, 4);
  if (request.outputFormat && request.outputFormat !== "png" && request.outputFormat !== "jpeg") {
    throw new Error("fal supports PNG or JPEG image output.");
  }
  const dimensions = request.size === undefined ? undefined : /^([1-9]\d{0,3})x([1-9]\d{0,3})$/u.exec(request.size);
  if (request.size !== undefined && !dimensions) {
    throw new Error("fal image size must use width x height in pixels.");
  }
  return await dispatchPaidImage(
    context,
    "fal",
    {
      prompt,
      num_images: count,
      sync_mode: true,
      enable_safety_checker: true,
      ...(dimensions && { image_size: { width: Number(dimensions[1]), height: Number(dimensions[2]) } }),
      ...(request.outputFormat && { output_format: request.outputFormat }),
    },
    count,
    (result) =>
      Array.isArray(result.images) ? result.images.map((item) => (isRecord(item) ? item.url : undefined)) : [],
  );
}
