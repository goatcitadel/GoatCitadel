import {
  hasUnsettledChatContextMutation,
  CHAT_CONTEXT_RELOAD_NOTE,
} from "@goatcitadel/mission-control-shared/state/scoped-operation-attempts";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { isModuleLoadError } from "@goatcitadel/mission-control-shared/components/PageErrorBoundary";
import { Button } from "./Button";

interface AreaErrorBoundaryProps {
  children: ReactNode;
  /** Names the view in the fallback heading, for example "Inbox". */
  label: string;
  /** A new value clears a caught error, for example after moving to another area. */
  resetKey: string;
  onGoToChat?: () => void;
}

interface AreaErrorBoundaryState {
  failure: "load" | "render" | null;
}

function reloadDocument(): void {
  if (hasUnsettledChatContextMutation()) return;
  window.location.reload();
}

/** One failed view or lazy chunk must not blank the whole cockpit. */
export class AreaErrorBoundary extends Component<AreaErrorBoundaryProps, AreaErrorBoundaryState> {
  public override state: AreaErrorBoundaryState = { failure: null };

  public static getDerivedStateFromError(error: unknown): AreaErrorBoundaryState {
    return { failure: isModuleLoadError(error instanceof Error ? error : null) ? "load" : "render" };
  }

  public override componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    // eslint-disable-next-line no-console -- a caught render failure must stay visible while debugging locally.
    console.error("[AreaErrorBoundary] render failed", {
      label: this.props.label,
      error,
      componentStack: errorInfo.componentStack,
    });
  }

  public override componentDidUpdate(previous: AreaErrorBoundaryProps): void {
    if (this.state.failure && previous.resetKey !== this.props.resetKey) this.retry();
  }

  private readonly retry = () => {
    this.setState({ failure: null });
  };

  public override render(): ReactNode {
    if (!this.state.failure) return this.props.children;
    const staleBuild = this.state.failure === "load";
    const pending = hasUnsettledChatContextMutation();
    return (
      <section
        role="alert"
        className="mx-auto my-8 max-w-lg space-y-3 rounded-lg border border-status-failed bg-raised p-5 text-sm"
      >
        <h2 className="font-display text-lg font-semibold text-fg">{this.props.label} couldn't be shown</h2>
        <p className="text-fg-secondary">
          {staleBuild
            ? "Reload the app to load the current version."
            : "If you just sent or approved something, check whether it went through before trying again."}
        </p>
        {pending ? <p role="status">{CHAT_CONTEXT_RELOAD_NOTE}</p> : null}
        <div className="flex flex-wrap gap-2">
          {staleBuild ? null : (
            <Button variant="primary" onClick={this.retry}>
              Try again
            </Button>
          )}
          <Button
            variant={staleBuild ? "primary" : "secondary"}
            disabled={pending}
            title={pending ? CHAT_CONTEXT_RELOAD_NOTE : undefined}
            onClick={reloadDocument}
          >
            Reload app
          </Button>
          {this.props.onGoToChat ? <Button onClick={this.props.onGoToChat}>Go to Chat</Button> : null}
        </div>
      </section>
    );
  }
}
