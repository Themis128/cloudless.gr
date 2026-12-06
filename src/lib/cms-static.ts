/**
 * CMS types and static fallbacks. Live source is AppFlowy; these arrays
 * render when AppFlowy is unbound. Do not import Notion adapters from here.
 */

import type { Project } from "./appflowy-projects";

export type FaqCategory = "general" | "pricing" | "technical" | "process";

export interface Faq {
  id: string;
  question: string;
  answer: string;
  category: FaqCategory;
  locales: string[];
}

export interface FaqInput {
  question: string;
  answer?: string;
  category?: FaqCategory;
  locales?: string[];
  published?: boolean;
  order?: number;
}

export const staticFaqs: Faq[] = [
  {
    id: "f1",
    question: "How long does a cloud audit take?",
    answer:
      "A standard cloud audit is delivered within 5 business days. Complex multi-account organisations may require 7–10 days. You'll receive a full written report plus a 60-minute debrief call.",
    category: "process",
    locales: [],
  },
  {
    id: "f2",
    question: "Which cloud providers and platforms do you work with?",
    answer:
      "We're cloud-agnostic — AWS, GCP, and Azure architectures alike, plus Cloudflare for edge and CDN, and owned-hardware or hybrid fleets when that's the right answer. Our own production stack runs zero-cloud on owned hardware, so we recommend whatever fits your workload, never a default cloud.",
    category: "technical",
    locales: [],
  },
  {
    id: "f3",
    question: "What is the minimum engagement size?",
    answer:
      "The smallest engagement is the Cloud Audit at €1,500. There's no minimum contract length for the monthly retainer — you can cancel at any time.",
    category: "pricing",
    locales: [],
  },
  {
    id: "f4",
    question: "Can you help us pass a SOC 2 or ISO 27001 audit?",
    answer:
      "Yes. Cloud Audits cover security misconfigurations and produce evidence artefacts. We can work alongside your compliance team to close gaps before a formal certification audit.",
    category: "technical",
    locales: [],
  },
  {
    id: "f5",
    question: "Do you sign NDAs?",
    answer:
      "Yes, we sign mutual NDAs before any engagement. Your architecture diagrams, cost data, and business context stay strictly confidential.",
    category: "general",
    locales: [],
  },
  {
    id: "f6",
    question: "How does the monthly retainer work?",
    answer:
      "You get up to 20 hours of senior cloud architecture support per month, a monthly infrastructure review call, unlimited async questions via email or Slack, and on-call incident support. Unused hours do not roll over.",
    category: "pricing",
    locales: [],
  },
];

export interface Testimonial {
  id: string;
  name: string;
  company: string;
  role: string;
  quote: string;
  avatar?: string;
  service?: string;
  rating?: number;
  featured: boolean;
}

export interface TestimonialInput {
  name: string;
  company?: string;
  role?: string;
  quote: string;
  avatar?: string;
  service?: string;
  rating?: number;
  featured?: boolean;
  published?: boolean;
  order?: number;
}

export const staticTestimonials: Testimonial[] = [
  // Intentionally empty: the previous entries were invented placeholder
  // testimonials (fake clients/quotes) — removed 2026-12-06 per the
  // real-numbers-only rule. TestimonialsSection renders nothing when empty.
  // Add entries here (or in AppFlowy) only for real, verifiable client quotes.
];

export type ServiceCategory = "audit" | "devops" | "consulting" | "training";

export interface CloudlessService {
  id: string;
  slug: string;
  name: string;
  description: string;
  price: string;
  category: ServiceCategory;
  features: string[];
  cta: string;
  icon: string;
  stripePriceId?: string;
}

export interface ServiceInput {
  name: string;
  slug?: string;
  description?: string;
  price?: string;
  category?: ServiceCategory;
  features?: string[];
  cta?: string;
  icon?: string;
  stripePriceId?: string;
  published?: boolean;
  order?: number;
}

export const staticServices: CloudlessService[] = [
  {
    id: "cloud-audit",
    slug: "cloud-audit",
    name: "Cloud Audit",
    description:
      "A deep-dive into your infrastructure — cloud, hybrid, or self-hosted — to uncover hidden costs, security gaps, and performance bottlenecks. Delivered within 5 business days.",
    price: "From €1,500",
    category: "audit",
    icon: "🔍",
    features: [
      "Full cost breakdown by service and team",
      "Security misconfiguration report",
      "Performance & latency analysis",
      "Prioritised remediation roadmap",
      "90-day follow-up check",
    ],
    cta: "Book an audit",
  },
  {
    id: "architecture-review",
    slug: "architecture-review",
    name: "Architecture Review",
    description:
      "Expert evaluation of your system design against well-architected pillars: reliability, security, performance, and cost.",
    price: "From €2,000",
    category: "consulting",
    icon: "🏗️",
    features: [
      "Well-Architected Framework assessment",
      "Scalability & reliability analysis",
      "Disaster recovery evaluation",
      "Written recommendations report",
      "60-min debrief call",
    ],
    cta: "Request a review",
  },
  {
    id: "serverless-migration",
    slug: "serverless-migration",
    name: "Serverless Migration",
    description:
      "End-to-end migration from VMs or containers to serverless architecture, with zero-downtime cutover and full monitoring from day one.",
    price: "From €5,000",
    category: "devops",
    icon: "⚡",
    features: [
      "Strangler-fig or big-bang migration strategy",
      "Lambda + API Gateway + EventBridge wiring",
      "CI/CD pipeline setup (GitHub Actions / CodePipeline)",
      "Observability from day one (CloudWatch / Sentry)",
      "Knowledge transfer & runbook",
    ],
    cta: "Start a migration",
  },
  {
    id: "monthly-retainer",
    slug: "monthly-retainer",
    name: "Monthly Retainer",
    description:
      "A senior cloud architect on your team — available for design reviews, incident response, and ongoing cost optimisation across any platform.",
    price: "€1,500/mo",
    category: "consulting",
    icon: "🤝",
    features: [
      "Up to 20 hours/month cloud architecture support",
      "Unlimited async questions (email / Slack)",
      "Monthly infrastructure review",
      "On-call incident support",
      "Cancel any time",
    ],
    cta: "Start a retainer",
  },
];

export interface CaseStudyMetric {
  label: string;
  value: string;
}

export interface CaseStudy {
  id: string;
  slug: string;
  title: string;
  client: string;
  industry: string;
  services: string[];
  summary: string;
  challenge: string;
  solution: string;
  results: string;
  metrics: CaseStudyMetric[];
  coverImage?: string;
  tags: string[];
  featured: boolean;
  date: string;
}

export interface CaseStudyWithContent extends CaseStudy {
  html: string;
}

export interface CaseStudyInput {
  title: string;
  slug?: string;
  client?: string;
  industry?: string;
  services?: string[];
  summary?: string;
  challenge?: string;
  solution?: string;
  results?: string;
  metrics?: CaseStudyMetric[];
  coverImage?: string;
  tags?: string[];
  published?: boolean;
  featured?: boolean;
  date?: string;
}

export const staticCaseStudies: CaseStudy[] = [
  {
    id: "cs1",
    slug: "zero-cloud-automation-fleet",
    title: "Zero-Cloud: A 60-Container Automation Fleet on Owned Hardware",
    client: "Cloudless (own infrastructure)",
    industry: "Technology",
    services: ["Cloud Audit", "Cost Optimization", "Architecture Migration"],
    summary:
      "Cloudless runs its entire production automation platform — 60+ containers, a Kubernetes control plane, social publishing, email, analytics, and AI inference — on owned hardware and free-tier cloud edges, the same architecture it designs for clients.",
    challenge:
      "A typical managed-cloud build for this workload (managed Kubernetes, hosted databases, per-seat SaaS automation tools, cloud AI inference) bills hundreds of euros per month before the first customer — and every upstream price change or quota cut becomes a business risk. We wanted the full capability set without the meter running.",
    solution:
      "The fleet runs on a single-node k3s cluster on owned hardware, fronted by Cloudflare's free tier (tunnels, Workers, edge caching). Docker containers provide the full stack — Postgres, Redis, workers, browsers, AI model serving — with policy routing keeping cluster traffic on the correct interfaces. Free-tier quotas are enforced as hard architectural constraints, not aspirations.",
    results:
      "The platform operates 24/7 with self-healing watchdogs at every layer — and the operational discipline this demands is exactly what clients buy. One measurable example from this stack: session polling went from 200-second timeouts to 10ms responses after the networking layer was rebuilt. When something breaks, we fix it the same way we would for a client — and write the runbook.",
    metrics: [
      { label: "Containers in production", value: "60+" },
      { label: "Cloud bill policy", value: "free-tier-first" },
      { label: "Session poll latency", value: "200s → 10ms" },
    ],
    tags: ["Kubernetes", "Self-hosted", "Cost Optimization", "Dogfooding"],
    featured: true,
    date: "2026-12-06",
  },
];

// ---------------------------------------------------------------------------
// In-house builds ("lab" projects)
// ---------------------------------------------------------------------------
// Self-built products shown on /work alongside client work. AppFlowy
// `[Project]` docs with **Type**: Internal merge in at render time — this
// static list is the curated floor so the section never renders empty.

export const staticLabProjects: Project[] = [
  {
    id: "lab-mobile-price-intel",
    name: "Mobile Price Intelligence",
    status: "Completed",
    priority: "High",
    type: "Internal",
    owner: "Cloudless",
    startDate: "2025-11-01",
    dueDate: "",
    description:
      "ML price-prediction platform over a 930-device dataset — Nuxt 4 frontend on Vercel, FastAPI + scikit-learn/XGBoost/LightGBM backend self-hosted on our own k3s/OMV behind Cloudflare Tunnel. Dataset explorer, model comparison, A/B testing and explainability dashboards included.",
    budget: null,
    progress: 100,
    tags: ["Nuxt 4", "FastAPI", "scikit-learn", "XGBoost", "Vercel", "self-hosted"],
    url: "https://matlab-nuxt-app.vercel.app",
    audience: [
      "Data scientists",
      "ML engineers",
      "Mobile industry analysts",
      "Retail pricing teams",
      "Students & researchers",
    ],
  },
  {
    id: "lab-wine-quality-dashboard",
    name: "XGBoost Vineyard Forecasting",
    status: "Completed",
    priority: "Medium",
    type: "Internal",
    owner: "Cloudless",
    startDate: "2025-04-19",
    dueDate: "",
    description:
      "Wine-quality forecasting platform — an XGBoost regression model predicts grape and wine quality scores from daily climate records (temperature, humidity, wind, pressure, rainfall) across 17 Greek wine regions. The live Streamlit app serves per-region predictions, dataset upload with on-demand model retraining, KPI analytics, and PDF report export. Built for an MSc Data Analytics dissertation.",
    budget: null,
    progress: 100,
    tags: ["Streamlit", "XGBoost", "Forecasting", "Python", "Pandas", "dissertation"],
    url: "https://xgboost-forecasting.streamlit.app/",
    audience: [
      "Data scientists",
      "ML engineers",
      "Viticulture & agri analysts",
      "Students & researchers",
    ],
  },
  {
    id: "lab-portfolio-site",
    name: "Engineer Portfolio — portfolio.cloudless.gr",
    status: "Completed",
    priority: "Medium",
    type: "Internal",
    owner: "Cloudless",
    startDate: "2025-10-01",
    dueDate: "",
    description:
      "Personal engineering portfolio for Themistoklis Baltzakis — Cloud Architect & Network Engineer (15+ years: Cisco, Fortinet, AWS, enterprise security). Next.js + Tailwind + TypeScript site with experience timeline, project showcase, blog, performance page, theme toggle and accessibility tooling — a live demo of the same frontend craft we ship for clients.",
    budget: null,
    progress: 100,
    tags: ["Next.js", "Tailwind", "TypeScript", "AWS", "Portfolio", "Accessibility"],
    url: "https://portfolio.cloudless.gr",
    audience: ["Hiring managers", "Prospective clients", "Network & cloud engineers", "Recruiters"],
  },
];
