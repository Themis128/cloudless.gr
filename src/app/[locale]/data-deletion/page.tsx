import type { Metadata } from "next";
import ScrollReveal from "@/components/ScrollReveal";
import JsonLd from "@/components/JsonLd";
import { getBreadcrumbSchema } from "@/lib/structured-data";
import { translate, isSupportedLocale, type Locale } from "@/lib/i18n";
import { localizedPageMetadata } from "@/lib/seo-metadata";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const safeLocale: Locale = isSupportedLocale(locale) ? locale : "en";
  const title = "Data Deletion Instructions";
  const description =
    "How to request deletion of your personal data and connected social-platform data from Cloudless. GDPR Article 17 erasure procedure.";

  return localizedPageMetadata({ locale: safeLocale, slug: "data-deletion", title, description });
}

function Section({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-24">
      <h2 className="text-neon-cyan/80 font-heading mb-4 text-xl font-bold text-white">{title}</h2>
      <div className="space-y-3 text-sm leading-relaxed text-slate-300">{children}</div>
    </section>
  );
}

export default async function DataDeletionPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale: rawLocale } = await params;
  const locale: Locale = isSupportedLocale(rawLocale) ? rawLocale : "en";
  const t = (key: string, fallback: string) => translate(locale, key, fallback);

  return (
    <>
      <JsonLd
        data={getBreadcrumbSchema(
          [
            { name: "Home", url: "https://cloudless.gr" },
            { name: "Data Deletion", url: "https://cloudless.gr/data-deletion" },
          ],
          locale
        )}
      />

      <div className="bg-void min-h-screen">
        <div className="mx-auto max-w-3xl px-6 py-20 lg:py-28">
          <ScrollReveal>
            <p className="text-neon-cyan/70 mb-4 font-mono text-xs tracking-widest">
              {t("legal.legalDocument", "LEGAL DOCUMENT")}
            </p>
            <h1 className="font-heading mb-4 text-3xl font-bold text-white lg:text-4xl">
              {t("legal.deletionTitle", "Data Deletion Instructions")}
            </h1>
            <p className="mb-2 font-mono text-xs text-slate-500">
              {t("legal.lastUpdated", "Last updated")}: December 2026
            </p>
            <p className="mb-12 text-sm leading-relaxed text-slate-400">
              {t(
                "legal.deletionIntro",
                "This page explains how you can request the deletion of your personal data held by Cloudless, including data we received from Meta platforms (Facebook, Instagram, Threads, WhatsApp) when you or your organization connected those accounts to our services. It implements your right to erasure under GDPR Article 17 and satisfies Meta's Platform Data deletion requirements. Where a translation is provided, the English text is the operative version."
              )}
            </p>

            <div className="space-y-10">
              <Section id="scope" title={t("legal.deletionScopeTitle", "What data this covers")}>
                <p>
                  {t(
                    "legal.deletionScopeBody",
                    "This procedure covers: (a) account data you registered on cloudless.gr (name, email, credentials hash); (b) Platform Data received from Meta — access tokens, page and profile identifiers, published-content records, and insights metrics for accounts that were connected to our SocialAuto publishing platform; (c) contact-form and consultation correspondence; (d) billing records, which we retain only as long as Greek tax law requires (typically 5 years for invoices) before deletion."
                  )}
                </p>
              </Section>

              <Section id="how" title={t("legal.deletionHowTitle", "How to request deletion")}>
                <p>
                  {t(
                    "legal.deletionHowBody1",
                    "Option 1 — disconnect in the app: open your SocialAuto dashboard, remove the connected social account. Deletion of that account's Platform Data starts automatically and completes within 72 hours."
                  )}
                </p>
                <p>
                  {t(
                    "legal.deletionHowBody2",
                    "Option 2 — email: write to tbaltzakis@cloudless.gr with the subject “Data deletion request” from the email address associated with your account. We confirm receipt within 48 hours and complete deletion within 72 hours of verification."
                  )}
                </p>
                <p>
                  {t(
                    "legal.deletionHowBody3",
                    "Option 3 — via Meta: removing the app inside your Facebook or Instagram settings (Settings → Apps and Websites) both revokes our access and signals us through the platform callback to delete the associated data. You may additionally use Meta's data-deletion callback mechanism; it reaches the same procedure."
                  )}
                </p>
              </Section>

              <Section
                id="what"
                title={t("legal.deletionWhatTitle", "What we delete, and what we may keep")}
              >
                <p>
                  {t(
                    "legal.deletionWhatBody1",
                    "Deleted within 72 hours: access tokens and refresh tokens, connected-account identifiers, stored profile and page data, unpublished drafts, scheduled content, conversation threads, and per-account analytics series."
                  )}
                </p>
                <p>
                  {t(
                    "legal.deletionWhatBody2",
                    "Retained only where law requires: invoices and tax records (anonymized where possible after the statutory period), and aggregated, irreversibly anonymized statistics that can no longer be linked to you. We never retain Platform Data for advertising, profiling, or resale — we do not sell or share personal data with third parties under any circumstances."
                  )}
                </p>
              </Section>

              <Section id="confirm" title={t("legal.deletionConfirmTitle", "Confirmation")}>
                <p>
                  {t(
                    "legal.deletionConfirmBody",
                    "When deletion completes we send a written confirmation to your email address listing the categories of data erased and any categories retained under legal obligation with their retention expiry. If you do not receive confirmation within 5 business days, contact us again — the request may not have reached us."
                  )}
                </p>
              </Section>

              <Section
                id="controller"
                title={t("legal.deletionControllerTitle", "Data controller and contact")}
              >
                <p>
                  {t(
                    "legal.deletionControllerBody",
                    "Data controller: Themistoklis Baltzakis, sole proprietorship (cloudless.gr), Athens, Greece — tax ID (AFM) 115307716. Contact for all data-protection matters: tbaltzakis@cloudless.gr. You also have the right to lodge a complaint with the Hellenic Data Protection Authority (dpa.gr) if you believe your erasure request was not honored."
                  )}
                </p>
              </Section>
            </div>
          </ScrollReveal>
        </div>
      </div>
    </>
  );
}
