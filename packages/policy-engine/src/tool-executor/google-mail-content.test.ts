import { describe, expect, it } from "vitest";
import { projectGoogleMessage } from "./google-mail-content.js";
describe("complete Gmail content projection", () => {
  it("marks unloaded external text as incomplete, never as a complete empty message", () => {
    expect(
      projectGoogleMessage({
        id: "m",
        payload: { mimeType: "text/plain", body: { attachmentId: "external", size: 123 } },
      }).truncated,
    ).toBe(true);
  });
  it("decodes multipart plain text and exposes attachment descriptors without binary data", () => {
    const result = projectGoogleMessage({
      id: "m1",
      threadId: "t1",
      payload: {
        headers: [{ name: "Subject", value: "Hi" }],
        parts: [
          { mimeType: "text/plain", body: { data: Buffer.from("Whole message\nSecond line").toString("base64url") } },
          {
            filename: "report.pdf",
            mimeType: "application/pdf",
            partId: "1",
            body: { attachmentId: "a1", size: 42, data: "SECRET-BINARY" },
          },
        ],
      },
    });
    expect(result.bodyText).toBe("Whole message\nSecond line");
    expect(result.attachments).toEqual([
      { attachmentId: "a1", filename: "report.pdf", contentType: "application/pdf", size: 42, partId: "1" },
    ]);
    expect(JSON.stringify(result)).not.toContain("SECRET-BINARY");
    expect(result.contentHash).toMatch(/^[a-f0-9]{64}$/);
  });
  it("does not render HTML and bounds large decoded bodies", () => {
    const result = projectGoogleMessage({
      id: "m1",
      payload: {
        mimeType: "text/html",
        body: { data: Buffer.from("<script>steal()</script><p>Hello &amp; welcome</p>").toString("base64url") },
      },
    });
    expect(result.bodyText).toContain("Hello & welcome");
    expect(result.bodyText).not.toContain("steal");
    const huge = projectGoogleMessage({
      id: "m2",
      payload: { mimeType: "text/plain", body: { data: Buffer.from("x".repeat(150_000)).toString("base64url") } },
    });
    expect(Buffer.byteLength(String(huge.bodyText))).toBeLessThanOrEqual(131072);
    expect(huge.truncated).toBe(true);
  });
  it("converts HTML mail to text with links, line breaks and hidden blocks handled", () => {
    expect(
      htmlBodyText(
        `<html><head><title>Hi</title><style>p{color:red}</style></head><body>\n<p>Hello &amp; welcome</p>` +
          `<div>Visit <a href="https://example.test/a?b=1&amp;c=2">our site</a></div>\n` +
          `<img src='https://example.test/logo.png' alt="logo"><br/>Line two<br>\n` +
          `<ul><li>One</li><li>Two</li></ul><script>steal()</script>\n</body></html>`,
      ),
    ).toBe(
      "Hello & welcome\nVisit  [link/resource: https://example.test/a?b=1&c=2] our site\n\n" +
        " [link/resource: https://example.test/logo.png] \nLine two\n\nOne\nTwo",
    );
    expect(
      htmlBodyText(
        `<p>Unclosed <SCRIPT src="x.js">alert(1)</p><img data-src="lazy.png" src="real.png"> tail &lt;b&gt; <a href=x`,
      ),
    ).toBe("Unclosed  [link/resource: x.js] alert(1)\n [link/resource: real.png]  tail <b> <a href=x");
  });
  it("keeps the old handling of a stray < before hidden blocks and line breaks", () => {
    // Hidden blocks are removed first, wherever they open.
    expect(htmlBodyText("a < b <script>hidden()</script> end")).toBe("a < b  end");
    expect(htmlBodyText("1 <2 <style>p{}</style> x")).toBe("1 <2  x");
    // A line-break tag ends the text before it, even after a stray "<".
    expect(htmlBodyText("5 < 6 apples</li>next")).toBe("5 < 6 apples\nnext");
    expect(htmlBodyText("<x <br> y <b>z")).toBe("z");
    // An attribute right after "<" is not a link, and a stray "<" before one
    // belongs to the tag.
    expect(htmlBodyText("<href=x>t")).toBe("t");
    expect(htmlBodyText("<x <a href=u>t")).toBe("[link/resource: u] t");
  });
  it("gives the whole link when its query holds src= or href=", () => {
    // The old chain read the query's "src=" as another attribute and gave
    // `news"` as the link.
    expect(htmlBodyText(`<a href="https://t.example/c?src=news">Read</a>`)).toBe(
      "[link/resource: https://t.example/c?src=news] Read",
    );
  });
  it("converts hostile HTML mail in linear time", () => {
    // Regression guard: the old regex chain rescanned unclosed tags, quotes and
    // hidden blocks from every "<". A 4 KB run of `<a href=x` took 0.6 s (6 s
    // at 8 KB): the time grew with the cube of the length.
    const startedAt = performance.now();
    htmlBodyText("<a href=x".repeat(450));
    expect(performance.now() - startedAt).toBeLessThan(250);

    const hostile = [
      "<a href=x".repeat(25_000),
      '<a href="'.repeat(25_000),
      "<script>".repeat(25_000),
      "<a".repeat(100_000),
      `<a ${"href=x ".repeat(25_000)}>`,
      "<x <br>".repeat(25_000),
      `${"<script".repeat(25_000)}>`,
      "<a src=x<br".repeat(20_000),
    ];
    const longStartedAt = performance.now();
    for (const html of hostile) htmlBodyText(html);
    expect(performance.now() - longStartedAt).toBeLessThan(1_000);
  });
});

function htmlBodyText(html: string): string {
  return String(
    projectGoogleMessage({
      id: "m",
      payload: { mimeType: "text/html", body: { data: Buffer.from(html).toString("base64url") } },
    }).bodyText,
  );
}
