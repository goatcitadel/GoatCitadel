// Adapted from OpenClaw src/canvas/widget-script-validation.ts at 0b53e1442b4 (MIT, Copyright (c) 2026 OpenClaw Foundation). See THIRD_PARTY_NOTICES.md.
import { createHash } from "node:crypto";
import { Script } from "node:vm";
import {
  CanvasShowInputSchema,
  type CanvasShowInput,
  type CanvasWidgetRecord,
  type ChatGeneratedArtifactRecord,
  type ToolInvokeRequest,
} from "@goatcitadel/contracts";

type Scope = { workspaceId: string; sessionId: string };
type CanvasFlag = "canvasWidgetsV1Enabled" | "canvasHtmlWidgetsV1Enabled";
type WidgetArtifact = CanvasWidgetRecord & { report?: Extract<CanvasShowInput, { kind: "report" }>["report"] };
type VerifiedWidget = { widget: CanvasShowInput; pinned: boolean };

interface CanvasWidgetDependencies {
  enabled(flag: CanvasFlag): Promise<boolean>;
  getTurnScope(turnId: string): Promise<Scope & { projectId?: string }>;
  create(record: ChatGeneratedArtifactRecord): Promise<ChatGeneratedArtifactRecord>;
  read(widgetId: string, scope: Scope): Promise<ChatGeneratedArtifactRecord>;
  list?(scope: Scope): Promise<ChatGeneratedArtifactRecord[]>;
  setPin?(widgetId: string, scope: Scope, pinned: boolean): Promise<void>;
}

export const CANVAS_WIDGET_DOCUMENT_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "script-src-attr 'none'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "sandbox allow-scripts",
].join("; ");

export class CanvasWidgetError extends Error {
  public constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export class CanvasWidgetService {
  public constructor(private readonly deps: CanvasWidgetDependencies) {}

  public async show(request: ToolInvokeRequest): Promise<WidgetArtifact> {
    await this.assertEnabled("canvasWidgetsV1Enabled");
    if (!request.turnId || !request.toolRunId || !request.workspaceId) {
      throw new CanvasWidgetError(403, "Canvas requires an active Chat turn.");
    }
    const scope = await this.deps.getTurnScope(request.turnId);
    if (scope.sessionId !== request.sessionId || scope.workspaceId !== request.workspaceId) {
      throw new CanvasWidgetError(404, "Canvas widget is unavailable.");
    }
    const parsed = CanvasShowInputSchema.safeParse(request.args);
    if (!parsed.success) throw new CanvasWidgetError(400, "Canvas requires a valid report or HTML widget.");
    const widget = parsed.data;
    if (widget.kind === "html_sandboxed") {
      await this.assertEnabled("canvasHtmlWidgetsV1Enabled");
      validateScripts(widget.html);
    }
    const source = JSON.stringify(widget);
    const now = new Date().toISOString();
    const artifact = await this.deps.create({
      artifactId: digest(JSON.stringify([request.turnId, request.toolRunId])).slice(0, 32),
      ...scope,
      turnId: request.turnId,
      title: widget.title,
      kind: "canvas",
      sourceSurface: "chat",
      content: JSON.stringify({ source, pinned: false }),
      contentHash: digest(source),
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    return projectWidget(artifact, verifiedWidget(artifact, scope));
  }

  public async list(scope: Scope): Promise<{ widgets: WidgetArtifact[]; htmlEnabled: boolean }> {
    if (!(await this.deps.enabled("canvasWidgetsV1Enabled"))) return { widgets: [], htmlEnabled: false };
    const rows = (await this.deps.list?.(scope)) ?? [];
    return {
      widgets: rows.map((row) => projectWidget(row, verifiedWidget(row, scope))),
      htmlEnabled: await this.deps.enabled("canvasHtmlWidgetsV1Enabled"),
    };
  }

  public async pin(widgetId: string, scope: Scope, pinned: boolean): Promise<void> {
    await this.assertEnabled("canvasWidgetsV1Enabled");
    verifiedWidget(await this.deps.read(widgetId, scope), scope);
    await this.deps.setPin?.(widgetId, scope, pinned);
  }

  public async document(widgetId: string, scope: Scope): Promise<string> {
    await this.assertEnabled("canvasWidgetsV1Enabled");
    await this.assertEnabled("canvasHtmlWidgetsV1Enabled");
    const { widget } = verifiedWidget(await this.deps.read(widgetId, scope), scope);
    if (widget.kind !== "html_sandboxed") throw new CanvasWidgetError(404, "Canvas document is unavailable.");
    const hashes = validateScripts(widget.html).map(
      (body) => "'sha256-" + createHash("sha256").update(body).digest("base64") + "'",
    );
    const scriptSources = hashes.length ? hashes.join(" ") : "'none'";
    // The response policy controls all other resources. This early intersecting
    // policy permits only the classic scripts that passed syntax validation.
    const guard = CANVAS_WIDGET_DOCUMENT_CSP.replace(
      "script-src 'unsafe-inline'",
      `script-src ${scriptSources}`,
    ).replace("; sandbox allow-scripts", "");
    return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${guard}">${widget.html}`;
  }

  private async assertEnabled(flag: CanvasFlag): Promise<void> {
    if (!(await this.deps.enabled(flag))) {
      throw new CanvasWidgetError(
        403,
        flag === "canvasWidgetsV1Enabled" ? "Canvas is turned off." : "HTML widgets are turned off.",
      );
    }
  }
}

function digest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function verifiedWidget(artifact: ChatGeneratedArtifactRecord, scope: Scope): VerifiedWidget {
  if (
    !artifact ||
    artifact.kind !== "canvas" ||
    artifact.sessionId !== scope.sessionId ||
    artifact.workspaceId !== scope.workspaceId
  ) {
    throw new CanvasWidgetError(404, "Canvas widget is unavailable.");
  }
  try {
    const { source, pinned } = JSON.parse(artifact.content) as { source?: unknown; pinned?: unknown };
    if (
      typeof source !== "string" ||
      typeof pinned !== "boolean" ||
      digest(source) !== artifact.contentHash ||
      JSON.stringify({ source, pinned }) !== artifact.content
    ) {
      throw new Error("Invalid Canvas envelope");
    }
    return { widget: CanvasShowInputSchema.parse(JSON.parse(source)), pinned };
  } catch {
    throw new CanvasWidgetError(409, "Canvas widget integrity check failed.");
  }
}

function projectWidget(artifact: ChatGeneratedArtifactRecord, { widget, pinned }: VerifiedWidget): WidgetArtifact {
  return {
    widgetId: artifact.artifactId,
    sessionId: artifact.sessionId,
    turnId: artifact.turnId,
    version: artifact.version,
    contentHash: artifact.contentHash!,
    kind: widget.kind,
    title: widget.title,
    policyVersion: 1,
    capabilities: widget.kind === "html_sandboxed" ? (widget.capabilities ?? {}) : {},
    approvalState: "not_required",
    pinned,
    ...(widget.kind === "report" ? { report: widget.report } : {}),
  };
}

function validateScripts(html: string): string[] {
  const scripts: string[] = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/giu)) {
    const attributes = match[1]?.trim() ?? "";
    const body = (match[2] ?? "").replace(/\r\n?/gu, "\n");
    if (attributes) throw new CanvasWidgetError(400, "Canvas supports plain inline classic scripts.");
    try {
      new Script(body);
    } catch {
      throw new CanvasWidgetError(400, "Canvas widget contains invalid JavaScript.");
    }
    scripts.push(body);
  }
  return scripts;
}
