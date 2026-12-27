import { useId, useRef, useState } from "react";
import { useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { setAutomaticWorkPaused } from "@goatcitadel/mission-control-shared/api/automatic-work";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { SETTINGS_READER_KEYS } from "../../data/query-keys";
import { Button } from "../../ui/Button";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { Switch } from "../../ui/Switch";
import { AutomaticWorkUndo } from "./AutomaticWorkUndo";
import { GovernedSettingNoticeLine } from "./GovernedSettingParts";

/** One switch for everything GoatCitadel starts by itself. Pausing is a safety action, so it never asks first. */
export function AutomaticWorkControl({ settings }: { settings: UseQueryResult<RuntimeSettingsResponse> }) {
  const client = useQueryClient();
  const section = useRef<HTMLElement>(null);
  const sentenceId = useId();
  /** The position being saved: true is paused. */
  const [saving, setSaving] = useState<boolean>();
  const [failure, setFailure] = useState<{ paused: boolean; reason: string }>();
  const paused = settings.data?.features?.autonomyV1Disabled === true;

  const change = async (next: boolean) => {
    setSaving(next);
    setFailure(undefined);
    try {
      const { killSwitchEngaged } = await setAutomaticWorkPaused(next);
      client.setQueryData<RuntimeSettingsResponse>(
        ["system", "settings-governed"],
        (data) => data && { ...data, features: { ...data.features, autonomyV1Disabled: killSwitchEngaged } },
      );
    } catch (error) {
      setFailure({ paused: next, reason: describeApiError(error).summary });
    }
    // Read again after a failure too: the switch may have been saved although its answer got lost.
    await Promise.all(SETTINGS_READER_KEYS.map((queryKey) => client.invalidateQueries({ queryKey })));
    setSaving(undefined);
  };
  const readAgain = async () => {
    // The button leaves the page with the failure it reports.
    if ((await settings.refetch()).isSuccess) section.current?.focus();
  };

  return (
    <section
      ref={section}
      id="automatic-work"
      tabIndex={-1}
      aria-labelledby="automatic-work-title"
      className="mt-4 border-t border-line-subtle pt-4"
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 max-w-2xl flex-1">
          <h3 id="automatic-work-title" className="text-md font-semibold text-fg">
            Automatic work
          </h3>
          <p id={sentenceId} className="mt-1 text-sm text-fg-secondary">
            Pausing stops scheduled chats, goals, background checks, follow-ups, triggers, learning from chats and
            switching off unused skills, while chats you send, timers, replies in channels, backups and other
            housekeeping keep running.
          </p>
        </div>
        {settings.data ? (
          <Switch
            checked={!(saving ?? paused)}
            onCheckedChange={(on) => void change(!on)}
            label="Automatic work"
            offText="Paused"
            pending={saving !== undefined}
            describedBy={sentenceId}
          />
        ) : null}
      </div>
      {!settings.data && settings.isError ? (
        <div className="mt-2 space-y-2 text-sm text-fg-secondary">
          <p>GoatCitadel couldn't read whether automatic work is on. {describeApiError(settings.error).summary}</p>
          <Button size="sm" loading={settings.isFetching} onClick={() => void readAgain()}>
            Try again
          </Button>
        </div>
      ) : null}
      {failure && saving === undefined && settings.data && settings.isError ? (
        // Neither the save nor the read after it got an answer, so what is saved now is unknown.
        <div className="mt-2 space-y-2">
          <GovernedSettingNoticeLine
            notice={{
              tone: "failed",
              message: `GoatCitadel couldn't confirm whether automatic work is ${failure.paused ? "paused" : "on again"}. ${failure.reason}`,
            }}
          />
          <Button size="sm" loading={settings.isFetching} onClick={() => void readAgain()}>
            Check again
          </Button>
        </div>
      ) : failure && saving === undefined && failure.paused !== paused ? (
        <GovernedSettingNoticeLine
          className="mt-2"
          notice={{
            tone: "failed",
            message: `${failure.paused ? "Automatic work isn't paused." : "Automatic work is still paused."} ${failure.reason}`,
          }}
        />
      ) : null}
      {paused ? (
        <p className="mt-2 max-w-2xl text-sm text-fg-secondary">
          A goal under way waits until you turn this on again. A scheduled chat that comes due meanwhile becomes a task
          in{" "}
          <NativeOwnerLink href="/work" scope="automatic-work" className="underline">
            Work
          </NativeOwnerLink>{" "}
          instead of running.
        </p>
      ) : null}
      <AutomaticWorkUndo />
    </section>
  );
}
