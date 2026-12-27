/** Another chat in the same workspace that is working on the same thing at this moment. */
export interface ChatWorkOverlap {
  /** Both change this file, both look up this topic, or this chat waits for the other one's identical search. */
  kind: "file" | "topic" | "search_wait";
  /** The file's name. */
  label?: string;
  /** The other chat. */
  sessionId: string;
  title?: string;
}

export interface ChatWorkCoordinationResponse {
  sessionId: string;
  items: ChatWorkOverlap[];
}
