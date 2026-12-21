// Prețul acțiunilor / ETF după simbol (NVDA, AAPL, VOO, ASML.AS): Yahoo Finance, iar dacă nu merge, Stooq
export type Quote = { price: number; currency: string; at: string };
const UA = { "user-agent": "Mozilla/5.0 (banii-familiei)", accept: "application/json,text/csv,*/*" };

export const cleanSymbol = (s: string) => String(s ?? "").trim().toUpperCase().replace(/\s+/g, "");
export const isSymbol = (s: string) => /^[A-Z0-9][A-Z0-9.\-^=]{0,14}$/.test(cleanSymbol(s));

async function yahoo(sym: string): Promise<Quote | null> {
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=1d&interval=1d`, { headers: UA });
  if (!r.ok) return null;
  const m = (await r.json())?.chart?.result?.[0]?.meta;
  const price = Number(m?.regularMarketPrice);
  if (!(price > 0)) return null;
  // la bursa din Londra prețul e în pence (GBp)
  const gbp = m?.currency === "GBp";
  return { price: gbp ? price / 100 : price, currency: gbp ? "GBP" : String(m?.currency ?? "USD"), at: new Date((Number(m?.regularMarketTime) || Date.now() / 1000) * 1000).toISOString() };
}
async function stooq(sym: string): Promise<Quote | null> {
  const s = sym.includes(".") ? sym.toLowerCase() : sym.toLowerCase() + ".us";
  const r = await fetch(`https://stooq.com/q/l/?s=${encodeURIComponent(s)}&f=sd2t2c&h&e=csv`, { headers: UA });
  if (!r.ok) return null;
  const line = (await r.text()).trim().split("\n")[1] ?? "";
  const [, d, t, c] = line.split(",");
  const price = Number(c);
  if (!(price > 0)) return null;
  return { price, currency: "USD", at: new Date(`${d}T${t || "22:00:00"}Z`).toISOString() };
}
export async function getQuote(symbol: string): Promise<Quote | null> {
  const sym = cleanSymbol(symbol);
  if (!isSymbol(sym)) return null;
  try { const q = await yahoo(sym); if (q) return q; } catch (_) { /* încercăm a doua sursă */ }
  try { return await stooq(sym); } catch (_) { return null; }
}

// Actualizează prețul la acțiunile cu simbol și bucăți (din aplicație sau zilnic, din notify)
// deno-lint-ignore no-explicit-any
export async function refreshPrices(db: any, rows: any[]) {
  const out: Record<string, Quote | null> = {};
  for (const inv of rows) {
    if (inv.kind !== "stocks" || !inv.code || !(Number(inv.units) > 0)) continue;
    const sym = cleanSymbol(inv.code);
    if (!(sym in out)) out[sym] = await getQuote(sym);
    const q = out[sym];
    if (q) await db.from("investments").update({ price: q.price, price_at: q.at, price_currency: q.currency }).eq("id", inv.id);
  }
  return out;
}
