import type { DesktopUpdateWait } from "@goatcitadel/contracts";
import { Clock } from "lucide-react";
import { describeUpdateWait } from "../../../features/desktop-updates/describe-update-wait";
import { Button } from "../../ui/Button";

interface DesktopUpdateWaitCardProps {
  waiting: DesktopUpdateWait;
  disabled: boolean;
  onUpdateNow: () => void;
  onCancel: () => void;
}

export function DesktopUpdateWaitCard({ waiting, disabled, onUpdateNow, onCancel }: DesktopUpdateWaitCardProps) {
  const { title, detail } = describeUpdateWait(waiting);
  return (
    <div role="group" aria-label={title} className="space-y-3 border-y border-line-subtle py-3">
      <div className="flex items-start gap-2">
        <Clock aria-hidden className="mt-0.5 size-4 shrink-0 text-fg-secondary" />
        <div className="min-w-0">
          <p className="text-sm font-semibold text-fg">{title}</p>
          <p role="status" className="mt-1 break-words text-sm text-fg-secondary">
            {detail}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={disabled} onClick={onUpdateNow}>
          Update now
        </Button>
        <Button size="sm" variant="ghost" disabled={disabled} onClick={onCancel}>
          Don’t update yet
        </Button>
      </div>
    </div>
  );
}
