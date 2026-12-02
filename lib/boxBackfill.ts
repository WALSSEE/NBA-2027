import { fetchBoxPlayersForDate } from "@/lib/scheduleFetch";
import { fetchAll } from "@/lib/fetchAll";

// Hakee kokoonpanot (game_players) pelatuille runkosarjaotteluille, joilta ne puuttuvat.
// Käsittelee kerralla enintään maxDates päivää.
export async function backfillBoxPlayers(supabase: any, season: string, maxDates = 5) {
  const seasonStart = `${season.slice(0, 4)}-10-01`;
  const today = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
  const { data: played, error } = await fetchAll((a, b) =>
    supabase
      .from("schedule")
      .select("date, home, away")
      .gte("date", seasonStart)
      .lt("date", today)
      .not("home_score", "is", null)
      .neq("season_type", "pre")
      .order("date")
      .range(a, b)
  );
  if (error) throw new Error(error.message);
  // pts-sarake (add_props.sql): päivät, joilta tilastot puuttuvat, haetaan uudelleen.
  let withStats = true;
  let { data: have, error: e2 } = await fetchAll((a, b) => supabase.from("game_players").select("date, team, did_play, pts").gte("date", seasonStart).range(a, b));
  if (e2 && /pts/.test(e2.message)) {
    withStats = false;
    ({ data: have, error: e2 } = await fetchAll((a, b) => supabase.from("game_players").select("date, team").gte("date", seasonStart).range(a, b)));
  }
  if (e2) throw new Error(`${e2.message}. Onko supabase/add_game_players.sql ajettu?`);
  const haveKey = new Set((have ?? []).map((r: any) => `${r.date}|${r.team}`));
  const noStats = new Set(withStats ? (have ?? []).filter((r: any) => r.did_play && r.pts == null).map((r: any) => r.date) : []);
  const missingDates = Array.from(
    new Set((played ?? []).filter((g: any) => !haveKey.has(`${g.date}|${g.home}`) || !haveKey.has(`${g.date}|${g.away}`) || noStats.has(g.date)).map((g: any) => g.date))
  ).sort();
  const dates = missingDates.slice(0, maxDates);
  const log: string[] = [];
  let rows = 0;
  for (const date of dates) {
    try {
      const games = await fetchBoxPlayersForDate(date);
      const ins = games.flatMap((g) =>
        g.players.map((p) => {
          const row: Record<string, unknown> = { date, home: g.home, away: g.away, ...p };
          if (!withStats) for (const k of ["pts", "reb", "ast", "fg3m", "fg3a", "fga", "fta"]) delete row[k];
          return row;
        })
      );
      if (ins.length) {
        const { error: e3 } = await supabase.from("game_players").upsert(ins, { onConflict: "date,team,player_name" });
        if (e3) log.push(`${date}: ${e3.message}`);
        else rows += ins.length;
      }
      log.push(`${date}: ${games.length} ottelua, ${ins.length} pelaajariviä`);
    } catch (e: any) {
      log.push(`${date}: ${e?.message ?? e}`);
    }
  }
  return { rows, processedDates: dates.length, remainingDates: Math.max(0, missingDates.length - dates.length), log };
}
