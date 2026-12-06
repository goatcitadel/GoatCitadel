import { describe, expect, it } from "vitest";
import {
  extractExternalResearchSubject,
  hasExternalResearchIntent,
  hasLiveDataIntent,
  hasLiveDataKeywords,
  hasNamedLocalResearchLocation,
  hasResearchListIntent,
} from "./live-data-detect.js";

describe("live data detection", () => {
  const marketResearchDeckRequest =
    "Can you please do some market research on CCGs and what makes each one unique and better than the competition? Please put it into a powerpoint deck.";

  it("treats explicit browser tool instructions as web lookup intent", () => {
    expect(hasLiveDataKeywords("Use browser.search to verify the latest package versions.")).toBe(true);
    expect(hasLiveDataKeywords("Open the release page with browser.navigate and compare it.")).toBe(true);
  });

  it("does not treat code-like price identifiers as live-data intent", () => {
    expect(hasLiveDataKeywords("Design test cases for calculateDiscount(price, customerTier, couponCode).")).toBe(
      false,
    );
    expect(hasLiveDataKeywords("Implement validatePrice(price: number) and handle negative values.")).toBe(false);
  });

  it("still detects real price lookups that need current data", () => {
    expect(hasLiveDataKeywords("What's the current price of bitcoin?")).toBe(true);
    expect(hasLiveDataKeywords("Compare the latest price of ETH and BTC.")).toBe(true);
  });

  it("detects public storefront lookups and leaves signed-in account tasks out of public search routing", () => {
    expect(hasLiveDataKeywords("Look up gift ideas for a toddler and find a good match on Amazon.")).toBe(true);
    expect(hasLiveDataKeywords("Find the wooden stacking toy on Etsy.")).toBe(true);
    expect(hasLiveDataKeywords("Find my order on Amazon.")).toBe(false);
    expect(hasLiveDataKeywords("Look up the toys in my cart on Amazon.")).toBe(false);
  });

  it("does not treat recently changed repo context as live-data intent", () => {
    expect(hasLiveDataKeywords("One config file was recently changed and tests failed.")).toBe(false);
    expect(hasLiveDataKeywords("Plan tests for recently added repo functionality.")).toBe(false);
  });

  it("still requires stronger currentness context for recency phrasing", () => {
    expect(hasLiveDataKeywords("What are the latest news headlines today?")).toBe(true);
    expect(hasLiveDataKeywords("What are the Latest weather alerts?")).toBe(true);
    expect(hasLiveDataKeywords("Show me recently released games this month.")).toBe(true);
  });

  it("does not treat non-web uncertainty phrasing with right now as live-data intent", () => {
    expect(
      hasLiveDataKeywords(
        "Without assuming tool access, explain what to do when two docs appear to conflict and you cannot verify which one is authoritative right now.",
      ),
    ).toBe(false);
  });

  it("detects local multi-entity lookup requests as live research", () => {
    const request =
      "Find boardgame and tabletop game stores within 10 miles of 91303 and list store, address, hours, and email address.";
    expect(hasResearchListIntent(request)).toBe(true);
    expect(hasLiveDataKeywords(request)).toBe(true);
  });

  it("treats reviewed nearby performers and services as live research", () => {
    const request = "please do some research into clowns near me and the funniest best reviewed clowns";
    expect(hasResearchListIntent(request)).toBe(true);
    expect(hasLiveDataIntent(request)).toBe(true);
    expect(hasResearchListIntent("Find the best reviewed plumbers near me.")).toBe(true);
    expect(hasResearchListIntent("Best reviewed clowns in Los Angeles, CA")).toBe(true);
    expect(hasResearchListIntent("Best reviewed clowns near San Francisco")).toBe(true);
    expect(hasResearchListIntent("Best reviewed practices in React")).toBe(false);
    expect(hasResearchListIntent("Explain how review ratings work.")).toBe(false);
  });

  it("reads everyday review wording and a qualified city as local research", () => {
    expect(hasResearchListIntent("Find three well-reviewed Thai restaurants near downtown Portland.")).toBe(true);
    expect(hasResearchListIntent("Highly rated coffee shops in central Seattle")).toBe(true);
    expect(hasResearchListIntent("Restaurants with good reviews in Denver")).toBe(true);
    expect(hasLiveDataKeywords("Find three well-reviewed Thai restaurants near downtown Portland.")).toBe(true);
    // Past experiences and advice are not lookups.
    expect(hasResearchListIntent("I ate at restaurants in Paris last summer.")).toBe(false);
    expect(hasResearchListIntent("Write a well-reviewed essay about downtown design.")).toBe(false);
  });

  it("detects delegated Cowork prompts from parent and current-step objectives", () => {
    expect(
      hasLiveDataIntent(
        [
          "Delegated role: Reviewer",
          "Parent objective: Find boardgame stores within 10 miles of 91303 with address, hours, and email.",
          "Current step objective: Verify missing hours and official contact details.",
        ].join("\n"),
      ),
    ).toBe(true);
  });

  it("detects explicit external research actions without treating passive research references as web intent", () => {
    expect(
      hasExternalResearchIntent(
        "Please do some research on funny jokes and put together a PowerPoint presentation on it.",
      ),
    ).toBe(true);
    expect(hasExternalResearchIntent("Conduct research into PostgreSQL checkpoint behavior.")).toBe(true);
    expect(hasExternalResearchIntent("Conduct market research into CCG competitors.")).toBe(true);
    expect(
      hasExternalResearchIntent("Please do some deep research into the best things to include in an agentic harness."),
    ).toBe(true);
    expect(hasExternalResearchIntent(marketResearchDeckRequest)).toBe(true);
    expect(hasExternalResearchIntent("Please research whether the claim is supported by reliable sources.")).toBe(true);

    expect(hasExternalResearchIntent("Summarize my research notes into a presentation.")).toBe(false);
    expect(hasExternalResearchIntent("Summarize my market research notes into a presentation.")).toBe(false);
    expect(hasExternalResearchIntent("The research section is already included below.")).toBe(false);
    expect(hasExternalResearchIntent("Rewrite this market research paragraph.")).toBe(false);
    expect(hasExternalResearchIntent("I already did some market research on CCGs; turn those notes into a deck.")).toBe(
      false,
    );
    expect(hasExternalResearchIntent("Rewrite this paragraph about research methods.")).toBe(false);
  });

  it("keeps presentation delivery wording out of the research subject", () => {
    expect(
      extractExternalResearchSubject("i want you to research the funniest jokes and then present them in a powerpoint"),
    ).toBe("the funniest jokes");
    expect(extractExternalResearchSubject("Research the launch results, then present them as a slide deck.")).toBe(
      "the launch results",
    );
    expect(extractExternalResearchSubject(marketResearchDeckRequest)).toBe(
      "CCGs and what makes each one unique and better than the competition",
    );
    expect(
      extractExternalResearchSubject(
        "Please do some deep research into the best things to include in an agentic harness.",
      ),
    ).toBe("the best things to include in an agentic harness");
  });

  it("keeps file output instructions that name what to put out of the research subject", () => {
    expect(
      extractExternalResearchSubject(
        "Can you do some research on some of the reasons that american culture is degrading. Put the results into a well designed pdf",
      ),
    ).toBe("some of the reasons that american culture is degrading");
    expect(extractExternalResearchSubject("Research the history of tea, then save the findings as a docx.")).toBe(
      "the history of tea",
    );
    expect(
      extractExternalResearchSubject(
        "Do some research on remote work trends. Export these research notes into a deck.",
      ),
    ).toBe("remote work trends");
    // A subject that only mentions putting things somewhere, with no delivery delimiter, stays whole.
    expect(extractExternalResearchSubject("Research how to put the dishes into a dishwasher")).toBe(
      "how to put the dishes into a dishwasher",
    );
  });
});

describe("named local research location", () => {
  it("accepts a place name with a part-of-town word and ignores near me alone", () => {
    expect(hasNamedLocalResearchLocation("Find well-reviewed plumbers near me in central Seattle")).toBe(true);
    expect(hasNamedLocalResearchLocation("best tacos around Portland")).toBe(true);
    expect(hasNamedLocalResearchLocation("Find well-reviewed plumbers near me")).toBe(false);
  });
});
