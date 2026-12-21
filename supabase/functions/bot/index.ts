// Webhook-ul botului: /start (cu sau fără invitație), /id, /ajutor, /sarcini, /cumparaturi,
// cheltuieli scrise direct („cafea 45”), sarcini („sarcină: …”), cumpărături („cumpără: …”) și butoanele „Anulează” / „Gata”.
import { bigSpendAlert } from "../_shared/alert.ts";
import { tripTag, withTag } from "../_shared/trip.ts";
import { normalizeSpoken, transcribe, voiceConfig } from "../_shared/voice.ts";
import { advance, confirmRec, RT } from "../_shared/recurring.ts";
import { addPayout, advancePay, nextDue, PT, withTax } from "../_shared/payouts.ts";
import { classifyDebt, convertDebt, debtLine, undoDebt } from "../_shared/debts.ts";
import { AT, parseMoney } from "../_shared/alerts2.ts";
import { QK, quickButtons, quickKeyboard } from "../_shared/quickkeys.ts";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { derivedSecret, tg } from "../_shared/telegram.ts";
import { accountChoices, accountKeyboard, convertAmount, parseQuick, pickAccount } from "../_shared/quick.ts";
import { parseTask } from "../_shared/taskparse.ts";
import { completeTask, taskButtons, taskLine, T as TT, dmy } from "../_shared/tasks.ts";

const BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const APP_URL = Deno.env.get("APP_URL") ?? "";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const todayLocal = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Chisinau" }).format(new Date());
const fmt = (n: number) => n.toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, " ");
const ok = () => new Response("ok");

const HELP = {
  ro: "Scrie-mi o cheltuială și o salvez:\n• <code>cafea 45</code>\n• <code>benzină 900 cash</code>\n• <code>linella 385,50 maib</code>\n• <code>20€ revolut netflix</code>\n• <code>+salariu 14200</code> (venit)\n\nPoți scrie mai multe, câte una pe rând. Contul: „cash” sau numele cardului; altfel se ia primul tău card, iar sub mesaj alegi alt cont cu un buton.\n\n<b>Sarcini</b>\n• <code>sarcină: schimbă uleiul vineri la 18:00</code>\n• <code>sarcină: plătește lumina 450 lei pe 15 pentru Ana</code>\n• <code>sarcină: udă florile în fiecare sâmbătă</code>\n• <code>cumpără: lapte, pâine 2, ouă</code>\n/sarcini — ce e deschis · /cumparaturi — lista · /butoane — butoane rapide cu cheltuielile dese",
  ru: "Напишите расход, и я его сохраню:\n• <code>кофе 45</code>\n• <code>бензин 900 cash</code>\n• <code>linella 385,50 maib</code>\n• <code>20€ revolut netflix</code>\n• <code>+зарплата 14200</code> (доход)\n\nМожно несколько, по одному в строке. Счёт: «cash» или название карты; иначе первая ваша карта, а под сообщением можно выбрать другой счёт кнопкой.\n\n<b>Задачи</b>\n• <code>задача: поменять масло в пятницу в 18:00</code>\n• <code>задача: оплатить свет 450 лей до 15 для Анны</code>\n• <code>купить: молоко, хлеб 2, яйца</code>\n/sarcini — открытые задачи · /cumparaturi — список · /butoane — быстрые кнопки с частыми расходами",
};

async function memberByTelegram(tgId: number) {
  const { data } = await db.from("members").select("id, family_id, user_id, name, lang, role").eq("telegram_id", tgId).maybeSingle();
  return data && data.role !== "none" ? data : null;
}

async function saveQuick(member: { id: string; family_id: string; user_id: string | null }, line: string) {
  const q = parseQuick(line);
  if (!q) return null;
  const { data: accounts } = await db.from("accounts").select("id, name, type, currency, bank, last4, wallet_alias, member_id, archived").eq("family_id", member.family_id);
  const account = pickAccount(q, accounts ?? [], member.id);
  if (!account) return { error: "no_account" as const };
  const { data: cats } = await db.from("categories").select("id, icon, kind, name_ro, name_ru, archived").eq("family_id", member.family_id).eq("kind", q.kind);

  let categoryId: string | null = null;
  let carKind: string | null = null;
  // Ce s-a ales ultima dată la aceeași descriere
  if (q.description) {
    const { data: prev } = await db.from("transactions").select("category_id, car_kind").eq("family_id", member.family_id)
      .eq("kind", q.kind).ilike("merchant", q.description).not("category_id", "is", null).order("created_at", { ascending: false }).limit(1);
    if (prev?.[0]) { categoryId = prev[0].category_id; carKind = prev[0].car_kind; }
  }
  if (!categoryId && q.kind === "income") {
    const salary = (cats ?? []).find((c) => c.icon === "wallet" && !c.archived);
    if (salary && /salar|зарплат/i.test(q.description ?? "")) categoryId = salary.id;
  }
  if (!categoryId && q.categoryIcon) {
    const c = (cats ?? []).find((x) => x.icon === q.categoryIcon && !x.archived);
    if (c) { categoryId = c.id; if (q.isFuel) carKind = "fuel"; }
  }
  if (!categoryId && q.description) {
    // numele categoriei scris direct („haine 300”)
    const d = q.description.toLowerCase();
    const c = (cats ?? []).find((x) => !x.archived && (d.includes(x.name_ro.toLowerCase()) || d.includes(x.name_ru.toLowerCase())));
    if (c) categoryId = c.id;
  }
  let carId: string | null = null;
  if (carKind) {
    const { data: cars } = await db.from("cars").select("id").eq("family_id", member.family_id).order("created_at").limit(1);
    carId = cars?.[0]?.id ?? null;
    if (!carId) carKind = null;
  }

  const trip = q.kind === "expense" ? await tripTag(db, member.family_id, todayLocal()).catch(() => null) : null;
  const { data: tx, error } = await db.from("transactions").insert({
    family_id: member.family_id, kind: q.kind, amount: q.amount, account_id: account.id, category_id: categoryId,
    member_id: member.id, date: todayLocal(), merchant: q.description, note: "Telegram", created_by: member.user_id,
    car_id: carId, car_kind: carKind, tags: withTag(q.tags, trip),
  }).select("id").single();
  if (error || !tx) return { error: "save" as const };
  if (q.kind === "expense" && !classifyDebt(q.kind, q.description ?? "")) await bigSpendAlert(db, BOT_TOKEN, APP_URL, tx.id).catch(() => 0);
  const cat = (cats ?? []).find((c) => c.id === categoryId);
  return { tx, q, account, cat };
}

// Ultimul curs salvat (câți MDL face 1 EUR / 1 USD)
async function latestRates(): Promise<Record<string, number>> {
  const out: Record<string, number> = { MDL: 1 };
  for (const c of ["EUR", "USD", "RON"]) {
    const { data } = await db.from("rates").select("rate").eq("currency", c).order("date", { ascending: false }).limit(1);
    if (data?.[0]) out[c] = Number(data[0].rate);
  }
  return out;
}
// Textul mesajului de după o cheltuială (același la salvare și după schimbarea contului)
// deno-lint-ignore no-explicit-any
function txText(tx: any, account: any, catName: string, ru: boolean, chosen: boolean) {
  const sign = tx.kind === "income" ? "+" : "−";
  const head = `✅ ${sign}${fmt(Number(tx.amount))} ${account.currency}${tx.merchant ? " · " + tx.merchant : ""} · ${catName}`;
  return chosen ? `${head}\n${ru ? "Счёт" : "Contul"}: ${account.name}` : `${head}\n${ru ? "Со счёта" : "Din contul"}: ${account.name}\n${ru ? "Другой счёт? Нажмите ниже:" : "Alt cont? Alege mai jos:"}`;
}

// deno-lint-ignore no-explicit-any
async function notifyAssignee(task: any, byName: string) {
  const { data: a } = await db.from("members").select("telegram_id, lang, notify, role").eq("id", task.assignee_id).maybeSingle();
  if (!a?.telegram_id || a.role === "none" || a.notify?.tasks === false) return;
  const { data: mem } = await db.from("members").select("id, name").eq("family_id", task.family_id);
  const lg = a.lang === "ru" ? "ru" : "ro";
  await tg(BOT_TOKEN, "sendMessage", { chat_id: a.telegram_id, text: TT[lg].assigned(byName) + "\n" + taskLine(task, lg, mem ?? []), reply_markup: taskButtons(task, lg, APP_URL) }).catch(() => {});
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return ok();
  const expected = await derivedSecret(BOT_TOKEN, "webhook");
  if (req.headers.get("x-telegram-bot-api-secret-token") !== expected) return new Response("forbidden", { status: 403 });
  const update = await req.json().catch(() => null);

  // ── Butonul „Anulează” ──
  const cb = update?.callback_query;
  if (cb?.data) {
    const member = await memberByTelegram(cb.from.id);
    const ru = member?.lang === "ru";
    const [action, id] = String(cb.data).split(":");
    // ── Verificarea cash-ului: cok (corect) / cfx (altă sumă → răspuns la mesaj) ──
    if (member && (action === "cok" || action === "cfx") && /^[0-9a-f-]{36}$/i.test(id ?? "")) {
      const lg = ru ? "ru" : "ro";
      const { data: acc } = await db.from("accounts").select("id, name").eq("id", id).eq("family_id", member.family_id).maybeSingle();
      await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: action === "cok" ? "👍" : "✏️" });
      if (cb.message) await tg(BOT_TOKEN, "editMessageReplyMarkup", { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } });
      if (acc && action === "cok") await tg(BOT_TOKEN, "sendMessage", { chat_id: cb.from.id, text: AT[lg].cashGood });
      if (acc && action === "cfx") await tg(BOT_TOKEN, "sendMessage", { chat_id: cb.from.id, text: AT[lg].cashPrompt(acc.name), reply_markup: { force_reply: true, input_field_placeholder: "1230" } });
      return ok();
    }
    // ── Dobândă / rată de la o investiție: pok (da) / pno (încă nu) / psk (sari) ──
    if (member && ["pok", "pno", "psk"].includes(action) && /^[0-9a-f-]{36}$/i.test(id ?? "")) {
      const date = String(cb.data).split(":")[2] ?? "";
      const lg = ru ? "ru" : "ro";
      const { data: inv0 } = await db.from("investments").select("*").eq("id", id).eq("family_id", member.family_id).maybeSingle();
      const inv = inv0 ? await withTax(db, inv0) : null;
      const row = inv ? nextDue(inv, "9999-12-31") : null;
      const edit = (text: string) => cb.message ? tg(BOT_TOKEN, "editMessageText", { chat_id: cb.message.chat.id, message_id: cb.message.message_id, text }) : null;
      if (!inv || !row || row.date !== date) {
        await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: PT[lg].done });
        if (cb.message) await tg(BOT_TOKEN, "editMessageReplyMarkup", { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } });
      } else if (action === "pno") {
        await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: PT[lg].asked });
        await edit((cb.message?.text ?? "") + "\n⏳ " + PT[lg].asked);
      } else if (action === "psk") {
        await advancePay(db, inv, date);
        await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "⏭" });
        await edit(PT[lg].skipped(inv.name));
      } else {
        const { data: acc } = await db.from("accounts").select("id, name, currency").eq("id", inv.payout_account_id).eq("family_id", member.family_id).maybeSingle();
        const res = acc ? await addPayout(db, inv, row, acc, await latestRates(), todayLocal(), lg) : null;
        await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: res ? "✅" : PT[lg].done });
        if (res) await edit(PT[lg].added(inv.name, fmt(res.total), acc!.currency, acc!.name));
      }
      return ok();
    }
    // ── Plată regulată cu confirmare: rok (da) / rno (încă nu) / rsk (sari) ──
    if (member && ["rok", "rno", "rsk"].includes(action) && /^[0-9a-f-]{36}$/i.test(id ?? "")) {
      const from = String(cb.data).split(":")[2] ?? "";
      const lg = ru ? "ru" : "ro";
      const { data: r } = await db.from("recurring").select("*").eq("id", id).eq("family_id", member.family_id).maybeSingle();
      const edit = (text: string) => cb.message ? tg(BOT_TOKEN, "editMessageText", { chat_id: cb.message.chat.id, message_id: cb.message.message_id, text }) : null;
      if (!r || r.next_date !== from) {
        await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: RT[lg].done });
        if (cb.message) await tg(BOT_TOKEN, "editMessageReplyMarkup", { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } });
      } else if (action === "rno") {
        await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: RT[lg].asked });
        await edit((cb.message?.text ?? "") + "\n⏳ " + RT[lg].asked);
      } else if (action === "rsk") {
        await advance(db, r, from);
        await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "⏭" });
        await edit(RT[lg].skipped(r.name));
      } else {
        const { data: accs } = await db.from("accounts").select("id, currency, type, archived").eq("family_id", member.family_id);
        const acc = (accs ?? []).find((a) => a.id === r.account_id && !a.archived) ?? (accs ?? []).find((a) => !a.archived && a.type === "card") ?? (accs ?? []).find((a) => !a.archived && a.type !== "asset");
        const res = acc ? await confirmRec(db, r, from, acc.id, todayLocal(), member.id) : { ok: false };
        await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: res.ok ? "✅" : RT[lg].done });
        if (res.ok) await edit(RT[lg].added(r.name, r.kind === "income" ? "+" : "−", fmt(Number(r.amount)), acc!.currency));
      }
      return ok();
    }
    if (member && action === "del" && /^[0-9a-f-]{36}$/i.test(id ?? "")) {
      const { data: before } = await db.from("transactions").select("id, kind, amount, debt_id").eq("id", id).eq("family_id", member.family_id).maybeSingle();
      const { data: gone, error: delErr } = await db.from("transactions").delete().eq("id", id).eq("family_id", member.family_id).select("id");
      if (!delErr && gone?.length && before?.debt_id) await undoDebt(db, before).catch((e) => console.error("datorie", e));
      if (delErr) {
        console.error("anulare", delErr);
        await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: ru ? "Не удалось отменить, удалите в приложении." : "Nu am putut anula; șterge-o din aplicație.", show_alert: true });
        return ok();
      }
      await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: gone?.length ? (ru ? "Удалено" : "Anulat") : (ru ? "Уже удалено" : "Deja șters") });
      if (cb.message) {
        await tg(BOT_TOKEN, "editMessageText", {
          chat_id: cb.message.chat.id, message_id: cb.message.message_id,
          text: (ru ? "↩️ Отменено: " : "↩️ Anulat: ") + (cb.message.text ?? "").replace(/^✅ /, ""),
        });
      }
    } else if (member && action === "acc" && /^[0-9a-f-]{36}$/i.test(id ?? "")) {
      // „Alege contul”: mută cheltuiala pe contul ales (cu conversie, dacă moneda diferă)
      const idx = Number(String(cb.data).split(":")[2]);
      const [{ data: tx }, { data: accs }] = await Promise.all([
        db.from("transactions").select("id, kind, amount, account_id, merchant, category_id, note, debt_id").eq("id", id).eq("family_id", member.family_id).maybeSingle(),
        db.from("accounts").select("id, name, type, currency, sort, archived, bank, last4, wallet_alias, member_id").eq("family_id", member.family_id),
      ]);
      const list = accountChoices(accs ?? []);
      const to = list[idx];
      const fromAcc = tx ? (accs ?? []).find((a) => a.id === tx.account_id) : null;
      if (!tx || !to) {
        await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: ru ? "Операция не найдена" : "Nu mai găsesc cheltuiala" });
      } else if (tx.debt_id) {
        // datorie: doar alt cont în aceeași monedă (datoria e în moneda ei)
        if (fromAcc && to.currency !== fromAcc.currency) {
          await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: ru ? "Нужен счёт в " + fromAcc.currency : "Alege un cont în " + fromAcc.currency, show_alert: true });
        } else {
          await db.from("transactions").update({ account_id: to.id }).eq("id", tx.id);
          await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "✓ " + to.name });
          if (cb.message) {
            const head = String(cb.message.text ?? "").split("\n")[0];
            await tg(BOT_TOKEN, "editMessageText", { chat_id: cb.message.chat.id, message_id: cb.message.message_id, text: `${head}\n${ru ? "Счёт" : "Contul"}: ${to.name}`, reply_markup: accountKeyboard(tx.id, list, to.id, ru, APP_URL, to.currency) });
          }
        }
      } else {
        const from = (accs ?? []).find((a) => a.id === tx.account_id);
        let amount = Number(tx.amount);
        let note = tx.note;
        if (to.id !== tx.account_id && from) {
          // Suma inițială rămâne în notă („inițial 45,00 MDL”), ca mutările repetate să nu piardă din rotunjiri
          const ORIG = /\s*·?\s*(?:inițial|изначально) ([\d ]+,\d{2}) (MDL|EUR|USD|RON)$/;
          const m = (tx.note ?? "").match(ORIG);
          const origAmt = m ? Number(m[1].replace(/\s/g, "").replace(",", ".")) : Number(tx.amount);
          const origCur = m ? m[2] : from.currency;
          const base = (tx.note ?? "").replace(ORIG, "");
          if (to.currency === origCur) { amount = origAmt; note = base || null; }
          else {
            amount = convertAmount(origAmt, origCur, to.currency, await latestRates());
            note = `${base ? base + " · " : ""}${ru ? "изначально" : "inițial"} ${fmt(origAmt)} ${origCur}`;
          }
          await db.from("transactions").update({ account_id: to.id, amount, note }).eq("id", tx.id);
        }
        const { data: cat } = tx.category_id ? await db.from("categories").select("name_ro, name_ru").eq("id", tx.category_id).maybeSingle() : { data: null };
        const catName = cat ? (ru ? cat.name_ru : cat.name_ro) : (ru ? "без категории" : "fără categorie");
        await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "✓ " + to.name });
        if (cb.message) {
          await tg(BOT_TOKEN, "editMessageText", {
            chat_id: cb.message.chat.id, message_id: cb.message.message_id,
            text: txText({ ...tx, amount }, to, catName, ru, true),
            reply_markup: accountKeyboard(tx.id, list, to.id, ru, APP_URL),
          });
        }
      }
    } else if (member && action === "tdone" && /^[0-9a-f-]{36}$/i.test(id ?? "")) {
      // „✅ Gata” din mesajul botului
      const { data: task } = await db.from("tasks").select("*").eq("id", id).eq("family_id", member.family_id).maybeSingle();
      const lg = ru ? "ru" : "ro";
      if (!task || task.done) {
        await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: TT[lg].already });
      } else {
        const next = await completeTask(db, task, member.id).catch(() => null);
        await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: TT[lg].marked });
        if (cb.message) {
          await tg(BOT_TOKEN, "editMessageText", {
            chat_id: cb.message.chat.id, message_id: cb.message.message_id,
            text: "✅ " + task.title + (next?.due_date ? "\n🔁 " + TT[lg].next(dmy(next.due_date)) : ""),
          });
        }
      }
    } else {
      await tg(BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    }
    return ok();
  }

  const msg = update?.message;
  if (!msg || msg.chat?.type !== "private") return ok();
  const chatId = msg.chat.id;
  const ruTg = (msg.from?.language_code ?? "").startsWith("ru");
  let text: string = (msg.text ?? "").trim();
  // ── Mesaj vocal: îl transcriem și îl tratăm ca pe un mesaj scris ──
  const voice = msg.voice ?? msg.audio ?? msg.video_note;
  if (!text && voice?.file_id) {
    const vm = await memberByTelegram(msg.from.id);
    if (!vm) return ok(); // doar membrii familiei (transcrierea costă)
    const vru = vm.lang === "ru" || (!vm.lang && ruTg);
    const cfg = voiceConfig((k) => Deno.env.get(k));
    if (!cfg) {
      await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: vru ? "🎤 Голосовые сообщения не включены. Администратор может включить их, добавив ключ VOICE_API_KEY (см. инструкцию по установке)." : "🎤 Mesajele vocale nu sunt pornite. Administratorul le poate porni adăugând cheia VOICE_API_KEY (vezi ghidul de instalare)." });
      return ok();
    }
    if ((voice.duration ?? 0) > 60) {
      await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: vru ? "🎤 Слишком длинно — до 60 секунд, пожалуйста." : "🎤 Prea lung — până la 60 de secunde, te rog." });
      return ok();
    }
    try {
      text = normalizeSpoken(await transcribe(BOT_TOKEN, voice.file_id, vru ? "ru" : "ro", cfg));
    } catch (e) {
      console.error("voce", e);
      await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: vru ? "🎤 Не удалось распознать. Попробуйте ещё раз или напишите текстом." : "🎤 Nu am putut înțelege. Mai încearcă o dată sau scrie textul." });
      return ok();
    }
    if (!text) return ok();
    await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: `🎤 «${text}»` });
  }
  if (!text) return ok();

  if (text.startsWith("/id")) {
    await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: (ruTg ? "Ваш Telegram ID: " : "ID-ul tău Telegram: ") + `<code>${msg.from.id}</code>`, parse_mode: "HTML" });
    return ok();
  }

  if (text.startsWith("/start")) {
    const payload = text.split(/\s+/)[1] ?? "";
    const invite = payload.startsWith("inv_") ? payload.slice(4).replace(/[^A-Za-z0-9]/g, "") : "";
    const url = invite ? `${APP_URL}?invite=${invite}` : APP_URL;
    const intro = invite
      ? (ruTg ? "Вас пригласили в семейный бюджет. Нажмите кнопку, чтобы присоединиться." : "Ai fost invitat(ă) în bugetul familiei. Apasă butonul ca să intri.")
      : (ruTg ? "Семейный бюджет: счета, кредиты, машина и расходы.\nМожно просто написать расход, например: кофе 45" : "Banii familiei: conturi, credite, mașina și cheltuieli.\nPoți să-mi scrii direct o cheltuială, de exemplu: cafea 45");
    await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: intro, reply_markup: { inline_keyboard: [[{ text: ruTg ? "Открыть" : "Deschide", web_app: { url } }]] } });
    return ok();
  }

  const member = await memberByTelegram(msg.from.id);
  const ru = member ? member.lang === "ru" : ruTg;
  if (text.startsWith("/ajutor") || text.startsWith("/help") || text.startsWith("/pomosh")) {
    await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: HELP[ru ? "ru" : "ro"], parse_mode: "HTML" });
    return ok();
  }
  // ── Butoane rapide: cheltuielile cele mai dese, ca tastatură sub câmpul de scris ──
  if (member && (text.startsWith("/butoane") || text === QK.ro.hide || text === QK.ru.hide)) {
    const lgq = ru ? "ru" : "ro";
    if (!text.startsWith("/")) {
      await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: QK[lgq].hidden, reply_markup: { remove_keyboard: true } });
      return ok();
    }
    const since = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
    const { data: recent } = await db.from("transactions").select("merchant, amount, date, accounts!transactions_account_id_fkey(currency)")
      .eq("family_id", member.family_id).eq("kind", "expense").eq("member_id", member.id).is("debt_id", null).is("recurring_id", null).gte("date", since).limit(1000);
    // deno-lint-ignore no-explicit-any
    const labels = quickButtons(((recent ?? []) as any[]).map((x) => ({ merchant: x.merchant, amount: Number(x.amount), date: x.date, currency: x.accounts?.currency ?? "MDL" })));
    if (!labels.length) await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: QK[lgq].none });
    else await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: QK[lgq].shown, reply_markup: quickKeyboard(labels, QK[lgq].hide) });
    return ok();
  }
  if (text.startsWith("/") && !/^\/(sarcini|tasks|zadachi|cumparaturi|shop|pokupki)/i.test(text)) return ok();
  if (!member) {
    await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: ru ? "У вас нет доступа к семейному бюджету." : "Nu ai acces la bugetul familiei." });
    return ok();
  }

  // ── Răspuns la „Scrie cât e de fapt în «Portofel»”: corectăm soldul cu diferența ──
  const replied = String(msg.reply_to_message?.text ?? "");
  if (msg.reply_to_message?.from?.is_bot && replied.startsWith("💵")) {
    const lgc = ru ? "ru" : "ro";
    const name = replied.match(/«([^»]+)»/)?.[1];
    const { data: accs } = await db.from("accounts").select("id, name, currency").eq("family_id", member.family_id).eq("type", "cash").eq("archived", false);
    const acc = (accs ?? []).find((a) => a.name === name);
    const actual = parseMoney(text);
    if (!acc || actual === null) { await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: AT[lgc].cashBad }); return ok(); }
    const { data: b } = await db.from("account_balances").select("balance").eq("account_id", acc.id).maybeSingle();
    const diff = Math.round((actual - Number(b?.balance ?? 0)) * 100) / 100;
    if (Math.abs(diff) < 0.01) { await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: AT[lgc].cashSame(actual, acc.currency) }); return ok(); }
    const { data: tx } = await db.from("transactions").insert({
      family_id: member.family_id, kind: diff < 0 ? "expense" : "income", amount: Math.abs(diff), account_id: acc.id, category_id: null,
      member_id: member.id, date: todayLocal(), merchant: AT[lgc].fixName, note: AT[lgc].fixNote,
    }).select("id").single();
    await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: AT[lgc].cashDone(diff, acc.currency, actual),
      reply_markup: tx ? { inline_keyboard: [[{ text: ru ? "Изменить" : "Modifică", web_app: { url: `${APP_URL}?tx=${tx.id}` } }, { text: ru ? "Отменить" : "Anulează", callback_data: `del:${tx.id}` }]] } : undefined });
    return ok();
  }

  const lg = ru ? "ru" : "ro";
  const { data: famMembers } = await db.from("members").select("id, name").eq("family_id", member.family_id);

  // ── /sarcini: ce e deschis, cu buton „Gata” ──
  if (/^\/(sarcini|tasks|zadachi)/i.test(text)) {
    const { data: open } = await db.from("tasks").select("*").eq("family_id", member.family_id).eq("done", false)
      .order("due_date", { ascending: true, nullsFirst: false }).limit(15);
    if (!open?.length) { await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: TT[lg].none }); return ok(); }
    await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: TT[lg].list });
    for (const t of open.slice(0, 10)) {
      await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: taskLine(t, lg, famMembers ?? []), reply_markup: taskButtons(t, lg, APP_URL) });
    }
    return ok();
  }
  // ── /cumparaturi: lista comună ──
  if (/^\/(cumparaturi|shop|pokupki)/i.test(text)) {
    const { data: items } = await db.from("shopping_items").select("name, qty").eq("family_id", member.family_id).eq("done", false).order("created_at").limit(60);
    await tg(BOT_TOKEN, "sendMessage", {
      chat_id: chatId,
      text: items?.length ? TT[lg].shopList + "\n" + items.map((i) => `• ${i.name}${i.qty ? " — " + i.qty : ""}`).join("\n") : TT[lg].shopNone,
      reply_markup: { inline_keyboard: [[{ text: TT[lg].open, web_app: { url: `${APP_URL}?view=shopping` } }]] },
    });
    return ok();
  }

  // ── Sarcini („sarcină: …”) și cumpărături („cumpără: …”) ──
  const pt = parseTask(text, { today: todayLocal(), members: famMembers ?? [] });
  const shopItems = pt?.kind === "shopping" ? pt.items ?? [] : [];
  if (shopItems.length) {
    const { error } = await db.from("shopping_items").insert(shopItems.map((i) => ({ family_id: member.family_id, name: i.name, qty: i.qty, created_by: member.user_id })));
    await tg(BOT_TOKEN, "sendMessage", {
      chat_id: chatId,
      text: error ? (ru ? "Не удалось сохранить." : "Nu am putut salva.") : TT[lg].shopAdded(shopItems.length) + "\n" + shopItems.map((i) => `• ${i.name}${i.qty ? " — " + i.qty : ""}`).join("\n"),
      reply_markup: { inline_keyboard: [[{ text: TT[lg].open, web_app: { url: `${APP_URL}?view=shopping` } }]] },
    });
    return ok();
  }
  if (pt?.kind === "task" && pt.explicit) {
    const { data: task, error } = await db.from("tasks").insert({
      family_id: member.family_id, title: pt.title, kind: pt.money ? "money" : "task", assignee_id: pt.assignee_id,
      due_date: pt.due_date ?? (pt.repeat !== "none" ? todayLocal() : null), due_time: pt.due_time, repeat: pt.repeat,
      amount: pt.amount, created_by: member.user_id, category_id: null,
    }).select("*").single();
    if (error || !task) { await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: ru ? "Не удалось сохранить." : "Nu am putut salva." }); return ok(); }
    await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: TT[lg].added + "\n" + taskLine(task, lg, famMembers ?? []), reply_markup: taskButtons(task, lg, APP_URL) });
    // anunță persoana căreia i s-a dat sarcina
    if (task.assignee_id && task.assignee_id !== member.id) await notifyAssignee(task, member.name);
    return ok();
  }

  // ── Cheltuieli scrise direct, câte una pe rând (max. 10) ──
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean).slice(0, 10);
  const { data: allAccounts } = await db.from("accounts").select("id, name, type, currency, sort, archived, bank, last4, wallet_alias, member_id").eq("family_id", member.family_id);
  let savedAny = false;
  for (const line of lines) {
    const r = await saveQuick(member, line);
    if (!r) continue;
    if ("error" in r) {
      await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: r.error === "no_account" ? (ru ? "Сначала добавьте счёт в приложении." : "Adaugă întâi un cont în aplicație.") : (ru ? "Не удалось сохранить." : "Nu am putut salva.") });
      continue;
    }
    savedAny = true;
    // „datorie octavian 600” / „întors datorie danu 500”: la Datorii, nu la cheltuieli
    const dcls = classifyDebt(r.q.kind, r.q.description ?? "");
    if (dcls) {
      const { data: full } = await db.from("transactions").select("*").eq("id", r.tx.id).single();
      // din numele persoanei scoatem cuvintele contului („octavian salariu” → Octavian, contul Salariu)
      const accWords = [r.account.name, r.account.bank, r.account.last4].filter(Boolean).join(" ").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/\s+/);
      const person = (dcls.person ?? "").split(/\s+/).filter((w: string) => !accWords.includes(w.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")) && !/^(card|cardul|contul|cont|карт\w*|счет\w*)$/i.test(w)).join(" ");
      const dr = full ? await convertDebt(db, full, { ...dcls, person: person || dcls.person }, r.account.currency).catch(() => null) : null;
      if (dr) {
        const all = accountChoices(allAccounts ?? []);
        const choices = all.filter((a) => a.currency === r.account.currency);
        const named = !!(r.q.cash || r.q.accountWord && choices.some((a) => (r.q.accountWord ?? "").includes(a.name.toLowerCase().split(" ")[0]) || (a.last4 && (r.q.accountWord ?? "").includes(a.last4))));
        await tg(BOT_TOKEN, "sendMessage", {
          chat_id: chatId,
          text: debtLine(dr.person, dr.debt, dr.type, ru, fmt(r.q.amount)) + `\n${ru ? "Счёт" : "Contul"}: ${r.account.name}` + (named || choices.length < 2 ? "" : `\n${ru ? "Другой счёт? Нажмите ниже:" : "Alt cont? Alege mai jos:"}`),
          reply_markup: choices.length > 1 ? accountKeyboard(r.tx.id, all, r.account.id, ru, APP_URL, r.account.currency)
            : { inline_keyboard: [[{ text: ru ? "Изменить" : "Modifică", web_app: { url: `${APP_URL}?tx=${r.tx.id}` } }, { text: ru ? "Отменить" : "Anulează", callback_data: `del:${r.tx.id}` }]] },
        });
        continue;
      }
    }
    const catName = r.cat ? (ru ? r.cat.name_ru : r.cat.name_ro) : (ru ? "без категории" : "fără categorie");
    // Salvată pe contul cel mai probabil; dedesubt, toate conturile — o atingere o mută pe altul
    const choices = accountChoices(allAccounts ?? []);
    const named = !!(r.q.cash || r.q.accountWord && choices.some((a) => (r.q.accountWord ?? "").includes(a.name.toLowerCase().split(" ")[0])));
    await tg(BOT_TOKEN, "sendMessage", {
      chat_id: chatId,
      text: txText({ kind: r.q.kind, amount: r.q.amount, merchant: r.q.description }, r.account, catName, ru, named || choices.length < 2),
      reply_markup: choices.length > 1 ? accountKeyboard(r.tx.id, choices, r.account.id, ru, APP_URL)
        : { inline_keyboard: [[{ text: ru ? "Изменить" : "Modifică", web_app: { url: `${APP_URL}?tx=${r.tx.id}` } }, { text: ru ? "Отменить" : "Anulează", callback_data: `del:${r.tx.id}` }]] },
    });
  }
  if (!savedAny) {
    await tg(BOT_TOKEN, "sendMessage", { chat_id: chatId, text: (ru ? "Не понял сумму. " : "N-am înțeles suma. ") + HELP[ru ? "ru" : "ro"], parse_mode: "HTML" });
  }
  return ok();
});
