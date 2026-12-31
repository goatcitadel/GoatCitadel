import { lazy, Suspense, type ComponentProps } from "react";

// The Stop button works without it, so a failed load is silent.
const EscapeToStopResponse = lazy(() => import("./EscapeToStopResponse").catch(() => ({ default: () => null })));

export function DeferredEscapeToStop(props: ComponentProps<typeof EscapeToStopResponse>) {
  if (!props.hasActiveStream) return null;
  return (
    <Suspense fallback={null}>
      <EscapeToStopResponse {...props} />
    </Suspense>
  );
}
