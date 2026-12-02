import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";
import { fetchAll } from "@/lib/fetchAll";

export const dynamic = "force-dynamic";
export const revalidate = 0;

// Kaikki tallennetut ottelukokoonpanot (takautuva testi).
// ?stats=1 lisää pelaajatilastot ja ottelun (Props-välilehti).
export async function GET(request: Request) {
  const supabase = getSupabaseAdmin();
  const stats = new URL(request.url).searchParams.get("stats") === "1";
  const cols = stats
    ? "date, home, away, team, player_name, minutes, did_play, starter, pts, reb, ast, fg3m, fg3a, fga, fta"
    : "date, team, player_name, minutes, did_play, starter";
  const { data, error } = await fetchAll((a, b) => supabase.from("game_players").select(cols).order("date").range(a, b));
  if (error) return NextResponse.json({ error: `${error.message}. Onko supabase/add_game_players.sql${stats ? " ja add_props.sql" : ""} ajettu?`, rows: [] }, { status: 500 });
  return NextResponse.json({ rows: data ?? [] }, { headers: { "Cache-Control": "no-store" } });
}
