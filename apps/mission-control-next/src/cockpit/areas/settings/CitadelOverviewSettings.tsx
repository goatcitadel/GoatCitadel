import { useId, useState } from "react";
import {
  CITADEL_SAVED_SETTINGS_NOTE,
  presentChamberSensitivity,
  presentCitadelKind,
  presentCitadelLifecycle,
  presentGatehouseExternalWrites,
  presentGatehouseSharing,
  presentModelPolicy,
  presentRiskPosture,
} from "./citadel-vocabulary";
import { useCitadelOverview } from "../../../features/native-routes/library/use-citadel-overview";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { UnsavedChangesDialog } from "../../ui/UnsavedChangesDialog";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { CitadelBrief } from "./CitadelBrief";
import { CITADEL_PAGE_LABELS } from "../../../app/route-model";
import { TemplateCard, TemplateContents } from "./CitadelTemplateCard";
import { CitadelLocalModelsRule } from "./CitadelLocalModelsRule";

export function CitadelOverviewSettings({ citadelId }: { citadelId: string }) {
  const [view, setView] = useState("charter"),
    [refreshes, setRefreshes] = useState(0),
    purposeId = useId();
  const control = useCitadelOverview(citadelId, view);
  const { state, templateState, lifecycle, lifecycleTarget, charterDraft } = control;
  const charter = state.citadel?.charter;
  const review = control.review;
  const changeView = (next: string) =>
    control.leave.request(() => {
      control.invalidateReview();
      setView(next);
    }, [charterDraft.key]);
  return (
    <section
      id="citadel-overview"
      aria-label={CITADEL_PAGE_LABELS["citadel-overview"]}
      className="mt-4 space-y-4 border-t border-line-subtle pt-4"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-md font-semibold text-fg">{CITADEL_PAGE_LABELS["citadel-overview"]}</h3>
          <p className="mt-1 text-sm text-fg-secondary">
            Review this Citadel&apos;s purpose (Charter), areas (Chambers) and saved access settings (Gatehouse).
          </p>
          <p className="mt-1 break-all text-xs text-fg-muted">Citadel: {citadelId}</p>
        </div>
        <Button
          size="sm"
          disabled={state.loading}
          onClick={() => {
            setRefreshes((count) => count + 1);
            void control.reload();
          }}
        >
          Refresh Overview
        </Button>
      </header>
      {state.loading ? (
        <p role="status" className="text-sm text-fg-muted">
          Loading Citadel structure…
        </p>
      ) : null}
      {state.error ? (
        <p role="alert" className="text-sm text-status-failed">
          {state.error}
        </p>
      ) : null}
      {control.notice ? (
        <p
          role={control.notice.tone === "success" ? "status" : "alert"}
          className={`text-sm ${control.notice.tone === "error" ? "text-status-failed" : "text-fg-secondary"}`}
        >
          {control.notice.message}
        </p>
      ) : null}
      {control.attempt.message ? (
        <p role={control.attempt.phase === "uncertain" ? "alert" : "status"} className="text-sm text-status-waiting">
          {control.attempt.message}
        </p>
      ) : null}
      {lifecycle.notice || control.lifecycleMessage ? (
        <p role="status" className="text-sm text-status-waiting">
          {lifecycle.notice ?? control.lifecycleMessage}
        </p>
      ) : null}
      {state.snapshot && !state.error ? (
        charter ? (
          <>
            <div role="group" aria-label="Citadel view" className="flex flex-wrap gap-2">
              {["charter", "chambers", "gatehouse", "brief"].map((item) => (
                <Button key={item} aria-pressed={view === item} onClick={() => changeView(item)}>
                  {item[0]!.toUpperCase() + item.slice(1)}
                </Button>
              ))}
            </div>
            {view === "brief" ? <CitadelBrief key={citadelId} citadelId={citadelId} /> : null}
            {view === "charter" ? (
              <article className="space-y-3">
                <h4 className="font-medium text-fg">Charter</h4>
                <p className="break-words text-sm text-fg">{charter.purpose}</p>
                <p className="text-xs text-fg-muted">
                  {presentCitadelKind(charter.kind)} · {presentRiskPosture(charter.riskPosture)} ·{" "}
                  {presentModelPolicy(charter.modelPolicyDefault)} ·{" "}
                  {presentCitadelLifecycle(state.snapshot.record?.lifecycleStatus ?? "active")}
                </p>
                <dl className="space-y-2 text-sm text-fg-secondary">
                  {(["goals", "boundaries", "successDefinition"] as const).map((field) => (
                    <div key={field}>
                      <dt className="font-medium">
                        {field === "successDefinition" ? "Success" : field === "goals" ? "Goals" : "Boundaries"}
                      </dt>
                      <dd className="break-words">{charter[field].join(" · ") || "None recorded"}</dd>
                    </div>
                  ))}
                </dl>
                <div className="flex flex-wrap gap-2">
                  <Button disabled={control.pending || state.loading} onClick={control.openEditor}>
                    Edit Charter{charterDraft.isDirty ? " · Unsaved" : ""}
                  </Button>
                  <Button
                    disabled={control.locked || state.loading || !lifecycleTarget || control.lifecycleLocked}
                    onClick={() => lifecycleTarget && lifecycle.request(lifecycleTarget)}
                  >
                    {lifecycleTarget?.action === "restore" ? "Restore Citadel" : "Archive Citadel"}
                  </Button>
                </div>
              </article>
            ) : null}
            {view === "chambers" ? (
              <div className="space-y-2">
                <h4 className="text-sm font-medium text-fg">Chambers</h4>
                {state.citadel!.chambers.length ? (
                  <ul className="divide-y divide-line-subtle">
                    {state.citadel!.chambers.slice(0, 100).map((chamber) => (
                      <li key={chamber.chamberId} className="py-3">
                        <p className="break-words text-sm font-medium text-fg">{chamber.name}</p>
                        <p className="text-xs text-fg-muted">
                          {presentChamberSensitivity(chamber.sensitivity)} · {chamber.sealed ? "Sealed" : "Unsealed"}
                        </p>
                        <TechnicalDetails label="Chamber identity">
                          <p className="break-all font-mono text-xs">{chamber.chamberId}</p>
                        </TechnicalDetails>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-fg-muted">No Chambers recorded.</p>
                )}
                {state.citadel!.chambers.length > 100 ? (
                  <p className="text-xs text-fg-muted">
                    Showing the first 100 Chambers. Blueprint export contains the complete saved structure.
                  </p>
                ) : null}
              </div>
            ) : null}
            {view === "gatehouse" ? (
              state.gatehouse ? (
                <dl className="divide-y divide-line-subtle text-sm">
                  {[
                    ["Risk setting", presentRiskPosture(state.gatehouse.riskPosture)],
                    ["Model policy", presentModelPolicy(state.gatehouse.modelPolicyDefault)],
                    ["Sharing", presentGatehouseSharing(state.gatehouse.sharingDefault)],
                    ["External writes", presentGatehouseExternalWrites(state.gatehouse.externalWritesDefault)],
                    [CITADEL_PAGE_LABELS["citadel-wards"], String(state.gatehouse.wardCount)],
                    ["Sealed Chambers", String(state.gatehouse.sealedChamberCount)],
                  ].map(([label, value]) => (
                    <div key={label} className="py-2">
                      <dt className="font-medium text-fg">{label}</dt>
                      <dd className="mt-1 text-fg-secondary">{value}</dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className="text-sm text-fg-muted">Gatehouse settings could not load.</p>
              )
            ) : null}
            <p className="text-xs text-fg-muted">
              Rules (Wards) are checked before an action runs, and one matching deny blocks it. The other settings here
              are saved with this Citadel and don&apos;t restrict anything yet.
            </p>
            {charter.modelPolicyDefault === "local_only" ? (
              // Adding or removing a rule doesn't change the structure's revision, so a refresh counts too.
              <CitadelLocalModelsRule
                key={`${state.snapshot.revision}:${refreshes}`}
                citadelId={citadelId}
                onRulesChanged={control.refreshGatehouse}
              />
            ) : null}
            <details className="border-t border-line-subtle pt-3 text-sm text-fg-secondary">
              <summary className="cursor-pointer">Default templates for reference</summary>
              <p className="mt-2">This Citadel already has a Charter. These templates are shown for inspection.</p>
              {templateState.loading ? (
                <p role="status">Loading templates…</p>
              ) : templateState.error ? (
                <p role="alert">{templateState.error}</p>
              ) : control.defaultTemplates.length ? (
                <div className="mt-3 space-y-3">
                  {control.defaultTemplates.map((template) => (
                    <article key={template.id}>
                      <h4 className="font-medium text-fg">{template.name}</h4>
                      <p>{template.description}</p>
                      <TemplateContents template={template} />
                    </article>
                  ))}
                </div>
              ) : (
                <p>Default templates are unavailable.</p>
              )}
            </details>
          </>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-fg-secondary">
              This Citadel needs a Charter. Review a default template, or use Guided setup for a custom Blueprint.
            </p>
            {templateState.loading ? (
              <p role="status" className="text-sm text-fg-muted">
                Loading templates…
              </p>
            ) : null}
            {templateState.error ? (
              <p role="alert" className="text-sm text-status-failed">
                {templateState.error}
              </p>
            ) : null}
            <div className="divide-y divide-line-subtle">
              {control.defaultTemplates.map((template) => (
                <TemplateCard
                  key={template.id}
                  template={template}
                  disabled={
                    control.locked ||
                    control.lifecycleLocked ||
                    state.loading ||
                    state.snapshot?.record?.lifecycleStatus === "archived"
                  }
                  onReview={() => control.requestTemplate(template)}
                />
              ))}
            </div>
            {!templateState.loading && !templateState.error && !control.defaultTemplates.length ? (
              <p className="text-sm text-fg-muted">Default templates are unavailable.</p>
            ) : null}
          </div>
        )
      ) : null}
      <Dialog
        open={control.editing}
        title="Edit Charter"
        description="Review the exact purpose and saved structure before confirming."
        onOpenChange={(open) => {
          if (!open) control.closeEditor();
        }}
      >
        {control.notice && control.notice.tone !== "success" ? (
          <p role="alert" className="mb-3 text-sm text-status-waiting">
            {control.notice.message}
          </p>
        ) : null}
        {control.attempt.message ? (
          <p
            role={control.attempt.phase === "uncertain" ? "alert" : "status"}
            className="mb-3 text-sm text-status-waiting"
          >
            {control.attempt.message}
          </p>
        ) : null}
        {control.lifecycleMessage ? (
          <p role="alert" className="mb-3 text-sm text-status-waiting">
            {control.lifecycleMessage}
          </p>
        ) : null}
        {charterDraft.hasRemoteChanges ? (
          <div className="mb-3 space-y-2 text-sm text-status-waiting">
            <p>The Citadel changed after this draft began. Current purpose: {charter?.purpose}</p>
            <p>Current Chambers: {state.citadel?.chambers.map((chamber) => chamber.name).join(" · ") || "None"}</p>
            <Button
              disabled={control.locked}
              onClick={() => {
                control.invalidateReview();
                charterDraft.rebaseToCurrent();
              }}
            >
              Apply draft to current Charter
            </Button>
          </div>
        ) : null}
        <label htmlFor={purposeId} className="block text-sm text-fg-secondary">
          Purpose
        </label>
        <textarea
          id={purposeId}
          rows={4}
          disabled={control.locked}
          value={charterDraft.value}
          onChange={(event) => control.changePurpose(event.target.value)}
          className="mt-1 block w-full rounded-md border border-line-control bg-canvas px-3 py-2 text-md sm:text-sm text-fg"
        />
        {review?.kind === "charter" ? (
          <div className="mt-3 space-y-2 text-sm text-fg-secondary">
            <p className="break-words">Reviewed purpose: {review.input.purpose}</p>
            <p>Other Charter fields and Chambers keep their reviewed values.</p>
            <p className="break-all text-xs">Structure version: {review.before.revision}</p>
            <div className="flex flex-wrap gap-2">
              <Button disabled={control.locked} onClick={() => void control.confirm()}>
                Confirm Charter save
              </Button>
              <Button disabled={control.pending} onClick={control.cancelReview}>
                Cancel review
              </Button>
            </div>
          </div>
        ) : (
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              disabled={
                control.locked ||
                control.lifecycleLocked ||
                charterDraft.hasRemoteChanges ||
                !charterDraft.value.trim() ||
                state.snapshot?.record?.lifecycleStatus === "archived"
              }
              onClick={control.requestCharter}
            >
              Review Charter save
            </Button>
            <Button disabled={control.pending} onClick={control.closeEditor}>
              Close Charter
            </Button>
          </div>
        )}
      </Dialog>
      <Dialog
        open={review?.kind === "template"}
        title="Apply this Citadel template?"
        description="Create the reviewed Charter and add its Chambers. The default Chamber is cleared. Connections and grants keep their existing setup steps."
        onOpenChange={(open) => {
          if (!open) control.cancelReview();
        }}
      >
        {review?.kind === "template" ? (
          <div className="space-y-3 text-sm text-fg-secondary">
            <TemplateContents template={review.template} />
            <p>{CITADEL_SAVED_SETTINGS_NOTE}</p>
            <p className="break-all text-xs">
              Citadel: {citadelId}
              <br />
              Structure version: {review.before.revision}
              <br />
              Template version: {review.template.revision}
            </p>
          </div>
        ) : null}
        <div className="mt-3 flex flex-wrap gap-2">
          <Button disabled={control.locked} onClick={() => void control.confirm()}>
            Apply template
          </Button>
          <Button disabled={control.pending} onClick={control.cancelReview}>
            Cancel
          </Button>
        </div>
      </Dialog>
      <Dialog
        open={Boolean(lifecycle.review)}
        title={lifecycle.review?.action === "restore" ? "Restore Citadel?" : "Archive Citadel?"}
        description="The reviewed record is retained, and your selection stays as saved. Archive also discards only its retained profile edit draft."
        onOpenChange={(open) => {
          if (!open) lifecycle.cancel();
        }}
      >
        <p className="break-words text-sm text-fg-secondary">{lifecycle.review?.record.name}</p>
        <p className="mt-2 break-all text-xs text-fg-muted">
          Citadel: {citadelId}
          <br />
          Profile version: {lifecycle.review?.record.revision}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="primary" disabled={lifecycle.pending} onClick={() => void lifecycle.confirm()}>
            {lifecycle.review?.action === "restore" ? "Confirm restore" : "Confirm archive"}
          </Button>
          <Button disabled={lifecycle.pending} onClick={lifecycle.cancel}>
            Cancel
          </Button>
        </div>
      </Dialog>
      <UnsavedChangesDialog {...control.leave.dialogProps} />
    </section>
  );
}
