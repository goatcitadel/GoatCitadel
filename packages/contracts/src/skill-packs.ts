/**
 * Skill packs shipped in the repository under `skills/import-packs/<packId>`. They are not loaded as
 * skills: an operator brings one in through Skill Hub source review, then installs and activates it
 * through the usual approvals. The Gateway resolves each id to its own directory; callers never
 * supply a path.
 */
export interface ShippedSkillPack {
  packId: string;
  label: string;
  summary: string;
  /** The command-line program the operator installs and signs in to, outside GoatCitadel. */
  requiresCli?: string;
  setupUrl?: string;
  /** Programs the operator may need for this pack. Setup stays outside GoatCitadel. */
  requirements?: readonly { label: string; setupUrl?: string }[];
  upstream: string;
  license: string;
}

// Google CLI/OAuth skills (OpenClaw `gog`) are not shipped: native Google sign-in covers Google Workspace,
// and no CLI skill ships for a natively integrated service. The `google_cli_oauth` admission rule stays.
export const SHIPPED_SKILL_PACKS: readonly ShippedSkillPack[] = [
  {
    packId: "himalaya",
    label: "Email over IMAP/SMTP (Himalaya)",
    summary: "Read, search, organise and send mail for any IMAP/SMTP account.",
    requiresCli: "himalaya",
    setupUrl: "https://github.com/pimalaya/himalaya",
    upstream: "OpenClaw skills/himalaya",
    license: "MIT",
  },
  {
    packId: "github-cli",
    label: "GitHub (gh CLI)",
    summary: "Issues, pull requests, checks, runs and the GitHub API through gh.",
    requiresCli: "gh",
    setupUrl: "https://cli.github.com",
    upstream: "OpenClaw skills/github",
    license: "MIT",
  },
  {
    packId: "one-three-one-rule",
    label: "One-three-one rule",
    summary: "Frame a decision as one problem, three options, and one recommendation.",
    upstream: "Hermes Agent optional-skills/communication/one-three-one-rule",
    license: "MIT",
  },
  {
    packId: "decision-questionnaire",
    label: "Decision questionnaire",
    summary: "Resolve an underspecified decision with a short, progressive questionnaire.",
    upstream: "Hermes Agent optional-skills/productivity/decision-questionnaire",
    license: "MIT",
  },
  {
    packId: "creative-ideation",
    label: "Creative ideation",
    summary: "Generate distinct ideas using reframing, combination, and constraint changes.",
    upstream: "Hermes Agent optional-skills/creative/creative-ideation",
    license: "MIT",
  },
  {
    packId: "simple-english",
    label: "Simple English",
    summary: "Rewrite instructions in plain English with short, precise steps.",
    upstream: "Hermes Agent optional-skills/creative/simple-english",
    license: "MIT",
  },
  {
    packId: "excalidraw",
    label: "Excalidraw",
    summary: "Create an editable local Excalidraw diagram from a small set of related ideas.",
    upstream: "Hermes Agent optional-skills/creative/excalidraw",
    license: "MIT",
  },
  {
    packId: "concept-diagrams",
    label: "Concept diagrams",
    summary: "Plan and draw a legible SVG explanation of a concept or process.",
    upstream: "Hermes Agent optional-skills/creative/concept-diagrams",
    license: "MIT",
  },
  {
    packId: "architecture-diagram",
    label: "Architecture diagrams",
    summary: "Turn a system description into architecture diagrams with explicit boundaries.",
    upstream: "Hermes Agent skills/creative/architecture-diagram",
    license: "MIT",
  },
  {
    packId: "code-wiki",
    label: "Code wiki",
    summary: "Produce source-linked documentation for the structure and behavior of a repository.",
    upstream: "Hermes Agent optional-skills/software-development/code-wiki",
    license: "MIT",
  },
  {
    packId: "pr-lens",
    label: "PR lens",
    summary: "Summarize a code diff as a sequence of reviewable visual steps.",
    upstream: "Hermes Agent optional-skills/software-development/pr-lens",
    license: "MIT",
  },
  {
    packId: "ast-grep",
    label: "ast-grep",
    summary: "Search source by syntax shape and preview matching structural edits.",
    requirements: [{ label: "ast-grep (sg)", setupUrl: "https://ast-grep.github.io/" }],
    upstream: "Hermes Agent optional-skills/software-development/ast-grep",
    license: "MIT",
  },
  {
    packId: "node-inspect-debugger",
    label: "Node Inspector",
    summary: "Diagnose an operator-owned local Node process using the Node Inspector.",
    requirements: [{ label: "Node.js", setupUrl: "https://nodejs.org/" }],
    upstream: "Hermes Agent optional-skills/software-development/node-inspect-debugger",
    license: "MIT",
  },
  {
    packId: "python-debugpy",
    label: "Python debugpy",
    summary: "Diagnose Python behavior in an operator-owned local debug session.",
    requirements: [
      { label: "Python", setupUrl: "https://www.python.org/" },
      { label: "debugpy", setupUrl: "https://github.com/microsoft/debugpy" },
    ],
    upstream: "Hermes Agent optional-skills/software-development/python-debugpy",
    license: "MIT",
  },
  {
    packId: "rest-graphql-debug",
    label: "REST and GraphQL debugging",
    summary: "Diagnose an authorized API request from its schema, response, and logs.",
    requirements: [{ label: "curl", setupUrl: "https://curl.se/" }],
    upstream: "Hermes Agent optional-skills/software-development/rest-graphql-debug",
    license: "MIT",
  },
  {
    packId: "spike",
    label: "Spike",
    summary: "Run a disposable experiment to resolve one implementation uncertainty.",
    upstream: "Hermes Agent skills/software-development/spike",
    license: "MIT",
  },
  {
    packId: "adversarial-ux-test",
    label: "Adversarial UX testing",
    summary: "Explore a user-facing flow for confusing states, navigation, and recovery.",
    upstream: "Hermes Agent optional-skills/dogfood/adversarial-ux-test",
    license: "MIT",
  },
  {
    packId: "excel-author",
    label: "Excel author",
    summary: "Plan auditable spreadsheets with clear inputs, formulas, and checks.",
    requirements: [
      { label: "Python", setupUrl: "https://www.python.org/" },
      { label: "openpyxl", setupUrl: "https://openpyxl.readthedocs.io/" },
    ],
    upstream: "Hermes Agent optional-skills/finance/excel-author",
    license: "Apache-2.0",
  },
];

export function findShippedSkillPack(packId: string): ShippedSkillPack | undefined {
  return SHIPPED_SKILL_PACKS.find((pack) => pack.packId === packId);
}
