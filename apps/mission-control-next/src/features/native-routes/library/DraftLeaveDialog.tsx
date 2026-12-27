import { GCModal } from "@goatcitadel/mission-control-shared/components/ui/GCModal";
import { NativeButton } from "../primitives";
import { useDraftLeaveDialogState, useDraftLeaveRequest, type DraftLeaveDialogProps } from "./draft-leave-state";

export { useDraftLeaveDialogState, type DraftLeaveDialogProps };

export function DraftLeaveDialog(props: DraftLeaveDialogProps) {
  const { open, onContinue, onCancel } = props;
  const { saving, error, setError, canKeep, canSave, saveAndContinue, discard, description } =
    useDraftLeaveDialogState(props);
  return (
    <GCModal
      open={open}
      title="Unsaved changes"
      description={description}
      onOpenChange={(next) => {
        if (!next) {
          setError(null);
          onCancel();
        }
      }}
      dismissDisabled={saving}
      cancelLabel="Cancel"
    >
      {error ? <p role="alert">{error}</p> : null}
      <div className="mc-next-settings-button-row">
        {canSave ? (
          <NativeButton disabled={saving} onClick={() => void saveAndContinue()}>
            {saving ? "Saving..." : "Save and continue"}
          </NativeButton>
        ) : null}
        {canKeep ? (
          <NativeButton variant="outline" disabled={saving} onClick={onContinue}>
            Keep draft and close
          </NativeButton>
        ) : null}
        <NativeButton variant="destructive" disabled={saving} onClick={discard}>
          Discard changes
        </NativeButton>
      </div>
    </GCModal>
  );
}

export function useDraftLeave() {
  const leave = useDraftLeaveRequest();
  return { ...leave, dialog: <DraftLeaveDialog {...leave.dialogProps} /> };
}
