import type { WorkPassportDomain } from "@goatcitadel/contracts";

/** The fields of "Your work" in words, as Settings lists them and a reply's details name them. */
export const WORK_FIELDS: Readonly<Record<WorkPassportDomain, string>> = {
  administration: "Administration",
  customer_experience: "Customer experience",
  data_analysis: "Data analysis",
  design: "Design",
  engineering: "Engineering",
  finance: "Finance",
  healthcare: "Healthcare",
  human_resources: "Human resources",
  legal: "Legal",
  marketing: "Marketing",
  operations: "Operations",
  procurement: "Procurement",
  project_management: "Project management",
  research: "Research",
  sales: "Sales",
  security: "Security",
};
