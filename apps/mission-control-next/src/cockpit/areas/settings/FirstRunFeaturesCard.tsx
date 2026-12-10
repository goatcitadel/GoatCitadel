import { useCallback, useState } from "react";
import { firstRunFeatureChoices } from "@goatcitadel/contracts";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { Button } from "../../ui/Button";
import { useGovernedSettingsQuery } from "./governed-settings-query";

/**
 * "Not now" on the card is remembered in this browser for this GoatCitadel address. It is a presentation preference;
 * applying the step itself is what hides the card everywhere, because the features then read as chosen.
 */
const STORAGE_KEY = "goatcitadel.cockpit.first-run-features-card.dismissed.v1";

function storageKey(): string {
  return `${STORAGE_KEY}:${getGatewayApiBaseUrl()}`;
}

function readDismissed(): boolean {
  try {
    return window.localStorage.getItem(storageKey()) === "1";
  } catch {
    return false;
  }
}

/**
 * Hides the card in this browser; first run calls it once its features step is applied, kept or skipped. Returns
 * whether the choice was saved: without storage (private mode) the card shows again next visit, which is harmless.
 */
export function dismissFirstRunFeaturesCard(): boolean {
  try {
    window.localStorage.setItem(storageKey(), "1");
    return true;
  } catch {
    return false;
  }
}

const SHIPPED_CHOICES = firstRunFeatureChoices().map((choice) => choice.flag);

/**
 * Offered once first run is finished, while nobody has chosen any of the grouped features yet: every one the Gateway
 * reports a source for still reads `default`. An older Gateway without preference sources gets no card.
 */
export function shouldOfferFirstRunFeatures(
  completed: boolean,
  settings: RuntimeSettingsResponse | undefined,
  dismissed: boolean,
): boolean {
  if (!completed || dismissed) return false;
  const sources = settings?.featurePreferences?.sources as Record<string, string | undefined> | undefined;
  if (!sources) return false;
  const reported = SHIPPED_CHOICES.map((flag) => sources[flag]).filter((source) => source !== undefined);
  return reported.length > 0 && reported.every((source) => source === "default");
}

/** The one-time "New in 1.0: choose what's on" card on Settings › Get started. */
export function FirstRunFeaturesCard({ completed }: { completed: boolean }) {
  const { navigate } = useCockpitRoute();
  const settings = useGovernedSettingsQuery();
  const [dismissed, setDismissed] = useState(readDismissed);
  const notNow = useCallback(() => {
    dismissFirstRunFeaturesCard();
    setDismissed(true);
  }, []);
  if (!shouldOfferFirstRunFeatures(completed, settings.isError ? undefined : settings.data, dismissed)) return null;
  return (
    <section
      aria-labelledby="first-run-features-card-title"
      className="flex flex-wrap items-center gap-3 rounded-md border border-accent/40 p-3"
    >
      <div className="min-w-0 flex-1 basis-56">
        <h3 id="first-run-features-card-title" className="text-sm font-semibold text-fg">
          New in 1.0: choose what's on
        </h3>
        <p className="mt-0.5 text-xs text-fg-secondary">
          Voice, media, triggers and more are on by default. Review them in one step.
        </p>
      </div>
      <Button size="sm" onClick={() => navigate("/settings/first-run#features")}>
        Choose features
      </Button>
      <Button size="sm" variant="ghost" onClick={notNow}>
        Not now
      </Button>
    </section>
  );
}
