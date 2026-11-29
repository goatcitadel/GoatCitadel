import type { OnboardingState } from "@goatcitadel/contracts";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";

const SETUP_CHECKS = [
  {
    id: "gateway_url",
    text: "GoatCitadel could not check the address it uses to connect.",
    href: "/system/diagnostics",
    link: "Open System diagnostics",
  },
  {
    id: "auth_mode",
    text: "The selected sign-in method needs credentials.",
    href: "/settings/access",
    link: "Open access settings",
  },
  {
    id: "cors",
    text: "Set the browser origins allowed to connect before using GoatCitadel remotely.",
    href: "/system/diagnostics",
    link: "Open System diagnostics",
  },
  {
    id: "outbound_allowlist",
    text: "Review the outbound allowlist before using network tools.",
    href: "/settings/first-run#first-run-advanced",
    link: "Review installation defaults",
  },
  {
    id: "storage_root",
    text: "Check your storage folder before creating files.",
    href: "/system/diagnostics",
    link: "Open System diagnostics",
  },
] as const;

export function FirstRunChecks({
  state,
  settings,
  scope,
}: {
  state: OnboardingState;
  settings: RuntimeSettingsResponse | undefined;
  scope: string;
}) {
  const issues = SETUP_CHECKS.filter(({ id }) =>
    state.setupReadiness?.items.some((item) => item.id === id && item.status !== "ready"),
  );
  const missingWriteFolders =
    Array.isArray(settings?.writeJailRoots) && !settings.writeJailRoots.length && !settings.operatorWriteRoots?.length;
  if (!issues.length && !missingWriteFolders) return null;
  return (
    <section aria-labelledby="first-run-checks-title" className="space-y-2 border-t border-line-subtle pt-4">
      <h2 id="first-run-checks-title" className="text-lg font-semibold text-fg">
        Setup checks that need attention
      </h2>
      <ul className="divide-y divide-line-subtle text-sm text-fg-secondary">
        {issues.map(({ id, text, href, link }) => (
          <li key={id} className="py-2">
            {text}{" "}
            <NativeOwnerLink href={href} scope={scope}>
              {link}
            </NativeOwnerLink>
          </li>
        ))}
        {missingWriteFolders ? (
          <li className="py-2">
            No write folders are configured. If you’ll have Chat create or edit files, review its folder access.{" "}
            <NativeOwnerLink href="/settings/safety#filesystem-write-roots" scope={scope}>
              Open file access settings
            </NativeOwnerLink>
          </li>
        ) : null}
      </ul>
    </section>
  );
}
