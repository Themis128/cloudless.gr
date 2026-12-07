"use client";

import { Link } from "@/i18n/navigation";

/**
 * Audience segment cards — the three-channel funnel strategy
 * (A emailable / B LinkedIn connections / C newsletter subscribers),
 * computed live over EspoCRM. Shared by the funnel-audit page (which
 * passes its already-fetched segments) and the search-funnel page.
 * Counts reclassify automatically as leads join or leave the CRM.
 */

export interface AudienceSegmentsData {
  A_emailable: { total: number; untouched: number; dead?: number };
  B_connections: {
    total: number;
    untouched: number;
    dead?: number;
    hot: number;
    warm: number;
    untaggedTier: number;
  };
  C_newsletter: { total: number; untouched: number; dead?: number };
  other: { total: number };
  emailable_total: number;
  total: number;
}

export function AudienceSegments({ segments }: { segments: AudienceSegmentsData }) {
  return (
    <div className="rounded-xl border border-slate-800 p-4">
      <h2 className="font-heading text-sm font-semibold text-white">Audience segments</h2>
      <p className="mt-1 font-mono text-[11px] text-slate-500">
        Live from EspoCRM — reclassifies automatically as leads join or leave. Untouched = CRM
        status still New; Dead leads are excluded from nurture coverage.
      </p>
      <div className="mt-3 grid gap-3 md:grid-cols-3">
        {(
          [
            {
              key: "A",
              title: "A · Emailable",
              channel: "email lane — survey → quiet-lead ladder → audit",
              total: segments.A_emailable.total,
              untouched: segments.A_emailable.untouched,
              dead: segments.A_emailable.dead,
              sub: `${segments.emailable_total} routable mailboxes CRM-wide`,
              accent: "text-neon-green",
            },
            {
              key: "B",
              title: "B · LinkedIn connections",
              channel: "LinkedIn DM lane — hot first, tier-paced",
              total: segments.B_connections.total,
              untouched: segments.B_connections.untouched,
              dead: segments.B_connections.dead,
              sub: `${segments.B_connections.hot} hot · ${segments.B_connections.warm} warm · ${segments.B_connections.untaggedTier} untagged`,
              accent: "text-neon-cyan",
            },
            {
              key: "C",
              title: "C · Newsletter subscribers",
              channel: "newsletter content lane — one CTA per edition",
              total: segments.C_newsletter.total,
              untouched: segments.C_newsletter.untouched,
              dead: segments.C_newsletter.dead,
              sub: "graduate to connections via first-touch lane",
              accent: "text-neon-magenta",
            },
          ] as const
        ).map((seg) => {
          // Match the funnel-stage audit: Dead leads are neither nurtured nor
          // untouched, so coverage is measured over nurtureable leads only.
          const dead = seg.dead ?? 0; // absent on stale/cached payloads
          const touched = seg.total - seg.untouched - dead;
          const nurtureable = seg.total - dead;
          const pct = nurtureable > 0 ? Math.round((100 * touched) / nurtureable) : 0;
          return (
            <div key={seg.key} className="rounded-lg border border-slate-700/60 p-3">
              <p className={`font-mono text-xs font-semibold ${seg.accent}`}>{seg.title}</p>
              <p className="mt-1 font-mono text-2xl font-bold text-white">
                {seg.total.toLocaleString()}
              </p>
              <p className="mt-0.5 font-mono text-[10px] text-slate-500">{seg.sub}</p>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-slate-800">
                <div className="bg-neon-cyan/70 h-full rounded-full" style={{ width: `${pct}%` }} />
              </div>
              <p className="mt-1 font-mono text-[10px] text-slate-400">
                {touched} nurtured · {seg.untouched} untouched
                {dead > 0 ? ` · ${dead} dead` : ""} ({pct}% coverage)
              </p>
              <p className="mt-1 font-mono text-[10px] text-slate-600">{seg.channel}</p>
              <Link
                href={`/admin/analytics/funnel-communications?segment=${seg.key}`}
                className="text-neon-cyan/80 mt-1 inline-block font-mono text-[10px] hover:underline"
              >
                communication log →
              </Link>
            </div>
          );
        })}
      </div>
      {segments.other.total > 0 ? (
        <p className="mt-2 font-mono text-[10px] text-slate-600">
          + {segments.other.total} other leads outside the three lanes (organic without routable
          email)
        </p>
      ) : null}
    </div>
  );
}
