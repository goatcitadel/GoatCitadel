/**
 * A short piece of visible page text around a quoted fact. In it, U+2063 stands between digits of two elements, which
 * would otherwise read as one number.
 */
export interface PublicPassage {
  text: string;
  /** The page's one product heading, where nothing suggests that the text belongs to something else. */
  heading?: string;
  /** Wider text around the passage. It can contradict a finding, never support one. */
  context: string;
  /** The single current price beside that heading. */
  displayPrice?: string;
  /** Its line with the lines above and below. Words in them can show that it is not the plain price of one item. */
  priceLines?: string;
  /** What the page shows as the price of its main product. It can contradict a finding, never support one. */
  shownPrices: string[];
}

/** Runs inside the page, so it can only use what it defines itself. It changes nothing there. */
export function readPublicPassages(elements: Element[]): PublicPassage[] {
  const candidates: PublicPassage[] = [];
  const visible = { checkOpacity: true, checkVisibilityCSS: true };
  const inView = (node: HTMLElement) => {
    const box = node.getBoundingClientRect();
    return (
      box.width > 0 &&
      box.height > 0 &&
      box.top < innerHeight &&
      box.bottom > 0 &&
      box.left < innerWidth &&
      box.right > 0 &&
      node.checkVisibility(visible)
    );
  };
  const old = "s,del,strike,.old-price,.compare-at-price,.price--rrp,.price--non-sale,.msrp";
  const crossedOut = (node: Element) =>
    node.matches(old) || getComputedStyle(node).textDecorationLine.includes("line-through");
  // Readers and advertisers write these parts. Nothing in them is the shop's own statement.
  const thirdParty =
    'blockquote,q,ins.adsbygoogle,[itemprop="review"],[itemprop="comment"],[itemtype$="/Review"],[itemtype$="/Comment"],[itemtype$="/Question"],[itemtype$="/Answer"]';
  const thirdPartyName = /(?<!p)review|comment|testimonial|question|sponsored|advert|(?:^|[\s_-])ads?(?:$|[\s_-])/i;
  const isThirdParty = (node: Element) =>
    (node.matches(thirdParty) || thirdPartyName.test(node.id + " " + (node.getAttribute("class") ?? ""))) &&
    !node.querySelector("h1");
  const notCurrent = (node: Element) => {
    for (let part: Element | null = node; part && part !== document.body; part = part.parentElement) {
      if (crossedOut(part) || isThirdParty(part)) return true;
    }
    return false;
  };
  // Words, lines and columns as innerText gives them, but without crossed-out, transparent and third-party parts.
  // Cutting those out of innerText by their words could hit the same digits in a price. `at` is where `inner` starts.
  const shownText = (root: HTMLElement, inner?: Element) => {
    let text = "";
    let gap = "";
    let at = -1;
    let last: Element | undefined;
    let lastNode: Element | undefined;
    // The options of a select are lines of their own, although it stands in a line of text.
    const blockOf = (node: Element): Element =>
      node === root || node.matches("select") || !/^(?:inline|contents)/.test(getComputedStyle(node).display)
        ? node
        : blockOf(node.parentElement!);
    const add = (node: Element, words: string) => {
      const block = blockOf(node);
      if (last && block !== last) {
        const sameRow = block.matches("td,th") && last.matches("td,th") && block.parentElement === last.parentElement;
        gap = sameRow ? "\t" : block.closest("p") === last.closest("p") ? "\n" : "\n\n";
      }
      // "$24" with a small raised "99" is not "$2499".
      if (!gap && node !== lastNode && /\d$/.test(text) && /^\d/.test(words)) gap = "\u2063";
      if (text) text += gap;
      if (at < 0 && inner?.contains(node)) at = text.length;
      text += words;
      gap = "";
      last = block;
      lastNode = node;
    };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) => {
      if (!(node instanceof Element)) return NodeFilter.FILTER_ACCEPT;
      const hasBox = node.checkVisibility();
      if (!hasBox && getComputedStyle(node).display !== "contents") return NodeFilter.FILTER_REJECT;
      const seen = !hasBox || node.checkVisibility({ checkOpacity: true });
      if (seen && !crossedOut(node) && !isThirdParty(node)) return NodeFilter.FILTER_ACCEPT;
      gap ||= " ";
      return NodeFilter.FILTER_REJECT;
    });
    // The surroundings of `inner` are enough. A long page has far more after it.
    while ((at < 0 || text.length < at + 900) && walker.nextNode()) {
      const node = walker.currentNode;
      if (node instanceof HTMLBRElement) gap = gap.replaceAll(" ", "") + "\n";
      else if (node instanceof HTMLSelectElement) add(node, node.innerText);
      if (!(node instanceof Text)) continue;
      const style = getComputedStyle(node.parentElement!);
      if (style.visibility !== "visible") continue;
      const data = style.textTransform === "uppercase" ? node.data.toUpperCase() : node.data;
      const keepsLines = /^(?:pre|break)/.test(style.whiteSpace);
      const spaced = data.replace(keepsLines ? /[ \t\r\f]+/g : /[ \t\r\n\f]+/g, " ");
      const [, before, words, after] = /^( ?)(.*?)( ?)$/s.exec(spaced)!;
      if (before) gap ||= " ";
      if (words) add(node.parentElement!, words);
      if (after) gap ||= " ";
    }
    return { text, at };
  };
  const card =
    'article,li,[role="listitem"],[data-product-id],[itemtype$="/Product"],[data-variant-id],[data-seller-id],[data-offer-id],[itemtype$="/Offer"]';
  const separate = "aside,nav,footer,form,table,dialog,.modal,[role=dialog]";
  const sections = "section,article,main,[role=main]";
  const privateFields = "input[type=password],textarea,[contenteditable=true]";
  // Ignore hidden review templates and a labelled brand below the
  // title. An off-screen product heading still counts as a competitor.
  const hasSingleTitle = (section: Element, heading: Element, item: Element) => {
    const titles = section.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6,[role=heading]");
    return (
      titles.length <= 12 &&
      Array.from(titles).every(
        (node) =>
          node === heading ||
          !node.checkVisibility(visible) ||
          (node.previousElementSibling === heading &&
            node.matches('h2.productView-brand,h2[itemprop="brand"]') &&
            !node.contains(item)),
      )
    );
  };
  // A shop may nest one price element in another. Only the inner one is an amount of its own.
  const priceNodes = (root: Element) => {
    const nodes = [...root.querySelectorAll<HTMLElement>(prices)];
    return nodes.filter((node) => !nodes.some((other) => other !== node && node.contains(other)));
  };
  const prices =
    '.price,.product-price,[itemprop="price"],[data-product-price-without-tax],[data-product-price-with-tax],[data-product-price],[data-testid="product-price"]';
  // Some product views put the amount in an adjacent options panel.
  // Both panels must independently identify the same product. The
  // IDs stay in the page and never become findings or model input.
  const splitPrice = (heading: HTMLElement) => {
    const data = heading.closest("section.productView-details.product-data");
    const view = data?.parentElement;
    const options = data?.nextElementSibling;
    if (
      !data ||
      !view?.matches(".productView") ||
      !options?.matches("section.productView-details.product-options") ||
      view.querySelectorAll(".productView-details").length !== 2 ||
      !hasSingleTitle(data, heading, heading) ||
      data.querySelector(prices) ||
      view.querySelector(
        '[data-seller-id],[data-variant-id],[data-offer-id],[itemtype$="/Offer"],[data-product-attribute]',
      ) ||
      options.querySelector("h1,h2,h3,h4,h5,h6,[role=heading],article,select,input[type=radio]") ||
      // A closed review dialog may have a rating selector.
      [...data.querySelectorAll("select,input[type=radio]")].some(
        (field) => !field.closest(".modal,dialog,[role=dialog]") || field.checkVisibility(visible),
      )
    )
      return;
    const ids = view.querySelectorAll("[data-product-id]");
    const id = ids[0]?.getAttribute("data-product-id");
    if (
      ids.length !== 2 ||
      !data.contains(ids[0]!) ||
      !options.contains(ids[1]!) ||
      ids[0]!.closest(separate) ||
      ids[1]!.closest(separate) ||
      !id ||
      !/^[1-9]\d*$/.test(id) ||
      ids[1]!.getAttribute("data-product-id") !== id
    )
      return;
    const amounts = options.querySelectorAll<HTMLElement>(
      "[data-product-price-without-tax],[data-product-price-with-tax]",
    );
    if (amounts.length !== 1) return;
    const price = amounts[0]!;
    const panel = price.closest<HTMLElement>(".productView-price");
    if (!panel || panel.innerText.trim() !== price.innerText.trim()) return;
    for (const other of options.querySelectorAll(prices)) {
      if (!other.contains(price) && other.textContent?.trim()) return;
    }
    return { price, options };
  };
  // Only a single visible product price can accompany its exact heading.
  // Never export nearby numbers, crossed-out prices or another card's amount.
  const headingPrice = (section: Element, heading: HTMLElement) => {
    const nodes = priceNodes(section);
    const split = !nodes.length ? splitPrice(heading) : undefined;
    const price = split?.price ?? nodes[0];
    if (nodes.length > 1 || !price) return;
    if (
      !inView(price) ||
      price.closest(separate) ||
      notCurrent(price) ||
      price.closest(card) !== heading.closest(card) ||
      price.closest(sections) !== (split?.options ?? heading.closest(sections)) ||
      price.closest(privateFields) ||
      price.querySelector(privateFields)
    )
      return;
    const value = shownText(price)
      .text.trim()
      .replace(/\s+/g, " ")
      .replace(/^(?:(?:(?:regular|sale|our|current) )?price:? ?)+/i, "");
    if (
      !/[$£€A-Z]/.test(value) ||
      !/^(?:(?:US|CA?|AU?)? ?\$|[£€]|USD|EUR|GBP|CAD|AUD)? ?\d{1,3}(?:[., ]?\d{3})*(?:[.,]\d{2})? ?(?:[$£€]|USD|EUR|GBP|CAD|AUD)?$/.test(
        value,
      )
    )
      return;
    // Labels and ranges can sit outside a nested amount wrapper.
    const region = split?.options ?? section;
    if (!(region instanceof HTMLElement)) return;
    const line = region.innerText.replace(/\s+/g, " ");
    const at = line.indexOf(value);
    if (at < 0 || at !== line.lastIndexOf(value)) return;
    const before = line.slice(Math.max(0, at - 45), at).trim();
    const after = line.slice(at + value.length, at + value.length + 36).trim();
    if (
      /\b(?:shipping|delivery|tax|fees?|deposit|was|msrp|save|from|monthly|per month|installation|installments?)\s*:?$/i.test(
        before,
      ) ||
      /^(?:[-–—]|to\s*[$£€\d]|\/|per\b|shipping\b|fees?\b|tax\b|monthly\b|each month\b|installments?\b)/i.test(after)
    )
      return;
    const { text, at: start } = shownText(region, price);
    const own = shownText(price).text;
    if (!text.startsWith(own, start)) return;
    const above = text.slice(0, start).split("\n");
    const below = text.slice(start + own.length).split("\n");
    const [left, right] = [above.pop()!, below.shift()!];
    const label = above.filter((words) => words.trim()).at(-1) ?? "";
    const next = below.find((words) => words.trim()) ?? "";
    // The product's name is no label, whatever its last word is.
    const name = heading.innerText.trim().split("\n").at(-1)!.trim();
    const lines = [
      label.trim() === name ? "" : label.slice(-80),
      left.slice(-80) + own + right.slice(0, 80),
      next.slice(0, 80),
    ];
    return { displayPrice: value, priceLines: lines.join("\n") };
  };
  const titles = [...document.querySelectorAll("h1")].filter((node) => node.checkVisibility(visible));
  const mainTitle = titles.length === 1 ? titles[0]! : undefined;
  const mainCard = mainTitle?.closest(card);
  const mainPrices = mainTitle
    ? priceNodes(mainTitle.closest("main,[role=main]") ?? document.body)
        .filter(
          (node) =>
            node.checkVisibility(visible) &&
            node.closest(card) === mainCard &&
            !node.closest(separate) &&
            !notCurrent(node),
        )
        .map((node) => shownText(node).text.trim().slice(0, 80))
        .filter((text) => /\d/.test(text))
    : [];
  let visibleHits = 0;
  for (const item of elements.slice(0, 64)) {
    if (!(item instanceof HTMLElement) || !inView(item) || item.closest(privateFields)) continue;
    if (notCurrent(item)) continue;
    if (++visibleHits > 6) break;
    const boundary = item.closest(card);
    // A long product description may not fit alongside its heading.
    // The heading can identify one product, never another offer.
    const container = item.closest(sections);
    let section = container;
    // Prefer the smallest wrapper shared with the title. A sidebar
    // elsewhere in main must neither supply nor mask the evidence.
    if (container && container !== item) {
      for (let node = item.parentElement; node && node !== container; node = node.parentElement) {
        if (node.querySelector("h1")) {
          section = node;
          break;
        }
      }
    }
    const isolated = item.closest(separate);
    const heading = section?.querySelector("h1");
    const cards = section?.querySelectorAll(card);
    const onlyCard = cards?.length === 1 ? cards[0] : undefined;
    // A quantity control can repeat its own product's ID. It never
    // supplies evidence, and a different offer or variant still blocks the match.
    const sameProductControl =
      onlyCard?.matches("quantity-input[data-product-id]") &&
      boundary?.matches("product-info[data-product-id]") &&
      onlyCard.closest("form") &&
      onlyCard.querySelector("input[type=number]") &&
      /^[1-9]\d*$/.test(onlyCard.getAttribute("data-product-id") ?? "") &&
      onlyCard.getAttribute("data-product-id") === boundary.getAttribute("data-product-id") &&
      !section?.querySelector(
        'select,input[type=radio],[role=radio],[data-variant-id],[data-seller-id],[data-offer-id],[itemtype$="/Offer"]',
      );
    // Some stores wrap the details alone in a product ID. Require
    // exactly one such block, with no competing title or card.
    const singleDetails =
      onlyCard === boundary &&
      boundary?.matches("div[data-product-id]") &&
      !boundary.querySelector("h1,h2,h3,h4,h5,h6,[role=heading]") &&
      heading?.closest(card) === boundary.parentElement?.closest(card) &&
      heading?.compareDocumentPosition(boundary) === Node.DOCUMENT_POSITION_FOLLOWING;
    const title =
      heading &&
      inView(heading) &&
      heading.innerText.length <= 96 &&
      (singleDetails || ((!cards?.length || sameProductControl) && heading.closest(card) === boundary)) &&
      heading.closest(sections) === container &&
      !isolated &&
      !heading.closest(separate) &&
      section &&
      hasSingleTitle(section, heading, item)
        ? heading.innerText
        : undefined;
    let el: HTMLElement | null = item;
    let inner: HTMLElement | undefined;
    const local: string[] = [];
    let context = "";
    for (let i = 0; i < 5 && el && el !== document.body; i++, inner = el, el = el.parentElement) {
      if (el.querySelector(privateFields) || el.querySelector(card) || el.querySelector(separate)) break;
      const headings = el.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6,[role=heading]");
      if (headings.length > 1 || (headings[0] && !inView(headings[0]))) break;
      const { text, at } = shownText(el, inner);
      if (!text) break;
      if (text.length > 450) {
        // Even a long paragraph can qualify a short badge. Only its
        // immediate surroundings are used, to check for contradictions.
        const start = Math.max(0, at - Math.floor((450 - context.length) / 2));
        if (inner) context = text.slice(start, start + 450);
        break;
      }
      if (local.at(-1) !== text) local.push(text);
      context = text;
      if (el === boundary || el === section || el === isolated) break;
    }
    // Preserve qualifiers split across inline elements even when
    // the exact match is the inner badge alone.
    const price = title && heading?.contains(item) && section ? headingPrice(section, heading) : undefined;
    const shownPrices = boundary === mainCard ? mainPrices : [];
    for (const text of local) candidates.push({ text, heading: title, context, ...price, shownPrices });
  }
  return candidates;
}
