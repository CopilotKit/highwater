/**
 * The built-in categorization (spec section 14). Ids are fixed so dashboards and docs stay comparable;
 * names can be changed in config, and config can add categories.
 */
export const CATEGORY_GROUPS = ["infrastructure", "ai", "tooling", "business", "other"] as const;
export type CategoryGroup = (typeof CATEGORY_GROUPS)[number];

export interface Category {
  id: string;
  name: string;
  group: CategoryGroup;
  builtin: boolean;
}

export const BUILTIN_CATEGORIES: readonly Category[] = [
  { id: "ci", name: "Source control and CI", group: "infrastructure", builtin: true },
  { id: "cloud", name: "Cloud platforms", group: "infrastructure", builtin: true },
  { id: "hosting", name: "App hosting", group: "infrastructure", builtin: true },
  { id: "database", name: "Databases and storage", group: "infrastructure", builtin: true },
  { id: "network-domains", name: "DNS, domains and CDN", group: "infrastructure", builtin: true },
  { id: "observability", name: "Monitoring and logs", group: "infrastructure", builtin: true },
  { id: "ai-api", name: "AI and LLM APIs", group: "ai", builtin: true },
  { id: "ai-tooling", name: "AI agent tooling", group: "ai", builtin: true },
  { id: "dev-tools", name: "Engineering tools", group: "tooling", builtin: true },
  { id: "identity-security", name: "Identity and security", group: "tooling", builtin: true },
  { id: "analytics", name: "Product analytics", group: "tooling", builtin: true },
  { id: "collaboration", name: "Collaboration seats", group: "business", builtin: true },
  { id: "messaging", name: "Email and SMS", group: "business", builtin: true },
  { id: "content", name: "CMS and website", group: "business", builtin: true },
  { id: "payments-billing", name: "Payments and billing", group: "business", builtin: true },
  { id: "other", name: "Other", group: "other", builtin: true },
  { id: "uncategorized", name: "Not yet classified", group: "other", builtin: true },
];

/** How we learn a service's cost. */
export const COST_TYPES = ["metered", "invoice", "card"] as const;
export type CostType = (typeof COST_TYPES)[number];

/** What is spending inside a service. Every connector describes its world with these words. */
export const CONTRIBUTOR_KINDS = ["org", "account", "project", "repo", "sku", "key", "seat", "card", "other"] as const;
export type ContributorKind = (typeof CONTRIBUTOR_KINDS)[number];

export const UNCATEGORIZED = "uncategorized";
