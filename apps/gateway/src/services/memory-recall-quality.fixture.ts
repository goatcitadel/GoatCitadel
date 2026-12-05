/**
 * Paraphrase recall fixture for semantic memory search (F1, O2).
 *
 * Each pair stores one memory and asks for it in different words. The
 * distractors share words with the query but answer something else, so word
 * match alone tends to rank them first. The acceptance test in
 * `memory-context-service.test.ts` uses the Biscuit pair with the fixture
 * embedder below; the opt-in `memory-recall-quality.manual.test.ts` runs all
 * 20 pairs against real local embedding servers and reports MRR.
 */
export interface MemoryRecallQualityPair {
  id: string;
  /** The memory the operator saved. */
  memory: string;
  /** A paraphrased question whose answer is `memory`. */
  query: string;
  /** Memories that overlap the query's words but do not answer it. */
  distractors: readonly string[];
}

export const MEMORY_RECALL_QUALITY_PAIRS: readonly MemoryRecallQualityPair[] = Object.freeze([
  {
    id: "dog-name",
    memory: "Our puppy is named Biscuit.",
    query: "what's my dog called",
    distractors: ["The dog park is called Riverside Commons.", "My called-in order was flea medicine for the dog."],
  },
  {
    id: "allergy",
    memory: "I'm allergic to penicillin.",
    query: "which antibiotics should doctors avoid giving me",
    distractors: ["Doctors avoid booking me before 9am.", "Ask which antibiotics the vet gave the cat."],
  },
  {
    id: "sister-city",
    memory: "My sister Priya lives in Lisbon.",
    query: "where does my sibling live",
    distractors: [
      "Where does the spare key live? In the blue bowl.",
      "My sibling rivalry podcast episode airs Friday.",
    ],
  },
  {
    id: "standup-time",
    memory: "The team standup moved to 9:30 on Tuesdays.",
    query: "what time is our daily sync meeting",
    distractors: ["The daily sync of the photo library runs at night.", "What time is the meeting with the landlord?"],
  },
  {
    id: "seat-preference",
    memory: "I prefer aisle seats on long flights.",
    query: "seating preference when I travel by plane",
    distractors: [
      "Travel by plane to Denver was cancelled in March.",
      "My preference for dark mode applies everywhere.",
    ],
  },
  {
    id: "anniversary",
    memory: "Our wedding anniversary is on the 14th of June.",
    query: "when do my partner and I celebrate being married",
    distractors: ["We celebrate Diwali with my partner's family.", "When do the library books need to go back?"],
  },
  {
    id: "car",
    memory: "I drive a grey 2019 Subaru Outback.",
    query: "what vehicle do I own",
    distractors: ["Do I own the domain for the bakery site? Yes.", "What vehicle inspection slots are open on Sunday?"],
  },
  {
    id: "coffee-order",
    memory: "My go-to coffee order is an oat milk flat white.",
    query: "how do I like my morning espresso drink",
    distractors: ["I like my morning runs before sunrise.", "How do I descale the espresso machine?"],
  },
  {
    id: "grandma-birthday",
    memory: "Grandma's birthday is March 3rd.",
    query: "when was my nan born",
    distractors: ["When was the house built? 1962.", "My nan's recipe book is on the top shelf."],
  },
  {
    id: "marathon",
    memory: "I'm training for the Berlin marathon in September.",
    query: "which race am I preparing for this autumn",
    distractors: [
      "Preparing the autumn garden beds takes a weekend.",
      "Which race condition broke the build last week?",
    ],
  },
  {
    id: "cat-medication",
    memory: "Our cat Mochi needs thyroid pills twice a day.",
    query: "what medication does the kitty take",
    distractors: ["What medication interactions matter for ibuprofen?", "The kitty litter brand we use is unscented."],
  },
  {
    id: "home-city",
    memory: "I work remotely from Halifax, Nova Scotia.",
    query: "which city am I based in",
    distractors: ["Which city hosts the conference this year? Austin.", "I am based in the infra team, not platform."],
  },
  {
    id: "diet",
    memory: "I avoid gluten because of coeliac disease.",
    query: "dietary restrictions for my meals",
    distractors: ["Meals for the team offsite are catered.", "Parking restrictions apply on Tuesdays."],
  },
  {
    id: "manager",
    memory: "My manager is Dana Okafor.",
    query: "who is my boss",
    distractors: ["Who is hosting the boss fight stream tonight?", "Who is my dentist? Dr. Lee."],
  },
  {
    id: "savings-goal",
    memory: "We're saving for a house deposit by 2027.",
    query: "what financial goal are we working towards",
    distractors: ["What goal did the team set for Q3 velocity?", "We're working towards a cleaner kitchen rota."],
  },
  {
    id: "instrument",
    memory: "I play bass in a weekend jazz trio.",
    query: "what instrument do I perform with",
    distractors: ["What instrument panel lights mean on the dashboard?", "I perform the backup check every Friday."],
  },
  {
    id: "kindergarten",
    memory: "My son Leo starts kindergarten in August.",
    query: "when does my child begin school",
    distractors: ["When does the school car park open?", "My child account on the streaming service has limits."],
  },
  {
    id: "commute",
    memory: "I take the 7:42 train from Croydon.",
    query: "my usual commute departure",
    distractors: ["The usual departure gate for the ferry is B.", "My commute podcast queue is empty."],
  },
  {
    id: "boiler-service",
    memory: "The boiler was last serviced in October 2025.",
    query: "when did the heating system last get maintained",
    distractors: ["When did the system update last run on the laptop?", "The heating bill last month was high."],
  },
  {
    id: "language-lessons",
    memory: "I'm learning Japanese with a tutor on Thursdays.",
    query: "which language am I studying",
    distractors: ["Which language does the API client use? TypeScript.", "Studying the floor plan for the new flat."],
  },
]);

/** The Biscuit pair the acceptance test and the live check use. */
export const BISCUIT_RECALL_PAIR: MemoryRecallQualityPair = MEMORY_RECALL_QUALITY_PAIRS[0]!;

/** Query and document prefixes the nomic catalog model uses; the fixture embedder ignores them. */
const KNOWN_EMBEDDING_PREFIXES = ["search_query: ", "search_document: "] as const;

export interface RecallQualityFixtureEmbedder {
  dimensions: number;
  /** A deterministic vector: a pair's memory and query share one axis, its distractors another. */
  embed(text: string): number[];
}

/**
 * A stand-in for the managed embedding server. It knows the fixture's meaning
 * by construction: the memory and the query of a pair map to the same axis, and
 * that pair's distractors map to a separate axis, so cosine similarity is near
 * 1 for the right memory and near 0 for the word-overlap distractors. Unknown
 * text maps to a shared background axis only. This proves the ranking path,
 * not the quality of any real model.
 */
export function createRecallQualityFixtureEmbedder(
  pairs: readonly MemoryRecallQualityPair[] = MEMORY_RECALL_QUALITY_PAIRS,
): RecallQualityFixtureEmbedder {
  const dimensions = pairs.length * 2 + 1;
  const background = dimensions - 1;
  const axisByText = new Map<string, number>();
  pairs.forEach((pair, index) => {
    axisByText.set(normalize(pair.memory), index);
    axisByText.set(normalize(pair.query), index);
    for (const distractor of pair.distractors) {
      axisByText.set(normalize(distractor), pairs.length + index);
    }
  });
  return {
    dimensions,
    embed(text: string): number[] {
      const vector = Array.from({ length: dimensions }, (_, index) => (index === background ? 0.05 : 0));
      const axis = axisByText.get(normalize(stripPrefix(text)));
      return axis === undefined
        ? vector.map((value, index) => (index === background ? 1 : value))
        : withAxis(vector, axis);
    },
  };
}

/** Mean reciprocal rank; a missing rank (the memory was not returned) counts as 0. */
export function meanReciprocalRank(ranks: ReadonlyArray<number | undefined>): number {
  if (ranks.length === 0) return 0;
  const total = ranks.reduce<number>((sum, rank) => sum + (rank !== undefined && rank >= 1 ? 1 / rank : 0), 0);
  return total / ranks.length;
}

function withAxis(vector: readonly number[], axis: number): number[] {
  return vector.map((value, index) => (index === axis ? 1 : value));
}

function stripPrefix(text: string): string {
  const prefix = KNOWN_EMBEDDING_PREFIXES.find((candidate) => text.startsWith(candidate));
  return prefix ? text.slice(prefix.length) : text;
}

function normalize(text: string): string {
  return text.trim().toLowerCase();
}
