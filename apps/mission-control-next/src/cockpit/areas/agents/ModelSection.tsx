import { X } from "lucide-react";
import type { AgentModel, ChatThinkingLevel } from "@goatcitadel/contracts";
import { useProviderModelCatalog } from "@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog";
import { GUIDED_THINKING_LEVELS } from "../../../features/native-routes/settings/sections/guided-model-setup-support";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { Field } from "../../ui/Field";
import { IconButton } from "../../ui/IconButton";
import { cockpitInputClass } from "../../ui/input-class";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { Section } from "../../ui/Section";
import { presentThinkingLevel } from "../chat/chat-vocabulary";
import { levelsForEfforts } from "../chat/thinking-levels";
import { AgentModelPicker, isLocalProvider, type ModelChoice } from "./AgentModelPicker";
import { CheckRow } from "./CheckRow";
import type { EditorSectionProps } from "./editor-section";

const MAX_BACKUPS = 3;
type Backup = NonNullable<AgentModel["fallbacks"]>[number];

export function ModelSection({ draft, onChange, disabled }: EditorSectionProps) {
  const catalog = useProviderModelCatalog("system");
  const { model } = draft;
  const chosen = model.providerId && model.model ? { providerId: model.providerId, model: model.model } : undefined;
  const providerOf = (providerId: string) => catalog.providers.find((entry) => entry.providerId === providerId);
  const provider = chosen && providerOf(chosen.providerId);
  const supported = chosen && levelsForEfforts(provider?.reasoningEffortsByModel?.[chosen.model]);
  const levels = GUIDED_THINKING_LEVELS.map((entry) => entry.value as ChatThinkingLevel).filter(
    (level) => !supported || supported.includes(level) || level === model.thinkingLevel,
  );
  const set = (change: Partial<AgentModel>) =>
    onChange((current) => ({ ...current, model: withoutUnset({ ...current.model, ...change }) }));
  const setBackups = (fallbacks: Backup[]) => set({ fallbacks: fallbacks.length ? fallbacks : undefined });
  const backups = model.fallbacks ?? [];
  const goesOnline = Boolean(chosen && provider && !isLocalProvider(provider));
  return (
    <>
      {catalog.error ? (
        <Callout announce={false} tone="error">
          <span className="flex flex-wrap items-center gap-2">
            Your models couldn&apos;t be read, so only the saved ones are listed.
            <Button size="sm" onClick={() => void catalog.reload()}>
              Try again
            </Button>
          </span>
        </Callout>
      ) : null}
      <p className="text-sm text-fg-secondary">
        Used unless you pick another model in the chat. Add more in{" "}
        <NativeOwnerLink scope="agent-models" href="/settings/models">
          Settings › Models
        </NativeOwnerLink>
        .
      </p>
      <AgentModelPicker
        catalog={catalog}
        chosen={chosen}
        disabled={disabled}
        noneLabel="Your default model"
        providerLabel="Provider"
        modelLabel="Model"
        onChange={(choice) =>
          // Backups and the permission to leave this computer belong to a chosen model, so they go with it.
          choice
            ? set({ ...choice, fallbacks: withoutChoice(backups, choice) })
            : set({ providerId: undefined, model: undefined, fallbacks: undefined, allowLocalToCloud: undefined })
        }
      />
      <Field
        label="Thinking"
        help={
          !chosen
            ? "Used with whichever model answers."
            : supported
              ? "The levels this model supports."
              : "Support isn't known for this model. An unsupported level is checked when a message is sent."
        }
      >
        {(props) => (
          <select
            {...props}
            className={`${cockpitInputClass} sm:max-w-xs`}
            disabled={disabled}
            value={model.thinkingLevel ?? ""}
            onChange={({ target: { value } }) =>
              set({ thinkingLevel: (value || undefined) as ChatThinkingLevel | undefined })
            }
          >
            <option value="">Same as the chat</option>
            {levels.map((level) => (
              <option key={level} value={level}>
                {presentThinkingLevel(level)}
              </option>
            ))}
          </select>
        )}
      </Field>
      {goesOnline ? (
        <CheckRow
          label="Let chats on a local model hand it work"
          help="That work, and what it needs from the chat, then leaves this computer."
          checked={model.allowLocalToCloud === true}
          disabled={disabled}
          onChange={(checked) => set({ allowLocalToCloud: checked ? true : undefined })}
        />
      ) : null}
      {chosen ? (
        <Section
          title="If it's unavailable"
          headingLevel={3}
          description="Tried in order in a chat, and only while backup models are switched on. The chat always names the model that answered."
        >
          <ol className="grid gap-4">
            {backups.map((backup, index) => (
              <li key={index} className="flex items-start gap-2">
                <div className="grid min-w-0 flex-1 gap-2">
                  <AgentModelPicker
                    catalog={catalog}
                    chosen={backup}
                    taken={[chosen, ...backups.filter((_, at) => at !== index)]}
                    disabled={disabled}
                    noneLabel="No backup"
                    providerLabel={`Backup ${index + 1} provider`}
                    modelLabel={`Backup ${index + 1} model`}
                    onChange={(choice) => setBackups(replaceBackup(backups, index, choice))}
                  />
                  {isLocalProvider(providerOf(backup.providerId)) ? null : (
                    <CheckRow
                      label="May take over from a model on this computer"
                      help="The chat then leaves this computer."
                      checked={backup.allowLocalToCloud}
                      disabled={disabled}
                      onChange={(allowLocalToCloud) =>
                        setBackups(backups.map((entry, at) => (at === index ? { ...entry, allowLocalToCloud } : entry)))
                      }
                    />
                  )}
                </div>
                {disabled ? null : (
                  <IconButton
                    label={`Remove backup ${index + 1}`}
                    icon={<X aria-hidden="true" className="size-4" />}
                    className="mt-7 max-sm:size-11"
                    onClick={() => setBackups(replaceBackup(backups, index, undefined))}
                  />
                )}
              </li>
            ))}
            {disabled || backups.length >= MAX_BACKUPS ? null : (
              <li>
                <AgentModelPicker
                  key={backups.length}
                  catalog={catalog}
                  chosen={undefined}
                  taken={[chosen, ...backups]}
                  disabled={disabled}
                  noneLabel="Add a backup…"
                  providerLabel={backups.length ? "Another backup" : "Backup"}
                  modelLabel="Model"
                  onChange={(choice) => setBackups(replaceBackup(backups, backups.length, choice))}
                />
              </li>
            )}
          </ol>
        </Section>
      ) : null}
    </>
  );
}

const withoutUnset = (model: AgentModel): AgentModel =>
  Object.fromEntries(Object.entries(model).filter(([, value]) => value !== undefined)) as AgentModel;

function withoutChoice(backups: readonly Backup[], choice: ModelChoice): Backup[] | undefined {
  const rest = backups.filter((entry) => entry.providerId !== choice.providerId || entry.model !== choice.model);
  return rest.length ? rest : undefined;
}

function replaceBackup(backups: readonly Backup[], index: number, choice: ModelChoice | undefined): Backup[] {
  if (!choice) return backups.filter((_, at) => at !== index);
  const next: Backup = { ...choice, allowLocalToCloud: false };
  return index < backups.length ? backups.map((entry, at) => (at === index ? next : entry)) : [...backups, next];
}
