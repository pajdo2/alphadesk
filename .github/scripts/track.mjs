// .github/scripts/track.mjs — 24/7 auto-close aktivnih predikcija (preporuka #1)
// Cita tracker.json, dohvaca cijene s Binancea, zatvara predikcije po
// stop / target / time-exit. Commit samo na stvarnu promjenu.
//
// Komplementira app logiku: parcijalni TP / chandelier / CHoCH rade kad je
// app OTVOREN (trebaju TA podatke). Ova skripta hvata jednoznacne izlaze
// (stop pogodjen, target pogodjen, vrijeme isteklo) i kad je app zatvoren —
// tako da win-rate zapis ostaje tocan u trenutku dogadjaja, ne retroaktivno.
import fs from 'node:fs';

const FILE = 'tracker.json';
const DAY = 24 * 3600 * 1000;

function readJson() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); }
  catch (e) { return null; }
}

async function fetchPrice(sym) {
  const pair = String(sym).replace(/USDT$/, '') + 'USDT';
  // data-api.binance.vision = Binanceov javni market-data endpoint, NIJE geo-blokiran
  // s cloud/CI IP-eva (api.binance.com često vraća 451/visi s GitHub Actions runnera).
  const urls = [
    `https://data-api.binance.vision/api/v3/ticker/price?symbol=${pair}`,
    `https://api.binance.com/api/v3/ticker/price?symbol=${pair}`,
    `https://api.binance.us/api/v3/ticker/price?symbol=${pair}`
  ];
  for (const u of urls) {
    try {
      // KLJUČNO: timeout na fetch — bez ovoga blokiran/spor endpoint visi
      // na TCP timeoutu (minute), pa se cijeli job otegne i biva otkazan.
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      let r;
      try { r = await fetch(u, { signal: ctrl.signal }); }
      finally { clearTimeout(timer); }
      if (!r.ok) continue;
      const d = await r.json();
      const p = parseFloat(d.price);
      if (p > 0) return p;
    } catch (e) { /* timeout ili blok — probaj sljedeci */ }
  }
  return null;
}

function elapsedOf(p) {
  const ts = p.timestamp || parseInt(p.id) || Date.now();
  return Date.now() - ts;
}

async function main() {
  const data = readJson();
  if (!data || !Array.isArray(data.predictions)) {
    console.log('Nema tracker.json ili predictions niza — izlazim.');
    return;
  }
  // Ukloni duplikate (isti sym + isti ulaz + vrijeme unutar 60 s) — viseklik na "Prati" je ranije
  // bilježio isti trade 2-3x. Isto radi i app (dedupePreds); ovdje cistimo i sam tracker.json.
  {
    const seen = [], out = [];
    const byId = [...data.predictions].filter(Boolean).sort((a, b) => (parseInt(a.id) || 0) - (parseInt(b.id) || 0));
    for (const p of byId) {
      const ts = p.timestamp || parseInt(p.id) || 0;
      if (seen.some(s => s.sym === p.sym && s.entry === p.entry && Math.abs(s.ts - ts) < 60000)) continue;
      seen.push({ sym: p.sym, entry: p.entry, ts }); out.push(p);
    }
    if (out.length !== data.predictions.length) {
      console.log(`Uklonjeno duplikata: ${data.predictions.length - out.length}`);
      data.predictions = out.sort((a, b) => (parseInt(b.id) || 0) - (parseInt(a.id) || 0));
      data.updatedAt = new Date().toISOString();
      fs.writeFileSync(FILE, JSON.stringify(data, null, 2));
    }
  }
  const active = data.predictions.filter(p => p && p.status === 'AKTIVAN');
  if (!active.length) { console.log('Nema aktivnih predikcija.'); return; }
  console.log(`Aktivnih predikcija: ${active.length}`);

  let changed = 0;
  for (const p of active) {
    const cur = await fetchPrice(p.sym);
    if (cur == null) { console.log(`  Cijena nedostupna: ${p.sym} — preskacem.`); continue; }
    // LIMIT NALOG (simulacija): ceka da cijena padne do limitPrice; puni se na cur<=limit,
    // istjece nakon 24h (trade se brise iz statistike). Do punjenja nema peak/MAE/izlaza.
    if (p.limitPending) {
      if (cur <= p.limitPrice) {
        p.limitPending = false; p.filledAt = Date.now(); p.timestamp = Date.now();
        p.peakPrice = p.limitPrice; p.peakPct = 0; p.maePrice = p.limitPrice; p.maePct = 0;
        changed++; console.log(`  Limit napunjen ${p.sym} @ ${p.limitPrice}`);
      } else if (Date.now() > p.limitExpires) {
        p.__drop = true; changed++; console.log(`  Limit istekao ${p.sym} (nije napunjen)`);
      }
      continue;
    }
    const isShort = p.direction === 'SHORT';
    const pct = isShort ? (p.entry - cur) / p.entry * 100 : (cur - p.entry) / p.entry * 100;

    // peak/valley update (info za analizu)
    if (isShort) {
      if (p.valleyPrice == null || cur < p.valleyPrice) { p.valleyPrice = +cur.toFixed(8); p.valleyPct = +((p.entry - cur) / p.entry * 100).toFixed(2); }
    } else {
      if (p.peakPrice == null || cur > p.peakPrice) { p.peakPrice = +cur.toFixed(8); p.peakPct = +((cur - p.entry) / p.entry * 100).toFixed(2); }
      // MAE (dno) za LONG — najniza tocka, za MAE/MFE analizu u appu
      if (p.maePrice == null || cur < p.maePrice) { p.maePrice = +cur.toFixed(8); p.maePct = +((cur - p.entry) / p.entry * 100).toFixed(2); }
    }
    // milestone d-hitovi
    const tgt = p.target;
    if (isShort) {
      if (cur <= (p.d1Target || tgt)) p.d1Hit = true;
      if (cur <= (p.d2Target || tgt)) p.d2Hit = true;
      if (cur <= tgt) p.d3Hit = true;
    } else {
      if (cur >= (p.d1Target || tgt)) p.d1Hit = true;
      if (cur >= (p.d2Target || tgt)) p.d2Hit = true;
      if (cur >= tgt) p.d3Hit = true;
    }

    const elapsed = elapsedOf(p);
    const windowDays = 5; // let winners run — 5-dnevni prozor (bilo 3)
    // Trailing-stop širina ≈ targetPct×1.1 (≈ATR×1.5), clamp 8-30%. Pušta moon-ove da rastu.
    const trailDist = Math.max(8, Math.min(30, (p.targetPct || 6) * 1.1));
    let reason = null, hit = false;
    if (isShort) {
      if (cur >= p.stop) { reason = '🛑 Stop-loss (24/7)'; hit = false; }
      else if (cur <= tgt) { reason = '🎯 Target (24/7)'; hit = true; }
      else if (elapsed >= windowDays * DAY) { reason = '⏰ Vrijeme isteklo (24/7)'; hit = cur < p.entry; }
    } else {
      // LET WINNERS RUN: bez fiksnog target-capa. Stop štiti rizik; nakon +4% peaka
      // trailing stop (peak − trailDist%, min breakeven) pušta moon da raste i izađe
      // tek kad trend pukne.
      const effStop = p.peakPrice ? Math.max(p.entry, p.peakPrice * (1 - trailDist / 100)) : p.entry;
      if (cur <= p.stop) { reason = '🛑 Stop-loss (24/7)'; hit = false; }
      else if ((p.peakPct || 0) >= 4 && cur <= effStop) { reason = '🔒 Trailing stop (24/7)'; hit = cur >= p.entry; }
      else if (elapsed >= windowDays * DAY) { reason = '⏰ Vrijeme isteklo (24/7)'; hit = cur > p.entry; }
    }

    if (reason) {
      // Blended P&L ako je app vec uzeo parcijalni TP (50% na D1)
      let finalPct = +pct.toFixed(2);
      if (p.partialHit && p.partialPct != null) {
        finalPct = +(0.5 * p.partialPct + 0.5 * pct).toFixed(2);
        hit = finalPct > 0;
      }
      // POGODAK = zatvoreno s >=5% u plusu (default prag; app ga re-normalizira po
      // korisnikovom pragu pri ucitavanju). Sve ispod (uklj. mali plus) = PROMASAJ.
      p.status = finalPct >= 5 ? 'POGODAK' : 'PROMAŠAJ';
      p.closePrice = +cur.toFixed(8);
      p.closePct = finalPct;
      p.autoClose = true;
      p.closeReason = reason;
      p.closedAt = Date.now(); // za mjerenje stvarnog trajanja trada (app: btcBench/holdDays)
      changed++;
      console.log(`  Zatvoren ${p.sym}: ${p.status} ${p.closePct}% (${reason})`);
    }
  }

  if (changed > 0) {
    data.predictions = data.predictions.filter(p => !(p && p.__drop)); // istekli limit nalozi
    data.updatedAt = new Date().toISOString();
    fs.writeFileSync(FILE, JSON.stringify(data, null, 2));
    console.log(`Azurirano ${changed} predikcija — tracker.json zapisan.`);
  } else {
    console.log('Nema promjena.');
  }
}

main().catch(e => { console.error('Greska:', e); process.exitCode = 1; });
