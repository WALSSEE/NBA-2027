import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";
import { backfillBoxPlayers } from "@/lib/boxBackfill";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const SEASON = process.env.NBA_SEASON ?? "2026-27";

// Ottelukohtaiset kokoonpanot ESPN:n box scoreista (kuka pelasi, minuutit).
// Teams-sivun nappi kutsuu tätä toistuvasti, kunnes remainingDates = 0.
export async function GET(request: Request) {
  if (request.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const r = await backfillBoxPlayers(getSupabaseAdmin(), SEASON, 5);
    return NextResponse.json({ ok: true, ...r });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message ?? String(e) }, { status: 500 });
  }
}
