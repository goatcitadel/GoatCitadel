import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { ProviderModelCatalogOption } from "@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog";
import { ProviderList } from "./ProviderList";

it.each([
  [{ hasApiKey: true }, "Credential configured"],
  [{ hasApiKey: false }, "No credential reported"],
  [
    { hasApiKey: false, oauthStatus: { connected: false, problem: { kind: "unreadable" as const, message: "" } } },
    "Sign-in could not be read",
  ],
])("says what is known about a provider's credential: %j", (known, label) => {
  const provider = {
    providerId: "p",
    label: "Provider",
    models: [],
    ...known,
  } as unknown as ProviderModelCatalogOption;
  const text = renderToStaticMarkup(
    <ProviderList providers={[provider]} selectedId="p" disabled={false} onSelect={() => undefined} />,
  );
  expect(text).toContain(`>${label}</span>`);
});
