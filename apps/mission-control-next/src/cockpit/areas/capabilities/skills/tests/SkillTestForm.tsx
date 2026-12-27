import { useRef, useState } from "react";
import type { SkillTestDraft } from "@goatcitadel/contracts";
import { useSessionDraft } from "../../../../../features/native-routes/library/session-drafts";
import { Button } from "../../../../ui/Button";
import { Field } from "../../../../ui/Field";
import { cockpitInputClass } from "../../../../ui/input-class";
import { itemsFromText, joinItems } from "./skill-test-words";
import { SkillTestProblem } from "./SkillTestProblem";
import { useAttempt } from "./use-attempt";

const ASK_MISSING = "Write what you'd ask.";
const MENTION_MISSING = "Write at least one thing.";

interface Written {
  request: string;
  /** One thing per line. */
  mentions: string;
}

const NOTHING: SkillTestDraft = { request: "", mustMention: [] };
const written = ({ request, mustMention }: SkillTestDraft): Written => ({ request, mentions: mustMention.join("\n") });

/** Writes a test, or changes one. What is typed stays until it is saved or given up, also while the panel is closed. */
export function SkillTestForm({
  draftKey,
  saved = NOTHING,
  gone = false,
  saveLabel,
  onSave,
  onClose,
  onRemove,
}: {
  draftKey: string;
  /** What the form starts from. */
  saved?: SkillTestDraft;
  /** The test isn't among the saved ones any more. */
  gone?: boolean;
  saveLabel: string;
  onSave: (test: SkillTestDraft) => Promise<unknown>;
  onClose: () => void;
  onRemove?: () => Promise<unknown>;
}) {
  const form = useRef<HTMLFormElement>(null);
  /** Saved or removed. A question about leaving can still offer to save what was typed. */
  const over = useRef(false);
  const [asked, setAsked] = useState(false);
  const draft = useSessionDraft<Written>(draftKey, written(saved), JSON.stringify(saved), {
    label: "a test of this skill",
    onSave: async () => {
      if (over.current) return true;
      if (!complete) throw new Error("Write what you'd ask and what a good answer must mention first.");
      return save();
    },
  });
  const { busy, problem, attempt } = useAttempt(draft.key);
  const test = { request: draft.value.request.trim(), mustMention: itemsFromText(draft.value.mentions) };
  const complete = Boolean(test.request) && test.mustMention.length > 0;

  async function save(): Promise<boolean> {
    if (!(await attempt("save", () => onSave(test)))) return false;
    over.current = true;
    draft.discard();
    onClose();
    return true;
  }
  const submit = () => {
    setAsked(true);
    if (complete) void save();
    else form.current?.querySelectorAll("textarea")[test.request ? 1 : 0]?.focus();
  };
  const input = (part: keyof Written, rows: number) => ({
    rows,
    readOnly: Boolean(busy),
    className: cockpitInputClass,
    value: draft.value[part],
    onChange: ({ target: { value } }: { target: { value: string } }) =>
      draft.setValue((now) => ({ ...now, [part]: value })),
  });
  return (
    <form
      ref={form}
      noValidate
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {gone ? (
        <p className="text-sm text-fg">This test was removed in another window. Saving adds it again.</p>
      ) : draft.hasRemoteChanges ? (
        <div className="space-y-1 text-sm text-fg wrap-anywhere">
          <p className="whitespace-pre-wrap">This test was changed in another window. It now reads: {saved.request}</p>
          <p>Must mention: {joinItems(saved.mustMention)}</p>
          <p>Saving puts your text in its place.</p>
        </div>
      ) : null}
      <Field label="What you'd ask" error={asked && !test.request ? ASK_MISSING : undefined}>
        {(props) => <textarea {...props} {...input("request", 3)} />}
      </Field>
      <Field
        label="A good answer must mention"
        help="One thing per line. The answer must contain these words as you write them; capitals don't matter."
        error={asked && !test.mustMention.length ? MENTION_MISSING : undefined}
      >
        {(props) => <textarea {...props} {...input("mentions", 3)} />}
      </Field>
      <SkillTestProblem words={problem?.words} />
      <FormActions
        saving={busy === "save"}
        removing={busy === "remove"}
        saveLabel={saveLabel}
        onCancel={() => {
          draft.discard();
          onClose();
        }}
        onRemove={
          onRemove &&
          (() =>
            void attempt("remove", async () => {
              await onRemove();
              over.current = true;
              draft.discard();
            }))
        }
      />
    </form>
  );
}

function FormActions({
  saving,
  removing,
  saveLabel,
  onCancel,
  onRemove,
}: {
  saving: boolean;
  removing: boolean;
  saveLabel: string;
  onCancel: () => void;
  onRemove?: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const question = "Remove this test and its result? You can't get them back.";
  if ((asking || removing) && onRemove) {
    return (
      <div role="group" aria-label={question} className="space-y-2">
        <p className="text-sm text-fg">{question}</p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="danger" loading={removing} loadingLabel="Removing…" onClick={onRemove}>
            Yes, remove it
          </Button>
          <Button size="sm" autoFocus disabled={removing} onClick={() => setAsking(false)}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap gap-2">
      <Button size="sm" type="submit" variant="primary" loading={saving} loadingLabel="Saving…">
        {saveLabel}
      </Button>
      <Button size="sm" disabled={saving} onClick={onCancel}>
        Cancel
      </Button>
      {onRemove ? (
        <Button size="sm" variant="danger" className="ml-auto" disabled={saving} onClick={() => setAsking(true)}>
          Remove this test
        </Button>
      ) : null}
    </div>
  );
}
