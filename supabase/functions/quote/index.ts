// Aplicația cere prețurile acțiunilor familiei: le ia de pe bursă și le scrie la investiții
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { refreshPrices } from "../_shared/quotes.ts";

const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, x-client-info, apikey, content-type" };
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = Deno.env.get("SUPABASE_URL")!;
  // utilizatorul logat: vedem doar investițiile familiei lui (RLS)
  const user = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { authorization: req.headers.get("authorization") ?? "" } } });
  const { data: invs, error } = await user.from("investments").select("id, family_id, kind, code, units, status").eq("kind", "stocks").neq("status", "closed");
  if (error) return new Response(JSON.stringify({ error: "auth" }), { status: 401, headers: { ...cors, "content-type": "application/json" } });
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const q = await refreshPrices(admin, invs ?? []);
  return new Response(JSON.stringify({ ok: true, quotes: q }), { headers: { ...cors, "content-type": "application/json" } });
});
