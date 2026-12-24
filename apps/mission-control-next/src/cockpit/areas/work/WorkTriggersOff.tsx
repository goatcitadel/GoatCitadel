import { featureSwitchHref } from "../settings/feature-switches";

/** Shown in place of the triggers while the inbound triggers switch is off. */
export function TriggersOff() {
  return (
    <section aria-labelledby="work-triggers-off" className="grid gap-3 border-t border-line-subtle pt-4">
      <h2 className="font-display text-lg font-semibold" id="work-triggers-off">
        Triggers
      </h2>
      <p className="text-sm text-fg-secondary">
        Inbound triggers are turned off.{" "}
        <a className="text-accent underline" href={featureSwitchHref("inboundTriggersV1Enabled")}>
          Open the inbound triggers switch
        </a>
      </p>
    </section>
  );
}
