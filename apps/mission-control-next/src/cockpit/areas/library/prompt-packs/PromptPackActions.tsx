import type { Ref } from "react";
import { Ellipsis, Play, Plus, Square } from "lucide-react";
import { HeaderAction } from "../../../ui/HeaderAction";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../../ui/Menu";
import { isPackBusy, type PromptPacksState } from "./prompt-pack-state";

export function ImportAction({
  open,
  onToggle,
  buttonRef,
}: {
  open: boolean;
  onToggle: () => void;
  buttonRef: Ref<HTMLButtonElement>;
}) {
  return (
    <HeaderAction
      ref={buttonRef}
      icon={Plus}
      label="Import a pack"
      variant="primary"
      phoneLabel="Import"
      aria-expanded={open}
      onClick={onToggle}
    />
  );
}

export function PackActions({ state, packId }: { state: PromptPacksState; packId: string }) {
  const here = state.benchmarkStatus?.run.packId === packId;
  const busy = isPackBusy(state);
  const total = state.tests.length;
  // Shown as busy, never as disabled, so the keyboard position carries over to Stop.
  const status = state.benchmarkStatus?.run.status;
  const starting = state.benchmarkPending && status !== "queued" && status !== "running";
  return (
    <>
      <Menu>
        <MenuTrigger asChild>
          <HeaderAction icon={Ellipsis} label="More" />
        </MenuTrigger>
        <MenuContent align="end">
          <MenuItem disabled={busy || !total} onSelect={() => void state.runNext()}>
            Run next
          </MenuItem>
          <MenuItem
            disabled={state.autoScoring || !state.unscoredCompletedCount || !state.v2UiEnabled}
            onSelect={() => void state.autoScoreUnscored()}
          >
            Score unscored answers
          </MenuItem>
          <MenuItem disabled={state.exporting} onSelect={() => void state.exportReport()}>
            Export report
          </MenuItem>
          <MenuItem disabled={state.isRefreshing} onSelect={() => void state.load({ background: true })}>
            Refresh
          </MenuItem>
        </MenuContent>
      </Menu>
      {state.benchmarkActive && here ? (
        <HeaderAction
          icon={Square}
          label="Stop"
          phoneLabel="Stop"
          loading={state.benchmarkStopping}
          onClick={() => void state.stopBenchmark()}
        />
      ) : (
        <HeaderAction
          icon={Play}
          label="Run all"
          phoneLabel="Run all"
          variant="primary"
          loading={starting}
          disabled={(busy && !starting) || !total}
          onClick={() => void state.runAll()}
        />
      )}
    </>
  );
}

export function PromptActions({ state, onRun }: { state: PromptPacksState; onRun?: () => void }) {
  const running = state.activeRun?.testId === state.selectedTest?.testId;
  return (
    <>
      {state.selectedRunLink ? (
        <Menu>
          <MenuTrigger asChild>
            <HeaderAction icon={Ellipsis} label="More" />
          </MenuTrigger>
          <MenuContent align="end">
            <MenuItem onSelect={state.openSelectedRun}>Open conversation</MenuItem>
            <MenuItem onSelect={() => void state.copySelectedRunLink()}>Copy link to this run</MenuItem>
          </MenuContent>
        </Menu>
      ) : null}
      {onRun ? (
        <HeaderAction
          icon={Play}
          label={state.selectedRun ? "Run again" : "Run"}
          phoneLabel="Run"
          variant="primary"
          loading={running}
          disabled={state.running && !running}
          onClick={onRun}
        />
      ) : null}
    </>
  );
}
