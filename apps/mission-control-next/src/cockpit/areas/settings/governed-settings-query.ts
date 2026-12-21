import { useQuery } from "@tanstack/react-query";
import { fetchSettings } from "@goatcitadel/mission-control-shared/api/client";

/**
 * Safety and other governed controls share one display read. Keep this key literal for the settings reader
 * inventory. Each save still checks the latest version directly and refreshes the display on completion.
 */
export function useGovernedSettingsQuery() {
  return useQuery({
    queryKey: ["system", "settings-governed"],
    queryFn: fetchSettings,
    refetchInterval: 60_000,
  });
}
