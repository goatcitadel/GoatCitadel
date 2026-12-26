import { useId, type Ref } from "react";
import type { HookRecord } from "@goatcitadel/contracts";
import type { HooksSettingsOwner } from "../../../features/native-routes/settings/sections/use-hooks-settings";
import { Button } from "../../ui/Button";
import { OpenInPluginsLink } from "../capabilities/plugins/FromPluginLink";

/** What can be done with one hook, and why something can't. GoatCitadel only lets a plugin's hook be switched. */
export function HookActions({
  owner,
  hook,
  editRef,
}: {
  owner: HooksSettingsOwner;
  hook: HookRecord;
  editRef: Ref<HTMLButtonElement>;
}) {
  const offNote = useId();
  const switching = owner.switching === hook.hookId;
  const locked = owner.mutation.locked;
  const verb = hook.enabled ? "Turn off" : "Turn on";
  return (
    <>
      <div className="flex flex-wrap gap-2">
        <Button
          // Busy rather than disabled while it saves, so the keyboard keeps its place.
          loading={switching}
          loadingLabel={hook.enabled ? "Turning off…" : "Turning on…"}
          aria-label={switching ? undefined : `${verb} ${hook.label}`}
          disabled={locked && !switching}
          onClick={() => void owner.switchHook(hook)}
        >
          {verb}
        </Button>
        {hook.fromPlugin ? null : (
          <Button ref={editRef} aria-label={`Edit ${hook.label}`} disabled={locked} onClick={owner.openEdit}>
            Edit
          </Button>
        )}
        <Button
          aria-describedby={hook.enabled ? undefined : offNote}
          disabled={locked || !hook.enabled}
          onClick={() => owner.reviewHook("test", hook)}
        >
          Review real test delivery
        </Button>
        {hook.fromPlugin ? null : (
          <Button variant="danger" disabled={locked} onClick={() => owner.reviewHook("delete", hook)}>
            Review hook deletion
          </Button>
        )}
      </div>
      {hook.enabled ? null : (
        <p id={offNote} className="text-sm text-fg-secondary">
          This hook is turned off, so it gets no events and can't be tested.
        </p>
      )}
      {hook.fromPlugin ? (
        <p className="text-sm text-fg-secondary">
          {`It came with ${hook.fromPlugin.name}, so here you can only turn it on or off. Uninstall the plugin to remove it.`}{" "}
          <OpenInPluginsLink pluginId={hook.fromPlugin.pluginId} />
        </p>
      ) : null}
    </>
  );
}
