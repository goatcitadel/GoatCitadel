import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkFile,
  countLiveRegions,
  countSemanticRatchets,
  findUnguardedLinkHandlers,
} from "./check-mission-control-next-cockpit-semantics.mjs";

describe("names, Callout regions and phone inputs (GL-L01, GL-R01)", () => {
  it("flags an aria-label that does not start with the element's literal visible text", () => {
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", '<button aria-label="Search commands">Search<kbd>K</kbd></button>'), {});
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", '<button aria-label="Open the palette">Search</button>'), {
      "label-in-name": 1,
    });
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", '<button aria-label="Open"><span aria-hidden="true">Icon</span> Search</button>'), {
      "label-in-name": 1,
    });
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", "<button aria-label='Open palette'>Search</button>"), {
      "label-in-name": 1,
    });
    assert.deepEqual(
      countSemanticRatchets("areas/x/X.tsx", "<label>Kind<select aria-label='Filter by kind'/></label>"),
      { "label-in-name": 1 },
    );
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", '<label><input aria-label="Other"/>Name</label>'), {
      "label-in-name": 1,
    });
    // An arrow handler before the label doesn't end the tag.
    assert.deepEqual(
      countSemanticRatchets("areas/x/X.tsx", '<button onClick={() => go()} aria-label="Open the palette">Search</button>'),
      { "label-in-name": 1 },
    );
    assert.deepEqual(
      countSemanticRatchets("areas/x/X.tsx", '<button onClick={() => go()} aria-label="Search commands">Search</button>'),
      {},
    );
    // A control inside a visible <label> is named by it; an aria-label that disagrees overrides the visible name.
    assert.deepEqual(
      countSemanticRatchets("areas/x/X.tsx", '<label>Kind<select aria-label="Filter by kind"><option /></select></label>'),
      { "label-in-name": 1 },
    );
    assert.deepEqual(
      countSemanticRatchets("areas/x/X.tsx", '<label>Kind<select aria-label="Kind of record"><option /></select></label>'),
      {},
    );
  });

  it("ignores accessibility attributes that appear only in comments or strings", () => {
    const source = [
      '// <button aria-label="Open">Search</button>',
      'const example = \'<label>Kind<select aria-label="Filter"/></label>\';',
    ].join("\n");
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", source), {});
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", '<button aria-label={"Open"}>Search</button>'), {
      "label-in-name": 1,
    });
  });

  it("counts Callout without announce={false} as a live region", () => {
    assert.equal(countLiveRegions('<Callout tone="info">Saved.</Callout>'), 1);
    assert.equal(countLiveRegions('<Callout tone="info" announce={false}>Read me.</Callout>'), 0);
    assert.equal(countLiveRegions('<><Callout announce={(false)}/><p aria-live={"off" as const} role="alert"/></>'), 0);
  });

  it("flags aria-label on div, span or p without a role", () => {
    for (const tag of ["div", "span", "p"]) {
      assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", `<${tag} aria-label="Run summary">…</${tag}>`), {
        "aria-label-no-role": 1,
      });
      assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", `<${tag} role="group" aria-label="Run summary">…</${tag}>`), {});
    }
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", '<div role = "group" aria-label="Summary"/>'), {});
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", '<section aria-label="Run summary">…</section>'), {});
  });

  it("flags inputs without cockpitInputClass or text-md below sm (iOS zoom)", () => {
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", "<input className='text-sm'/>"), { "phone-input-size": 1 });
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", '<input className={cn("border", compact && "text-sm")}/>'), {
      "phone-input-size": 1,
    });
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", '<input type = "checkbox" className="text-sm"/>'), {});
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", '<input className="rounded-md border px-2 text-sm" />'), {
      "phone-input-size": 1,
    });
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", "<input className={cockpitInputClass} />"), {});
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", '<input className="text-md sm:text-sm" />'), {});
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", '<input type="checkbox" className="size-4 text-sm" />'), {});
    // iOS zooms selects and text areas too.
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", '<select className="min-h-10 rounded-md px-2 text-sm">'), {
      "phone-input-size": 1,
    });
    assert.deepEqual(countSemanticRatchets("areas/x/X.tsx", '<textarea className="w-full text-xs" />'), {
      "phone-input-size": 1,
    });
  });
});

describe("cockpit semantics guard", () => {
  it("keeps EmptyState and Callout off live regions and prefixes", () => {
    assert.deepEqual(checkFile("ui/EmptyState.tsx", '<section role="status"><h2>Empty</h2></section>'), [
      "ui/EmptyState.tsx: EmptyState must not be a live region",
    ]);
    assert.deepEqual(checkFile("ui/EmptyState.tsx", '<section role="group"/>'), []);
    assert.deepEqual(checkFile("ui/EmptyState.tsx", '<section aria-live="polite"/>'), [
      "ui/EmptyState.tsx: EmptyState must not be a live region",
    ]);
    const prefixed = '<strong>{"Problem: "}</strong>';
    assert.deepEqual(checkFile("ui/EmptyState.tsx", prefixed), [
      'ui/EmptyState.tsx: no "Problem:"-style prefixes',
    ]);
    assert.deepEqual(checkFile("areas/work/WorkBoard.tsx", prefixed), []);
    assert.deepEqual(checkFile("ui/Callout.tsx", prefixed), [
      'ui/Callout.tsx: no "Problem:"-style prefixes',
    ]);
    assert.deepEqual(checkFile("ui/Callout.tsx", '<div role={live ? "alert" : undefined}>{children}</div>'), []);
    assert.deepEqual(checkFile("ui/Callout.tsx", '<div role="alert"/>'), [
      "ui/Callout.tsx: Callout must respect its announcement control",
    ]);
  });

  it("counts every live-region form", () => {
    assert.equal(
      countLiveRegions('<p role="status"/><p role="alert"/><p aria-live="polite"/><p role={x ? "alert" : "status"}/>'),
      4,
    );
    assert.equal(countLiveRegions('<p role="group"/>'), 0);
    assert.equal(countLiveRegions('<p role = "alert"/>'), 1);
    assert.equal(countLiveRegions("<p role={mode === 'alert' ? 'group' : undefined}/>"), 0);
    assert.equal(
      countLiveRegions('<p role="status" aria-live="polite"/><p aria-live="off"/><p role="alert" aria-live="off"/>'),
      1,
    );
  });

  it("allows layer-level z-index only in layer owners", () => {
    for (const layer of [40, 45, 55, 75, 99, 100]) {
      assert.deepEqual(checkFile("areas/work/WorkBoard.tsx", `<div className="sm:z-${layer}"/>`), [
        "areas/work/WorkBoard.tsx:1: layer z-index outside a layer owner",
      ]);
    }
    assert.deepEqual(checkFile("areas/work/WorkBoard.tsx", '<div className="z-39"/>'), []);
    assert.deepEqual(checkFile("ui/Tooltip.tsx", '<div className="z-60 rounded-sm"/>'), []);
    assert.deepEqual(checkFile("areas/work/WorkBoard.tsx", '<div className="fixed z-50 inset-0"/>'), [
      "areas/work/WorkBoard.tsx:1: layer z-index outside a layer owner",
    ]);
    assert.deepEqual(checkFile("areas/chat/ChatTranscript.tsx", '<div className="sticky z-10"/>'), []);
    assert.deepEqual(checkFile("areas/work/WorkBoard.tsx", '// Dialog uses "z-50"\nconst example = "z-40";'), []);
    assert.deepEqual(checkFile("areas/work/WorkBoard.tsx", '<div\n className={cn(condition && "z-45")}/>'), [
      "areas/work/WorkBoard.tsx:2: layer z-index outside a layer owner",
    ]);
  });

  it("requires isModifiedClick when a new file intercepts link clicks", () => {
    const intercepting = '<a href="/work" onClick={(event) => { event.preventDefault(); go(); }}>Work</a>';
    assert.deepEqual(checkFile("areas/inbox/NewLink.tsx", intercepting), [
      "areas/inbox/NewLink.tsx:1: intercepts clicks on a link without isModifiedClick",
    ]);
    const guarded =
      '<a href="/work" onClick={(event) => { if (isModifiedClick(event)) return; event.preventDefault(); }}>Work</a>';
    assert.deepEqual(checkFile("areas/inbox/NewLink.tsx", guarded), []);
    const reversed =
      '<a href="/work" onClick={(event) => { event.preventDefault(); if (isModifiedClick(event)) return; }}>Work</a>';
    const commentOnly =
      '<a href="/work" onClick={(event) => { /* if (isModifiedClick(event)) return; */ event.preventDefault(); }}>Work</a>';
    assert.deepEqual(findUnguardedLinkHandlers(reversed), [1]);
    assert.deepEqual(findUnguardedLinkHandlers(commentOnly), [1]);
    const nested =
      '<a href="/work" onClick={(event) => { const unused = () => event.preventDefault(); if (isModifiedClick(event)) return; event.preventDefault(); }}>Work</a>';
    assert.deepEqual(findUnguardedLinkHandlers(nested), []);
    const inverse = '<a href="/work" onClick={(event) => { if (!isModifiedClick(event)) { event.preventDefault(); go(); } }}>Work</a>';
    const unsafeElse = '<a href="/work" onClick={(event) => { if (!isModifiedClick(event)) { go(); } else { event.preventDefault(); } }}>Work</a>';
    assert.deepEqual(findUnguardedLinkHandlers(inverse), []);
    assert.deepEqual(findUnguardedLinkHandlers(unsafeElse), [1]);
    const unrelated = '<a href="/work" onClick={(event) => { otherEvent.preventDefault(); go(event); }}>Work</a>';
    assert.deepEqual(findUnguardedLinkHandlers(unrelated), []);
    const loggedExit =
      '<a href="/work" onClick={(event) => { if (isModifiedClick(event)) { log(event); return; } event.preventDefault(); }}>Work</a>';
    assert.deepEqual(findUnguardedLinkHandlers(loggedExit), []);
    const nestedExit = '<a href="/work" onClick={(event) => { if (canNavigate) { if (isModifiedClick(event)) return; event.preventDefault(); } }}>Work</a>';
    assert.deepEqual(findUnguardedLinkHandlers(nestedExit), []);
  });

  it("resolves identically named handlers inside their own component scopes", () => {
    const source = [
      'function Safe() {',
      '  const open = (event) => { if (isModifiedClick(event)) return; event.preventDefault(); };',
      '  return <a href="/safe" onClick={open}>Safe</a>;',
      '}',
      'function Unsafe() {',
      '  const open = (event) => { event.preventDefault(); };',
      '  return <a href="/unsafe" onClick={open}>Unsafe</a>;',
      '}',
    ].join("\n");
    assert.deepEqual(findUnguardedLinkHandlers(source), [7]);
  });

  it("honors parameter and value shadowing and checks block-local link handlers", () => {
    const source = [
      'const open = (event) => event.preventDefault();',
      'function Parameter(open) {',
      '  return <a href="/parameter" onClick={open}/>;',
      '}',
      'function Value() {',
      '  const open = undefined;',
      '  return <a href="/value" onClick={open}/>;',
      '}',
      'function Block() {',
      '  { const open = (event) => { if (isModifiedClick(event)) return; event.preventDefault(); };',
      '    const link = <a href="/safe-block" onClick={open}/>;',
      '  }',
      '  { const open = (event) => event.preventDefault();',
      '    return <a href="/block" onClick={open}/>;',
      '  }',
      '}',
      '<a href="/outer" onClick={open}/>;',
    ].join("\n");
    assert.deepEqual(findUnguardedLinkHandlers(source), [14, 17]);
  });

  it("checks only the conditional cancellation path for a modified click", () => {
    const safeAnd = '<a href="/a" onClick={event => !isModifiedClick(event) && event.preventDefault()}/>';
    const safeOr = '<a href="/b" onClick={event => isModifiedClick(event) || event.preventDefault()}/>';
    const unsafeAnd = '<a href="/c" onClick={event => isModifiedClick(event) && event.preventDefault()}/>';
    const safeTernary = '<a href="/d" onClick={event => isModifiedClick(event) ? undefined : event.preventDefault()}/>';
    const unsafeTernary = '<a href="/e" onClick={event => isModifiedClick(event) ? event.preventDefault() : undefined}/>';
    assert.deepEqual(findUnguardedLinkHandlers([safeAnd, safeOr, unsafeAnd, safeTernary, unsafeTernary].join("\n")), [3, 5]);
  });

  it("unwraps named handlers before checking their lexical binding", () => {
    const source = [
      'const open = (event) => event.preventDefault();',
      '<a href="/a" onClick={(open)}/>;',
      '<a href="/b" onClick={open as React.MouseEventHandler<HTMLAnchorElement>}/>;',
    ].join("\n");
    assert.deepEqual(findUnguardedLinkHandlers(source), [2, 3]);
  });

  it("checks memoized link handlers for cancellation", () => {
    const source = [
      'const open = useCallback((event) => event.preventDefault(), []);',
      'const safe = React.useCallback((event) => { if (isModifiedClick(event)) return; event.preventDefault(); }, []);',
      '<a href="/open" onClick={open}/>;',
      '<a href="/safe" onClick={safe}/>;',
    ].join("\n");
    assert.deepEqual(findUnguardedLinkHandlers(source), [3]);
  });

  it("checks every link handler on its own, inline or named", () => {
    const source = [
      'const open = (event) => { if (isModifiedClick(event)) return; event.preventDefault(); go("/a"); };',
      'const jump = (event) => { event.preventDefault(); go("/b"); };',
      '<a href="/a" onClick={open}>A</a>',
      '<a href="/b" onClick={jump}>B</a>',
      '<a href="/c" onClick={(event) => { event.preventDefault(); go("/c"); }}>C</a>',
      '<button type="button" onClick={(event) => { event.preventDefault(); save(); }}>Save</button>',
    ].join("\n");
    assert.deepEqual(findUnguardedLinkHandlers(source), [4, 5]);
  });
});
