/**
 * The current tab in an area's navigation (a page inside a tab passes its tab's address): a tab link on wider screens, or the phone section picker
 * (`OverflowTabs` swaps the tab strip for a select when an area has many views) with that view selected.
 */
function currentAreaViewSelector(label, href) {
  return `nav[aria-label="${label}"] a[aria-current="page"][href="${href}"], nav[aria-label="${label}"] select:has(option:checked[value="${href}"])`;
}

const librarySection = (href) => currentAreaViewSelector("Library sections", `${href}?shell=cockpit`);

/** The link back to the page that lists this one, for a page with no current tab: words on wider screens, an arrow on the phone. */
function backToSelector(label) {
  return `#main-content a:has-text("Back to ${label}"), a[aria-label="Back to ${label}"]`;
}

/** Additive cockpit captures. These never reuse a classic route's PNG slug. */
export const COCKPIT_VISUAL_MANIFEST = [
  {
    slug: "cockpit-chat",
    href: "/chat",
    shell: "cockpit",
    fixtureSessionKey: "approval",
    readySelector: 'section[aria-label="Chat"] [aria-label="Messages"]',
    // A following transcript opens at its newest turn; never capture it mid-pin.
    readyAtLatest: true,
  },
  // The Chat Code Mode card: waiting with Code Mode on, waiting with it off (one click turns it on and runs), and ran.
  // The visual lane pins the readiness read per state; the pending and enable captures share one seeded request.
  ...[
    ["pending", "codeModePending"],
    ["enable", "codeModePending"],
    ["done", "codeModeRan"],
  ].map(([state, fixtureSessionKey]) => ({
    slug: `cockpit-chat-code-mode-card-${state}`,
    href: "/chat",
    shell: "cockpit",
    fixtureSessionKey,
    readySelector: 'section[aria-label="Chat"] [aria-label="Messages"]',
    readyAtLatest: true,
    visualState: `code-mode-${state}`,
  })),
  { slug: "cockpit-inbox", href: "/inbox", shell: "cockpit", readyText: "Inbox" },
  ...[
    ["board", "/work", "Board"],
    ["history", "/work/history", "History"],
    ["schedules", "/work/schedules", "Schedules"],
  ].map(([slug, href, readyText]) => ({
    slug: `cockpit-work-${slug}`,
    href,
    shell: "cockpit",
    readyText,
    readySelector: currentAreaViewSelector("Work views", href),
  })),
  ...[
    ["capabilities", "/library/shared", "Suggested skills and tools", backToSelector("Agents")],
    ["memory", "/library/memory", "Memory"],
    ["notes", "/library/notes", "Notes", librarySection("/library/files")],
    ["files", "/library/files", "Files"],
    ["artifacts", "/library/artifacts", "Artifacts", librarySection("/library/files")],
    ["prompt-packs", "/library/prompt-packs", "Prompt packs", backToSelector("Agents")],
  ].map(([slug, href, readyText, readySelector = librarySection(href)]) => ({
    slug: `cockpit-library-${slug}`,
    href,
    shell: "cockpit",
    readyText,
    readySelector,
  })),
  ...[
    ["health", "/system", "Health"],
    ["spend", "/system/spend", "Spend"],
    ["quality", "/system/quality", "Quality", "/system/diagnostics"],
    ["diagnostics", "/system/diagnostics", "Diagnostics"],
    ["activity", "/system/activity", "Activity log"],
    ["dashboards", "/system/dashboards", "Dashboards", "/system"],
  ].map(([slug, href, readyText, tabHref = href]) => ({
    slug: `cockpit-system-${slug}`,
    href,
    shell: "cockpit",
    readyText,
    readySelector: currentAreaViewSelector("System views", tabHref),
  })),
  // These pages print "Loading…" as plain text, not a status region, so wait for a section only loaded data renders.
  {
    slug: "cockpit-system-runtime",
    href: "/system/runtime",
    shell: "cockpit",
    readyText: "Runtime",
    readySelector: "#main-content #runtime-integrations",
  },
  {
    slug: "cockpit-system-spend-details",
    href: "/system/spend/details",
    shell: "cockpit",
    readyText: "Spend details",
    readySelector: '#main-content [role="group"][aria-label="Time window"]',
  },
  // Connections is not here: #655 retired that page and redirects its address to Capabilities.
  ...["General", "Models", "Safety", "Citadel", "Access", "Advanced"].map((label) => ({
    slug: `cockpit-settings-${label.toLowerCase()}`,
    href: `/settings/${label.toLowerCase()}`,
    shell: "cockpit",
    // Each Settings page titles itself with its own name ("General", "Models"…); "Settings" is only the search title.
    readyText: label,
    readySelector: `#main-content section[aria-label="${label}"]:not([hidden])`,
  })),
  {
    slug: "cockpit-first-run",
    href: "/settings/first-run",
    shell: "cockpit",
    fullscreen: true,
    readyText: "Get started",
    readySelector: 'nav[aria-label="Setup steps"]',
  },
  {
    slug: "cockpit-gallery",
    href: "/__gallery",
    shell: "cockpit",
    readyText: "Cockpit components",
    readySelector: '[data-cockpit-gallery="true"]',
  },
];
