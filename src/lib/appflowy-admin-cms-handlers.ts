import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import { isAppFlowyConfigured } from "@/lib/appflowy";
import { appflowyWriteNotImplemented } from "@/lib/appflowy-admin-stub";

type ListResult = Record<string, unknown>;

/** Optional real write implementations; absent → the 501 stub stays. */
export interface AppFlowyAdminWrites {
  create: (
    body: Record<string, unknown>
  ) => Promise<{ view_id?: string } | { conflict: true } | null>;
  update: (
    pageId: string,
    body: Record<string, unknown>
  ) => Promise<{ view_id?: string } | { notFound: true } | { conflict: true } | null>;
  archive: (pageId: string) => Promise<{ archived: true } | { notFound: true } | boolean | null>;
}

/**
 * Shared AppFlowy admin CMS route handlers (FAQs / Services / Case Studies).
 * Keeps per-resource route.ts thin to avoid Sonar duplication on stubs.
 */
export function createAppFlowyAdminHandlers(opts: {
  surface: string;
  listKey: string;
  list: () => Promise<unknown[]>;
  createRequired: {
    field: string;
    message: string;
    read: (body: Record<string, unknown>) => unknown;
  };
  writes?: AppFlowyAdminWrites;
}) {
  const { surface, listKey, list, createRequired, writes } = opts;
  const notConfigured = `AppFlowy ${surface} not configured`;
  const listFailed = `Failed to list ${surface.toLowerCase()}`;
  const writeFailed = `Failed to write ${surface.toLowerCase()}`;

  async function GET(request: NextRequest) {
    const auth = await requireAdmin(request);
    if (!auth.ok) return auth.response;

    if (!(await isAppFlowyConfigured())) {
      return NextResponse.json({ error: notConfigured }, { status: 503 });
    }

    try {
      const items = await list();
      const body: ListResult = { [listKey]: items, count: items.length };
      return NextResponse.json(body);
    } catch {
      console.error(`[Admin AppFlowy ${surface}] GET failed`);
      return NextResponse.json({ error: listFailed }, { status: 500 });
    }
  }

  async function POST(request: NextRequest) {
    const auth = await requireAdmin(request);
    if (!auth.ok) return auth.response;

    if (!(await isAppFlowyConfigured())) {
      return NextResponse.json({ error: notConfigured }, { status: 503 });
    }

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }

    const value = createRequired.read(body);
    if (typeof value !== "string" || !value.trim()) {
      return NextResponse.json({ error: createRequired.message }, { status: 400 });
    }

    if (!writes) return appflowyWriteNotImplemented(surface);
    try {
      const created = await writes.create(body);
      if (created && "conflict" in created) {
        return NextResponse.json(
          { error: `A live ${surface.toLowerCase()} page with that name already exists` },
          { status: 409 }
        );
      }
      if (!created?.view_id) {
        return NextResponse.json(
          { error: `Failed to create ${surface.toLowerCase()}` },
          { status: 502 }
        );
      }
      return NextResponse.json({ view_id: created.view_id }, { status: 201 });
    } catch {
      console.error(`[Admin AppFlowy ${surface}] POST failed`);
      return NextResponse.json(
        { error: `Failed to create ${surface.toLowerCase()}` },
        { status: 502 }
      );
    }
  }

  async function PATCH(request: NextRequest) {
    const auth = await requireAdmin(request);
    if (!auth.ok) return auth.response;

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }

    if (!body.pageId) {
      return NextResponse.json({ error: "pageId is required" }, { status: 400 });
    }
    const updateValue = createRequired.read(body);
    if (typeof updateValue !== "string" || !updateValue.trim()) {
      return NextResponse.json({ error: createRequired.message }, { status: 400 });
    }

    if (!writes) return appflowyWriteNotImplemented(surface);
    try {
      const updated = await writes.update(String(body.pageId), body);
      if (updated && "conflict" in updated) {
        return NextResponse.json(
          { error: `A live ${surface.toLowerCase()} page with that name already exists` },
          { status: 409 }
        );
      }
      if (updated && "notFound" in updated) {
        return NextResponse.json({ error: `${surface} entry not found` }, { status: 404 });
      }
      if (!updated || !("view_id" in updated) || !updated.view_id) {
        return NextResponse.json({ error: writeFailed }, { status: 502 });
      }
      return NextResponse.json({ view_id: updated.view_id });
    } catch {
      console.error(`[Admin AppFlowy ${surface}] PATCH failed`);
      return NextResponse.json(
        { error: `Failed to update ${surface.toLowerCase()}` },
        { status: 502 }
      );
    }
  }

  async function DELETE(request: NextRequest) {
    const auth = await requireAdmin(request);
    if (!auth.ok) return auth.response;

    const pageId = new URL(request.url).searchParams.get("pageId");
    if (!pageId) {
      return NextResponse.json({ error: "pageId query parameter is required" }, { status: 400 });
    }

    if (!writes) return appflowyWriteNotImplemented(surface);
    try {
      const result = await writes.archive(pageId);
      if (result === null || result === false) {
        return NextResponse.json(
          { error: `Failed to archive ${surface.toLowerCase()}` },
          { status: 502 }
        );
      }
      if (typeof result === "object" && "notFound" in result) {
        return NextResponse.json({ error: `${surface} entry not found` }, { status: 404 });
      }
      return NextResponse.json({ archived: true });
    } catch {
      console.error(`[Admin AppFlowy ${surface}] DELETE failed`);
      return NextResponse.json(
        { error: `Failed to archive ${surface.toLowerCase()}` },
        { status: 502 }
      );
    }
  }

  return { GET, POST, PATCH, DELETE };
}
