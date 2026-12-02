import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";
import { fetchAll } from "@/lib/fetchAll";
import { indexLogs, type BoxLog, type StatKey } from "@/lib/props";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// GET: seuratut vedot. Samalla täydennetään close (prop_odds: viimeisin ennen alkua;
// sama kirja jos löytyy, muuten yleisin linja ja mediaanihinnat) ja tulos (game_players).
export async function GET() {
  const supabase = getSupabaseAdmin();
  const { data: bets, error } = await supabase.from("prop_bets").select("*").order("date", { ascending: false }).order("created_at", { ascending: false }).limit(1000);
  if (error) return NextResponse.json({ error: `${error.message}. Onko supabase/add_props.sql ajettu?`, bets: [] }, { status: 500 });
  const now = Date.now();
  const needClose = (bets ?? []).filter((b: any) => b.close_line == null && b.event_id && b.commence && new Date(b.commence).getTime() < now);
  const needResult = (bets ?? []).filter((b: any) => b.result == null && b.commence && new Date(b.commence).getTime() < now - 3 * 3600 * 1000);
  const notes: string[] = [];

  if (needClose.length) {
    const ids = Array.from(new Set(needClose.map((b: any) => b.event_id)));
    const { data: odds, error: e2 } = await supabase.from("prop_odds").select("event_id, player, market, book, point, over, under").in("event_id", ids);
    if (e2) notes.push(e2.message);
    for (const b of needClose as any[]) {
      const rows = (odds ?? []).filter((o: any) => o.event_id === b.event_id && o.player === b.player && o.market === b.market);
      if (!rows.length) continue;
      let c: { point: number; over: number; under: number } | undefined = rows.find((o: any) => o.book === b.book) as any;
      if (!c) {
        const cnt = new Map<number, number>();
        for (const o of rows) cnt.set(Number(o.point), (cnt.get(Number(o.point)) ?? 0) + 1);
        const pt = Array.from(cnt.entries()).sort((x, y) => y[1] - x[1])[0][0];
        const same = rows.filter((o: any) => Number(o.point) === pt);
        c = { point: pt, over: median(same.map((o: any) => Number(o.over))), under: median(same.map((o: any) => Number(o.under))) };
      }
      const patch = { close_line: Number(c.point), close_over: Number(c.over), close_under: Number(c.under) };
      Object.assign(b, patch);
      await supabase.from("prop_bets").update(patch).eq("id", b.id);
    }
  }

  if (needResult.length) {
    const dates = Array.from(new Set(needResult.map((b: any) => b.date)));
    const { data: logs, error: e3 } = await fetchAll((a, z) =>
      supabase.from("game_players").select("date, team, player_name, minutes, did_play, pts, reb, ast, fg3m").in("date", dates).range(a, z)
    );
    if (e3) notes.push(e3.message);
    const find = indexLogs((logs ?? []) as BoxLog[]);
    for (const b of needResult as any[]) {
      const l = find(b.player).find((x) => x.date === b.date);
      if (!l) continue;
      let patch: Record<string, unknown>;
      if (!l.did_play) patch = { actual: 0, result: "void" }; // ei pelannut → mitätöity
      else {
        const v = l[b.market as StatKey];
        if (v == null) continue;
        const a = Number(v);
        const line = Number(b.line);
        const res = a === line ? "push" : (a > line) === (b.side === "over") ? "win" : "loss";
        patch = { actual: a, result: res };
      }
      Object.assign(b, patch);
      await supabase.from("prop_bets").update(patch).eq("id", b.id);
    }
  }
  return NextResponse.json({ bets: bets ?? [], notes }, { headers: { "Cache-Control": "no-store" } });
}

// POST { action: "add", bet } | { action: "delete", id } — vaatii CRON_SECRETin.
export async function POST(request: Request) {
  if (request.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = await request.json().catch(() => null);
  const supabase = getSupabaseAdmin();
  if (body?.action === "add" && body.bet) {
    const b = body.bet;
    const row = {
      date: b.date,
      event_id: b.event_id ?? null,
      commence: b.commence ?? null,
      home: b.home ?? null,
      away: b.away ?? null,
      player: String(b.player),
      team: b.team ?? null,
      market: String(b.market),
      side: b.side === "under" ? "under" : "over",
      line: Number(b.line),
      odds: Number(b.odds),
      book: b.book ?? null,
      stake: Number(b.stake) || 1,
      model_mean: b.model_mean ?? null,
      model_p: b.model_p ?? null,
      model_phi: b.model_phi ?? null,
    };
    const { data, error } = await supabase.from("prop_bets").insert(row).select().single();
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, bet: data });
  }
  if (body?.action === "delete" && body.id) {
    const { error } = await supabase.from("prop_bets").delete().eq("id", body.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true });
  }
  return NextResponse.json({ error: "tuntematon toiminto" }, { status: 400 });
}
