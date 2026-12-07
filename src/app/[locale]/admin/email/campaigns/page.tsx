"use client";

import { fetchWithAuth } from "@/lib/fetch-with-auth";
import { useEffect, useState } from "react";
import { Link } from "@/i18n/navigation";

interface ACList {
  id: string;
  name: string;
  subscriber_count: string;
}

interface ACAutomation {
  id: string;
  name?: string;
  status?: string;
}

interface ACCampaign {
  id: string;
  name: string;
  subject?: string;
  status?: string;
  sdate?: string;
  uniqueopens?: string;
  send_amt?: string;
}

export default function EmailCampaignsPage() {
  const [totalSubscribers, setTotalSubscribers] = useState<number | null>(null);
  const [linkedinSubscribers, setLinkedinSubscribers] = useState<number | null>(null);
  const [lists, setLists] = useState<ACList[]>([]);
  const [automations, setAutomations] = useState<ACAutomation[]>([]);
  const [campaigns, setCampaigns] = useState<ACCampaign[]>([]);
  const [acConfigured, setAcConfigured] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const [statsRes, listsRes, autoRes, campRes] = await Promise.all([
        fetchWithAuth("/api/admin/email/stats"),
        fetchWithAuth("/api/admin/email/lists"),
        fetchWithAuth("/api/admin/email/automations"),
        fetchWithAuth("/api/admin/email/campaigns"),
      ]);
      if (statsRes.ok) {
        const stats = (await statsRes.json()) as {
          totalSubscribers: number | null;
          linkedinSubscribers?: number | null;
        };
        setTotalSubscribers(stats.totalSubscribers ?? null);
        setLinkedinSubscribers(stats.linkedinSubscribers ?? null);
      }

      if (listsRes.ok) {
        const body = (await listsRes.json()) as {
          configured?: boolean;
          lists?: ACList[];
        };
        if (body.configured === false) setAcConfigured(false);
        setLists(body.lists ?? []);
      }

      if (autoRes.ok) {
        const body = (await autoRes.json()) as {
          configured?: boolean;
          automations?: ACAutomation[];
        };
        if (body.configured === false) setAcConfigured(false);
        setAutomations(body.automations ?? []);
      }

      if (campRes.ok) {
        const body = (await campRes.json()) as {
          configured?: boolean;
          campaigns?: ACCampaign[];
        };
        if (body.configured === false) setAcConfigured(false);
        setCampaigns(body.campaigns ?? []);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void (async () => {
      await load();
    })();
  }, []);

  return (
    <div>
      <div className="mb-6">
        <Link href="/admin/email" className="font-mono text-xs text-slate-500 hover:text-slate-300">
          ← Email
        </Link>
      </div>

      <div className="mb-8">
        <div className="mb-4 inline-flex items-center gap-2 rounded-full border border-orange-500/20 bg-orange-500/10 px-3 py-1.5">
          <span className="h-2 w-2 animate-pulse rounded-full bg-orange-400" />
          <span className="font-mono text-xs text-orange-400">EMAIL MARKETING</span>
        </div>
        <h1 className="font-heading text-2xl font-bold text-white">Campaigns &amp; Audience</h1>
      </div>

      {loading && <Spinner />}
      {error && <ErrorMsg msg={error} />}

      {!loading && !error && (
        <div className="space-y-10">
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
            <MetricCard
              label="Newsletter Subscribers"
              value={totalSubscribers === null ? "—" : totalSubscribers.toLocaleString()}
            />
            <MetricCard
              label="LinkedIn Newsletter"
              value={linkedinSubscribers === null ? "—" : linkedinSubscribers.toLocaleString()}
            />
            <MetricCard label="Campaigns" value={campaigns.length.toLocaleString()} />
            <MetricCard label="ActiveCampaign Lists" value={lists.length.toLocaleString()} />
            <MetricCard label="Automations" value={automations.length.toLocaleString()} />
          </div>

          {!acConfigured && (
            <div className="rounded-xl border border-yellow-900/30 bg-yellow-950/10 p-4">
              <p className="font-mono text-xs text-yellow-400">
                ActiveCampaign is not connected. Add{" "}
                <code className="text-yellow-300">ACTIVECAMPAIGN_API_URL</code> and{" "}
                <code className="text-yellow-300">ACTIVECAMPAIGN_API_TOKEN</code> (Settings →
                Developer → API Access), then restart the app. Until then campaigns, lists, and
                automations stay empty.
              </p>
              <p className="mt-2 font-mono text-xs text-yellow-300">
                <Link href="/admin/integrations" className="underline hover:text-yellow-100">
                  Open Integrations →
                </Link>
              </p>
            </div>
          )}

          <section>
            <h2 className="mb-3 font-mono text-xs font-medium tracking-wider text-slate-400">
              CAMPAIGNS
            </h2>
            <div className="overflow-hidden rounded-xl border border-slate-800">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/50">
                    <th className="px-4 py-3 text-left font-mono text-xs text-slate-500">
                      Campaign
                    </th>
                    <th className="px-4 py-3 text-left font-mono text-xs text-slate-500">
                      Subject
                    </th>
                    <th className="px-4 py-3 text-right font-mono text-xs text-slate-500">Sent</th>
                    <th className="px-4 py-3 text-right font-mono text-xs text-slate-500">Opens</th>
                    <th className="px-4 py-3 text-right font-mono text-xs text-slate-500">
                      Status
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800">
                  {campaigns.length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-8 text-center font-mono text-sm text-slate-600">
                        {acConfigured
                          ? "No campaigns yet."
                          : "Connect ActiveCampaign to load campaigns."}
                      </td>
                    </tr>
                  )}
                  {campaigns.map((c) => (
                    <tr key={c.id} className="transition-colors hover:bg-slate-800/30">
                      <td className="px-4 py-3 font-mono text-sm text-white">{c.name}</td>
                      <td className="px-4 py-3 font-mono text-sm text-slate-300">
                        {c.subject ?? "—"}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-sm text-slate-300">
                        {Number.parseInt(c.send_amt ?? "0", 10).toLocaleString()}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-sm text-slate-300">
                        {Number.parseInt(c.uniqueopens ?? "0", 10).toLocaleString()}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs text-slate-400">
                        {c.status ?? "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section>
            <h2 className="mb-3 font-mono text-xs font-medium tracking-wider text-slate-400">
              ACTIVECAMPAIGN LISTS
            </h2>
            <div className="overflow-hidden rounded-xl border border-slate-800">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/50">
                    <th className="px-4 py-3 text-left font-mono text-xs text-slate-500">List</th>
                    <th className="px-4 py-3 text-right font-mono text-xs text-slate-500">
                      Subscribers
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800">
                  {lists.length === 0 && (
                    <tr>
                      <td colSpan={2} className="py-8 text-center font-mono text-sm text-slate-600">
                        {acConfigured ? "No lists found." : "Connect ActiveCampaign to load lists."}
                      </td>
                    </tr>
                  )}
                  {lists.map((l) => (
                    <tr key={l.id} className="transition-colors hover:bg-slate-800/30">
                      <td className="px-4 py-3 font-mono text-sm text-white">{l.name}</td>
                      <td className="px-4 py-3 text-right font-mono text-sm text-slate-300">
                        {Number.parseInt(l.subscriber_count, 10).toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section>
            <h2 className="mb-3 font-mono text-xs font-medium tracking-wider text-slate-400">
              AUTOMATIONS
            </h2>
            <div className="overflow-hidden rounded-xl border border-slate-800">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/50">
                    <th className="px-4 py-3 text-left font-mono text-xs text-slate-500">
                      Automation
                    </th>
                    <th className="px-4 py-3 text-right font-mono text-xs text-slate-500">
                      Status
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800">
                  {automations.length === 0 && (
                    <tr>
                      <td colSpan={2} className="py-8 text-center font-mono text-sm text-slate-600">
                        {acConfigured
                          ? "No automations configured."
                          : "Connect ActiveCampaign to load automations."}
                      </td>
                    </tr>
                  )}
                  {automations.map((a) => (
                    <tr key={a.id} className="transition-colors hover:bg-slate-800/30">
                      <td className="px-4 py-3 font-mono text-sm text-white">{a.name ?? a.id}</td>
                      <td className="px-4 py-3 text-right font-mono text-xs text-slate-400">
                        {a.status ?? "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

function MetricCard({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div className="bg-void-light/50 rounded-xl border border-slate-800 p-3">
      <p className="font-mono text-[10px] text-slate-500">{label}</p>
      <p className="mt-1 font-mono text-sm font-bold text-white">{value}</p>
    </div>
  );
}

function Spinner() {
  return (
    <div className="flex items-center gap-3 text-slate-400">
      <div className="h-4 w-4 animate-spin rounded-full border-2 border-orange-400 border-t-transparent" />
      <span className="font-mono text-sm">Loading...</span>
    </div>
  );
}

function ErrorMsg({ msg }: { readonly msg: string }) {
  return (
    <div className="rounded-lg border border-red-900/30 bg-red-950/10 px-4 py-3 font-mono text-sm text-red-400">
      {msg}
    </div>
  );
}
