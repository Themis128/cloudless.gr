"use client";

/**
 * Funnel communications — per-lead log of when and what kind of contact
 * each funnel lead has received (LinkedIn nurture lanes + CRM notes).
 * Data: GET /api/admin/funnel/communications. Live from EspoCRM.
 */
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Link, useRouter } from "@/i18n/navigation";
import { useSearchParams } from "next/navigation";
import { fetchWithAuth } from "@/lib/fetch-with-auth";
import { espoDateToMs } from "@/lib/espo-date";
import { Spinner, ErrorMsg } from "@/components/admin/CampaignPageKit";

type TouchKind =
  | "linkedin_connections"
  | "linkedin_newsletter"
  | "email_campaign"
  | "email_nurture"
  | "crm_note"
  | "other";

interface LeadTouch {
  at: string | null;
  kind: TouchKind;
  excerpt: string;
}

interface LeadCommunication {
  leadId: string;
  name: string;
  segment: "A" | "B" | "C" | "other";
  status: string;
  profileUrl: string | null;
  emailAddress: string | null;
  touchCount: number;
  lastTouchAt: string | null;
  kinds: TouchKind[];
  touches: LeadTouch[];
}

interface CommsResponse {
  leads: LeadCommunication[];
  total: number;
  scope: string;
  fetchedAt: string;
}

const KIND_LABEL: Record<TouchKind, string> = {
  linkedin_connections: "LinkedIn DM (connections lane)",
  linkedin_newsletter: "LinkedIn touch (newsletter lane)",
  email_campaign: "Email campaign",
  email_nurture: "Email nurture follow-up",
  crm_note: "CRM note",
  other: "other",
};

const SEGMENT_LABEL: Record<string, string> = {
  A: "A · Emailable",
  B: "B · Connection",
  C: "C · Newsletter",
  other: "other",
};

const SEGMENT_ACCENT: Record<string, string> = {
  A: "text-neon-green",
  B: "text-neon-cyan",
  C: "text-neon-magenta",
  other: "text-slate-400",
};

function fmtAt(iso: string | null): string {
  // EspoCRM emits "YYYY-MM-DD HH:MM:SS" (UTC, no zone) — `new Date()`
  // reads that as LOCAL time; espoDateToMs normalises to real UTC.
  const ms = espoDateToMs(iso);
  if (ms == null) return "—";
  return new Date(ms).toLocaleString("en-IE", {
    timeZone: "Europe/Athens",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function FunnelCommunicationsPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const segment = searchParams.get("segment") ?? "";
  const untouched = searchParams.get("untouched") === "1";
  const [data, setData] = useState<CommsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState<string | null>(null);
  // Stale-response guard: rapid filter changes fire concurrent loads —
  // only the latest sequence may write state.
  const reqSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++reqSeq.current;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (segment) params.set("segment", segment);
      if (untouched) params.set("untouched", "1");
      params.set("limit", "1000");
      const res = await fetchWithAuth(`/api/admin/funnel/communications?${params.toString()}`);
      if (seq !== reqSeq.current) return;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setData((await res.json()) as CommsResponse);
    } catch (err) {
      // A superseded request must not overwrite the newer view's state
      // (stale error) nor dismiss the spinner for the in-flight load.
      if (seq !== reqSeq.current) return;
      setError(err instanceof Error ? err.message : "Failed to load");
      setData(null);
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [segment, untouched]);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) load().catch(() => {});
    });
    return () => {
      cancelled = true;
    };
  }, [load]);

  function setFilter(key: "segment" | "untouched", value: string) {
    const params = new URLSearchParams(searchParams.toString());
    if (value) params.set(key, value);
    else params.delete(key);
    router.replace(`/admin/analytics/funnel-communications?${params.toString()}`);
  }

  return (
    <div className="space-y-6">
      <div>
        <Link
          href="/admin/analytics/funnel-audit"
          className="hover:text-neon-cyan font-mono text-xs text-slate-500 transition-colors"
        >
          ← Funnel audit
        </Link>
        <h1 className="font-heading mt-3 text-2xl font-bold text-white">Funnel communications</h1>
        <p className="font-body mt-1 text-slate-400">
          When and what kind of contact each funnel lead has received — live from EspoCRM notes.
        </p>
        {data ? <p className="mt-1 font-mono text-[11px] text-slate-600">{data.scope}</p> : null}
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2">
        {["", "A", "B", "C", "other"].map((s) => (
          <button
            key={s || "all"}
            type="button"
            onClick={() => setFilter("segment", s)}
            className={`rounded-lg border px-3 py-1.5 font-mono text-xs transition-all ${
              segment === s
                ? "border-neon-cyan/50 bg-neon-cyan/10 text-neon-cyan"
                : "border-slate-700 text-slate-400 hover:text-slate-200"
            }`}
          >
            {s === "" ? "All segments" : SEGMENT_LABEL[s]}
          </button>
        ))}
        <button
          type="button"
          onClick={() => setFilter("untouched", untouched ? "" : "1")}
          className={`rounded-lg border px-3 py-1.5 font-mono text-xs transition-all ${
            untouched
              ? "border-neon-magenta/50 bg-neon-magenta/10 text-neon-magenta"
              : "border-slate-700 text-slate-400 hover:text-slate-200"
          }`}
        >
          Untouched only
        </button>
        {data ? (
          <span className="ml-auto font-mono text-xs text-slate-500">
            {data.leads.length < data.total
              ? `${data.leads.length.toLocaleString()} of ${data.total.toLocaleString()} leads`
              : `${data.total.toLocaleString()} leads`}
          </span>
        ) : null}
      </div>

      {loading ? <Spinner /> : null}
      {error ? <ErrorMsg msg={error} /> : null}

      {!loading && !error && data ? (
        <div className="overflow-hidden rounded-xl border border-slate-800">
          <table className="w-full">
            <thead>
              <tr className="border-b border-slate-800 bg-slate-900/50">
                <th className="px-4 py-3 text-left font-mono text-xs text-slate-500">Lead</th>
                <th className="px-4 py-3 text-left font-mono text-xs text-slate-500">Segment</th>
                <th className="px-4 py-3 text-left font-mono text-xs text-slate-500">Status</th>
                <th className="px-4 py-3 text-left font-mono text-xs text-slate-500">
                  Last contact
                </th>
                <th className="px-4 py-3 text-left font-mono text-xs text-slate-500">Channel</th>
                <th className="px-4 py-3 text-right font-mono text-xs text-slate-500">Touches</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {data.leads.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-10 text-center font-mono text-sm text-slate-600">
                    No leads match this filter.
                  </td>
                </tr>
              ) : null}
              {data.leads.map((lead) => (
                <Fragment key={lead.leadId}>
                  <tr
                    onClick={() => setExpanded(expanded === lead.leadId ? null : lead.leadId)}
                    className="cursor-pointer transition-colors hover:bg-slate-800/30"
                  >
                    <td className="px-4 py-2.5">
                      <p className="font-mono text-sm text-white">{lead.name}</p>
                      {lead.profileUrl ? (
                        <a
                          href={lead.profileUrl}
                          target="_blank"
                          rel="noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          className="text-neon-cyan/70 font-mono text-[10px] hover:underline"
                        >
                          linkedin ↗
                        </a>
                      ) : lead.emailAddress ? (
                        <span className="font-mono text-[10px] text-slate-500">
                          {lead.emailAddress}
                        </span>
                      ) : null}
                    </td>
                    <td className="px-4 py-2.5">
                      <span className={`font-mono text-xs ${SEGMENT_ACCENT[lead.segment]}`}>
                        {lead.segment}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-400">
                      {lead.status || "—"}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-300">
                      {fmtAt(lead.lastTouchAt)}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[11px] text-slate-400">
                      {lead.kinds.length > 0
                        ? lead.kinds.map((k) => KIND_LABEL[k]).join(" + ")
                        : "— never contacted —"}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-xs text-white">
                      {lead.touchCount}
                    </td>
                  </tr>
                  {expanded === lead.leadId && lead.touches.length > 0 ? (
                    <tr key={`${lead.leadId}-detail`} className="bg-slate-900/40">
                      <td colSpan={6} className="px-6 py-3">
                        <ul className="space-y-1.5">
                          {lead.touches.map((t, i) => (
                            <li key={i} className="font-mono text-[11px] text-slate-400">
                              <span className="text-slate-500">{fmtAt(t.at)}</span>
                              <span className="text-neon-cyan/80 mx-2">{KIND_LABEL[t.kind]}</span>
                              <span className="text-slate-500">{t.excerpt}</span>
                            </li>
                          ))}
                        </ul>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
