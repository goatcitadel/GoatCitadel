import { useId } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { WORK_PASSPORT_DOMAINS, type WorkPassportBaseline, type WorkPassportDomain } from "@goatcitadel/contracts";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { isApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import {
  fetchWorkPassportBaseline,
  updateWorkPassportBaseline,
} from "@goatcitadel/mission-control-shared/api/work-passport";
import { useSessionDraft } from "../../../features/native-routes/library/session-drafts";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { Field } from "../../ui/Field";
import { cockpitInputClass } from "../../ui/input-class";
import { Section } from "../../ui/Section";
import { FeatureOffLink } from "./FeatureOffLink";
import { useFeatureSwitchOn } from "./feature-switches";
import { WORK_FIELDS } from "./work-fields";

interface YourWork {
  role: string;
  fields: WorkPassportDomain[];
}

/** What the server accepts: one short line, and at most this many fields. */
const ROLE_MAX_LENGTH = 120;
const MAX_FIELDS = 8;
const NOTHING_SAVED: YourWork = { role: "", fields: [] };

/** One order for the same choice, so ticking a field and clearing it again is no change. */
const inOrder = (fields: readonly WorkPassportDomain[]) =>
  WORK_PASSPORT_DOMAINS.filter((field) => fields.includes(field));
const fromSaved = (saved: WorkPassportBaseline): YourWork => ({
  role: saved.roleLabel ?? "",
  fields: inOrder(saved.primaryDomains),
});
/** The saved entries themselves: the version they come with is the whole profile's, and Chat changes that one too. */
const revisionOf = (saved: WorkPassportBaseline) => JSON.stringify(fromSaved(saved));

/** What the person does and the fields they know well, which this workspace's chats are told and compared with. */
export function YourWorkSettings({ workspaceId }: { workspaceId: string }) {
  const queryClient = useQueryClient();
  const queryKey = ["settings", "your-work", workspaceId];
  const query = useQuery({ queryKey, queryFn: () => fetchWorkPassportBaseline(workspaceId) });
  const comparing = useFeatureSwitchOn("chatWorkPassportV1Enabled");
  const saved = query.data?.baseline;
  // Trying again clears the error while it reads, so a read that has failed before keeps this view (and the button,
  // with its focus) until it answers.
  const failed = query.isError || (query.isFetching && query.errorUpdateCount > 0);
  /** Answers with what is saved now, or with null when somebody else's entries are in the way. */
  const saving = useMutation({
    mutationFn: async ({ role, fields }: YourWork) => {
      try {
        return await updateWorkPassportBaseline({
          workspaceId,
          roleLabel: role.trim() || undefined,
          primaryDomains: fields,
          expectedBaseline: saved && { roleLabel: saved.roleLabel, primaryDomains: saved.primaryDomains },
        });
      } catch (error) {
        // Reading those entries brings up the notice that asks before they are replaced.
        if (isApiRequestError(error) && error.status === 409 && (await query.refetch()).isSuccess) return null;
        throw error;
      }
    },
  });
  const draft = useSessionDraft<YourWork>(
    `your-work:${getGatewayApiBaseUrl()}:${workspaceId}`,
    saved ? fromSaved(saved) : NOTHING_SAVED,
    saved && revisionOf(saved),
    { label: "Your work", available: Boolean(saved), onSave: () => save() },
  );
  const { role, fields } = draft.value;
  const helpId = useId();

  async function save(): Promise<boolean> {
    const submitted = draft.value;
    // A read that started before this save must not put the old entries back.
    await queryClient.cancelQueries({ queryKey });
    const response = await saving.mutateAsync(submitted);
    if (!response) return false;
    queryClient.setQueryData(queryKey, response);
    return draft.acceptSaved(fromSaved(response.baseline), revisionOf(response.baseline), submitted);
  }
  const edit = (change: Partial<YourWork>) => {
    saving.reset();
    draft.setValue((current) => ({ ...current, ...change }));
  };
  const choose = (field: WorkPassportDomain, on: boolean) =>
    edit({ fields: inOrder(on ? [...fields, field] : fields.filter((item) => item !== field)) });

  return (
    // A plain id: this is the tab's own address, and a section with an id would scroll the page past the tabs.
    <div id="your-work">
      <Section
        headingLevel={3}
        className="mt-4"
        title="Your work"
        description="Helps GoatCitadel see when a request is outside your usual field, and be more careful there. Each workspace keeps its own."
      >
        {!saved && !failed ? (
          <p aria-busy="true" className="text-sm text-fg-muted">
            Loading your work…
          </p>
        ) : !saved ? (
          <div className="space-y-2">
            <Callout tone="error">
              Your work can't be read right now.{query.error ? ` ${describeApiError(query.error).summary}` : ""}
            </Callout>
            <Button size="sm" loading={query.isFetching} loadingLabel="Trying…" onClick={() => void query.refetch()}>
              Try again
            </Button>
          </div>
        ) : (
          <div className="max-w-2xl space-y-4">
            {comparing === false ? (
              <Callout announce={false}>
                The fields below aren't compared with your messages, because that feature is turned off. The model is
                still told what you enter here. <FeatureOffLink flag="chatWorkPassportV1Enabled" />
              </Callout>
            ) : null}
            <Field
              label="What you do"
              help="One line, such as “Runs an online shop”. The model is told this in this workspace's chats."
            >
              {(field) => (
                <input
                  {...field}
                  className={cockpitInputClass}
                  maxLength={ROLE_MAX_LENGTH}
                  value={role}
                  onChange={(event) => edit({ role: event.target.value })}
                />
              )}
            </Field>
            <fieldset aria-describedby={helpId} className="text-sm text-fg-secondary">
              <legend className="font-medium">Fields you know well</legend>
              <p id={helpId}>
                The model is told these too. Outside them, it is asked to back up important facts and to say what it
                isn't sure of.{" "}
                {fields.length === 0
                  ? "Without a field, GoatCitadel has nothing to compare your messages with."
                  : fields.length >= MAX_FIELDS
                    ? "That's all eight. Clear one to choose another."
                    : "Choose up to eight."}
              </p>
              <div className="mt-1 grid grid-cols-2 gap-x-4 sm:grid-cols-3">
                {WORK_PASSPORT_DOMAINS.map((field) => {
                  const checked = fields.includes(field);
                  return (
                    <label key={field} className="flex items-center gap-2 py-1 max-sm:min-h-11">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!checked && fields.length >= MAX_FIELDS}
                        onChange={(event) => choose(field, event.target.checked)}
                      />
                      {WORK_FIELDS[field]}
                    </label>
                  );
                })}
              </div>
            </fieldset>
            {draft.hasRemoteChanges ? (
              <Callout tone="warning">
                <p>Your work was changed somewhere else after you started. Saving replaces it.</p>
                <Button size="sm" className="mt-2" onClick={draft.discard}>
                  Show what's saved now
                </Button>
              </Callout>
            ) : null}
            {saving.isError ? <Callout tone="error">{describeApiError(saving.error).summary}</Callout> : null}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                loading={saving.isPending}
                loadingLabel="Saving…"
                disabled={!draft.isDirty}
                // A refused save is shown above.
                onClick={() => void save().catch(() => undefined)}
              >
                Save
              </Button>
              {draft.isDirty ? (
                <Button
                  disabled={saving.isPending}
                  onClick={() => {
                    saving.reset();
                    draft.discard();
                  }}
                >
                  Undo changes
                </Button>
              ) : null}
              <p role="status" className="text-sm text-fg-secondary">
                {draft.isDirty ? "Unsaved changes" : saving.data ? "Saved. It applies from your next message." : null}
              </p>
            </div>
          </div>
        )}
      </Section>
    </div>
  );
}
