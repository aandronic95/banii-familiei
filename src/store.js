import { reactive, computed } from 'vue'
import { supabase } from './lib/supabase.js'
import { tg, inTelegram } from './lib/telegram.js'
import { loanStatus, nextOccurrence, loanForRecurring } from './lib/loan.js'
import { todayISO, uuid } from './lib/format.js'
import { cacheGet, cacheSet, cacheDel } from './lib/cache.js'
import { toast } from './components/Toast.js'
import { t as tr } from './lib/i18n.js'
import { accruedInterest, liveAccrued, perDay, assetValue, couponInfo, annuityInfo, duePayouts as duePayoutsRaw, taxRate, payoutSchedule as payoutScheduleRaw } from './lib/invest.js'
import { detectSubscriptions, suggestBudget } from './lib/insights.js'
import { schedule } from './lib/loan.js'
import { nextDue, parseShopping } from './lib/taskparse.js'
import { nextEventDate, turning, daysBetween as daysBetweenISO } from './lib/home.js'
import { tripStats, tripOn } from './lib/trip.js'
import { shiftWorkday } from './lib/workday.js'
import { CURRENCIES, FX } from './lib/currencies.js'
import { priceIndex } from './lib/prices.js'
import { demoData, demoClient } from './lib/demo.js'
import { classifyDebt, samePerson } from './lib/debtparse.js'
import { salaryPlan, isSalaryTx } from './lib/salary.js'
import { monthCompare, suggestCategories } from './lib/monthly.js'
import { guessCategoryIcon } from '../supabase/functions/_shared/wallet.ts'

export const S = reactive({
  status: 'loading', // loading | ready | not_telegram | not_allowed | invite_bad | error
  errorText: '',
  tgId: null,
  userId: null,
  family: null,
  members: [],
  accounts: [],
  categories: [],
  transactions: [],
  loans: [],
  loanPayments: [],
  cars: [],
  carEvents: [],
  investments: [],
  recurring: [],
  debts: [],
  goals: [],
  templates: [],
  tasks: [],
  taskComments: [],
  shopping: [],
  meters: [],
  readings: [],
  wishes: [],
  events: [],
  trips: [],
  rates: { MDL: 1 },
  rateDates: {},
  offline: false,   // lucrăm din copia locală, fără server
  cachedAt: null,   // când au fost luate datele din copia locală
  pending: 0,       // modificări care așteaptă internetul
  demo: false,      // familie inventată, nimic nu se salvează
})

export const TABLES = {
  accounts: 'accounts', categories: 'categories', transactions: 'transactions', loans: 'loans',
  loan_payments: 'loanPayments', cars: 'cars', car_events: 'carEvents', members: 'members', investments: 'investments', recurring: 'recurring', debts: 'debts', goals: 'goals', templates: 'templates',
  tasks: 'tasks', task_comments: 'taskComments', shopping_items: 'shopping',
  meters: 'meters', meter_readings: 'readings', wishes: 'wishes', events: 'events', trips: 'trips',
}

// ───────────── Copia locală și coada offline ─────────────
const DATA_KEYS = ['family', 'members', 'accounts', 'categories', 'transactions', 'loans', 'loanPayments', 'cars', 'carEvents', 'investments', 'recurring', 'debts', 'goals', 'templates', 'tasks', 'taskComments', 'shopping', 'meters', 'readings', 'wishes', 'events', 'trips']
const snapKey = () => 'snap:' + S.tgId
const queueKey = () => 'queue:' + S.tgId
let queue = []
let persistT = 0

function schedulePersist() {
  if (!S.tgId || !S.family || S.demo) return
  clearTimeout(persistT)
  persistT = setTimeout(() => {
    const data = Object.fromEntries(DATA_KEYS.map((k) => [k, S[k]]))
    cacheSet(snapKey(), { userId: S.userId, at: Date.now(), data, rates: S.rates, rateDates: S.rateDates })
  }, 1200)
}
function persistQueue() { S.pending = queue.length; if (!S.demo) cacheSet(queueKey(), queue) }
async function forgetDevice() { await cacheDel(snapKey()); await cacheDel(queueKey()); queue = []; S.pending = 0 }

// Modificările din coadă se aplică peste datele aduse de pe server, ca să nu dispară de pe ecran
function applyQueueLocally() {
  for (const it of queue) {
    const key = TABLES[it.table]
    if (it.op === 'delete') removeLocal(key, it.id, false)
    else putLocal(key, { ...it.row, _pending: true }, false)
  }
}

const isNetErr = (e) => describeError(e) === 'offline'

// Trimite pe server ce s-a salvat fără internet, în ordine
export async function flushQueue() {
  const sentTx = []
  while (queue.length) {
    const it = queue[0]
    let res
    if (it.op === 'insert') res = await supabase.from(it.table).insert(it.row)
    else if (it.op === 'update') res = await supabase.from(it.table).update(it.row).eq('id', it.row.id)
    else res = await supabase.from(it.table).delete().eq('id', it.id)
    const err = res.error
    if (err && isNetErr(err)) throw err
    if (err && !(it.op === 'insert' && err.code === '23505')) { // 23505 = era deja salvat
      console.warn('nu s-a putut sincroniza', it, err)
      toast(tr('syncFailed'))
    } else if (it.table === 'transactions' && it.op === 'insert') sentTx.push(it.row)
    queue.shift()
    persistQueue()
  }
  if (sentTx.length) maybeAlert(sentTx)
}

let syncing = false
export async function syncNow() {
  if (syncing || !S.userId || S.demo) return
  syncing = true
  try {
    const { data } = await supabase.auth.getSession()
    if (!data.session) { syncing = false; return start() }
    await afterLogin()
  } catch (e) {
    if (!isNetErr(e)) console.warn('sincronizare', e)
  } finally { syncing = false }
}
if (typeof window !== 'undefined') window.addEventListener('online', () => { if (S.offline || S.pending) syncNow() })

// ───────────── Modul demo ─────────────
// O familie inventată, ca aplicația să poată fi arătată; clientul Supabase e înlocuit cu unul din memorie
const DEMO_KEY = 'bf-demo'
export const demoWanted = () => { try { return sessionStorage.getItem(DEMO_KEY) === '1' } catch (_) { return false } }
export function enterDemo() {
  try { sessionStorage.setItem(DEMO_KEY, '1') } catch (_) {}
  if (channel) { try { supabase.removeChannel(channel) } catch (_) {} channel = null }
  const fake = demoClient(S, TABLES)
  for (const k of ['from', 'rpc', 'channel', 'removeChannel', 'functions', 'storage']) Object.defineProperty(supabase, k, { value: fake[k], configurable: true, writable: true })
  queue = []
  const data = demoData(todayISO())
  Object.assign(S, data, { demo: true, offline: false, pending: 0, cachedAt: null, tgId: null })
  Object.assign(S.rates, { MDL: 1, EUR: S.rates.EUR > 1 ? S.rates.EUR : 19.4, USD: S.rates.USD > 1 ? S.rates.USD : 17.2, RON: S.rates.RON > 0 ? S.rates.RON : 3.9 })
  S.status = 'ready'
}
export function exitDemo() {
  try { sessionStorage.removeItem(DEMO_KEY) } catch (_) {}
  location.reload()
}

// ───────────── Autentificare prin Telegram ─────────────
export async function start() {
  S.status = 'loading'
  if (demoWanted()) return enterDemo()
  if (!inTelegram()) { S.status = 'not_telegram'; return }
  S.tgId = tg.initDataUnsafe?.user?.id ?? null
  const invite = new URLSearchParams(location.search).get('invite') || ''

  // Deschidere instant: arătăm imediat datele salvate pe telefon, apoi le actualizăm de pe server
  if (!invite && S.tgId) {
    queue = (await cacheGet(queueKey())) || []
    S.pending = queue.length
    const snap = await cacheGet(snapKey())
    if (snap?.data?.family) {
      Object.assign(S, snap.data, { userId: snap.userId, cachedAt: snap.at })
      Object.assign(S.rates, snap.rates || {}); Object.assign(S.rateDates, snap.rateDates || {})
      applyQueueLocally()
      S.status = 'ready'
    }
  }
  const fromCache = S.status === 'ready'

  try {
    // Refolosim sesiunea salvată dacă e a aceluiași cont Telegram.
    // Dacă accesul a fost scos între timp, RLS nu mai dă date și trecem la login complet.
    if (!invite && (await resumeSession())) return
    const { data, error } = await supabase.functions.invoke('tg-auth', { body: { initData: tg.initData, invite } })
    if (error) {
      let body = {}
      try { body = await error.context.json() } catch (_) {}
      if (body.error === 'not_allowed') { await forgetDevice(); S.tgId = body.telegram_id ?? S.tgId; S.status = 'not_allowed'; return }
      if (body.error === 'invite_invalid') { S.status = 'invite_bad'; return }
      throw error
    }
    const { data: sess, error: e2 } = await supabase.auth.verifyOtp({ token_hash: data.token_hash, type: 'magiclink' })
    if (e2) throw e2
    S.userId = sess.user.id
    if (invite) history.replaceState(null, '', location.pathname)
    await afterLogin()
  } catch (e) {
    console.error(e)
    if (fromCache) { S.offline = true; return } // rămânem pe datele locale; reîncercăm când revine internetul
    S.errorText = describeError(e)
    S.status = 'error'
  }
}

async function resumeSession() {
  let u
  try {
    const { data } = await supabase.auth.getSession()
    u = data.session?.user
  } catch (_) { return false }
  if (!u || Number(u.user_metadata?.telegram_id) !== Number(S.tgId)) return false
  S.userId = u.id
  try {
    await afterLogin()
    return true
  } catch (e) {
    if (isNetErr(e)) throw e // fără internet: nu stricăm sesiunea
    await supabase.auth.signOut({ scope: 'local' }).catch(() => {})
    return false
  }
}

async function afterLogin() {
  await flushQueue()
  await loadAll()
  applyQueueLocally()
  subscribe()
  S.status = 'ready'
  S.offline = false
  S.cachedAt = null
  schedulePersist()
  if (FX.some((c) => S.rateDates[c] !== todayISO())) refreshRates().catch((e) => console.warn('curs BNM', e))
}

// Reîncarcă datele când aplicația revine în prim-plan (conexiunea live se poate pierde în fundal)
let lastLoad = 0
export async function refreshIfStale(maxAgeMs = 30000) {
  if (S.status !== 'ready' || S.demo) return
  if (S.offline || S.pending) return syncNow()
  if (Date.now() - lastLoad < maxAgeMs) return
  try { await loadAll(); applyQueueLocally(); subscribe(); schedulePersist() } catch (e) { console.warn('reîncărcare', e) }
}

export function describeError(e) {
  const msg = String(e?.message || e || '')
  if (!navigator.onLine || /Failed to fetch|NetworkError|Load failed|Failed to send a request|FunctionsFetchError/i.test(msg)) return 'offline'
  return 'generic'
}

async function fetchAll(table, order = 'id') {
  const out = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from(table).select('*').order(order, { ascending: true }).range(from, from + 999)
    if (error) throw error
    out.push(...data)
    if (data.length < 1000) break
  }
  return out
}

export async function loadAll() {
  const [fam, members, accounts, categories, transactions, loans, loanPayments, cars, carEvents, investments, recurring, debts, goals, templates, tasks, taskComments, shopping, meters, readings, wishes, events, trips, rates] = await Promise.all([
    supabase.from('families').select('*').limit(1).single(),
    fetchAll('members', 'created_at'),
    fetchAll('accounts', 'sort'),
    fetchAll('categories', 'sort'),
    fetchAll('transactions', 'date'),
    fetchAll('loans', 'created_at'),
    fetchAll('loan_payments', 'n'),
    fetchAll('cars', 'created_at'),
    fetchAll('car_events', 'created_at'),
    fetchAll('investments', 'created_at'),
    fetchAll('recurring', 'next_date'),
    fetchAll('debts', 'created_at'),
    fetchAll('goals', 'created_at'),
    fetchAll('templates', 'sort').catch(() => []),
    fetchAll('tasks', 'created_at').catch(() => []),
    fetchAll('task_comments', 'created_at').catch(() => []),
    fetchAll('shopping_items', 'created_at').catch(() => []),
    fetchAll('meters', 'sort').catch(() => []),
    fetchAll('meter_readings', 'date').catch(() => []),
    fetchAll('wishes', 'created_at').catch(() => []),
    fetchAll('events', 'date').catch(() => []),
    fetchAll('trips', 'start_date').catch(() => []),
    supabase.from('rates').select('*').order('date', { ascending: false }).limit(20),
  ])
  if (fam.error) throw fam.error
  lastLoad = Date.now()
  Object.assign(S, { family: fam.data, members, accounts, categories, transactions, loans, loanPayments, cars, carEvents, investments, recurring, debts, goals, templates, tasks, taskComments, shopping, meters, readings, wishes, events, trips })
  for (const r of rates.data || []) {
    if (!S.rateDates[r.currency]) { S.rates[r.currency] = Number(r.rate); S.rateDates[r.currency] = r.date }
  }
}

let channel = null
function subscribe() {
  if (channel) supabase.removeChannel(channel)
  const fid = S.family.id
  channel = supabase.channel('family-' + fid)
  for (const [table, key] of Object.entries(TABLES)) {
    for (const event of ['INSERT', 'UPDATE']) {
      channel.on('postgres_changes', { event, schema: 'public', table, filter: `family_id=eq.${fid}` }, (p) => putLocal(key, p.new))
    }
    // Ștergerile nu se pot filtra pe familie în Supabase Realtime (vine doar ID-ul): le ascultăm nefiltrat;
    // un ID care nu e la noi e ignorat. Așa dispare din aplicație și ce s-a anulat din bot sau de pe alt telefon.
    channel.on('postgres_changes', { event: 'DELETE', schema: 'public', table }, (p) => { if (p.old?.id) removeLocal(key, p.old.id) })
  }
  channel.subscribe()
}

function putLocal(key, row, persist = true) {
  const arr = S[key]
  const i = arr.findIndex((x) => x.id === row.id)
  if (i >= 0) {
    const merged = { ...arr[i], ...row }
    if (!row._pending) delete merged._pending
    arr.splice(i, 1, merged)
  } else arr.push(row)
  if (persist) schedulePersist()
}
function removeLocal(key, id, persist = true) {
  const i = S[key].findIndex((x) => x.id === id)
  if (i >= 0) S[key].splice(i, 1)
  if (persist) schedulePersist()
}

// ───────────── Scriere ─────────────
// Fără internet, modificarea se salvează pe telefon și pleacă singură când revine conexiunea.
function saveOffline(table, payload) {
  const isNew = !payload.id
  const row = isNew ? { ...payload, id: uuid() } : payload
  if (isNew) queue.push({ op: 'insert', table, row })
  else {
    // dacă rândul încă așteaptă să fie trimis, îl actualizăm în coadă
    const q = queue.find((x) => x.op !== 'delete' && x.table === table && x.row.id === row.id)
    if (q) Object.assign(q.row, row)
    else queue.push({ op: 'update', table, row })
  }
  persistQueue()
  S.offline = true
  const local = isNew ? { created_at: new Date().toISOString(), created_by: S.userId, ...row, _pending: true } : { ...row, _pending: true }
  putLocal(TABLES[table], local)
  toast(tr('savedOffline'))
  return { ...local }
}

export async function save(table, row) {
  const payload = { ...row, family_id: S.family.id }
  if (S.offline || navigator.onLine === false) return saveOffline(table, payload)
  const q = row.id
    ? supabase.from(table).update(payload).eq('id', row.id).select().single()
    : supabase.from(table).insert(payload).select().single()
  const { data, error } = await q
  if (error) {
    if (isNetErr(error)) return saveOffline(table, payload)
    throw error
  }
  putLocal(TABLES[table], data)
  if (table === 'transactions' && !row.id) maybeAlert([data])
  return data
}

// Anunță ceilalți adulți despre o cheltuială mare (doar dacă cineva are pragul pornit)
function maybeAlert(rows) {
  const ids = rows.filter((r) => r.kind === 'expense').map((r) => r.id)
  if (!ids.length || !S.members.some((m) => Number(m.notify?.big) > 0 && m.user_id !== S.userId)) return
  supabase.functions.invoke('alert', { body: { ids } }).catch(() => {})
}

// Ce se poate „Anula” după ștergere (fără rânduri copil care s-ar pierde în cascadă)
const UNDOABLE = ['transactions', 'car_events', 'debts', 'goals', 'recurring', 'investments', 'tasks', 'shopping_items', 'meter_readings', 'wishes', 'events', 'trips']

export async function remove(table, id, { onFinal, silent = false } = {}) {
  const key = TABLES[table]
  const copy = S[key].find((x) => x.id === id)
  const pendingInsert = queue.findIndex((x) => x.op === 'insert' && x.table === table && x.row.id === id)
  if (pendingInsert >= 0) {
    // n-a ajuns încă pe server: îl scoatem doar din coadă
    queue = queue.filter((x) => !(x.table === table && (x.row?.id === id || x.id === id)))
    persistQueue()
  } else if (S.offline || navigator.onLine === false) {
    queue.push({ op: 'delete', table, id }); persistQueue(); S.offline = true
  } else {
    const { error } = await supabase.from(table).delete().eq('id', id)
    if (error) {
      if (!isNetErr(error)) throw error
      queue.push({ op: 'delete', table, id }); persistQueue(); S.offline = true
    }
  }
  removeLocal(key, id)
  if (copy && UNDOABLE.includes(table) && !silent) {
    toast(tr('deletedOne'), { action: tr('undo'), ms: 6000, fn: () => restoreRow(table, copy).catch((e) => toast(tr('error', e))), onTimeout: onFinal })
  } else onFinal?.()
}

// Pune înapoi un rând șters (din „Anulează” sau din istoric), cu același ID
export async function restoreRow(table, row) {
  const clean = { ...row }
  delete clean._pending
  if (S.offline || navigator.onLine === false) {
    queue = queue.filter((x) => !(x.op === 'delete' && x.table === table && x.id === row.id))
    if (!S[TABLES[table]].some((x) => x.id === row.id)) queue.push({ op: 'insert', table, row: clean })
    persistQueue()
    putLocal(TABLES[table], { ...clean, _pending: true })
    return
  }
  const { data, error } = await supabase.from(table).insert(clean).select().single()
  if (error) throw error
  putLocal(TABLES[table], data)
  toast(tr('restored'))
}

export async function uploadReceipt(file) {
  const blob = await compressImage(file)
  // Dacă poza n-a putut fi convertită (ex. HEIC pe unele telefoane), se urcă așa cum e
  const type = blob.type || file.type || 'image/jpeg'
  const ext = { 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic' }[type] || 'jpg'
  const path = `${S.family.id}/${crypto.randomUUID ? crypto.randomUUID() : Date.now()}.${ext}`
  const { error } = await supabase.storage.from('receipts').upload(path, blob, { contentType: type })
  if (error) throw error
  return path
}

export async function receiptUrl(path) {
  const { data } = await supabase.storage.from('receipts').createSignedUrl(path, 600)
  return data?.signedUrl
}

async function compressImage(file, max = 1600) {
  try {
    const bmp = await createImageBitmap(file)
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height))
    const c = document.createElement('canvas')
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k)
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height)
    return await new Promise((res) => c.toBlob((b) => res(b || file), 'image/jpeg', 0.82))
  } catch (_) {
    return file
  }
}

// Cursul BNM prin server (browserul nu poate citi direct de pe bnm.md).
// Fără dată: cursul de azi, care devine și cursul folosit la conversii.
export async function refreshRates(date) {
  const { data, error } = await supabase.functions.invoke('rates', { body: date ? { date } : {} })
  if (error) throw error
  if (!date) {
    for (const [c, r] of Object.entries(data.rates || {})) { S.rates[c] = Number(r); S.rateDates[c] = data.date }
  }
  return data
}

export async function setRate(currency, rate) {
  const row = { currency, date: todayISO(), rate }
  const { error } = await supabase.from('rates').upsert(row)
  if (error) throw error
  S.rates[currency] = rate
  S.rateDates[currency] = row.date
}

// ───────────── Calcule ─────────────
export const toMdl = (amount, cur) => Number(amount) * (S.rates[cur] ?? 1)

export const me = computed(() => S.members.find((m) => m.user_id === S.userId) || null)
export const isOwner = computed(() => me.value?.role === 'owner')
export const memberById = (id) => S.members.find((m) => m.id === id)
export const accountById = (id) => S.accounts.find((a) => a.id === id)
export const categoryById = (id) => S.categories.find((c) => c.id === id)

export const balances = computed(() => {
  const b = Object.fromEntries(S.accounts.map((a) => [a.id, Number(a.opening_balance) || 0]))
  for (const t of S.transactions) {
    const v = Number(t.amount)
    if (t.kind === 'income' || t.kind === 'divest') b[t.account_id] = (b[t.account_id] ?? 0) + v
    else b[t.account_id] = (b[t.account_id] ?? 0) - v
    if (t.kind === 'transfer' && t.to_account_id) b[t.to_account_id] = (b[t.to_account_id] ?? 0) + Number(t.to_amount ?? t.amount)
  }
  for (const k in b) b[k] = Math.round(b[k] * 100) / 100
  return b
})

// Conturile cu bani (fără bunuri) — în ele se fac tranzacții
export const activeAccounts = computed(() => S.accounts.filter((a) => !a.archived && a.type !== 'asset'))

// Bunuri: mașină, casă, teren — doar pentru averea netă
export const assetAccounts = computed(() => S.accounts.filter((a) => !a.archived && a.type === 'asset'))
export const assetNow = (a, iso = todayISO()) => assetValue(a.opening_balance, a.depreciation, a.value_date || (a.created_at || '').slice(0, 10) || iso, iso)
export const assetsMdl = computed(() => assetAccounts.value.reduce((s, a) => s + toMdl(assetNow(a), a.currency), 0))

export const totalMdl = computed(() =>
  activeAccounts.value.reduce((s, a) => s + toMdl(balances.value[a.id] ?? 0, a.currency), 0))

export const totalsByCurrency = computed(() => {
  const o = Object.fromEntries(CURRENCIES.map((c) => [c, 0]))
  for (const a of activeAccounts.value) o[a.currency] += balances.value[a.id] ?? 0
  return o
})

export const loanStatuses = computed(() =>
  Object.fromEntries(S.loans.map((l) => [l.id, loanStatus(l, S.loanPayments)])))

export const debtMdl = computed(() =>
  S.loans.filter((l) => !l.closed).reduce((s, l) => s + toMdl(loanStatuses.value[l.id].remaining, l.currency), 0))

// ───────────── Investiții ─────────────
export const ACCRUING = ['gov_bond', 'tbill', 'other']
// Impozitul pe dobândă: fracția pentru o investiție (0 dacă îl achiți singur)
export const invTax = (inv) => taxRate(inv, S.family?.tax_rates)
const keep = (inv) => 1 - invTax(inv)
export const duePayouts = (inv, today) => duePayoutsRaw({ ...inv, _tax: invTax(inv) }, today)
export const payoutSchedule = (inv) => payoutScheduleRaw({ ...inv, _tax: invTax(inv) })
export async function saveTaxRates(rates) {
  const { data, error } = await supabase.from('families').update({ tax_rates: rates }).eq('id', S.family.id).select().single()
  if (error) throw error
  S.family.tax_rates = data.tax_rates
}
const DAY = 86400000

// Dobânda acumulată: suma × rata × zile / 365 (ca la eVMS), până la scadență
export function investStatus(inv, today = todayISO()) {
  const amount = Number(inv.amount) || 0
  const end = inv.maturity_date && inv.maturity_date < today ? inv.maturity_date : today
  const days = Math.max(0, Math.round((Date.parse(end) - Date.parse(inv.start_date)) / DAY))
  // cu plată periodică, dobânda se adună doar de la ultimul cupon (cele dinainte au fost deja plătite)
  const coupon = ACCRUING.includes(inv.kind) ? couponInfo(amount, inv.rate, inv.start_date, inv.maturity_date, inv.coupon_freq, today) : null
  // P2P: rată lunară egală; valoarea = ce n-a fost încă rambursat (+ dobânda de la ultima rată)
  const annuity = inv.kind === 'p2p' && inv.current_value == null ? annuityInfo(amount, inv.rate, inv.start_date, inv.maturity_date, today) : null
  const k = keep(inv) // dobânda netă, după impozitul reținut
  const accrued = (annuity ? annuity.accrued : ACCRUING.includes(inv.kind) ? accruedInterest(amount, inv.rate, coupon ? coupon.last : inv.start_date, end) : 0) * k
  const txReceived = S.transactions
    .filter((x) => x.investment_id === inv.id && x.kind === 'income')
    .reduce((s, x) => s + Number(x.amount) * (accountById(x.account_id)?.currency === inv.currency ? 1 : (S.rates[accountById(x.account_id)?.currency] ?? 1) / (S.rates[inv.currency] ?? 1)), 0)
  const received = txReceived > 0 ? txReceived : annuity ? annuity.received - annuity.interestPaid * (1 - k) : 0
  const returned = S.transactions.filter((x) => x.investment_id === inv.id && x.kind === 'divest')
    .reduce((s, x) => s + Number(x.amount), 0)
  const closed = inv.status === 'closed'
  // Acțiuni: bucăți × prețul de pe bursă (în moneda investiției), dacă e mai nou decât valoarea scrisă de mână
  const stock = stockValue(inv)
  const value = closed ? 0 : stock != null ? stock : inv.current_value != null ? Number(inv.current_value) : annuity ? annuity.remaining + annuity.accrued : ACCRUING.includes(inv.kind) ? amount + accrued : amount
  const totalGross = annuity ? annuity.totalInterest : inv.rate && inv.maturity_date && ACCRUING.includes(inv.kind)
    ? accruedInterest(amount, inv.rate, inv.start_date, inv.maturity_date)
    : null
  const total = totalGross == null ? null : Math.round(totalGross * k * 100) / 100
  const r2 = (x) => Math.round(x * 100) / 100
  const couponNet = coupon ? { ...coupon, nextAmount: r2(coupon.nextAmount * k), paidTotal: r2(coupon.paidTotal * k) } : null
  return { accrued, received, returned, value, closed, expectedAtMaturity: total, expectedGross: totalGross, tax: 1 - k, days, coupon: couponNet, annuity }
}

// Valoarea acțiunilor după preț: bucăți × preț, convertit din moneda bursei; null dacă nu avem preț
export function stockValue(inv) {
  if (inv.kind !== 'stocks' || !(Number(inv.units) > 0) || !(Number(inv.price) > 0)) return null
  if (inv.current_value != null && inv.value_date && inv.price_at && inv.value_date > inv.price_at.slice(0, 10)) return null
  const pc = inv.price_currency && CURRENCIES.includes(inv.price_currency) ? inv.price_currency : inv.currency
  const v = Number(inv.units) * Number(inv.price)
  return Math.round((pc === inv.currency ? v : toMdl(v, pc) / (S.rates[inv.currency] ?? 1)) * 100) / 100
}
// Prețurile acțiunilor: cerute serverului cel mult o dată la 30 de minute
let quotesAt = 0
export async function refreshQuotes(force = false) {
  if (S.demo || !S.investments.some((i) => i.kind === 'stocks' && i.code && Number(i.units) > 0 && i.status !== 'closed')) return
  if (!force && Date.now() - quotesAt < 30 * 60000) return
  quotesAt = Date.now()
  const { error } = await supabase.functions.invoke('quote', { body: {} })
  if (!error) await loadAll().catch(() => {})
}
export const investStatuses = computed(() => Object.fromEntries(S.investments.map((i) => [i.id, investStatus(i)])))
export const activeInvestments = computed(() => S.investments.filter((i) => i.status !== 'closed'))
export const investMdl = computed(() =>
  activeInvestments.value.reduce((s, i) => s + toMdl(investStatuses.value[i.id].value, i.currency), 0))
export const investedMdl = computed(() =>
  activeInvestments.value.reduce((s, i) => s + toMdl(i.amount, i.currency), 0))

// ───────────── Cifre „vii”: dobânda crește secundă cu secundă ─────────────
const msOf = (iso) => (iso ? Date.parse(iso) : null)
// De la ce sumă și din ce moment crește o investiție:
// - obligațiuni / bonuri: suma investită, de la data cumpărării (ca eVMS);
// - P2P (Fagura) sau orice investiție cu „valoarea actuală” scrisă: de la acea valoare, din ziua în care ai scris-o,
//   iar după fiecare plată primită (dobândă/rată) numărătoarea o ia de la capăt, ca să nu se adune de două ori.
export function liveInfo(inv) {
  if (!inv.rate || inv.status === 'closed' || !['gov_bond', 'tbill', 'other', 'p2p'].includes(inv.kind)) return null
  if (ACCRUING.includes(inv.kind) && inv.current_value == null) {
    const c = couponInfo(Number(inv.amount), inv.rate, inv.start_date, inv.maturity_date, inv.coupon_freq, todayISO())
    return { base: Number(inv.amount), since: msOf(c ? c.last : inv.start_date) }
  }
  if (inv.kind === 'p2p' && inv.current_value == null) {
    const a = annuityInfo(Number(inv.amount), inv.rate, inv.start_date, inv.maturity_date, todayISO())
    if (a) return a.remaining > 0 && a.paid < a.n ? { base: a.remaining, since: msOf(a.last) } : null
  }
  const base = inv.current_value != null ? Number(inv.current_value) : Number(inv.amount)
  let since = msOf(inv.current_value != null && inv.value_date ? inv.value_date : inv.start_date)
  for (const x of S.transactions) if (x.investment_id === inv.id && (x.kind === 'income' || x.kind === 'divest')) since = Math.max(since, msOf(x.date))
  return base > 0 ? { base, since } : null
}

export function liveInvestValue(inv, now = Date.now()) {
  const st = investStatuses.value[inv.id]
  if (!st || st.closed) return 0
  const li = liveInfo(inv)
  if (!li) return st.value
  return li.base + liveAccrued(li.base, inv.rate, li.since, msOf(inv.maturity_date), now) * keep(inv)
}

// Depozite cu dobândă: estimare de la ultima dobândă primită (sau de la deschiderea contului)
const depositSince = computed(() => {
  const o = {}
  for (const a of S.accounts) {
    if (a.type !== 'deposit' || !a.interest_rate) continue
    let since = a.created_at ? Date.parse(a.created_at.slice(0, 10)) : Date.now()
    for (const x of S.transactions) if (x.account_id === a.id && x.kind === 'income') since = Math.max(since, Date.parse(x.date))
    o[a.id] = since
  }
  return o
})
export function depositLive(a, now = Date.now()) {
  const bal = balances.value[a.id] ?? 0
  const since = depositSince.value[a.id]
  if (!since || bal <= 0) return { accrued: 0, perDay: 0 }
  const end = msOf(a.maturity_date)
  return { accrued: liveAccrued(bal, a.interest_rate, since, end, now), perDay: end != null && end < now ? 0 : perDay(bal, a.interest_rate) }
}

// Dobânda câștigată de la începutul investiției până acum (plătită + strânsă de la ultima plată)
export function earnedInterest(i, li = liveInfo(i), v = liveInvestValue(i), now = Date.now()) {
  if (!li) return 0
  const amount = Number(i.amount)
  if (i.current_value == null && ACCRUING.includes(i.kind)) return liveAccrued(amount, i.rate, msOf(i.start_date), msOf(i.maturity_date), now) * keep(i)
  if (i.current_value == null && i.kind === 'p2p') {
    const a = annuityInfo(amount, i.rate, i.start_date, i.maturity_date, todayISO())
    if (a) return a.interestPaid * keep(i) + (v - li.base)
  }
  // valoare scrisă de mână: creșterea față de suma investită, plus ce s-a strâns de atunci
  return Math.max(0, (i.current_value != null ? Number(i.current_value) - amount : 0)) + (v - li.base)
}

// Totalul care „crește acum”, în MDL
export function growthAt(now = Date.now()) {
  let accrued = 0, daily = 0, invest = 0
  for (const i of activeInvestments.value) {
    const v = liveInvestValue(i, now)
    invest += toMdl(v, i.currency)
    const li = liveInfo(i)
    if (!li) continue
    // Toată dobânda câștigată de la cumpărare până acum, inclusiv cupoanele / ratele deja primite
    accrued += toMdl(earnedInterest(i, li, v, now), i.currency)
    if (!i.maturity_date || msOf(i.maturity_date) > now) daily += toMdl(perDay(li.base, i.rate) * keep(i), i.currency)
  }
  let deposit = 0
  for (const a of activeAccounts.value) {
    if (a.type !== 'deposit' || !a.interest_rate) continue
    const d = depositLive(a, now)
    deposit += toMdl(d.accrued, a.currency)
    daily += toMdl(d.perDay, a.currency)
  }
  return { accrued: accrued + deposit, deposit, perDay: daily, invest }
}

// ───────────── Cheltuieli pe zi ─────────────
const DAYMS = 86400000
const isoAdd = (iso, days) => new Date(Date.parse(iso) + days * DAYMS).toISOString().slice(0, 10)
export function monthsBack(iso, n) {
  const [y, m, d] = iso.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1 - n, 1))
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate()
  t.setUTCDate(Math.min(d, last))
  return isoAdd(t.toISOString().slice(0, 10), 1)
}

// Sumele zilnice de cheltuieli (MDL) între from și to, inclusiv zilele fără cheltuieli
export function dailySpend(from, to, { noLoans = false } = {}) {
  const bank = new Set(S.categories.filter((c) => c.icon === 'bank').map((c) => c.id))
  const days = {}, byCat = {}
  for (let d = from; d <= to; d = isoAdd(d, 1)) days[d] = 0
  for (const x of S.transactions) {
    if (x.kind !== 'expense' || x.date < from || x.date > to) continue
    if (noLoans && (bank.has(x.category_id) || x.loan_id)) continue
    const v = toMdl(x.amount, txCurrency(x))
    days[x.date] += v
    const c = x.category_id || '-'
    byCat[c] = (byCat[c] || 0) + v
  }
  return { days, byCat }
}
export const firstTxDate = computed(() => S.transactions.reduce((m, x) => (!m || x.date < m ? x.date : m), null))

// ───────────── Averea netă în timp ─────────────
// Pentru o zi din trecut: soldurile conturilor din tranzacții, investițiile active atunci, restul creditelor după grafic.
// Cursul valutar e cel de azi, ca să se vadă evoluția reală, nu a cursului.
export function netWorthAt(iso) {
  const bal = {}
  for (const a of S.accounts) {
    const created = (a.created_at || '').slice(0, 10)
    bal[a.id] = !created || created <= iso ? Number(a.opening_balance) || 0 : 0
  }
  for (const x of S.transactions) {
    if (x.date > iso) continue
    const v = Number(x.amount)
    if (x.kind === 'income' || x.kind === 'divest') bal[x.account_id] = (bal[x.account_id] ?? 0) + v
    else bal[x.account_id] = (bal[x.account_id] ?? 0) - v
    if (x.kind === 'transfer' && x.to_account_id) bal[x.to_account_id] = (bal[x.to_account_id] ?? 0) + Number(x.to_amount ?? x.amount)
  }
  let assets = 0, property = 0
  for (const a of S.accounts) {
    if (a.type === 'asset') {
      if (a.archived || (a.acquired_date && a.acquired_date > iso)) continue
      property += toMdl(assetNow(a, iso), a.currency)
    } else assets += toMdl(bal[a.id] ?? 0, a.currency)
  }

  let invest = 0
  for (const i of S.investments) {
    if (i.start_date > iso) continue
    if (i.status === 'closed' && (!i.maturity_date || i.maturity_date <= iso)) continue
    const end = i.maturity_date && i.maturity_date < iso ? i.maturity_date : iso
    const v = iso >= todayISO() ? (investStatuses.value[i.id]?.value ?? Number(i.amount))
      : Number(i.amount) + (ACCRUING.includes(i.kind) ? accruedInterest(i.amount, i.rate, i.start_date, end) : 0)
    invest += toMdl(v, i.currency)
  }

  let debt = 0
  for (const l of S.loans) {
    const sch = schedule(l)
    if (!sch.length) continue
    if (iso >= todayISO()) { if (!l.closed) debt += toMdl(loanStatuses.value[l.id]?.remaining ?? 0, l.currency); continue }
    const start = (l.created_at || '').slice(0, 10)
    // creditul luat înainte de a fi introdus în aplicație contează din prima rată
    if (sch[0].due > iso && start > iso) continue
    let rem = Number(l.principal)
    for (const x of sch) { if (x.due <= iso) rem = x.balance; else break }
    if (l.closed && rem <= 0) continue
    debt += toMdl(rem, l.currency)
  }
  // Datorii personale: ce ne datorează alții (+) și ce datorăm noi (−), rămas la acea dată.
  // Banii dați cu împrumut ies din cont, dar nu dispar: rămân ca datorie de primit.
  let personal = 0
  for (const d of S.debts) {
    if ((d.date || '') > iso) continue
    const later = S.transactions.filter((x) => x.debt_id === d.id && x.date > iso && x.kind === (d.direction === 'owed_to_us' ? 'divest' : 'invest'))
      .reduce((sum, x) => sum + Number(x.amount), 0)
    const left = Math.max(0, Number(d.amount) - Number(d.paid || 0) + (iso >= todayISO() ? 0 : later))
    if (d.settled && iso >= todayISO()) continue
    personal += (d.direction === 'owed_to_us' ? 1 : -1) * toMdl(left, d.currency)
  }
  // Obiective fără cont: banii „puși deoparte” au ieșit din cont, dar sunt tot ai voștri
  let goals = 0
  const goalNames = new Set(S.goals.filter((g) => !g.account_id).map((g) => (g.name || '').trim().toLowerCase()))
  const goalNotes = new Set([tr('goalsTitle'), 'Obiective de economii', 'Цели накоплений'].map((x) => String(x).toLowerCase()))
  for (const x of S.transactions) {
    if (x.kind !== 'invest' || x.investment_id || x.debt_id || x.date > iso) continue
    if (goalNames.has((x.merchant || '').trim().toLowerCase()) && goalNotes.has((x.note || '').toLowerCase())) goals += toMdl(x.amount, txCurrency(x))
  }
  return { assets, property, invest, debt, personal, goals, net: assets + property + invest + goals + personal - debt }
}

// Ultimele n luni: valoarea la sfârșitul fiecărei luni (luna curentă = azi)
export function netWorthSeries(n = 12) {
  const today = todayISO()
  const [y, m] = today.split('-').map(Number)
  const out = []
  for (let k = n - 1; k >= 0; k--) {
    const d = new Date(Date.UTC(y, m - k, 0)) // ultima zi a lunii
    const iso = k === 0 ? today : d.toISOString().slice(0, 10)
    out.push({ iso, month: Number(iso.slice(5, 7)) - 1, ...netWorthAt(iso) })
  }
  const first = S.transactions.reduce((mn, x) => (!mn || x.date < mn ? x.date : mn), null)
  return out.filter((p) => !first || p.iso >= first.slice(0, 8) + '01' || p === out.at(-1))
}

// ───────────── Abonamente și bugete sugerate ─────────────
export const subscriptions = computed(() => {
  const rows = S.transactions.filter((x) => x.kind === 'expense' && x.merchant)
    .map((x) => ({ date: x.date, amount: toMdl(x.amount, txCurrency(x)), merchant: x.merchant, account_id: x.account_id, category_id: x.category_id }))
  const found = detectSubscriptions(rows, todayISO())
  const recNames = S.recurring.filter((r) => r.active !== false).map((r) => r.name.toLowerCase())
  return found.map((f) => ({ ...f, tracked: recNames.some((n) => n.includes(f.key.split(' ')[0]) || f.key.includes(n.split(' ')[0])) }))
})

// Pentru fiecare categorie de cheltuieli: media ultimelor 3 luni încheiate (doar lunile în care aveai deja date)
export function budgetSuggestions() {
  const today = todayISO()
  const [y, m] = today.split('-').map(Number)
  const first = S.transactions.reduce((mn, x) => (!mn || x.date < mn ? x.date : mn), null)
  const months = []
  for (let k = 3; k >= 1; k--) {
    const d = new Date(Date.UTC(y, m - 1 - k, 1)).toISOString().slice(0, 10)
    const [a, b] = monthRange(d)
    if (first && b >= first) months.push([a, b])
  }
  if (!months.length) return { months: 0, rows: [] }
  const rows = S.categories.filter((c) => c.kind === 'expense' && !c.archived).map((c) => {
    const totals = months.map(([a, b]) => S.transactions
      .filter((x) => x.kind === 'expense' && x.category_id === c.id && x.date >= a && x.date <= b)
      .reduce((s, x) => s + toMdl(x.amount, txCurrency(x)), 0))
    const avg = totals.reduce((s, v) => s + v, 0) / totals.length
    return { cat: c, avg, suggested: suggestBudget(totals), current: Number(c.budget) || 0, loan: c.icon === 'bank' }
  }).filter((r) => r.suggested > 0).sort((a, b) => b.avg - a.avg)
  return { months: months.length, rows }
}

// ───────────── Etichete, bon împărțit, șabloane ─────────────
// „#Vacanță la mare” → „vacanță-la-mare”
export function normTag(s) {
  return String(s || '').trim().replace(/^#+/, '').toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}_-]/gu, '').slice(0, 24)
}
export const tagStats = computed(() => {
  const o = {}
  for (const x of S.transactions) {
    for (const tg of x.tags || []) {
      const r = (o[tg] ??= { tag: tg, exp: 0, inc: 0, count: 0, from: x.date, to: x.date })
      const v = toMdl(x.amount, txCurrency(x))
      if (x.kind === 'expense') r.exp += v
      if (x.kind === 'income') r.inc += v
      r.count++
      if (x.date < r.from) r.from = x.date
      if (x.date > r.to) r.to = x.date
    }
  }
  return Object.values(o).sort((a, b) => b.to.localeCompare(a.to) || b.exp - a.exp)
})

// Un bon cu mai multe categorii: rânduri separate, legate prin split_id
export async function saveSplit(base, parts) {
  const split_id = base.split_id || uuid()
  const saved = []
  for (const p of parts) saved.push(await save('transactions', { ...base, ...p, split_id }))
  return saved
}
export const splitSiblings = (x) => (x?.split_id ? S.transactions.filter((y) => y.split_id === x.split_id && y.id !== x.id) : [])

// Adaugă o tranzacție dintr-un șablon, cu data de azi
export async function addFromTemplate(tp) {
  return save('transactions', {
    kind: tp.kind, amount: Number(tp.amount), account_id: tp.account_id, category_id: tp.category_id || null,
    member_id: tp.member_id || me.value?.id || null, merchant: tp.merchant || tp.name, date: todayISO(),
    car_id: tp.car_id || null, car_kind: tp.car_id ? tp.car_kind || 'fuel' : null, tags: tp.tags || [], note: null,
  })
}

// Costul mașinii: tot ce e legat de ea (alimentări, service, asigurări) împărțit la km parcurși
export function carCost(carId, months = 12) {
  const today = todayISO()
  const from = monthsBack(today, months)
  const txs = S.transactions.filter((x) => x.car_id === carId && x.kind === 'expense' && x.date >= from && x.date <= today)
  const parts = { fuel: 0, service: 0, other: 0 }
  for (const x of txs) parts[x.car_kind === 'fuel' ? 'fuel' : x.car_kind === 'service' ? 'service' : 'other'] += toMdl(x.amount, txCurrency(x))
  const total = parts.fuel + parts.service + parts.other
  // km parcurși: ultimul kilometraj din perioadă − cel de la începutul ei
  // (ultima citire de dinainte; altfel kilometrajul de la adăugarea mașinii, dacă a fost adăugată în perioadă; altfel prima citire)
  const reads = S.transactions.filter((x) => x.car_id === carId && x.odometer).map((x) => ({ d: x.date, km: Number(x.odometer) }))
  const car = S.cars.find((c) => c.id === carId)
  const inside = reads.filter((r) => r.d >= from && r.d <= today)
  const before = reads.filter((r) => r.d < from).sort((a, b) => b.km - a.km)[0]
  let km = 0
  if (inside.length) {
    const end = Math.max(...inside.map((r) => r.km))
    const addedInside = car?.odometer_start && (car.created_at || '').slice(0, 10) >= from
    const start = before ? before.km : addedInside ? Number(car.odometer_start) : Math.min(...inside.map((r) => r.km))
    km = end - start
  }
  const first = txs.reduce((m, x) => (!m || x.date < m ? x.date : m), null)
  const spanDays = first ? Math.max(30, (Date.parse(today) - Date.parse(first)) / 86400000 + 1) : 0
  return {
    total, parts, km: Math.max(0, km),
    perKm: km > 100 ? total / km : null,
    perMonth: spanDays ? (total / spanDays) * 30.44 : 0,
    perYear: spanDays ? (total / spanDays) * 365 : 0,
    kmPerMonth: spanDays && km > 0 ? (km / spanDays) * 30.44 : 0,
  }
}

// ───────────── Prognoza soldului și fondul de urgență ─────────────
const addDaysISO = (iso, k) => new Date(Date.parse(iso) + k * 86400000).toISOString().slice(0, 10)

// Cheltuielile de zi cu zi (fără rate și fără plăți recurente), media pe zi din ultimele 90 de zile
export function everydaySpendPerDay() {
  const today = todayISO()
  const first = S.transactions.reduce((m, x) => (!m || x.date < m ? x.date : m), null)
  if (!first) return 0
  const from = [addDaysISO(today, -90), first].sort().at(-1)
  const days = Math.max(14, Math.round((Date.parse(today) - Date.parse(from)) / 86400000) + 1)
  const bank = new Set(S.categories.filter((c) => c.icon === 'bank').map((c) => c.id))
  let sum = 0
  for (const x of S.transactions) {
    if (x.kind !== 'expense' || x.date < from || x.date > today) continue
    if (x.recurring_id || x.loan_id || bank.has(x.category_id)) continue
    sum += toMdl(x.amount, txCurrency(x))
  }
  return sum / days
}

// Ziua cu zi, cât ar fi pe carduri + cash: plăți programate (rate, recurente, datorii, scadențe) + cheltuiala medie zilnică
export function forecast(days = 60, { everyday = true } = {}) {
  const today = todayISO()
  const end = addDaysISO(today, days)
  const events = upcoming(addDaysISO(today, 1), end).filter((e) => e.amount)
  const daily = everyday ? everydaySpendPerDay() : 0
  let bal = liquidMdl.value
  const points = [{ date: today, bal }]
  let low = { date: today, bal }
  const byDate = {}
  for (const e of events) (byDate[e.date] ??= []).push(e)
  for (let k = 1; k <= days; k++) {
    const d = addDaysISO(today, k)
    bal -= daily
    for (const e of byDate[d] || []) bal += e.sign * toMdl(e.amount, e.currency)
    points.push({ date: d, bal, events: byDate[d] || [] })
    if (bal < low.bal) low = { date: d, bal }
  }
  const firstNeg = points.find((p) => p.bal < 0) || null
  return { points, low, firstNeg, daily, start: points[0].bal, end: points.at(-1).bal, events }
}

// Plăți recurente care sunt de fapt rata unui credit introdus (+ cheltuielile adăugate automat de ele în lunile cu rată plătită)
export const recurringLoanDups = computed(() => {
  const open = S.loans.filter((l) => !l.closed)
  const out = []
  for (const r of S.recurring) {
    if (!r.active) continue
    const loan = loanForRecurring(r, open)
    if (!loan) continue
    const loanMonths = new Set(S.transactions.filter((x) => x.loan_id === loan.id).map((x) => x.date.slice(0, 7)))
    const extra = S.transactions.filter((x) => x.recurring_id === r.id && x.kind === 'expense' && loanMonths.has(x.date.slice(0, 7)))
    out.push({ rec: r, loan, extra })
  }
  return out
})

// Câte luni de cheltuieli acoperă banii la îndemână (carduri, cash, depozite)
export const emergency = computed(() => {
  const target = Number(me.value?.prefs?.emergencyMonths) || 6
  const have = activeAccounts.value.filter((a) => ['card', 'cash', 'deposit'].includes(a.type))
    .reduce((s, a) => s + Math.max(0, toMdl(balances.value[a.id] ?? 0, a.currency)), 0)
  // Media lunară din ultimele ~3 luni, dar doar din zilele în care aveai deja date (altfel o lună începută ar ieși prea mică)
  const today = todayISO()
  const first = S.transactions.reduce((mn, x) => (!mn || x.date < mn ? x.date : mn), null)
  let monthly = 0, basis = 0
  if (first) {
    const from = [monthsBack(today, 3), first].sort().at(-1)
    basis = Math.max(14, Math.round((Date.parse(today) - Date.parse(from)) / 86400000) + 1)
    monthly = (periodSums(from, today).exp / basis) * 30.44
  }
  const months = monthly > 0 ? have / monthly : null
  return { have, monthly, months, target, need: Math.max(0, target * monthly - have), pct: months === null ? 0 : Math.min(1, months / target), basis }
})

// Preferințele mele (ecranul Acasă, ținta fondului, alertele de curs) — salvate pe server, pe persoană
export async function savePrefs(patch) {
  if (!me.value) return
  const prefs = { ...(me.value.prefs || {}), ...patch }
  await save('members', { id: me.value.id, prefs })
}

// Inserare în bloc (restaurare din backup): câte 200 de rânduri, doar cu internet
export async function bulkInsert(table, rows, onProgress) {
  let done = 0
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200).map((r) => ({ ...r, family_id: S.family.id }))
    const { data, error } = await supabase.from(table).insert(chunk).select()
    if (error) throw error
    for (const r of data) putLocal(TABLES[table], r, false)
    done += chunk.length
    onProgress?.(done)
  }
  schedulePersist()
  return done
}

// ───────────── Sarcini și cumpărături ─────────────
export const openTasks = computed(() => S.tasks.filter((x) => !x.done))
// Sarcinile de azi și întârziate (ale mele sau „pentru oricine”)
export const todayTasks = computed(() => {
  const today = todayISO()
  const mid = me.value?.id
  return openTasks.value.filter((x) => x.due_date && x.due_date <= today && (!x.assignee_id || x.assignee_id === mid))
    .sort((a, b) => a.due_date.localeCompare(b.due_date) || String(a.due_time || '99').localeCompare(String(b.due_time || '99')))
})
export const shoppingLeft = computed(() => S.shopping.filter((x) => !x.done))

// Bifează: marchează făcută și, dacă se repetă, creează următoarea (cu pașii debifați)
export async function completeTask(task, { txId = null } = {}) {
  await save('tasks', { id: task.id, done: true, done_at: new Date().toISOString(), done_by: me.value?.id || null, ...(txId ? { tx_id: txId } : {}) })
  if (task.repeat && task.repeat !== 'none') {
    const due = nextDue(task.due_date, task.repeat, task.repeat_every, todayISO())
    if (due) {
      const next = { title: task.title, note: task.note, kind: task.kind, assignee_id: task.assignee_id, due_date: due, due_time: task.due_time,
        repeat: task.repeat, repeat_every: task.repeat_every, amount: task.amount, category_id: task.category_id, account_id: task.account_id,
        steps: (task.steps || []).map((x) => ({ ...x, done: false })), sort: task.sort }
      return save('tasks', next)
    }
  }
  return null
}
export const reopenTask = (task) => save('tasks', { id: task.id, done: false, done_at: null, done_by: null })

// Anunță prin bot (sarcină dată altcuiva, comentariu nou) — doar cu internet, fără să blocheze
export function notifyTask(taskId, event, commentId) {
  if (S.offline || !taskId || String(taskId).length < 36) return
  supabase.functions.invoke('alert', { body: { task: taskId, event, comment: commentId } }).catch(() => {})
}

// „lapte, pâine 2, ouă” → câte un rând în lista de cumpărături
export async function addShopping(text) {
  const items = parseShopping(text)
  for (const i of items) await save('shopping_items', { name: i.name, qty: i.qty })
  return items.length
}

// ───────────── Evenimente (zile de naștere, aniversări) ─────────────
export const upcomingEvents = computed(() => {
  const today = todayISO()
  return S.events.map((e) => {
    const next = nextEventDate(e.date, today, e.yearly)
    return next ? { ...e, next, inDays: daysBetweenISO(today, next), turns: turning(e.date, next, e.has_year) } : null
  }).filter(Boolean).sort((a, b) => a.next.localeCompare(b.next))
})

export const txCurrency = (t) => accountById(t.account_id)?.currency || 'MDL'

// ───────────── Pentru cine e cheltuiala ─────────────
// Explicit pe tranzacție, altfel implicit din categorie („Grădiniță” → copilul), altfel comună
export const forMemberOf = (x) => x.for_member_id || categoryById(x.category_id)?.for_member_id || null
// Cât costă fiecare: direct + partea egală din cheltuielile comune
export function costPerPerson(byFor) {
  const n = S.members.length || 1
  const common = byFor['-'] || 0
  const rows = S.members.map((m) => ({ m, direct: byFor[m.id] || 0, share: common / n })).map((r) => ({ ...r, total: r.direct + r.share }))
  return { common, rows: rows.sort((a, b) => b.total - a.total) }
}

// ───────────── Călătorii ─────────────
export const tripTxs = (trip) => S.transactions.filter((x) => (x.tags || []).includes(trip.tag))
export function tripStatsOf(trip, today = todayISO()) {
  const rate = S.rates[trip.currency] ?? 1
  const txs = tripTxs(trip).map((x) => ({ ...x, currency: txCurrency(x) }))
  return tripStats(trip, txs, (a, cur) => toMdl(a, cur) / rate, today)
}
export const activeTrip = (iso = todayISO()) => tripOn(S.trips, iso)

// Sume într-o perioadă (în MDL); transferurile nu intră în venituri/cheltuieli
export function periodSums(from, to) {
  let inc = 0, exp = 0
  const byCat = {}, byMember = {}, byFor = {}
  for (const t of S.transactions) {
    if (t.date < from || t.date > to || !['income', 'expense'].includes(t.kind)) continue
    const v = toMdl(t.amount, txCurrency(t))
    if (t.kind === 'income') inc += v
    else {
      exp += v
      const c = t.category_id || '-'
      byCat[c] = (byCat[c] || 0) + v
      const m = t.member_id || '-'
      byMember[m] = (byMember[m] || 0) + v
      const fm = forMemberOf(t) || '-'
      byFor[fm] = (byFor[fm] || 0) + v
    }
  }
  return { inc, exp, byCat, byMember, byFor }
}

export function monthRange(d = todayISO()) {
  const [y, m] = d.split('-').map(Number)
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const mm = String(m).padStart(2, '0')
  return [`${y}-${mm}-01`, `${y}-${mm}-${String(last).padStart(2, '0')}`]
}

export const budgetRows = computed(() => {
  const [from, to] = monthRange()
  const { byCat } = periodSums(from, to)
  return S.categories
    .filter((c) => c.kind === 'expense' && !c.archived && c.budget)
    .map((c) => {
      const spent = byCat[c.id] || 0, budget = Number(c.budget)
      return { cat: c, spent, budget, pct: spent / budget, state: spent > budget ? 'over' : spent >= 0.8 * budget ? 'warn' : 'ok' }
    })
})

// ───────────── Calendar: tot ce urmează între două date ─────────────
export function upcoming(from, to) {
  const ev = []
  for (const l of S.loans) {
    if (l.closed) continue
    const st = loanStatuses.value[l.id]
    for (const x of st.schedule) {
      if (x.due < from) continue
      if (x.due > to) break
      if (st.paid.has(x.n)) continue
      ev.push({ date: x.due, type: 'loan', title: l.name, amount: x.payment, currency: l.currency, sign: -1, to: '/credits' })
    }
  }
  const openLoans = S.loans.filter((l) => !l.closed)
  for (const r of S.recurring) {
    if (!r.active) continue
    let d = r.next_date, guard = 0
    while (shiftWorkday(d, r.workday) <= to && guard++ < 40) {
      // rata creditului apare deja mai sus; plata recurentă identică ar dubla-o
      const dd = shiftWorkday(d, r.workday) // mutată de pe weekend/sărbătoare, dacă așa e setată
      if (dd >= from && !loanForRecurring(r, openLoans, d)) ev.push({ date: dd, type: 'rec', title: r.name, amount: Number(r.amount), currency: accountById(r.account_id)?.currency || 'MDL', sign: r.kind === 'income' ? 1 : -1, to: '/recurring/' + r.id, recurring: r })
      d = nextOccurrence(d, r.every_months, r.day_of_month)
    }
  }
  for (const e of S.events) {
    const today0 = todayISO()
    const nx = nextEventDate(e.date, from > today0 ? from : today0, e.yearly)
    if (!nx || nx < from || nx > to) continue
    const turns = turning(e.date, nx, e.has_year)
    ev.push({ date: nx, type: 'event', title: e.title + (turns ? ` (${turns})` : ''), amount: e.gift_budget ? Number(e.gift_budget) : null, currency: 'MDL', sign: -1, to: '/event/' + e.id })
  }
  for (const k of S.tasks) {
    if (k.done || k.kind !== 'money' || !Number(k.amount) || !k.due_date || k.due_date < from || k.due_date > to) continue
    ev.push({ date: k.due_date, type: 'task', title: k.title, amount: Number(k.amount), currency: accountById(k.account_id)?.currency || 'MDL', sign: -1, to: '/task/' + k.id })
  }
  for (const e of S.carEvents) {
    if (e.done || !e.due_date || e.due_date < from || e.due_date > to) continue
    ev.push({ date: e.due_date, type: 'car', title: e.title, amount: e.amount ? Number(e.amount) : null, currency: 'MDL', sign: -1, to: '/car' })
  }
  for (const i of S.investments) {
    // cupoanele de dobândă dinainte de scadență
    if (i.status !== 'closed' && ACCRUING.includes(i.kind) && i.coupon_freq && i.coupon_freq !== 'maturity' && i.rate) {
      const ci = couponInfo(Number(i.amount), i.rate, i.start_date, i.maturity_date, i.coupon_freq, todayISO())
      let prev = i.start_date
      for (const d of ci?.dates || []) {
        if (d !== i.maturity_date && d >= from && d <= to) ev.push({ date: d, type: 'inv', title: i.name + (i.code ? ' ' + i.code : '') + ' · ' + tr('couponWord'), amount: accruedInterest(i.amount, i.rate, prev, d), currency: i.currency, sign: 1, to: '/investment/' + i.id })
        prev = d
      }
    }
    if (i.status === 'closed' || !i.maturity_date || i.maturity_date < from || i.maturity_date > to) continue
    ev.push({ date: i.maturity_date, type: 'inv', title: i.name + (i.code ? ' ' + i.code : ''), amount: Number(i.amount), currency: i.currency, sign: 1, to: '/investment/' + i.id })
  }
  for (const d of S.debts) {
    if (d.settled || !d.due_date || d.due_date < from || d.due_date > to) continue
    ev.push({ date: d.due_date, type: 'debt', title: d.person, amount: Number(d.amount) - Number(d.paid), currency: d.currency, sign: d.direction === 'we_owe' ? -1 : 1, to: '/debt/' + d.id })
  }
  return ev.sort((a, b) => a.date.localeCompare(b.date) || a.sign - b.sign)
}

// Banii „la îndemână”: carduri și cash (fără depozite și conturi de investiții)
export const liquidMdl = computed(() =>
  activeAccounts.value.filter((a) => a.type === 'card' || a.type === 'cash').reduce((s, a) => s + toMdl(balances.value[a.id] ?? 0, a.currency), 0))

// Următorul salariu: plată recurentă de venit (categoria „Salariu” sau numele conține „salar”)
export const nextSalary = computed(() => {
  const cands = S.recurring.filter((r) => r.active && r.kind === 'income' && (/salar|зарплат/i.test(r.name) || categoryById(r.category_id)?.icon === 'wallet'))
  const r = cands.map((x) => ({ ...x, next_date: recDue(x) })).sort((a, b) => a.next_date.localeCompare(b.next_date))[0]
  return r || null
})

// ───────────── Plăți regulate cu confirmare ─────────────
// Ziua plății după mutarea de pe weekend/sărbătoare
export const recDue = (r, d = r.next_date) => shiftWorkday(d, r.workday || 'none')
// Ce așteaptă confirmarea („A venit salariul?”)
export const pendingRecurring = computed(() => {
  const today = todayISO()
  return S.recurring.filter((r) => r.active && r.auto_add && r.confirm && recDue(r) <= today && !loanForRecurring(r, S.loans.filter((l) => !l.closed)))
    .sort((a, b) => recDue(a).localeCompare(recDue(b)))
})
// Trece la următoarea dată doar dacă n-a făcut-o deja altcineva (botul sau alt membru)
export async function advanceRecurring(r) {
  const from = r.next_date
  const next = nextOccurrence(from, r.every_months, r.day_of_month)
  if (!S.demo && !S.offline && navigator.onLine !== false) {
    const { data, error } = await supabase.from('recurring').update({ next_date: next }).eq('id', r.id).eq('next_date', from).select()
    if (error) throw error
    if (!data?.length) { toast(tr('recAlready')); await loadAll().catch(() => {}); return false }
    putLocal('recurring', data[0])
    return true
  }
  await save('recurring', { id: r.id, next_date: next })
  return true
}
// „Da, a venit”: tranzacția cu data de azi (ziua în care a venit de fapt)
export async function confirmRecurring(r, over = {}) {
  if (!(await advanceRecurring(r))) return null
  const acc = accountById(r.account_id) && !accountById(r.account_id).archived ? r.account_id : activeAccounts.value.find((a) => a.type === 'card')?.id || activeAccounts.value[0]?.id
  return save('transactions', {
    kind: r.kind, amount: over.amount ?? Number(r.amount), account_id: over.account_id || acc, category_id: r.category_id || null,
    member_id: r.member_id || me.value?.id || null, date: over.date || todayISO(), merchant: r.name, note: tr('recNote'), recurring_id: r.id,
  })
}

// ───────────── Datorii și obiective ─────────────
export const debtsSummary = computed(() => {
  let owed = 0, owe = 0
  for (const d of S.debts) {
    if (d.settled) continue
    const left = toMdl(Number(d.amount) - Number(d.paid), d.currency)
    if (d.direction === 'owed_to_us') owed += left; else owe += left
  }
  return { owed, owe }
})

export function goalProgress(g) {
  const saved = g.account_id ? (balances.value[g.account_id] ?? 0) : Number(g.saved) || 0
  const target = Number(g.target) || 1
  return { saved, target, pct: Math.max(0, Math.min(1, saved / target)), left: Math.max(0, target - saved) }
}

// Istoricul prețurilor din bonurile cu produse
export const prices = computed(() => priceIndex(S.transactions.filter((x) => x.kind === 'expense' && Array.isArray(x.items) && x.items.length)))

// ───────────── Dobânzi și rate de la investiții, pe contul ales ─────────────
// Suma în moneda contului (investiția poate fi în EUR, iar contul în MDL)
export const convertTo = (amount, from, to) => (from === to ? Number(amount) : Math.round((toMdl(amount, from) / (S.rates[to] ?? 1)) * 100) / 100)
export const pendingPayouts = computed(() => {
  const today = todayISO()
  const out = []
  for (const inv of S.investments) {
    if (inv.status === 'closed' || !inv.payout_account_id || inv.payout_mode === 'auto' || !accountById(inv.payout_account_id)) continue
    const due = duePayouts(inv, today)
    if (due.length) out.push({ inv, row: due[0], more: due.length - 1, acc: accountById(inv.payout_account_id) })
  }
  return out.sort((a, b) => a.row.date.localeCompare(b.row.date))
})
// Marchează plata ca adăugată doar dacă n-a făcut-o deja altcineva (botul sau alt telefon)
export async function advancePayout(inv, date) {
  const from = inv.paid_through || null
  if (!S.demo && !S.offline && navigator.onLine !== false) {
    let q = supabase.from('investments').update({ paid_through: date }).eq('id', inv.id)
    q = from ? q.eq('paid_through', from) : q.is('paid_through', null)
    const { data, error } = await q.select()
    if (error) throw error
    if (!data?.length) { toast(tr('recAlready')); await loadAll().catch(() => {}); return false }
    putLocal('investments', data[0])
    return true
  }
  await save('investments', { id: inv.id, paid_through: date })
  return true
}
// Adaugă dobânda (venit) și, dacă e cazul, suma întoarsă (retragere din investiție) pe contul ales
export async function confirmPayout(inv, row, over = {}) {
  const acc = accountById(over.account_id || inv.payout_account_id)
  if (!acc || !(await advancePayout(inv, row.date))) return null
  const base = { account_id: acc.id, member_id: inv.member_id || me.value?.id || null, date: over.date || todayISO(), merchant: [inv.platform, inv.name].filter(Boolean).join(' · '), investment_id: inv.id }
  const interest = over.interest ?? convertTo(row.interest, inv.currency, acc.currency)
  const cat = S.categories.find((c) => c.kind === 'income' && c.icon === 'percent' && !c.archived)
  if (interest > 0) await save('transactions', { ...base, kind: 'income', amount: interest, category_id: cat?.id || null, note: tr('payInterestNote') })
  if (row.principal > 0) await save('transactions', { ...base, kind: 'divest', amount: convertTo(row.principal, inv.currency, acc.currency), note: tr('payPrincipalNote') })
  if (inv.maturity_date && row.date >= inv.maturity_date) await save('investments', { id: inv.id, status: 'closed' })
  return true
}

// ───────────── Datorii scrise ca cheltuială / venit ─────────────
// O cheltuială „datorie octavian 600” devine bani dați cu împrumut (Datorii), nu cheltuială; la fel întoarcerea.
export async function convertToDebt(tx, cls) {
  const amount = Number(tx.amount)
  const currency = CURRENCIES.includes(txCurrency(tx)) ? txCurrency(tx) : 'MDL'
  const person = cls.person || tx.merchant || tr('debtSomeone')
  let debt
  if (cls.type === 'lend' || cls.type === 'borrow') {
    debt = await save('debts', { direction: cls.direction, person, amount, paid: 0, currency, date: tx.date, member_id: tx.member_id || null, note: null, settled: false })
  } else {
    // întoarcere: la datoria deschisă a aceleiași persoane, altfel o datorie veche, deja închisă
    const cand = S.debts.filter((d) => !d.settled && d.currency === currency && samePerson(d.person, person)).sort((a, b) => a.date.localeCompare(b.date))
    let open = cand.find((d) => d.direction === cls.direction)
    // „întors datorie danu” scris fără „+”: dacă Danu ne datora, banii au venit la noi
    if (!open && cand.length) { open = cand[0]; cls = { ...cls, direction: open.direction, type: open.direction === 'owed_to_us' ? 'repaid' : 'repay' } }
    if (open) {
      const paid = Math.round((Number(open.paid) + amount) * 100) / 100
      debt = await save('debts', { id: open.id, paid: Math.min(paid, Number(open.amount)), settled: paid >= Number(open.amount) - 0.005 })
    } else {
      debt = await save('debts', { direction: cls.direction, person, amount, paid: amount, currency, date: tx.date, member_id: tx.member_id || null, note: tr('debtOldNote'), settled: true })
    }
  }
  const out = cls.type === 'lend' || cls.type === 'repay' // banii ies din cont
  await save('transactions', { id: tx.id, kind: out ? 'invest' : 'divest', category_id: null, debt_id: debt.id, merchant: person, for_member_id: null })
  return { debt, person, type: cls.type }
}
// Cheltuieli/venituri care par datorii (pentru verificarea datelor)
export const debtLike = computed(() => S.transactions.filter((x) => (x.kind === 'expense' || x.kind === 'income') && !x.debt_id && !x.loan_id && !x.investment_id && !x._pending)
  .map((x) => ({ tx: x, cls: classifyDebt(x.kind, [x.merchant, x.note].filter(Boolean).join(' ')) })).filter((x) => x.cls))

// ───────────── Împărțirea salariului ─────────────
// Salariul venit în ultimele 3 zile, încă neîmpărțit (cardul de pe Acasă dispare după „Gata”)
export const salaryToSplit = computed(() => {
  const since = addDaysISO(todayISO(), -3)
  const done = me.value?.prefs?.salaryDone || []
  const recName = (id) => S.recurring.find((r) => r.id === id)?.name
  return S.transactions.filter((x) => x.date >= since && !done.includes(x.id) && isSalaryTx({ ...x, mdl: toMdl(Number(x.amount), txCurrency(x)) }, categoryById(x.category_id)?.icon, recName(x.recurring_id)))
    .sort((a, b) => b.date.localeCompare(a.date))[0] || null
})
// Planul pentru un salariu: plățile până la următorul salariu (sau 30 de zile), economiile, restul pe zi
export function salarySplit(tx, savePct) {
  const today = todayISO()
  const nxt = nextSalary.value?.next_date
  const until = nxt && nxt > today ? nxt : addDaysISO(today, 30)
  const obligations = upcoming(today, addDaysISO(until, -1)).filter((e) => e.amount && e.sign < 0)
    .map((e) => ({ date: e.date, name: e.title, amount: toMdl(Number(e.amount), e.currency || 'MDL') }))
  const days = Math.max(1, Math.round((Date.parse(until) - Date.parse(today)) / 86400000))
  return { ...salaryPlan(toMdl(Number(tx.amount), txCurrency(tx)), obligations, savePct, days), until }
}

// ───────────── Luna asta față de trecuta · categorii propuse · corectarea soldului ─────────────
export const monthCmp = computed(() => monthCompare(
  S.transactions.filter((x) => x.kind === 'expense').map((x) => ({ date: x.date, category_id: x.category_id, mdl: toMdl(Number(x.amount), txCurrency(x)) })), todayISO()))
// Tranzacții fără categorie pentru care știm ce să propunem (după același magazin, altfel după cuvinte)
export const catSuggestions = computed(() => {
  const plain = (x) => (x.kind === 'expense' || x.kind === 'income') && !x.debt_id && !x.loan_id && !x._pending
  const uncat = S.transactions.filter((x) => plain(x) && !x.category_id)
  if (!uncat.length) return []
  const byIcon = (text, kind) => {
    const icon = kind === 'expense' ? guessCategoryIcon(text) : null
    return icon ? S.categories.find((c) => c.kind === 'expense' && c.icon === icon && !c.archived)?.id || null : null
  }
  const live = new Set(S.categories.filter((c) => !c.archived).map((c) => c.id))
  return suggestCategories(uncat, S.transactions.filter((x) => plain(x) && x.category_id && live.has(x.category_id)), byIcon)
})
export const uncategorized = computed(() => S.transactions.filter((x) => x.kind === 'expense' && !x.category_id && !x.debt_id && !x.loan_id))
// „Banca arată X”: diferența față de aplicație se trece ca o corectare (fără categorie), ca soldul să fie cel real
export async function adjustBalance(acc, actual) {
  const diff = Math.round((Number(actual) - (balances.value[acc.id] ?? 0)) * 100) / 100
  if (Math.abs(diff) < 0.005) return 0
  await save('transactions', { kind: diff < 0 ? 'expense' : 'income', amount: Math.abs(diff), account_id: acc.id, category_id: null, member_id: me.value?.id || null,
    date: todayISO(), merchant: tr('fixName'), note: tr('fixNote') })
  return diff
}
