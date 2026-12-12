/** Public, bounded facts only. Full URLs, browser state and page contents stay out of the checkpoint. */
export interface BrowserFinding {
  source: string;
  subject: string;
  step: number;
  observedAt: string;
  fact: string;
  seller?: string;
  condition?: string;
  currency?: string;
  price?: number;
  shipping?: number;
  fees?: number;
  subtotal?: number;
  stock?: "available" | "unavailable";
  conflict?: boolean;
}

export interface BrowserResearch {
  version: 1;
  stepLimit: number;
  pages: number;
  searches: number;
  findings: BrowserFinding[];
  best?: BrowserFinding;
  reason?: string;
  saveFailed?: boolean;
  finishing?: boolean;
  partial?: boolean;
}
