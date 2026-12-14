import type { ComponentProps } from "react";
import { useControlWave, warmControlWave } from "./use-control-wave";

/** Keeps the browser's own disclosure behavior and animates only its heading. */
export function DisclosureSummary({ onBlur, onClick, onFocus, onPointerEnter, ...props }: ComponentProps<"summary">) {
  const { play, stop } = useControlWave();
  return (
    <summary
      {...props}
      onBlur={(event) => {
        // The wave snapshot sits above dialogs. Release it when focus moves to the next control.
        stop();
        onBlur?.(event);
      }}
      onFocus={(event) => {
        onFocus?.(event);
        if (!event.defaultPrevented) warmControlWave();
      }}
      onPointerEnter={(event) => {
        onPointerEnter?.(event);
        if (!event.defaultPrevented) warmControlWave();
      }}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented) return;
        if (event.target instanceof Element && event.target.closest("a[href],button,input,label,select,textarea"))
          return;
        play(event.currentTarget, event.currentTarget, event.nativeEvent, { preserveText: true });
      }}
    />
  );
}
