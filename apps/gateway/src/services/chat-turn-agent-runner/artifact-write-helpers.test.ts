import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzePresentationContentQuality,
  buildSyntheticPresentationCreateArgs,
  buildWorkspaceFileDownloadHref,
  getExecutedWorkspaceFileWriteReceipt,
  mergePresentationArtifactDeliveryContent,
  mergeWorkspaceFileDownloadContent,
  detectDocumentArtifactIntent,
  detectPresentationArtifactIntent,
  detectPresentationPdfOutputIntent,
} from "./artifact-write-helpers.js";

const research = `# Dating Across a Large Age Gap

## What helps
- Discuss life stage, children, career, retirement, caregiving, health, and long-term commitment explicitly.
- Keep decisions balanced so higher income or age does not silently become authority.
- Meet both social circles and choose activities that accommodate differences in energy and mobility.

## Watch especially for
- One partner controlling money, transportation, housing, social access, or major decisions.
- A parent-child or teacher-student dynamic replacing an adult partnership.
- Pressure to move faster because fertility, retirement, or health timelines differ.

## Practical check-ins
- Ask whether decisions feel balanced and whether the age difference is creating pressure.
- Preserve independent interests, friendships, and financial agency.

## Sources
- American Psychological Association — https://www.apa.org/topics/relationships`;

describe("artifact creation intent", () => {
  it.each([
    "Use fs.read to read the fixture file at C:\\workspace\\note.txt, then report its contents.",
    "Review the PDF report and summarize it in chat.",
    "Read ./workspace/create-report.pdf and explain its contents.",
    'Inspect "C:\\write documents\\generate-guide.docx" for errors.',
    "Compare these slides in the presentation file.",
    "Open the PowerPoint deck and describe the last slide.",
    "Parse the JSON file and check its schema.",
    "Use web access to open https://example.com. Report the page title and explain its purpose in two short sentences, with a source link. Do not use subagents, change files, or write long-term memory.",
    "Report the page title. Do not write long-term memory.",
    "Write the answer in chat. Do not create a PDF document.",
    "Explain presentations without creating files or writing memory.",
    "Do not create a report; answer directly.",
    "Write a short report directly in this chat.",
    "Write a Markdown table comparing three colors.",
    "Write a JSON example in your answer.",
    "Draft slide titles in chat.",
    "Write a Markdown summary of existing report.pdf.",
    "Create a table using existing notes.docx.",
    "Write a report about file permissions.",
    "Make a summary of these presentation slides.",
  ])("does not infer output from an input format: %s", (content) => {
    expect(detectDocumentArtifactIntent(content)).toBe(false);
    expect(detectPresentationArtifactIntent(content)).toBe(false);
  });

  it.each([
    "Read source.txt and create a PDF report.",
    "Review the notes, then export a Markdown document.",
    "Summarize the findings and save a text file.",
    "Create a PDF report. Do not write long-term memory.",
    "Write a summary of notes.txt and create a PDF report.",
  ])("retains an explicit document request: %s", (content) => {
    expect(detectDocumentArtifactIntent(content)).toBe(true);
  });

  it("retains an explicit presentation request after reviewing source material", () => {
    expect(detectPresentationArtifactIntent("Review these notes and create a PowerPoint deck.")).toBe(true);
  });

  it.each([
    "Write an email inviting my team to my presentation.",
    "Write a thank-you note after my presentation.",
    "Create an agenda for the presentation on Friday.",
    "Generate three jokes to open my presentation.",
    "Write a short bio for my slides.",
    "Make a checklist before the presentation.",
    "Create a checklist for a presentation.",
    "Write feedback on my presentation.",
    "Write an email saying I enjoyed your presentation.",
    "Create a follow-up email regarding the presentation.",
    "Write an email with the slides attached.",
    "Write a reminder for Monday's sales presentation.",
    "Write an email about only my slides.",
  ])("does not treat a presentation that is only mentioned as the thing to make: %s", (content) => {
    expect(detectPresentationArtifactIntent(content)).toBe(false);
  });

  it.each([
    "Create slides for my talk.",
    "Make me a presentation about tides.",
    "Create just the presentation.",
    "Create only the slides.",
    "Create please the slides.",
    "Make me just the slides.",
    "Create for me a slide deck.",
    "Convert the report to a presentation.",
    "Turn my notes into slides for the board.",
    "Create a one-page summary for the board as a PowerPoint.",
    "Write an email to my team and create slides for the launch.",
    "Create a go-to-market pitch deck.",
    "Create a how-to presentation.",
    "Build an easy to follow presentation on tides.",
    "Make an introduction to Kubernetes slide deck.",
    "Create a back to school presentation.",
    "Make a year-to-date results presentation.",
    "Make a before and after slide deck.",
    "Make the slides for my talk.",
    "Create an agenda and the slides for Monday.",
    "Put this into the presentation.",
    "Export the plan for the board to PowerPoint.",
    "Turn the report for execs to slides.",
    "Convert the Q3 report for the board to a presentation.",
    "Create a summary for the board in a short slide deck.",
    "Create a report for investors (pptx).",
    "Make something for Monday's meeting - a slide deck.",
  ])("still recognizes a presentation that is the thing to make: %s", (content) => {
    expect(detectPresentationArtifactIntent(content)).toBe(true);
  });

  it.each([
    "find me fun things to do around my area, 91303, tonight, and put it into a powerpoint deck style but saved as a pdf",
    "Make a slide deck and export it as a PDF.",
    "Create a PowerPoint presentation as a PDF.",
    "Build a pitch deck in PDF format.",
    "Make slides on the launch and convert them to a PDF.",
  ])("recognizes a presentation delivered as a PDF: %s", (content) => {
    expect(detectPresentationArtifactIntent(content)).toBe(true);
    expect(detectPresentationPdfOutputIntent(content)).toBe(true);
  });

  it.each([
    "Create a PowerPoint deck.",
    "Turn report.pdf into a PowerPoint deck.",
    "Make a slide deck about PDF accessibility.",
    "Create a PDF report.",
    "Summarize the PDF and make slides.",
    "Turn this PDF into a PowerPoint.",
    "Convert the attached PDF to slides.",
    "Make a slide deck on PDF security.",
    "Create a presentation for PDF users.",
    "Make a PowerPoint, not a PDF.",
    "Make slides summarizing what's in the PDF.",
  ])("does not treat a PDF input or non-deck PDF as a PDF deck: %s", (content) => {
    expect(detectPresentationPdfOutputIntent(content)).toBe(false);
  });
});

describe("thread-grounded presentation artifacts", () => {
  it("blocks a missing title when the supplied slides cannot be safely promoted", () => {
    const report = analyzePresentationContentQuality({
      content: "Create a one-slide PowerPoint about release readiness.",
      args: {
        path: "./workspace/goatcitadel_out/release-readiness.pptx",
        slides: [
          {
            title: "Release Readiness",
            bullets: ["Build is green", "Smoke tests passed", "Rollback is documented"],
          },
        ],
      },
    });

    expect(report.passed).toBe(false);
    expect(report.findings).toContain(
      "The deck is missing a specific title for the automatically generated title slide.",
    );
  });

  it("builds only jailed workspace download links and replaces stale sandbox links", () => {
    const workspaceRoot = path.resolve("workspace");
    const artifactPath = path.join(workspaceRoot, "goatcitadel_out", "funny jokes.pptx");
    const downloadHref = buildWorkspaceFileDownloadHref(artifactPath, workspaceRoot);
    const content = mergePresentationArtifactDeliveryContent(
      "Done. [Download](sandbox:/mnt/data/wrong.pptx)",
      {
        toolRunId: "tool-run-download",
        sessionId: "session-download",
        turnId: "turn-download",
        toolName: "presentations.create",
        status: "executed",
        result: { path: artifactPath, bytesWritten: 42, slideCount: 6 },
        startedAt: "2026-08-06T00:00:00.000Z",
        finishedAt: "2026-08-06T00:00:01.000Z",
      },
      { downloadHref },
    );

    expect(downloadHref).toBe("/api/v1/files/download?relativePath=goatcitadel_out%2Ffunny+jokes.pptx");
    expect(content).not.toContain("sandbox:/");
    expect(content).toContain(`[Download the PowerPoint](${downloadHref})`);
    expect(buildWorkspaceFileDownloadHref(path.resolve("..", "deck.pptx"), workspaceRoot)).toBeUndefined();
    expect(
      buildWorkspaceFileDownloadHref(path.join(workspaceRoot, "goatcitadel_out", "notes.txt"), workspaceRoot),
    ).toBe("/api/v1/files/download?relativePath=goatcitadel_out%2Fnotes.txt");
  });

  it("describes a presentations.create PDF as a PDF slide deck", () => {
    const workspaceRoot = path.resolve("workspace");
    const artifactPath = path.join(workspaceRoot, "goatcitadel_out", "tonight.pdf");
    const downloadHref = buildWorkspaceFileDownloadHref(artifactPath, workspaceRoot);
    const run = {
      toolRunId: "tool-run-pdf-deck",
      sessionId: "session-pdf-deck",
      turnId: "turn-pdf-deck",
      toolName: "presentations.create",
      status: "executed" as const,
      args: { path: "./workspace/goatcitadel_out/tonight.pdf", format: "pdf" },
      result: { path: artifactPath, bytesWritten: 42, slideCount: 4, format: "pdf" },
      startedAt: "2026-10-04T00:00:00.000Z",
      finishedAt: "2026-10-04T00:00:01.000Z",
    };

    const delivered = mergePresentationArtifactDeliveryContent("", run, { downloadHref });
    expect(delivered).toContain(`Created the PDF slide deck at \`${artifactPath}\`.`);
    expect(delivered).toContain(`[Download the PDF slide deck](${downloadHref})`);
    expect(delivered).not.toContain("PowerPoint");
    expect(mergeWorkspaceFileDownloadContent("Ready.", run, downloadHref)).toContain(
      `[Download the PDF slide deck](${downloadHref})`,
    );
    expect(
      mergePresentationArtifactDeliveryContent("", { ...run, status: "failed", result: undefined, error: "it failed" }),
    ).toBe("I tried to create the PDF slide deck with `presentations.create`, but it failed.");
  });

  it("upgrades matching legacy sandbox links for governed document writes", () => {
    const workspaceRoot = path.resolve("workspace");
    const artifactPath = path.join(workspaceRoot, "goatcitadel_out", "research brief.docx");
    const toolRun = {
      toolRunId: "tool-run-document-download",
      sessionId: "session-download",
      turnId: "turn-download",
      toolName: "documents.create",
      status: "executed",
      result: { path: artifactPath, bytesWritten: 128 },
      startedAt: "2026-08-06T00:00:00.000Z",
      finishedAt: "2026-08-06T00:00:01.000Z",
    } as const;
    const downloadHref = buildWorkspaceFileDownloadHref(artifactPath, workspaceRoot);

    expect(getExecutedWorkspaceFileWriteReceipt(toolRun)).toEqual({ artifactPath, bytesWritten: 128 });
    expect(
      mergeWorkspaceFileDownloadContent(
        "Done. [Download the document](sandbox:/mnt/data/research%20brief.docx)",
        toolRun,
        downloadHref,
      ),
    ).toBe(`Done. [Download the document](${downloadHref})`);
    expect(
      mergeWorkspaceFileDownloadContent("Done. [Unrelated file](sandbox:/mnt/data/other.docx)", toolRun, downloadHref),
    ).toContain(`[Download the document](${downloadHref})`);
    expect(
      getExecutedWorkspaceFileWriteReceipt({
        ...toolRun,
        status: "failed",
      }),
    ).toBeUndefined();
  });

  it.each(["presentations.create", "documents.create", "artifacts.create", "fs.write"])(
    "recognizes executed %s output as a downloadable file receipt",
    (toolName) => {
      expect(
        getExecutedWorkspaceFileWriteReceipt({
          toolRunId: `tool-run-${toolName}`,
          sessionId: "session-download",
          turnId: "turn-download",
          toolName,
          status: "executed",
          result: { path: path.resolve("workspace", "goatcitadel_out", "output.bin"), bytesWritten: 64 },
          startedAt: "2026-08-06T00:00:00.000Z",
          finishedAt: "2026-08-06T00:00:01.000Z",
        }),
      ).toMatchObject({ bytesWritten: 64 });
    },
  );

  it("builds a subject-specific deck from prior assistant research without visible Cowork copy", () => {
    const historyMessages = [
      { role: "user" as const, content: "What should a 24-year-old and 48-year-old consider when dating?" },
      { role: "assistant" as const, content: research },
      { role: "user" as const, content: "Put all that information into a presentation." },
    ];
    const args = buildSyntheticPresentationCreateArgs({
      sessionId: "session-grounding",
      content: "Put all that information into a presentation.",
      historyMessages,
    });

    expect(args.title).toBe("Dating Across a 24-Year Age Gap");
    expect(args.slides).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: "What Helps" }),
        expect.objectContaining({ title: "Sources" }),
      ]),
    );
    expect((args.slides as Array<Record<string, unknown>>).every((slide) => slide.speakerNotes === undefined)).toBe(
      true,
    );
    expect(JSON.stringify(args)).not.toMatch(/Generated by GoatCitadel Cowork/i);
    expect(JSON.stringify(args)).not.toContain("Grounded in the prior conversation context.");
    expect(
      analyzePresentationContentQuality({
        args,
        content: "Put all that information into a presentation.",
        historyMessages,
      }),
    ).toMatchObject({ passed: true });
  });

  it("blocks prompt echo and generic template copy", () => {
    const historyMessages = [
      { role: "assistant" as const, content: research },
      { role: "user" as const, content: "Put all that information into a presentation." },
    ];
    const report = analyzePresentationContentQuality({
      content: "Put all that information into a presentation.",
      historyMessages,
      args: {
        title: "Presentation",
        slides: [
          {
            title: "Presentation",
            bullets: [
              "Summarizes the requested topic",
              "Keeps the deck concise",
              "Put all that information into a presentation",
            ],
          },
        ],
      },
    });
    expect(report.passed).toBe(false);
    expect(report.findings.join(" ")).toMatch(/generic|repeats|duplicates|grounded/i);
  });

  it("does not mistake a food product dating source URL and temperature values for relationship ages", () => {
    const historyMessages = [
      {
        role: "user" as const,
        content:
          "Research practical, evidence-backed ways for a household to reduce food waste. Organize the findings by measurement, shopping, storage, leftovers, and composting.",
      },
      {
        role: "assistant" as const,
        content: `## Shopping
- Interpret date labels correctly and buy realistic quantities of perishables.
- USDA FSIS, Food Product Dating: https://www.fsis.usda.gov/food-safety/food-product-dating

## Storage
- Keep the refrigerator at 40°F (4°C) and follow food-specific storage guidance.
- Refrigerate perishables within 2 hours, or 1 hour above 90°F (32°C).

## Leftovers
- Label leftovers and use refrigerated leftovers within 3–4 days.

## Composting
- Compost unavoidable scraps after prevention efforts.`,
      },
      { role: "user" as const, content: "Put all that information into a polished presentation." },
    ];

    const args = buildSyntheticPresentationCreateArgs({
      sessionId: "session-food-waste",
      content: "Put all that information into a polished presentation.",
      historyMessages,
    });

    expect(args.title).toBe("Reducing Household Food Waste");
    expect(args.title).not.toMatch(/dating|age gap/i);
    expect(args.slides).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Storage" })]));
    expect(JSON.stringify(args)).toContain("https://www.fsis.usda.gov/food-safety/food-product-dating");
    expect(
      analyzePresentationContentQuality({
        args,
        content: "Put all that information into a polished presentation.",
        historyMessages,
      }),
    ).toMatchObject({ sourceUrlCount: 1, matchedSourceUrlCount: 1 });
  });

  it("preserves long slide bullets for renderer pagination without adding ellipses", () => {
    const longSentence =
      "Avoid discarding food solely because a date has passed. Most date labels indicate quality rather than safety. Consult product-specific guidance when safety is uncertain. " +
      "This additional explanation is intentionally long enough to exceed the presentation bullet limit without ending in a clipped word fragment.";
    const historyMessages = [
      { role: "user" as const, content: "Research practical ways to reduce household food waste." },
      { role: "assistant" as const, content: `## Shopping\n- ${longSentence}` },
      { role: "user" as const, content: "Put all that information into a presentation." },
    ];

    const args = buildSyntheticPresentationCreateArgs({
      sessionId: "session-safe-truncation",
      content: "Put all that information into a presentation.",
      historyMessages,
    });
    const bullet = (args.slides as Array<{ bullets: string[] }>)[0]?.bullets[0];

    expect(bullet).toBeTruthy();
    expect(bullet).toBe(longSentence);
    expect(bullet).not.toMatch(/(?:\.\.\.|…)$/u);
  });

  it("blocks thin generic direct decks while allowing an explicitly requested one-slide brief", () => {
    const generic = analyzePresentationContentQuality({
      content: "Create a presentation about safe daily walking routines.",
      args: {
        title: "Overview",
        slides: [{ title: "Key Points", bullets: ["Walking is useful."] }],
      },
    });
    const boundedSingleSlide = analyzePresentationContentQuality({
      content: "Create one slide about safe daily walking routines.",
      args: {
        title: "A Safe Daily Walking Routine",
        slides: [
          {
            title: "Start Small and Progress Gradually",
            bullets: [
              "Choose a consistent time and comfortable route.",
              "Increase duration gradually and stop when symptoms make activity unsafe.",
            ],
          },
        ],
      },
    });

    expect(generic).toMatchObject({ passed: false });
    expect(generic.findings.join(" ")).toMatch(/generic|enough substantive/i);
    expect(boundedSingleSlide).toMatchObject({ passed: true });
  });
});
