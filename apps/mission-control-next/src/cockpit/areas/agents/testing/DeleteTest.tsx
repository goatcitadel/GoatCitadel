import { useState } from "react";
import { Button } from "../../../ui/Button";

export function DeleteTest({ deleting, onDelete }: { deleting: boolean; onDelete: () => void }) {
  const [asking, setAsking] = useState(false);
  // Once asked, the button that comes back takes the keyboard position its question had.
  const [asked, setAsked] = useState(false);
  const question = "Delete this test, its answers and your scores? You can't get them back.";
  return (
    <div className="border-t border-line-subtle pt-4">
      {asking ? (
        <div role="group" aria-label={question} className="space-y-2">
          <p>{question}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="danger" loading={deleting} loadingLabel="Deleting…" onClick={onDelete}>
              Yes, delete it
            </Button>
            <Button autoFocus disabled={deleting} onClick={() => setAsking(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button
          size="sm"
          variant="danger"
          autoFocus={asked}
          onClick={() => {
            setAsked(true);
            setAsking(true);
          }}
        >
          Delete this test
        </Button>
      )}
    </div>
  );
}
