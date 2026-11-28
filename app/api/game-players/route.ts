import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";
import { fetchAll } from "@/lib/fetchAll";

export const dynamic = "force-dynamic";
export const revalidate = 0;

// Kaikki tallennetut ottelukokoonpanot (takautuva testi).
export async function GET() {
  const supabase = getSupabaseAdmin();
  const { data, error } = await fetchAll((a, b) =>
    supabase.from("game_players").select("date, team, player_name, minutes, did_play, starter").order("date").range(a, b)
  );
  if (error) return NextResponse.json({ error: `${error.message}. Onko supabase/add_game_players.sql ajettu?`, rows: [] }, { status: 500 });
  return NextResponse.json({ rows: data ?? [] }, { headers: { "Cache-Control": "no-store" } });
}
