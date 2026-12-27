/** Ignore negative constraints when looking for an affirmative artifact request.
 * In particular, "report the title; do not write memory" is not a file request. */
function artifactRequestProse(content: string): string {
  return content
    .toLowerCase()
    .replace(/\b(?:do\s+not|don't|don’t|never|without|avoid|no)\b[^.;!?\n]*(?:[.;!?]|$)/gu, " ");
}

export function forbidsArtifactWrites(content: string): boolean {
  return (
    /\b(?:do\s+not|don't|don’t|never|without|avoid)\b[^.;!?\n]*\b(?:create|creating|write|writing|save|saving|change|changing|modify|modifying|generate|generating|export|exporting)\b[^.;!?\n]*\b(?:files?|artifacts?|documents?|decks?|pdfs?|docx|pptx)\b/iu.test(
      content,
    ) || /\bno\s+(?:new\s+)?(?:files?|artifacts?|downloads?)\b/iu.test(content)
  );
}

export function detectDocumentArtifactIntent(content: string): boolean {
  if (forbidsArtifactWrites(content)) return false;
  const prose = artifactRequestProse(content);
  if (hasArtifactInspectionOnlyIntent(prose)) return false;
  if (
    /\b(?:directly|only|just)\s+(?:in\s+)?(?:this\s+)?(?:chat|answer|response)\b|\b(?:inline|in[- ]chat)\b/u.test(prose)
  )
    return false;
  // Presentation formats alone are not persistence intent. A document-only
  // format, explicit file delivery, or an output filename is required.
  return artifactRequestObjects(prose).some(
    ({ verb, object }) =>
      /\b(?:docx?|word\s+doc(?:ument)?|pdf|(?:markdown|md|html|csv|json|text|txt)\s+file|downloadable\s+(?:report|document|file)|file|[\w-]+\.(?:md|txt|csv|json|html?))\b/u.test(
        object,
      ) ||
      (/^(?:save|export|download)$/u.test(verb) &&
        /\b(?:report|brief|memo|handout|worksheet|document|markdown|csv|json|html|text)\b/u.test(object)),
  );
}

/** "As a PDF", "a Word document", "prices.csv": files that a note can't be. "This PDF" and "the PDF's main points" only name the source. */
const OTHER_FILE_RE =
  /\b(?:(?:create|export|generate|make)\s+(?:the\s+)?|(?:an?|as|into|to)\s+)(?:(?!(?:my|notes?|the|this)\b)[\w-]+\s+){0,2}(?:[\w-]+\.)?(?:csv|docx?|excel|html?|json|pdfs?|spreadsheet|word\s+doc(?:ument)?|xlsx?)\b/u;

/** Whether text added to a note is the document that was asked for. */
export function acceptsNoteAsDocument(content: string): boolean {
  return !detectPresentationArtifactIntent(content) && !OTHER_FILE_RE.test(artifactRequestProse(content));
}

export function detectPresentationArtifactIntent(content: string): boolean {
  if (forbidsArtifactWrites(content)) return false;
  const prose = artifactRequestProse(content);
  if (hasArtifactInspectionOnlyIntent(prose)) return false;
  if (
    /\b(?:outline|slide\s+titles?|talking\s+points?)\b/u.test(prose) &&
    !/\b(?:file|download|pptx|powerpoint|export|save)\b/u.test(prose)
  )
    return false;
  return artifactRequestObjects(prose).some(({ object }) =>
    PRESENTATION_RE.test(withoutMentionedPresentations(object)),
  );
}

const PRESENTATION = "(?:power\\s?point|pptx?|(?:slide|pitch|investor|presentation)\\s+deck|slides?|presentation)\\b";
const PRESENTATION_RE = new RegExp(`\\b${PRESENTATION}`, "u");
/** Up to two describing words: "your sales presentation". */
const DESCRIPTION = "(?:(?!(?:an?|as|in|into|to|and|or|with)\\b)\\w[\\w-]*\\s+){0,2}";
/** A particular presentation, with the word before it: "to my presentation", "Monday's slides". */
const PARTICULAR_PRESENTATION_RE = new RegExp(
  `(?<=(\\S+)\\s+)(?:my|our|the|your|their|his|her|its|this|that|these|those|[\\w-]+['’]s)\\s+${DESCRIPTION}${PRESENTATION}`,
  "gu",
);
const FOR_A_PRESENTATION_RE = new RegExp(
  `(?<![\\w-])(?:for|before|after|during)\\s+an?\\s+${DESCRIPTION}${PRESENTATION}`,
  "gu",
);
/** Words that say nothing about what the presentation is for: "create only the slides", "me just the slides". */
const FILLER_RE = /(?<![\w-])(?:just|only|please|now|simply)\s+/gu;
/** Words that lead to the thing being made ("make me the slides", "an agenda and the slides", "put it into the deck"). */
const LEADS_TO_OUTPUT_RE =
  /(?:^(?:me|us|and|or|plus|both|all|also|then|together|up|out|share|send|design|finish|as|in|into|onto)|[,:&+-])$/u;

/** Leaves out presentations that are only what the request is about: "an email inviting my team to my presentation". */
function withoutMentionedPresentations(object: string): string {
  return object
    .replace(FILLER_RE, " ")
    .replace(PARTICULAR_PRESENTATION_RE, (phrase, before: string) => (LEADS_TO_OUTPUT_RE.test(before) ? phrase : " "))
    .replace(FOR_A_PRESENTATION_RE, " ");
}

/** "Put it in a deck, saved as a PDF": a presentation whose requested output
 * format is PDF. A PDF named as the source ("turn this PDF into slides",
 * "turn report.pdf into slides"), the topic ("a deck on PDF security"), or a
 * rejected format ("a PowerPoint, not a PDF") is not the output format. */
export function detectPresentationPdfOutputIntent(content: string): boolean {
  if (!detectPresentationArtifactIntent(content)) return false;
  const prose = stripArtifactFileNames(artifactRequestProse(content));
  if (/\b(?:not|instead\s+of|rather\s+than)\s+(?:as\s+|in\s+)?(?:an?\s+)?pdfs?\b/u.test(prose)) return false;
  return artifactRequestObjects(prose).some(({ object }) =>
    /\b(?:as|to|in|into)\s+(?:an?\s+)?pdfs?\b|\bpdf\s+format\b/u.test(object),
  );
}

function artifactRequestObjects(prose: string): Array<{ verb: string; object: string }> {
  // Input names in "write a summary of report.pdf" describe the source. Check
  // the requested output before its subject/source phrase, while permitting
  // another explicit creation request later in the same sentence.
  return [
    ...prose.matchAll(
      /\b(create|make|build|generate|put|turn|convert|export|save|write|produce|deliver|present|download)\b/gu,
    ),
  ].map((match) => ({
    verb: match[1]!,
    object:
      prose
        .slice(match.index! + match[0].length)
        .split(/[;!?\n]|\.(?:\s|$)|\b(?:about|from|based on|using|of)\b/u)[0] ?? "",
  }));
}

/** File formats and names identify inputs as well as outputs. An inspection
 * request alone must not synthesize a file-writing tool or artifact obligation. */
export function hasArtifactInspectionOnlyIntent(content: string): boolean {
  const prose = stripArtifactFileNames(content.toLowerCase());
  const inspection =
    /\b(?:read|inspect|review|summari[sz]e|explain|analy[sz]e|compare|describe|check|parse|validate|open)\b/u.test(
      prose,
    );
  const creation = /\b(?:create|make|build|generate|put|turn|convert|export|save|write|produce|deliver|format)\b/u.test(
    prose,
  );
  return inspection && !creation;
}

function stripArtifactFileNames(prose: string): string {
  return prose
    .replace(/(["'`])[^"'`\r\n]*\.(?:pdf|docx?|pptx?|txt|md|markdown|csv|json|html?)\1/gu, " ")
    .replace(/\S+/gu, (token) =>
      /\.(?:pdf|docx?|pptx?|txt|md|markdown|csv|json|html?)(?=$|[.,;:!?)\]])/u.test(token) ? " " : token,
    );
}
