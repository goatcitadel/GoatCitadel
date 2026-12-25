import { useQuery } from "@tanstack/react-query";
import { fetchMemoryEmbeddingsStatus } from "@goatcitadel/mission-control-shared/api/memory-embeddings";
import { Switch } from "../../ui/Switch";
import { DEFAULT_DOWNLOAD, formatMegabytes, MEMORY_EMBEDDINGS_STATUS_KEY } from "./memory-search-state";

const LABEL = "Find memories by meaning";
const DETAIL_ID = "first-run-memory-search";
const EXAMPLE = 'Asking about your dog also finds "puppy named Biscuit".';
const LINK = "font-medium text-accent hover:underline";

/**
 * First run's memory search choice. It is a Settings › Memory setting rather than a feature flag, so this row also says
 * when it can't be switched here: another setup was chosen there, GoatCitadel's environment sets it, or llama.cpp, which
 * runs the model, isn't on this computer.
 */
export function FirstRunMemorySearchRow({
  saved,
  checked,
  disabled,
  pending,
  onCheckedChange,
  onOpen,
}: {
  /** The saved setting is this step's own local choice. */
  saved: boolean;
  /** The drafted choice; nothing when the operator's own setup in Settings › Memory must not be replaced here. */
  checked: boolean | undefined;
  disabled: boolean;
  pending: boolean;
  onCheckedChange: (enabled: boolean) => void;
  onOpen: (href: string) => void;
}) {
  const status = useQuery({ queryKey: MEMORY_EMBEDDINGS_STATUS_KEY, queryFn: fetchMemoryEmbeddingsStatus });
  const ownSetup = checked === undefined;
  const environment = status.data?.source === "environment";
  const missingServer = status.data?.localServerInstalled === false;
  // The error count stays while a retry runs, so the row doesn't offer the choice for a moment in between.
  const unread = !status.data && status.errorUpdateCount > 0;
  const openMemory = (text: string) => (
    <button type="button" className={LINK} onClick={() => onOpen("/settings/memory")}>
      {text}
    </button>
  );
  const checkAgain = (
    <button type="button" className={LINK} onClick={() => void status.refetch({ cancelRefetch: false })}>
      Check again
    </button>
  );
  // A choice already on, saved or drafted, stays switchable so it can be switched off.
  const switchable = !ownSetup && !environment && ((!missingServer && !unread) || saved || checked);
  const detail = () => {
    if (environment) return "Set by GoatCitadel's environment variables, so it can't be changed here.";
    if (ownSetup) return <>Uses the setup you chose in Settings › Memory. {openMemory("Review it")}</>;
    if (unread) return <>GoatCitadel couldn&apos;t check whether this computer can run it. {checkAgain}</>;
    if (missingServer)
      return (
        <>
          Needs llama.cpp, which isn&apos;t on this computer. Until then, memory search matches words.{" "}
          {openMemory("See the options")} or later in Settings › Memory.
          {status.isError ? (
            <> GoatCitadel couldn&apos;t check again just now. This is the last reading. {checkAgain}</>
          ) : null}
        </>
      );
    return saved
      ? `${EXAMPLE} The model runs on this computer; memory text stays here.`
      : `${EXAMPLE} Downloads a ${formatMegabytes(DEFAULT_DOWNLOAD.sizeBytes)} model that runs on this computer; memory text stays here.`;
  };
  return (
    <li className="flex items-start gap-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="text-sm text-fg">{LABEL}</p>
        <p id={DETAIL_ID} className="mt-0.5 break-words text-xs text-fg-secondary">
          {detail()}
        </p>
      </div>
      {switchable ? (
        <Switch
          label={LABEL}
          checked={checked}
          onText=""
          offText=""
          disabled={disabled || status.isLoading}
          pending={pending}
          describedBy={DETAIL_ID}
          onCheckedChange={onCheckedChange}
        />
      ) : null}
    </li>
  );
}
