import { NextRequest } from "next/server";
import { WARERA_TRPC, fetchWithTimeout, pickKey, upstreamHeaders } from "@/lib/warera";

export const dynamic = "force-dynamic";

/** GET /api/trpc/<procedure>?input=<json>  →  WarEra tRPC (api2.warera.io) */
export async function GET(req: NextRequest, ctx: { params: Promise<{ proc: string }> }) {
  const { proc } = await ctx.params;
  if (!/^[A-Za-z0-9_.]+$/.test(proc)) {
    return Response.json({ error: "Invalid procedure" }, { status: 400 });
  }
  const input = req.nextUrl.searchParams.get("input");
  const url = `${WARERA_TRPC}/${proc}${input ? `?input=${encodeURIComponent(input)}` : ""}`;

  try {
    const res = await fetchWithTimeout(url, { headers: upstreamHeaders(pickKey(req)) }, 30000);
    const body = await res.arrayBuffer();
    return new Response(body, {
      status: res.status,
      headers: {
        "Content-Type": res.headers.get("content-type") || "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  } catch (e) {
    return Response.json(
      { error: "تعذّر الاتصال بخادم WarEra", details: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}
