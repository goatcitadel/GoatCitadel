import { describe, expect, it } from "vitest";
import { hasPrivateDataReference, resolveAutomaticSearchText } from "./private-data-detect.js";

describe("private data detection", () => {
  it.each([
    "What\u2019s in today\u2019s inbox?",
    "Check email and calendar for today",
    "Read the latest email from Dana",
    "Any meetings today?",
    "Am I free today?",
    "Give me today's schedule",
    "Review the latest commits",
    "What changed in this repo today?",
    "List files in the reports folder from today",
    "Search your memory for the latest decision",
    "Which of my tasks are due today?",
    "Every morning, summarize email received today and flag anything urgent",
    "What emails did I get today?",
    "What did Dana send me today?",
    "Summarize my day today",
    "Which files changed today?",
    "What did I commit today?",
    "Review open pull requests today",
    "Check Gmail for today's messages",
    "Create a calendar event for today at 3pm",
    "Remind me to call Dana today",
    "Draft a reply to Bob about today's price increase",
    "Proofread the following message: the latest news is that Acme's stock price fell",
  ])("gives a private request no automatic search text: %s", (content) => {
    expect(hasPrivateDataReference(content)).toBe(true);
    expect(resolveAutomaticSearchText(content)).toBeUndefined();
  });

  it.each([
    "What are the latest email marketing trends?",
    "What are the best email clients today?",
    "What files does the latest Node.js release ship?",
    "Find boardgame stores within 10 miles of 91303 and list store, address, hours, and email address.",
    "Write an email about today's weather in Denver",
    "Email me the top news today",
    "Remind me what the latest Python version is",
    "How should cities respond to the latest heat wave?",
    "What's on the economic calendar today?",
    "When is the next Fed meeting? Give me the latest date.",
    "Today's schedule for the Lakers",
    "What is the latest release of the React repository?",
    "Show the latest commits to facebook/react",
    "Do not answer from memory. What is the latest Python version?",
    "What is the latest price of memory chips?",
    "Do I have to pay tolls in Austin, TX today?",
    "What's the weather today for my trip to Denver?",
  ])("returns a public request unchanged: %s", (content) => {
    expect(hasPrivateDataReference(content)).toBe(false);
    expect(resolveAutomaticSearchText(content)).toBe(content);
  });

  it.each([
    ["My inbox summary, the weather in Austin, TX, and tasks due today", "the weather in Austin, TX"],
    ["Check my calendar for today and the latest AI news", "the latest AI news"],
    [
      "Check my email for refunds, price of shipping, and news, then get the weather in Denver",
      "get the weather in Denver",
    ],
    ["Check my email for anything urgent, today's weather, and top news", "today's weather and top news"],
    ["Summarize my inbox and list what's due today", undefined],
    ["What is the latest version of React for my project?", "What is the latest version of React"],
    ["Search the web for tariff rules and check my calendar", "Search the web for tariff rules"],
    ["Search the web for my invoice", undefined],
    ["Get the top news. Then rewrite this email: the price of oil rose today.", "Get the top news"],
    ["Check my inbox for messages about:\n- the latest news about Project Falcon", undefined],
    ["Check my inbox for messages about\n- the latest news about Project Falcon", undefined],
    ["Check my inbox for messages about:\n\n1. the latest news about Falcon\n2. the price of Acme", undefined],
    ["Check my inbox for messages about:\nthe latest news about Falcon\nthe price of Acme", undefined],
    [
      "Check my inbox for messages about:\n- the latest news about Falcon\nThen get the weather in Denver",
      "Then get the weather in Denver",
    ],
    ["- Check my inbox for anything from Dana\n- The latest AI news", "The latest AI news"],
    ["Morning brief:\n1. Unread email\n2. Today's weather in Denver", "Today's weather in Denver"],
    [
      "What are the latest Node.js and Python versions? Also summarize my inbox.",
      "What are the latest Node.js and Python versions",
    ],
    [
      "Summarize my inbox and tell me the latest Node.js and Python versions",
      "tell me the latest Node.js and Python versions",
    ],
    ["Get today's weather in Denver and remind me to call Dana", "Get today's weather in Denver"],
    ["Get the latest AI news and draft a short reply to Bob", "Get the latest AI news"],
    ["Find a wooden toy on Amazon and summarize my unread email", "Find a wooden toy on Amazon"],
  ])("keeps only the public part of a mixed request: %s", (content, expected) => {
    expect(resolveAutomaticSearchText(content)).toBe(expected);
  });
});
