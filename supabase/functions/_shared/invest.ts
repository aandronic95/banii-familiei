// @ts-nocheck — copie identică a src/lib/invest.js (testul verifică)
// Dobânda acumulată simplă, ca la eVMS: suma × rata × zile / 365
const DAY = 86400000
export function accruedInterest(amount, ratePct, startISO, endISO) {
  if (!ratePct || !startISO || !endISO) return 0
  const days = Math.max(0, Math.round((Date.parse(endISO) - Date.parse(startISO)) / DAY))
  return Math.round(Number(amount) * (Number(ratePct) / 100) * (days / 365) * 100) / 100
}

// Aceeași formulă, dar cu fracțiuni de zi, ca suma să crească pe ecran secundă cu secundă.
// startMs/endMs în milisecunde; endMs = null înseamnă fără scadență.
const YEAR = 365 * DAY
export function liveAccrued(amount, ratePct, startMs, endMs, nowMs) {
  if (!ratePct || !amount || !Number.isFinite(startMs)) return 0
  const end = endMs != null && Number.isFinite(endMs) ? Math.min(nowMs, endMs) : nowMs
  return (Math.max(0, end - startMs) * Number(amount) * (Number(ratePct) / 100)) / YEAR
}
export const perDay = (amount, ratePct) => (Number(amount) * (Number(ratePct) || 0)) / 100 / 365

// Valoarea estimată a unui bun (mașină, casă): scade cu `depPct` % pe an, compus, de la data evaluării
export function assetValue(value, depPct, valueDateISO, atISO) {
  const v = Number(value) || 0
  const d = Number(depPct) || 0
  if (!d || !valueDateISO || !atISO || atISO === valueDateISO) return v
  // înainte de evaluare valoarea era mai mare (aceeași depreciere, socotită înapoi)
  const years = (Date.parse(atISO) - Date.parse(valueDateISO)) / (365.25 * DAY)
  return Math.round(v * Math.pow(1 - d / 100, years) * 100) / 100
}

// ── Plata dobânzii (cupon) ──
// eVMS (obligațiuni de stat): la 6 luni; licitații: anual; certificate / bonuri de trezorerie: la scadență.
export const FREQ_MONTHS = { monthly: 1, quarterly: 3, semiannual: 6, annual: 12 }
function addMonthsISO(d, k) {
  const [y, m, dd] = d.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1 + k, 1))
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate()
  t.setUTCDate(Math.min(dd, last))
  return t.toISOString().slice(0, 10)
}
// Datele de plată: din `freq` în `freq` luni de la cumpărare, până la scadență (scadența e ultima plată)
export function couponDates(start, maturity, freq, horizon) {
  const step = FREQ_MONTHS[freq]
  if (!step || !start) return maturity ? [maturity] : []
  const end = maturity || horizon
  const out = []
  for (let k = 1; k < 600; k++) {
    const d = addMonthsISO(start, k * step)
    if (end && d >= end) break
    out.push(d)
  }
  if (maturity) out.push(maturity)
  return out
}
// Starea cupoanelor la o dată: ultima plată (sau cumpărarea), următoarea, cât vine, câte s-au plătit
export function couponInfo(amount, ratePct, start, maturity, freq, today) {
  if (!ratePct || !start || !freq || freq === 'maturity') return null
  const horizon = addMonthsISO(today, 24)
  const dates = couponDates(start, maturity, freq, horizon)
  let last = start, next = null, paid = 0
  for (const d of dates) { if (d <= today) { last = d; paid++ } else { next = d; break } }
  const nextAmount = next ? accruedInterest(amount, ratePct, last, next) : 0
  const paidTotal = Math.round(dates.filter((d) => d <= today).reduce((s, d, i, arr) => s + accruedInterest(amount, ratePct, i ? arr[i - 1] : start, d), 0) * 100) / 100
  return { last, next, nextAmount, paid, count: maturity ? dates.length : null, paidTotal, dates }
}

// ── Împrumuturi P2P (Fagura): rată lunară egală (dobândă + o parte din sumă), ca un credit, dar invers ──
// Prima plată la o lună după investiție. Valoarea de acum = suma încă nerambursată + dobânda de la ultima plată.
const monthsBetween = (a, b) => {
  const [y1, m1, d1] = a.split('-').map(Number), [y2, m2, d2] = b.split('-').map(Number)
  return (y2 - y1) * 12 + (m2 - m1) - (d2 < d1 ? 1 : 0)
}
// Graficul complet al ratelor: [{ date, interest, principal, balance }]
export function annuityRows(amount, ratePct, start, maturity, tax = 0) {
  const P = Number(amount) || 0
  if (!P || !ratePct || !start || !maturity) return []
  const n = monthsBetween(start, maturity)
  if (n < 1) return []
  const r = Number(ratePct) / 1200
  const pmt = Math.round((r ? (P * r) / (1 - Math.pow(1 + r, -n)) : P / n) * 100) / 100
  const out = []
  let bal = P, given = 0
  for (let k = 1; k <= n; k++) {
    const interest = bal * r
    const principal = k === n ? bal : Math.min(bal, pmt - interest)
    bal -= principal
    // în cenți; ultima rată ia restul, ca suma întoarsă să fie exact cât s-a investit
    const pr = k === n ? Math.round((P - given) * 100) / 100 : Math.round(principal * 100) / 100
    given += pr
    out.push({ date: addMonthsISO(start, k), interest: Math.round(interest * (1 - tax) * 100) / 100, gross: Math.round(interest * 100) / 100, principal: pr, balance: Math.round(bal * 100) / 100 })
  }
  return out
}

// Toate plățile pe care le face o investiție: dobânzi (cupoane / rate) și suma înapoi, cu data lor
// Impozitul pe dobândă (fracție): 0 dacă îl achiți singur; altfel procentul investiției, al familiei pe tip, sau 6%
export const TAX_DEFAULT = 6
export function taxRate(inv, familyRates) {
  if (!inv || inv.tax_withheld === false) return 0
  const r = inv.tax_rate ?? familyRates?.[inv.kind] ?? TAX_DEFAULT
  return Math.max(0, Math.min(50, Number(r) || 0)) / 100
}
// Plățile, cu dobânda netă (după impozitul reținut); inv._tax = fracția, pusă de cine cheamă (taxRate)
export function payoutSchedule(inv) {
  const tax = Number(inv._tax) || 0
  const net = (x) => Math.round(x * (1 - tax) * 100) / 100
  const amount = Number(inv.amount) || 0
  if (!amount || !inv.rate || !inv.start_date) return []
  if (inv.kind === 'p2p') return annuityRows(amount, inv.rate, inv.start_date, inv.maturity_date, tax)
  if (!['gov_bond', 'tbill', 'other'].includes(inv.kind)) return []
  const freq = inv.coupon_freq || 'maturity'
  if (freq === 'maturity' || !FREQ_MONTHS[freq]) {
    return inv.maturity_date ? [{ date: inv.maturity_date, interest: net(accruedInterest(amount, inv.rate, inv.start_date, inv.maturity_date)), gross: accruedInterest(amount, inv.rate, inv.start_date, inv.maturity_date), principal: amount }] : []
  }
  const horizon = addMonthsISO(inv.start_date, 12 * 30)
  const dates = couponDates(inv.start_date, inv.maturity_date, freq, horizon)
  return dates.map((d, i) => { const g = accruedInterest(amount, inv.rate, i ? dates[i - 1] : inv.start_date, d); return { date: d, interest: net(g), gross: g, principal: d === inv.maturity_date ? amount : 0 } })
}
// Plățile venite până azi și încă neadăugate (după `paid_through`)
export const duePayouts = (inv, today) => payoutSchedule(inv).filter((p) => p.date <= today && (!inv.paid_through || p.date > inv.paid_through))
// Ultima plată de până azi: de aici încep plățile adăugate automat când se alege contul
export const lastPayoutBefore = (inv, today) => payoutSchedule(inv).filter((p) => p.date <= today).pop()?.date || null

export function annuityInfo(amount, ratePct, start, maturity, today) {
  const P = Number(amount) || 0
  if (!P || !ratePct || !start || !maturity) return null
  const n = monthsBetween(start, maturity)
  if (n < 1) return null
  const r = Number(ratePct) / 1200
  // rata rotunjită la cenți, cum o afișează platforma (0,95 €), și din ea se socotește cât din sumă s-a întors
  const pmt = Math.round((r ? (P * r) / (1 - Math.pow(1 + r, -n)) : P / n) * 100) / 100
  let bal = P, paid = 0, received = 0, interestPaid = 0, last = start
  for (let k = 1; k <= n; k++) {
    const due = addMonthsISO(start, k)
    if (due > today) break
    const interest = bal * r
    const principal = k === n ? bal : Math.min(bal, pmt - interest) // ultima rată închide restul
    bal -= principal; received += principal + interest; interestPaid += interest; paid = k; last = due
  }
  const r2 = (x) => Math.round(x * 100) / 100
  const next = paid < n ? addMonthsISO(start, paid + 1) : null
  const accrued = paid < n ? accruedInterest(bal, ratePct, last, today) : 0
  return {
    pmt: r2(pmt), n, paid, remaining: r2(bal), received: r2(received), interestPaid: r2(interestPaid),
    last, next, nextAmount: next ? r2(pmt) : 0, accrued, totalInterest: r2(pmt * n - P),
  }
}
