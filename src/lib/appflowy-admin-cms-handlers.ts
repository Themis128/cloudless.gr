import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import { isAppFlowyConfigured, listAllWorkspaces } from "@/lib/appflowy";
import { appflowyWriteNotImplemented } from "@/lib/appflowy-admin-stub";
import {
  archiveCmsPage,
  createCmsPage,
  replaceCmsPage,
  type CmsWriteSpec,
} from "@/lib/appflowy-cms-write";

type ListResult = Record<string, unknown>;

async function primaryWorkspaceId(): Promise<string | null> {
  const workspaces = await listAllWorkspaces();
  return workspaces[0]?.workspace_id ?? null;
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
  /** When present, POST/PATCH/DELETE write through to AppFlowy. */
  write?: CmsWriteSpec;
}) {
  const { surface, listKey, list, createRequired, write } = opts;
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

    if (!write) return appflowyWriteNotImplemented(surface);

    try {
      const result = await createCmsPage(write, body);
      if (result === null) {
        return NextResponse.json({ error: writeFailed }, { status: 502 });
      }
      if ("conflict" in result) {
        return NextResponse.json(
          { error: "A page with this name already exists" },
          { status: 409 }
        );
      }
      return NextResponse.json({ ok: true, pageId: result.view_id }, { status: 201 });
    } catch {
      console.error(`[Admin AppFlowy ${surface}] POST failed`);
      return NextResponse.json({ error: writeFailed }, { status: 500 });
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

    if (!body.pageId || typeof body.pageId !== "string") {
      return NextResponse.json({ error: "pageId is required" }, { status: 400 });
    }

    if (!write) return appflowyWriteNotImplemented(surface);

    try {
      const result = await replaceCmsPage(write, body.pageId, body);
      if (result === null) {
        return NextResponse.json({ error: writeFailed }, { status: 502 });
      }
      if ("notFound" in result) {
        return NextResponse.json({ error: "Page not found" }, { status: 404 });
      }
      if ("conflict" in result) {
        return NextResponse.json(
          { error: "A live page with that name already exists" },
          { status: 409 }
        );
      }
      return NextResponse.json({ ok: true, pageId: result.view_id });
    } catch {
      console.error(`[Admin AppFlowy ${surface}] PATCH failed`);
      return NextResponse.json({ error: writeFailed }, { status: 500 });
    }
  }

  async function DELETE(request: NextRequest) {
    const auth = await requireAdmin(request);
    if (!auth.ok) return auth.response;

    const pageId = new URL(request.url).searchParams.get("pageId");
    if (!pageId) {
      return NextResponse.json({ error: "pageId query parameter is required" }, { status: 400 });
    }

    if (!write) return appflowyWriteNotImplemented(surface);

    try {
      const workspaceId = await primaryWorkspaceId();
      if (!workspaceId) {
        return NextResponse.json({ error: notConfigured }, { status: 503 });
      }
      const result = await archiveCmsPage(workspaceId, pageId);
      if (result === null) {
        return NextResponse.json({ error: writeFailed }, { status: 502 });
      }
      if ("notFound" in result) {
        return NextResponse.json({ error: "Page not found" }, { status: 404 });
      }
      return NextResponse.json({ ok: true });
    } catch {
      console.error(`[Admin AppFlowy ${surface}] DELETE failed`);
      return NextResponse.json({ error: writeFailed }, { status: 500 });
    }
  }

  return { GET, POST, PATCH, DELETE };
}
