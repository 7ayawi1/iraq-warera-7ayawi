import { db } from "@/db";
import { sql } from "drizzle-orm";
import { serverKey } from "@/lib/warera";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await db.execute(sql`select 1`);
    return Response.json({ ok: true, hasServerKey: !!serverKey() });
  } catch {
    return Response.json({ ok: false, hasServerKey: !!serverKey() }, { status: 500 });
  }
}
