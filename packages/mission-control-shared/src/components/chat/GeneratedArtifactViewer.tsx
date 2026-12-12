import { useContext, useEffect, useId, useMemo, useState } from "react";
import type { ChatGeneratedArtifactRecord } from "@goatcitadel/contracts";
import { StatusChip } from "../StatusChip";
import { AssistantMessageRenderer } from "./AssistantMessageRenderer";
import { ChatAttachmentActions } from "./ChatAttachmentActions";
import { ChatAttachmentInlineMedia } from "./ChatAttachmentPreviewStack";

import { GeneratedArtifactActionsContext } from "./GeneratedArtifactActionsContext";
export { GeneratedArtifactActionsContext } from "./GeneratedArtifactActionsContext";

function formatArtifactTimestamp(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }
  return parsed.toLocaleString();
}

export function isSafeSvgLinkTarget(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("#")) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:";
  } catch {
    // Relative references cannot carry a scheme.
    return !trimmed.includes(":");
  }
}

const UNCHECKED_SVG_MESSAGE = "The rendered diagram could not be checked for unsafe content, so it was not shown.";

export function hardenMermaidSvg(svg: string): string {
  // Defence-in-depth on top of mermaid's securityLevel: "strict". When a DOM is
  // available, strip scripting vectors from the rendered SVG before it is set via
  // dangerouslySetInnerHTML. When no DOM is available (SSR), fall back to the raw
  // mermaid-strict output, which is only ever set on the client anyway. SVG that
  // cannot be parsed or cleaned fails closed: the caller shows the render error.
  if (typeof window === "undefined") {
    return svg;
  }
  let cleaned: string;
  try {
    const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
    const root = parsed.documentElement;
    if (
      root?.localName !== "svg" ||
      root.namespaceURI !== "http://www.w3.org/2000/svg" ||
      parsed.getElementsByTagName("parsererror").length > 0
    ) {
      throw new Error(UNCHECKED_SVG_MESSAGE);
    }
    // Strip SMIL elements that can rewrite attributes after static validation.
    root
      .querySelectorAll("script, foreignObject, animate, animateMotion, animateTransform, set, discard")
      .forEach((node) => node.remove());
    for (const element of [root, ...Array.from(root.querySelectorAll("*"))]) {
      for (const attribute of Array.from(element.attributes)) {
        const name = attribute.name.toLowerCase();
        if (name.startsWith("on")) {
          element.removeAttribute(attribute.name);
          continue;
        }
        // SVG links execute javascript:/data: URLs on click; only allow
        // http(s), mailto, and same-document fragment references.
        if (name === "href" || name.endsWith(":href")) {
          if (!isSafeSvgLinkTarget(attribute.value)) {
            element.removeAttribute(attribute.name);
          }
        }
      }
    }
    cleaned = new XMLSerializer().serializeToString(root);
  } catch {
    throw new Error(UNCHECKED_SVG_MESSAGE);
  }
  return cleaned;
}

function MermaidArtifactRenderer({ source }: { source: string }) {
  const renderId = useId().replace(/[:]/g, "");
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setSvg(null);
    setError(null);
    void import("mermaid")
      .then(async (module) => {
        if (cancelled) return;
        const mermaid = module.default;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          suppressErrorRendering: true,
          theme: "neutral",
          // The SVG hardener removes HTML foreignObject content. Use SVG text
          // labels so normal diagram labels survive that security boundary.
          htmlLabels: false,
        });
        // Own the staging element so failed diagrams cannot leave an error SVG in the document.
        const staging = document.createElement("div");
        staging.style.visibility = "hidden";
        staging.style.position = "absolute";
        document.body.append(staging);
        try {
          const rendered = await mermaid.render(`generated-artifact-${renderId}`, source, staging);
          if (!cancelled) setSvg(hardenMermaidSvg(rendered.svg));
        } finally {
          staging.remove();
        }
      })
      .catch((cause) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : "Unable to render Mermaid output.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [renderId, source]);

  if (error) {
    return (
      <div className="generated-artifact-fallback">
        <p className="generated-artifact-fallback-title">Mermaid render failed</p>
        <p className="generated-artifact-fallback-copy">{error}</p>
        <pre role="region" aria-label="Diagram source" tabIndex={0} className="generated-artifact-code-block">
          {source}
        </pre>
      </div>
    );
  }

  if (!svg) {
    return <p className="generated-artifact-loading">Rendering diagram…</p>;
  }

  return <div className="generated-artifact-mermaid" dangerouslySetInnerHTML={{ __html: svg }} />;
}

export function GeneratedArtifactViewer({
  artifact,
  compact = false,
}: {
  artifact: ChatGeneratedArtifactRecord;
  compact?: boolean;
}) {
  const artifactLanguage = artifact.language?.trim() || (artifact.kind === "text" ? "text" : undefined);
  const renderActions = useContext(GeneratedArtifactActionsContext);
  const actions = renderActions?.(artifact) ?? null;
  const artifactMeta = useMemo(
    () =>
      [
        artifact.sourceSurface,
        artifact.providerId && artifact.model ? `${artifact.providerId} / ${artifact.model}` : artifact.model,
        `Saved ${formatArtifactTimestamp(artifact.createdAt)}`,
      ].filter((value): value is string => Boolean(value)),
    [artifact.createdAt, artifact.model, artifact.providerId, artifact.sourceSurface],
  );

  return (
    <article className={`generated-artifact-viewer${compact ? " compact" : ""}`}>
      <header className="generated-artifact-header">
        <div className="generated-artifact-copy">
          <h3>{artifact.title}</h3>
          <div className="generated-artifact-chip-row">
            <StatusChip tone="muted">{artifact.kind}</StatusChip>
            <StatusChip tone="muted">v{artifact.version}</StatusChip>
            {artifactLanguage ? <StatusChip tone="muted">{artifactLanguage}</StatusChip> : null}
            {artifact.supersedesArtifactId ? <StatusChip tone="warning">Supersedes prior version</StatusChip> : null}
          </div>
        </div>
        <div className="generated-artifact-meta">
          {artifactMeta.map((item) => (
            <span key={item}>{item}</span>
          ))}
        </div>
      </header>

      <div className={`generated-artifact-body kind-${artifact.kind}`}>
        {artifact.media && (artifact.kind === "image" || artifact.kind === "video") ? (
          <>
            <ChatAttachmentInlineMedia
              key={artifact.media.attachmentId}
              kind={artifact.kind}
              attachmentId={artifact.media.attachmentId}
              fileName={artifact.media.fileName}
              mimeType={artifact.media.mimeType}
              sizeBytes={artifact.media.sizeBytes}
              shouldLoad
            />
            <ChatAttachmentActions
              attachmentId={artifact.media.attachmentId}
              fileName={artifact.media.fileName}
              showOpen={false}
            />
          </>
        ) : null}
        {artifact.kind === "markdown" ? <AssistantMessageRenderer role="assistant" content={artifact.content} /> : null}
        {artifact.kind === "html" ? (
          <iframe title={artifact.title} className="generated-artifact-frame" sandbox="" srcDoc={artifact.content} />
        ) : null}
        {artifact.kind === "mermaid" ? <MermaidArtifactRenderer source={artifact.content} /> : null}
        {artifact.kind === "code" || artifact.kind === "text" ? (
          <pre
            role="region"
            aria-label={`Artifact source: ${artifact.title}`}
            tabIndex={0}
            className="generated-artifact-code-block"
          >
            {artifact.content}
          </pre>
        ) : null}
      </div>
      {actions ? <div className="generated-artifact-actions">{actions}</div> : null}
    </article>
  );
}
