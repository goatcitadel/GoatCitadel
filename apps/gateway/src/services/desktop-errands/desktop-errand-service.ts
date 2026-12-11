import type { ToolInvokeRequest } from "@goatcitadel/contracts";
import { DESKTOP_ERRAND_GOAL_MAX_CHARS } from "@goatcitadel/policy-engine";
import {
  failClosedErrandRead,
  resolveOwnedErrandOrigin,
  type ErrandOriginDeps,
} from "../browser-errands/errand-origin.js";
import { connectDesktopErrand, DesktopSurfaceClient, type DesktopHostTicket } from "./desktop-surface-client.js";

interface DesktopEnvironment {
  enabled: boolean;
  platform: string;
  nativeHost: boolean;
  docker: boolean;
  profile?: string;
}

export function desktopErrandAvailability(environment: DesktopEnvironment) {
  if (!environment.enabled) return "disabled";
  if (environment.profile === "remote_hardened") return "remote_hardened";
  if (environment.docker) return "docker";
  return environment.platform === "win32" && environment.nativeHost ? "available" : "no_windows_host";
}

export interface DesktopErrandScope {
  sessionId: string;
  turnId: string;
  toolRunId: string;
  workspaceId?: string;
  actorId: string;
}

/** The local native operator boundary is the only producer of consent. */
export interface DesktopErrandHostPort {
  requestConsent(
    scope: Readonly<DesktopErrandScope>,
    signal: AbortSignal,
  ): Promise<{ scope: DesktopErrandScope; ticket: DesktopHostTicket } | undefined>;
}

interface DesktopErrandDeps {
  environment(): DesktopEnvironment;
  origin: ErrandOriginDeps;
  host?: DesktopErrandHostPort;
  runSurface(input: {
    scope: DesktopErrandScope;
    goal: string;
    surface: DesktopSurfaceClient;
    signal: AbortSignal;
    runId?: string;
  }): Promise<{ status: string; steps: number; reason?: string }>;
}

export class DesktopErrandService {
  private active?: AbortController;
  private stopped = false;

  constructor(private readonly deps: DesktopErrandDeps) {}

  availability() {
    return desktopErrandAvailability(this.deps.environment());
  }

  cancelIfUnavailable(): void {
    if (this.availability() !== "available") this.active?.abort();
  }

  async run(request: ToolInvokeRequest) {
    const { host, origin, runSurface } = this.deps;
    const availability = this.availability();
    if (availability !== "available" || !host || this.stopped)
      throw new Error(`Desktop errands are unavailable (${availability}).`);
    const { sessionId, turnId, toolRunId, workspaceId } = request;
    if (
      !sessionId ||
      !turnId ||
      !toolRunId ||
      request.externalRuntime ||
      request.dryRun ||
      (request.surface !== undefined && request.surface !== "chat")
    )
      throw new Error("Desktop errands require an interactive Chat turn.");
    const goal = typeof request.args.goal === "string" ? request.args.goal.trim() : "";
    if (!goal || goal.length > DESKTOP_ERRAND_GOAL_MAX_CHARS)
      throw new Error(`Provide a desktop errand goal of 1 to ${DESKTOP_ERRAND_GOAL_MAX_CHARS} characters.`);
    if (this.active) throw new Error("A desktop errand is already active.");

    const controller = new AbortController();
    this.active = controller;
    const signal = AbortSignal.any([controller.signal, ...(request.signal ? [request.signal] : [])]);
    let surface: DesktopSurfaceClient | undefined;
    try {
      signal.throwIfAborted();
      const sender = await origin
        .turnSender(sessionId, turnId)
        .catch(failClosedErrandRead("desktop turn sender", undefined));
      const ownedOrigin = await resolveOwnedErrandOrigin(origin, sessionId, turnId);
      if (
        !sender?.actorId.trim() ||
        !ownedOrigin ||
        (ownedOrigin.kind === "pc"
          ? sender.sourceAuthority !== "operator"
          : sender.sourceAuthority !== "external_channel" || sender.actorId !== ownedOrigin.actorId)
      )
        throw new Error("Desktop errands require the operator or the paired channel owner.");

      signal.throwIfAborted();
      const scope = Object.freeze({ sessionId, turnId, toolRunId, workspaceId, actorId: sender.actorId });
      const consent = await host.requestConsent(scope, signal);
      if (
        !consent ||
        this.availability() !== "available" ||
        consent.scope.sessionId !== sessionId ||
        consent.scope.turnId !== turnId ||
        consent.scope.toolRunId !== toolRunId ||
        consent.scope.workspaceId !== workspaceId ||
        consent.scope.actorId !== sender.actorId
      ) {
        consent?.ticket.secret.fill(0);
        throw new Error("Fresh local consent for this desktop errand is required.");
      }
      surface = await DesktopSurfaceClient.open(await connectDesktopErrand(consent.ticket, signal), signal);
      return await runSurface({ scope, goal, surface, signal, runId: request.runId });
    } finally {
      surface?.close();
      controller.abort();
      this.active = undefined;
    }
  }

  dispose(): void {
    this.stopped = true;
    this.active?.abort();
  }
}
