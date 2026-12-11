// Cloudflare Worker: computes VCL Clarity V2 scoreboard directly from Notion.
// Deploy via `wrangler deploy` (see README in this folder).
//
// Env vars required (set via `wrangler secret put`):
//   NOTION_TOKEN — Notion integration secret
//
// Public endpoint: GET /  →  returns same JSON shape as v2/data.json.
// Widget fetches from this Worker URL for near-instant refresh.

const MTL_DB = '5057e541-46b5-82f2-be48-015ef5718571'; // Trade Log v3 database ID
const NOTION_API = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';
// Craig's database has since been split into multiple data sources server-side (the MCP tools
// address it as collection://f8aaa471-...  — a different ID from the database ID below). Querying
// it through the legacy /databases/{id}/query endpoint under the pre-split API version silently
// returns only one data source's rows with has_more:false, not an error — so it can't share
// queryAll()/NOTION_VERSION with the other (still single-source) boards. This path is scoped to
// Craig only; leave the rest on the old endpoint, which is working correctly for them.
const CRAIG_DATA_SOURCE = 'f8aaa471-18bb-4436-a1ae-8def2dc1033c'; // database: 72f82a1bf61a4a56ab81e61b6b2aabdf
const NOTION_VERSION_DS = '2025-09-03';

const METHODOLOGIES = [
  { label: '10m HA Trail',                 rCol: '10m HA Trail: R Outcome',                 exitCol: '10m HA Trail: Exit Price' },
  { label: '10m HA Trail + 2R',            rCol: '10m HA Trail + 2R: R Outcome',            exitCol: '10m HA Trail: Exit Price' },
  { label: '10m HA Trail +1R Scaling',     rCol: '10m HA Trail +1R Scaling: R Outcome',     exitCol: '10m HA Trail: Exit Price' },
  { label: '10m HA Trail + 1R Full TP',    rCol: '10m HA Trail + 1R Full TP: R Outcome',    exitCol: '10m HA Trail: Exit Price' },
  { label: '10m HA Trail + 2R Full TP',    rCol: '10m HA Trail + 2R Full TP: R Outcome',    exitCol: '10m HA Trail: Exit Price' },
  { label: 'BoS Swing Trail',              rCol: 'BoS Swing Trail: R Outcome',              exitCol: 'BoS Swing Trail: Exit Price' },
  { label: 'BoS Swing Trail + 2R',         rCol: 'BoS Swing Trail + 2R: R Outcome',         exitCol: 'BoS Swing Trail: Exit Price' },
  { label: 'BoS Swing Trail +1R Scaling',  rCol: 'BoS Swing Trail +1R Scaling: R Outcome',  exitCol: 'BoS Swing Trail: Exit Price' },
  { label: 'BoS Swing Trail + 1R Full TP', rCol: 'BoS Swing Trail + 1R Full TP: R Outcome', exitCol: 'BoS Swing Trail: Exit Price' },
  { label: 'BoS Swing Trail + 2R Full TP', rCol: 'BoS Swing Trail + 2R Full TP: R Outcome', exitCol: 'BoS Swing Trail: Exit Price' },
];

async function queryAll(dbId, token) {
  const rows = [];
  let cursor;
  const headers = {
    'Authorization': `Bearer ${token}`,
    'Notion-Version': NOTION_VERSION,
    'Content-Type': 'application/json',
  };
  do {
    // Sort ascending so array order IS chronological order. Consumers walk the
    // array to compute drawdown; without this Notion returns newest-first and
    // every peak-to-trough figure is measured over a reversed sequence.
    const body = { page_size: 100, sorts: [{ timestamp: 'created_time', direction: 'ascending' }] };
    if (cursor) body.start_cursor = cursor;
    const r = await fetch(`${NOTION_API}/databases/${dbId}/query`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`Query ${dbId} failed: ${r.status} ${await r.text()}`);
    const j = await r.json();
    rows.push(...j.results);
    cursor = j.has_more ? j.next_cursor : undefined;
  } while (cursor);
  return rows;
}

async function queryAllDataSource(dataSourceId, token) {
  const rows = [];
  let cursor;
  const headers = {
    'Authorization': `Bearer ${token}`,
    'Notion-Version': NOTION_VERSION_DS,
    'Content-Type': 'application/json',
  };
  do {
    const body = { page_size: 100, sorts: [{ timestamp: 'created_time', direction: 'ascending' }] };
    if (cursor) body.start_cursor = cursor;
    const r = await fetch(`${NOTION_API}/data_sources/${dataSourceId}/query`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`Query data source ${dataSourceId} failed: ${r.status} ${await r.text()}`);
    const j = await r.json();
    rows.push(...j.results);
    cursor = j.has_more ? j.next_cursor : undefined;
  } while (cursor);
  return rows;
}

function getProp(page, name) {
  const p = page.properties?.[name];
  if (!p) return null;
  switch (p.type) {
    case 'title':        return p.title.map(t => t.plain_text).join('');
    case 'rich_text':    return p.rich_text.map(t => t.plain_text).join('');
    case 'number':       return p.number;
    case 'select':       return p.select?.name || null;
    case 'multi_select': return p.multi_select?.map(s => s.name) || [];
    case 'checkbox':     return p.checkbox;
    case 'date':         return p.date?.start || null;
    case 'unique_id':
    case 'auto_increment_id': {
      const v = p[p.type];
      return (v && typeof v === 'object') ? (v.number ?? null) : (v ?? null);
    }
    case 'formula':
      switch (p.formula.type) {
        case 'number':  return p.formula.number;
        case 'string':  return p.formula.string;
        case 'boolean': return p.formula.boolean;
        default:        return null;
      }
    default: return null;
  }
}

// In-worker schema assertion (option B, per audit §13). A view function calls this after
// fetching, before mapping rows, with the exact list of Notion property names it will
// read. If any name is absent from the sample page's schema, throw with the full list of
// available names — the exact bug the audit found (`Trailing BOS Exit` vs the actual
// `Trailing/Stop Exit`, `Max Adverse` never added) would have failed the very first
// request instead of silently null-ing every row. Empty logs (no sample) skip the check;
// the widget's empty-log branch handles that case correctly on its own.
function assertSchema(rows, viewName, fields) {
  const list = Array.isArray(rows) ? rows : (rows ? [rows] : []);
  // A genuinely empty log has no schema to assert against, and the widgets' empty-log
  // branches handle that correctly. Anything else must be checked.
  if (!list.length) return;
  // Take ANY row. Property NAMES are identical on every page in a Notion database —
  // only the values differ — so there is no reason to hunt for a row with data. The
  // previous version picked `the first row with an Entry Price`, which quietly created
  // the exact hole this function exists to close: had `Entry Price` itself been the
  // renamed field, no row would have matched, `sample` would have been undefined, and
  // the check would have "passed" by doing nothing while every row mapped to null.
  const have = list[0].properties || {};
  const missing = fields.filter(f => !(f in have));
  if (!missing.length) return;
  // Name the near-misses explicitly. The rename that broke this view was `SM  Trail Stop`
  // with a double space — invisible in the Notion UI and invisible in a plain list of
  // available names, which is why it cost a deploy to find. Collapsing whitespace and
  // case turns it into an obvious one-line answer.
  const norm = k => k.replace(/\s+/g, ' ').trim().toLowerCase();
  const byNorm = new Map(Object.keys(have).map(k => [norm(k), k]));
  const detail = missing.map(m => {
    const near = byNorm.get(norm(m));
    return near ? `${JSON.stringify(m)} (found ${JSON.stringify(near)} — differs only in whitespace/case)`
                : JSON.stringify(m);
  });
  const msg = `${viewName}: expected schema fields not found: ${detail.join(', ')}. `
            + `Available: ${Object.keys(have).map(k => JSON.stringify(k)).join(', ')}.`;
  throw new Error(msg);
}

function newBucket(avwap, method) {
  return {
    avwap, method,
    combo: `${avwap} × ${method}`,
    trades: 0, wins: 0, losses: 0,
    totalR: 0, highestR: null,
    tradeLog: [], // { date, ct, r } for per-day drawdown calc
  };
}
function pushTrade(b, r, date, ct) {
  b.trades += 1; b.totalR += r;
  if (r > 0) b.wins += 1; else if (r < 0) b.losses += 1;
  if (b.highestR === null || r > b.highestR) b.highestR = r;
  if (date) b.tradeLog.push({ date, ct: ct || '', r });
}

// Worst intraday R drawdown = max peak-to-trough decline in cumulative R within a single day.
// Trades are ordered by createdTime within each day.
function computeWorstDayDD(tradeLog) {
  if (!tradeLog || !tradeLog.length) return { worstDayDD: 0, worstDayDate: null };
  const byDate = {};
  for (const t of tradeLog) {
    if (!byDate[t.date]) byDate[t.date] = [];
    byDate[t.date].push(t);
  }
  let worstDD = 0, worstDate = null;
  for (const [date, ts] of Object.entries(byDate)) {
    ts.sort((a, b) => (a.ct || '').localeCompare(b.ct || ''));
    let cum = 0, peak = 0, dayDD = 0;
    for (const t of ts) {
      cum += t.r;
      if (cum > peak) peak = cum;
      const dd = peak - cum;
      if (dd > dayDD) dayDD = dd;
    }
    if (dayDD > worstDD) { worstDD = dayDD; worstDate = date; }
  }
  return { worstDayDD: worstDD, worstDayDate: worstDate };
}

function finalize(b) {
  const dd = computeWorstDayDD(b.tradeLog);
  const { tradeLog, ...rest } = b;
  return {
    ...rest,
    winRate: b.trades > 0 ? b.wins / b.trades : null,
    expectancy: b.trades > 0 ? b.totalR / b.trades : null,
    worstDayDD: dd.worstDayDD,
    worstDayDate: dd.worstDayDate,
  };
}

async function computeScoreboard(token) {
  const trades = await queryAll(MTL_DB, token);

  const byCombo = {}, byPairCombo = {}, bySessionCombo = {};

  for (const t of trades) {
    const avwapList = getProp(t, 'AVWAP TYPE') || [];
    const pair = getProp(t, 'Pair');
    const session = getProp(t, 'Session');
    const date = getProp(t, 'Date'); // ISO date string
    const ct = t.created_time || '';  // ISO createdTime string — used to order trades within a day
    if (!avwapList.length) continue;

    for (const avwap of avwapList) {
      for (const m of METHODOLOGIES) {
        const exit = getProp(t, m.exitCol);
        if (exit === null || exit === undefined) continue;
        const r = getProp(t, m.rCol);
        const rNum = typeof r === 'number' ? r : parseFloat(r);
        if (r === null || r === undefined || isNaN(rNum)) continue;

        const cKey = `${avwap}||${m.label}`;
        if (!byCombo[cKey]) byCombo[cKey] = newBucket(avwap, m.label);
        pushTrade(byCombo[cKey], rNum, date, ct);

        if (pair) {
          const pKey = `${pair}||${cKey}`;
          if (!byPairCombo[pKey]) byPairCombo[pKey] = { pair, ...newBucket(avwap, m.label) };
          pushTrade(byPairCombo[pKey], rNum, date, ct);
        }
        if (session) {
          const sKey = `${session}||${cKey}`;
          if (!bySessionCombo[sKey]) bySessionCombo[sKey] = { session, ...newBucket(avwap, m.label) };
          pushTrade(bySessionCombo[sKey], rNum, date, ct);
        }
      }
    }
  }

  const allCombos = Object.values(byCombo).map(finalize).sort((a, b) => b.totalR - a.totalR);

  // Top 3 = best combo per AVWAP type, ranked by that type's winning combo's totalR.
  // No duplicate AVWAP types in the podium.
  const avwapMap = {};
  for (const b of allCombos) {
    if (!avwapMap[b.avwap] || b.totalR > avwapMap[b.avwap].totalR) avwapMap[b.avwap] = b;
  }
  const top3 = Object.values(avwapMap).sort((a, b) => b.totalR - a.totalR).slice(0, 3);
  const top3Keys = new Set(top3.map(c => c.combo));
  const remaining = allCombos.filter(c => !top3Keys.has(c.combo));

  const pairMap = {};
  for (const b of Object.values(byPairCombo)) {
    if (!pairMap[b.pair] || b.totalR > pairMap[b.pair].totalR) pairMap[b.pair] = b;
  }
  const PAIR_ORDER = ['MNQ', 'MES', 'SOL', 'MYM'];
  const byPair = PAIR_ORDER.map(p => pairMap[p]).filter(Boolean).map(finalize);

  const AVWAP_ORDER = ['Trend Swing Point', 'Sweep + BoS', 'Session H/L', 'Session Open'];
  const bestPerAvwap = AVWAP_ORDER.map(a => avwapMap[a]).filter(Boolean);

  // Worst 3 intraday drawdowns across all combos (the roughest days to sit through)
  const worstDD = allCombos
    .filter(c => c.worstDayDD > 0)
    .slice()
    .sort((a, b) => (b.worstDayDD ?? 0) - (a.worstDayDD ?? 0))
    .slice(0, 3);

  const topWR = allCombos
    .filter(c => c.trades >= 1 && c.winRate !== null)
    .slice()
    .sort((a, b) => (b.winRate ?? 0) - (a.winRate ?? 0))
    .slice(0, 3);

  const sessionMap = {};
  for (const b of Object.values(bySessionCombo)) {
    if (!sessionMap[b.session] || b.totalR > sessionMap[b.session].totalR) sessionMap[b.session] = b;
  }
  const SESSION_ORDER = ['ASIA', 'LON', 'NY'];
  const bestPerSession = SESSION_ORDER.map(s => sessionMap[s]).filter(Boolean).map(finalize);

  return {
    generatedAt: new Date().toISOString(),
    tradeCount: trades.length,
    top3, byPair, bestPerAvwap, worstDD, topWR, bestPerSession, remaining,
  };
}

// Slim per-trade payload for the calendar view.
// Client filters/aggregates locally, so we send one row per trade with all R outcomes.
async function computeCalendarData(token) {
  const trades = await queryAll(MTL_DB, token);
  const rows = [];
  for (const t of trades) {
    const date = getProp(t, 'Date');
    if (!date) continue;
    const avwapList = getProp(t, 'AVWAP TYPE') || [];
    if (!avwapList.length) continue;
    const r = {};
    for (const m of METHODOLOGIES) {
      const val = getProp(t, m.rCol);
      const n = typeof val === 'number' ? val : parseFloat(val);
      if (val !== null && val !== undefined && !isNaN(n)) r[m.label] = n;
    }
    if (!Object.keys(r).length) continue;
    rows.push({
      id: t.id,
      date,
      ct: t.created_time || '',
      avwap: avwapList,
      pair: getProp(t, 'Pair') || null,
      session: getProp(t, 'Session') || null,
      trader: getProp(t, 'Trader') || null,
      direction: getProp(t, 'Direction') || null,
      r,
    });
  }
  return { generatedAt: new Date().toISOString(), tradeCount: rows.length, trades: rows };
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store, no-cache, must-revalidate',
};

// ── VCL v3 (Sweep+BoS) ──────────────────────────────────────────────
// Returns RAW inputs only; the v3 widget recomputes R client-side using the
// corrected full-ladder model (single source of truth in v3.html).
const V3_DB = '1c62f731085940f095b489598b0f55c0';           // futures (MES/MNQ)
// ...which has since been split server-side exactly like Craig's board, so the legacy
// /databases/{id}/query path returns zero rows with has_more:false rather than erroring.
// ?view=v3 had been silently reporting an empty log while 116 trades sat in it.
const V3_DATA_SOURCE = 'a9821f82-d4cc-4652-a6ad-46969c4fc0da';
const V3_CRYPTO_DB = '17736d193e324254b76cbf9054b89184';     // VCL Clarity V3 — CRYPTO (ETH+SOL, Pair-tagged)
// VCL Finality V6 — OBVS (Order Block VWAP Scalp). Crypto and futures in ONE log, single
// fill, Super Mario fib. Rows are logged natively against this fib, so unlike V4 there is
// no Max Adverse here — the logged Trail Stop is real evidence of where the trade ended.
const V6_OBVS_DATA_SOURCE = '26f37e26-6963-4d38-8e7b-51d421f522c9';
const V6_OBVS_DB = '2d8c0fefabca400ab563beab37ac8c9a';
// Eli's futures-only log — identical schema, its own database, its own view. The worker's
// integration must be connected to that page in Notion or both queries below return
// nothing and the board reads as an empty log rather than an access error.
const V6_ELI_DATA_SOURCE = 'f4acd1b9-7f34-45ad-ba41-5c470ebd4dfb';
const V6_ELI_DB = 'f4a4161311c4482993f7ee2b47f49c7e';
// V7 — the session-open AVWAP anchor. Same four prices and the same twelve exits; the
// 200 EMA / POI / money-flow columns are gone and `VWAP Anchor` (Asia / London / NY open)
// is the only confluence under test. Own page, own log, own view.
const V7_DATA_SOURCE = '0815f8b9-2260-430b-ac4c-2317a8a07f39';
const V7_DB = '60965b27d54644a9b0d2a82f5afae256';
// TCLV — the TCL 2.0 two-fill ladder entered off a swing-high AVWAP. Entry + anchor are
// typed — the stop at 0 and the swing at 1; entry / L1 / 0.618 / 1.272 / 1R are solved and
// snapped to the tick (by the board, and by display formulas on the log). Five outcomes per trade come from Max Run plus four checkboxes.
const TCLV_DATA_SOURCE = 'fea7e1b5-ca3c-4268-8a53-c76a8d378987';
const TCLV_DB = '2acca67e074b441eba19594847b502bd';
// One scorer, several logs. The main TCLV log carries the clocks, the context prices and the
// tester columns; a client log (Murray, 2026-11-21) carries only what scoring needs — the four
// prices, Date / Session / Pair / Direction, L1 Filled and a Hit-entry checkbox. Each asserts
// exactly its own columns, so a rename on either log fails loudly on that view alone.
const TCLV_MAIN = { name: 'tclv', ds: TCLV_DATA_SOURCE, db: TCLV_DB, log: 'Trade Log — TCLV', page: 'the TCLV page',
  required: ['#','Trade','Date','Trader','Session','Pair','Direction','Timeframe','Timezone','Entry Time (HHMM)',
    'Stop Price (0 of Fib)','1 of Fib Price','Max Run','Exit Price',
    'L1 Filled','EMAs aligned',
    '0.618 Time (HHMM)','1.272 Time (HHMM)','Back to Entry Time (HHMM)','L1 to Entry Time (HHMM)','Exit Time (HHMM)',
    'Session VWAP at Entry','Day POC at Entry','Day VAH at Entry','Day VAL at Entry','Session POC at Entry',
    'Notes'] };
const TCLV_MURRAY = { name: 'tclv-murray', ds: '41f7e541-46b5-81e8-b7cd-000b7207bd8c', db: '41f7e54146b58164bc27fb5cf9d1703f',
  log: 'Trade Log — TCLV (Murray)', page: 'the TCLV - Murray page',
  required: ['#','Trade','Date','Session','Timeframe','Pair','Direction',
    'Stop Price (0 of Fib)','1 of Fib Price','Max Run','Exit Price','L1 Filled','Hit entry after partial','EMAs aligned','Notes'] };
// Erik Hubacher (1:1 client, 2026-12-03): the same client log as Murray's, column for column.
const TCLV_ERIK = { name: 'tclv-erik', ds: '42b7e541-46b5-814d-88e8-000b33cc45b4', db: '42b7e54146b581f19a2ef7d27f82e25b',
  log: 'Trade Log — TCLV (Erik)', page: 'the TCLV - Erik page',
  required: TCLV_MURRAY.required };
// Ghazala Mazhar (1:1 client, 2026-12-07): the same client log again.
const TCLV_GHAZALA = { name: 'tclv-ghazala', ds: '42f7e541-46b5-8113-9e87-000bb4a481ec', db: '42f7e54146b5818498b5e9a4075c38fb',
  log: 'Trade Log — TCLV (Ghazala)', page: 'the TCLV - Ghazala page',
  required: TCLV_MURRAY.required };
// Reynaldo (1:1 client, 2026-12-09): the same client log again.
const TCLV_REYNALDO = { name: 'tclv-reynaldo', ds: '4317e541-46b5-816f-ab06-000b18be403a', db: '4317e54146b58179b979d2bec8aa7959',
  log: 'Trade Log — TCLV (Reynaldo)', page: 'the TCLV - Reynaldo page',
  required: TCLV_MURRAY.required };
// Grant (2026-12-11): the client log with his own way out. Everything comes off at 0.95, or at 0.55 once L1
// fills, and what is under test is the stop after 0.618 prints. So the partial's checkbox becomes "Hit entry
// after 0.618", and the swing-stop trail brings a box and a price of its own. The board scores it as exits:'whole'.
const TCLV_GRANT = { name: 'tclv-grant', ds: '4337e541-46b5-8121-a5cc-000b33ea275b', db: '4337e54146b581f49c80e9a80e343e89',
  log: 'Trade Log — TCLV (Grant)', page: 'the TCLV - Grant page',
  hitEntry: 'Hit entry after 0.618', solved: { arm: 'Trail at 0.618', tp: 'TP 0.95', l1Tp: 'L1 TP 0.55' },
  required: ['#','Trade','Date','Session','Timeframe','Pair','Direction',
    'Stop Price (0 of Fib)','1 of Fib Price','Max Run','Exit Price','L1 Filled',
    'Hit entry after 0.618','Hit swing stop after 0.618','Swing Stop Price','EMAs aligned','Notes'] };
const V4_FUTURES_DATA_SOURCE = '36c587c3-62eb-4387-bd8c-f792ce46cf46'; // VCL Clarity V4 — FUTURES (MNQ/MES/MGC, 15s only)
const V4_FUTURES_DB = '8a5b399ef07d442498a69e3a83f4e052';     // same log, classic /databases endpoint

// Craig's outcome columns. Read straight off the Notion formulas so there is exactly
// one place the R math lives.
// Remaining set = stop management (BE / PVS trail) x target (1.618 / 2.272)
// x fill scheme (Entry only / Entry+L1 / Entry+L1 with 50% off at the lock).
//
// EVS (O7-O12) retired 2026-08-16 — over 32 logged 1m trades the entry-VWAP trail
// returned a value identical to plain BE on every matched row (paired delta +0.000R).
// The O-numbers are deliberately NOT renumbered: this is an explicit key->column map,
// not a positional list, so retiring a methodology can never silently shift the others
// onto the wrong Notion column.
const CRAIG_OUTCOMES = {
  O1:  'O1 · BE 1.618 · Entry',   O2:  'O2 · BE 1.618 · Entry+L1',   O3:  'O3 · BE 1.618 · 50%',
  O4:  'O4 · BE 2.272 · Entry',   O5:  'O5 · BE 2.272 · Entry+L1',   O6:  'O6 · BE 2.272 · 50%',
  O13: 'O13 · PVS 1.618 · Entry', O14: 'O14 · PVS 1.618 · Entry+L1', O15: 'O15 · PVS 1.618 · 50%',
  O16: 'O16 · PVS 2.272 · Entry', O17: 'O17 · PVS 2.272 · Entry+L1', O18: 'O18 · PVS 2.272 · 50%',
};

async function computeCraig(token) {
  const trades = await queryAllDataSource(CRAIG_DATA_SOURCE, token);
  const rows = [];
  for (const t of trades) {
    const title = getProp(t, 'Trade') || '';
    if (title.toUpperCase().startsWith('TEST')) continue;
    // an empty "+ New" row has no Entry Price at all — distinct from a real trade with blank
    // outcomes, which must never be skipped. This is the one field every logged attempt has.
    if (getProp(t, 'Entry Price') == null) continue;
    const o = {};
    for (const [key, name] of Object.entries(CRAIG_OUTCOMES)) o[key] = getProp(t, name);
    rows.push({
      id:        t.id,            // stable row identity — lets a board figure be traced to a trade
      created:   t.created_time,  // the only reliable ordering key; Date has no time component
      Trade:     title,
      Direction: getProp(t, 'Direction'),
      Timeframe: getProp(t, 'Timeframe'),
      Session:   getProp(t, 'Session'),
      Pair:      getProp(t, 'Pair'),
      L1Filled:  getProp(t, 'L1 Filled'),
      RangePct:  getProp(t, 'Range %'),
      date:      getProp(t, 'Date'),
      entryTime: getProp(t, 'Entry Time'),  // chart-clock timestamp of the entry fill;
                                            // the key that makes a row machine-verifiable
                                            // against exchange tape. See verify/verify.js.
      // EVS Hit / EVS Price retired 2026-08-16 — the Notion fields are kept so the 8 rows
      // Craig already chart-read aren't destroyed, but nothing consumes them anymore.
      pvsHit1:   getProp(t, 'PVS Hit 1.618'),
      pvsHit2:   getProp(t, 'PVS Hit 2.272'),
      pvsPrice:  getProp(t, 'PVS Price'),
      retracedToEntry: getProp(t, 'Retraced to Entry After L1'), // definitive gate for the 50%-off partial firing
      movedStopToBE:   getProp(t, 'Moved Stop to BE'),
      closedAtBE:      getProp(t, 'Closed at BE'),
      // raw inputs, so a consumer can check a published R against its own geometry
      entry:     getProp(t, 'Entry Price'),
      l1:        getProp(t, 'L1 Price'),
      sl:        getProp(t, 'SL Price'),
      maxRun:    getProp(t, 'Max Run'),
      anchor:    getProp(t, '1 of Fib Price'),   // fib 1.0 — drives the BE move on all 18
      t1618:     getProp(t, '1.618 Price'),
      t2272:     getProp(t, '2.272 Price'),
      notes:     getProp(t, 'Notes'),
      o,
    });
  }
  return {
    updated: new Date().toISOString(),
    tradeCount: rows.length,
    queriedCount: trades.length,   // rows.length is post-filter; expose both so drops are visible
    skipped: trades.length - rows.length,
    trades: rows,
  };
}

// ── Grant's TCL fib backtest tracker ────────────────────────────────
// Own database, own data source — nothing shared with Craig's board. Every R
// field is a Notion formula already (see the tracker's own schema comments);
// this just reads them straight through, same as Craig's O1-O18.
const GRANT_DATA_SOURCE = '60340af5-26f9-4dff-94c6-87f1bd61ac24'; // database: 799c95fa12044ca49acc0f8d90de29d3

async function computeGrant(token) {
  const trades = await queryAllDataSource(GRANT_DATA_SOURCE, token);
  // Crypto is Super Mario only (§8) with the field vocabulary from §13. No prefix — one
  // model, nothing to disambiguate. The trail exit column is `Trail Stop` (renamed from
  // the earlier `Trailing/Stop Exit` for the same "the exit may be the original stop,
  // not a BOS" reason). The worker does not read `Trail Stop` directly — it reads the R
  // formulas that reference it internally — so the assertion covers only what this view
  // actually depends on.
  assertSchema(trades, 'grant', [
    'Trade','Direction','Timeframe','Session','Pair','#','Date',
    'Entry Price','1 of Fib Price','Max Run','Max Adverse',
    'Fib 0 Price','Stop Price','TP Price','1R (price)','Range %',
    'Max Run R','BOS Exit R',
    'Full TP @ 1R','Full TP @ 2R','Full TP @ 3R','Full TP @ 5R',
    '50% then cap 1.272','50% then cap 1.866','50% then trail (incumbent)',
    'AVWAP Touches Before Entry','Notes',
  ]);
  const rows = [];
  for (const t of trades) {
    const title = getProp(t, 'Trade') || '';
    // A TEST-prefixed title IS the test marker — the separate checkbox was redundant with
    // it. These rows come through rather than being skipped, because the board needs to
    // render its hazard banner over them; suppressing them here would just make a log full
    // of fake rows look like an empty one, which is how this bit went wrong before.
    const isTest = title.toUpperCase().startsWith('TEST');
    // an empty "+ New" row has no Entry Price at all — distinct from a real trade with blank
    // outcomes, which must never be skipped.
    if (getProp(t, 'Entry Price') == null) continue;
    rows.push({
      id:        t.id,
      created:   t.created_time,
      num:       getProp(t, '#'),
      isTest,                                 // synthetic row, never a real chart read
      Trade:     title,
      Direction: getProp(t, 'Direction'),
      Timeframe: getProp(t, 'Timeframe'),
      Session:   getProp(t, 'Session'),
      Pair:      getProp(t, 'Pair'),
      date:      getProp(t, 'Date'),
      // Only Entry and the 1-of-fib anchor are typed; the rest of the geometry is solved
      // in Notion off those two (v4's rule). Max Run and the trail exit are the outcomes.
      entry:     getProp(t, 'Entry Price'),
      anchor:    getProp(t, '1 of Fib Price'),
      maxRun:    getProp(t, 'Max Run'),
      // Max Adverse: present on this schema and now sent. The widget's stop test prefers
      // it and falls back to the trail exit only where it is blank — the fallback can see
      // a trade that ENDED through the stop but not one that dipped through and recovered.
      maxAdverse: getProp(t, 'Max Adverse'),
      // solved geometry, exposed so a consumer can re-derive any R independently
      fib0:      getProp(t, 'Fib 0 Price'),
      stop:      getProp(t, 'Stop Price'),
      tp:        getProp(t, 'TP Price'),
      oneR:      getProp(t, '1R (price)'),
      rangePct:  getProp(t, 'Range %'),
      notes:     getProp(t, 'Notes'),
      // Crypto is Super Mario only (2026-08-25). The VCL ladder was retired from this board
      // because the L1 leg forces range-sized trades and creates a leverage problem in crypto.
      // Max Adverse genuinely does not exist on this schema, so no ladder stop can be
      // settled here — that read stays out. The trail exit DOES exist, as `Trailing/Stop
      // Exit` (renamed from `Trailing BOS Exit`); it is the price behind bosExitR and the
      // per-method drawer shows it, so read it under its current name rather than dropping it.
      bosExit:      getProp(t, 'Trailing/Stop Exit'),
      avwapTouches: getProp(t, 'AVWAP Touches Before Entry'),
      // the eight outcomes, straight off the Notion formulas
      maxRunR:     getProp(t, 'Max Run R'),
      bosExitR:    getProp(t, 'BOS Exit R'),          // = full size, no partial, BE + trail
      smFull1R:    getProp(t, 'Full TP @ 1R'),
      smFull2R:    getProp(t, 'Full TP @ 2R'),
      smFull3R:    getProp(t, 'Full TP @ 3R'),
      smFull5R:    getProp(t, 'Full TP @ 5R'),
      smCap1272:   getProp(t, '50% then cap 1.272'),
      smCap1866:   getProp(t, '50% then cap 1.866'),
      tpTrailBOS:  getProp(t, '50% then trail (incumbent)'),
    });
  }
  return {
    updated: new Date().toISOString(),
    tradeCount: rows.length,
    queriedCount: trades.length,
    skipped: trades.length - rows.length,
    trades: rows,
  };
}


// ── Trade Log v3 raw geometry ────────────────────────────────────────
// Exposes the fib inputs from the master log so the V5 outcome set can be re-scored
// against it. Entry Price is a TEXT property in this log (not number), so it is parsed
// rather than read straight through.
async function computeV3Raw2(token) {
  const trades = await queryAll(MTL_DB, token);
  const num = v => { if (v == null) return null;
    const n = parseFloat(String(v).replace(/[^0-9.\-]/g, '')); return isNaN(n) ? null : n; };
  return {
    updated: new Date().toISOString(),
    tradeCount: trades.length,
    trades: trades.map(t => ({
      id: t.id, date: getProp(t, 'Date'), pair: getProp(t, 'Pair'),
      dir: getProp(t, 'Direction'), session: getProp(t, 'Session'),
      trader: getProp(t, 'Trader'), avwap: getProp(t, 'AVWAP TYPE') || [],
      entry: num(getProp(t, 'Entry Price')),
      l1:    num(getProp(t, 'L1 Price')),
      sl:    num(getProp(t, 'SL Price')),
      rangePct: getProp(t, 'Range %'),
      bosMaxR:  getProp(t, 'BoS Swing Trail: Max R Price'),
      bosExit:  getProp(t, 'BoS Swing Trail: Exit Price'),
      haMaxR:   getProp(t, '10m HA Trail: Max R Price'),
      haExit:   getProp(t, '10m HA Trail: Exit Price'),
    })),
  };
}


// ── Screenshot URLs for the V3 log ───────────────────────────────────
// Notion hands back short-lived signed S3 links for file properties; getProp() drops them
// because it has no 'files' case. This exposes them so chart images can actually be pulled
// down and looked at. Links expire in about an hour — re-fetch rather than caching them.
async function computeV3Shots(token) {
  const trades = await queryAllDataSource(V3_DATA_SOURCE, token);
  const fileUrls = page => {
    const p = page.properties?.['Screenshot'];
    if (!p || p.type !== 'files') return [];
    return (p.files || []).map(f => f?.file?.url || f?.external?.url).filter(Boolean);
  };
  return {
    updated: new Date().toISOString(),
    trades: trades.map(t => ({
      id: t.id, date: getProp(t, 'Date'), pair: getProp(t, 'Pair'),
      tf: getProp(t, 'Timeframe'), dir: getProp(t, 'Direction'),
      entry: getProp(t, 'Entry Price'), sl: getProp(t, 'SL Price'),
      l1: getProp(t, 'L1 Price'), maxRun: getProp(t, 'Max Run'),
      bosExit: getProp(t, 'BoS Exit'), notes: getProp(t, 'Notes'),
      shots: fileUrls(t),
    })),
  };
}

async function computeV3Raw(token, dbId) {
  const trades = dbId === V3_DB
    ? await queryAllDataSource(V3_DATA_SOURCE, token)   // split source; see note above
    : await queryAll(dbId, token);
  const rows = [];
  for (const t of trades) {
    const title = getProp(t, 'Trade') || '';
    if (title.toUpperCase().startsWith('TEST')) continue; // ignore scaffolding rows
    rows.push({
      Trade:      title,
      Direction:  getProp(t, 'Direction'),
      Timeframe:  getProp(t, 'Timeframe'),
      Session:    getProp(t, 'Session'),
      Pair:       getProp(t, 'Pair'),
      EntryPrice: getProp(t, 'Entry Price'),
      L1Price:    getProp(t, 'L1 Price'),
      SLPrice:    getProp(t, 'SL Price'),
      MaxRun:     getProp(t, 'Max Run'),
      BoSExit:    getProp(t, 'BoS Exit'),
      L1before:   getProp(t, 'L1 before Max Run'),
      L1after:    getProp(t, 'L1 after Max Run'),
      RangePct:   getProp(t, 'Range %'),
      date:       getProp(t, 'Date'),
      Session:    getProp(t, 'Session'),
      // The log's OWN scored outcomes — the ladder methodology as actually tested.
      // Needed to compare like-for-like against the V5 re-scoring rather than against
      // a number computed a different way.
      v3_full1R:  getProp(t, 'R Full @1R'),
      v3_full2R:  getProp(t, 'R Full @2R'),
      v3_half1R:  getProp(t, 'R 50% @1R'),
      v3_half2R:  getProp(t, 'R 50% @2R'),
    });
  }
  return { updated: new Date().toISOString(), generatedAt: new Date().toISOString(), tradeCount: rows.length, trades: rows };
}

// ── VCL v4 (Sweep+BoS, futures) ──────────────────────────────────────
// Same raw-inputs-only contract as v3: Notion holds geometry + hand-read outcomes,
// the widget (v4-futures.html) is the single place R gets computed. New here is
// the multi-source data model (queryAllDataSource, not queryAll) and four HHMM
// timestamps (Entry Time, Anchor Time, Exit Time + Timezone) kept for future
// tape-verification the way Entry Time already works for Craig's crypto board.
// Field vocabulary set by audit §13: excursion/exit fields carry their model prefix
// (SM Max Run / SM Trail Stop / VCL Max Run / VCL Trail Stop); Max Adverse stays
// unprefixed because it is a single reading of the price action, not model-specific.
async function computeV4Futures(token) {
  // The /data_sources endpoint returns 200 with zero results here while /databases
  // returns the same log's rows — so an empty answer from it is indistinguishable from
  // "the log is empty" and silently blanked this board. Try both, and report which one
  // actually produced the rows so a future empty is diagnosable from the payload alone.
  // The two endpoints disagree about this log: /data_sources returns only the blank
  // "+ New" row while /databases returns every trade. A zero-check is not enough to catch
  // that — it returned 1, not 0 — so take whichever endpoint yields more rows and report
  // both counts, because an empty board here is otherwise indistinguishable from an empty log.
  const [dsRows, dbRows] = await Promise.all([
    queryAllDataSource(V4_FUTURES_DATA_SOURCE, token).catch(() => []),
    queryAll(V4_FUTURES_DB, token).catch(() => []),
  ]);
  const trades = dbRows.length > dsRows.length ? dbRows : dsRows;
  const source = `${dbRows.length > dsRows.length ? 'database' : 'data_source'} (ds ${dsRows.length}, db ${dbRows.length})`;
  // Field names solidified in audit §13 — every excursion/exit field carries its model
  // prefix, `Max Adverse` stays unprefixed because it discriminates the two stops. Assert
  // the schema BEFORE mapping so a rename drift fails the request loudly instead of
  // returning a payload of nulls the way `Trailing BOS Exit` did on crypto.
  assertSchema(trades, 'v4-futures', [
    'Trade','Direction','Timeframe','Session','Pair',
    'Entry Price','L1 Price','SL Price',
    'VCL Max Run','VCL Trail Stop','SM Max Run','SM Trail Stop',
    'L1 before Max Run','L1 after Max Run','Range %','Date',
    'Max Adverse','1 of Fib Price','200 EMA Position','OB Timeframe',
    'Entry Time (HHMM)','Anchor Time (HHMM)','Exit Time (HHMM)','Timezone',
  ]);
  const rows = [];
  for (const t of trades) {
    const title = getProp(t, 'Trade') || '';
    if (title.toUpperCase().startsWith('TEST')) continue; // ignore scaffolding rows
    if (getProp(t, 'Entry Price') == null) continue;      // an empty "+ New" row, not a trade
    rows.push({
      Trade:        title,
      Direction:    getProp(t, 'Direction'),
      Timeframe:    getProp(t, 'Timeframe'),
      Session:      getProp(t, 'Session'),
      Pair:         getProp(t, 'Pair'),
      EntryPrice:   getProp(t, 'Entry Price'),
      L1Price:      getProp(t, 'L1 Price'),
      SLPrice:      getProp(t, 'SL Price'),
      // Renamed per §13. Both models coexist on this log, so the ladder pair carries the
      // VCL prefix and Super Mario's pair carries SM. Trail Stop is the accurate name —
      // if the trail never arms, the exit is the original stop, not a break of structure.
      VCLMaxRun:    getProp(t, 'VCL Max Run'),
      VCLTrailStop: getProp(t, 'VCL Trail Stop'),
      SMMaxRun:     getProp(t, 'SM Max Run'),
      SMTrailStop:  getProp(t, 'SM Trail Stop'),
      L1before:     getProp(t, 'L1 before Max Run'),
      L1after:      getProp(t, 'L1 after Max Run'),
      RangePct:     getProp(t, 'Range %'),
      date:         getProp(t, 'Date'),
      // Max Adverse stays unprefixed — a single reading of the price action, not model-
      // specific, and it is precisely what discriminates the two stops.
      MaxAdverse:   getProp(t, 'Max Adverse'),
      anchor:       getProp(t, '1 of Fib Price'),
      // Where the 200 EMA sat at entry, as a select: Above / At / Below the AVWAP, or
      // outside the killbox. Logged raw — what the chart plainly shows — and NOT as
      // behind/in-front, because that flip depends on Direction and is the bit a human
      // gets wrong on a short. The widget does the orientation instead.
      ema200Pos:    getProp(t, '200 EMA Position'),
      // Which timeframe's order block the setup was taken from. A free-form select in
      // Notion — the board derives its buckets from the values actually present rather
      // than a hardcoded list, so adding an option there cannot silently drop trades here.
      obTf:         getProp(t, 'OB Timeframe'),
      // Times are plain HHMM text plus a Timezone select — a calendar picker per row was
      // too slow to log during a session.
      entryTime:    getProp(t, 'Entry Time (HHMM)'),
      anchorTime:   getProp(t, 'Anchor Time (HHMM)'),
      exitTime:     getProp(t, 'Exit Time (HHMM)'),
      tz:           getProp(t, 'Timezone'),
    });
  }
  return { updated: new Date().toISOString(), generatedAt: new Date().toISOString(), source, fetched: trades.length, tradeCount: rows.length, trades: rows };
}

async function computeTclv(token, cfg = TCLV_MAIN) {
  // Both endpoints, and the failures are KEPT. A log the integration cannot see answers 404,
  // which used to be swallowed into "0 rows" — indistinguishable on the board from "0 trades"
  // (POTUS 2026-11-05: "I dont see scoreboard refreshing with new data"; the TCLV page had never
  // been shared with the integration). The payload now says what Notion answered, and the
  // board shows it in place of the empty state.
  const [dsR, dbR] = await Promise.allSettled([queryAllDataSource(cfg.ds, token), queryAll(cfg.db, token)]);
  const dsRows = dsR.status === 'fulfilled' ? dsR.value : [], dbRows = dbR.status === 'fulfilled' ? dbR.value : [];
  const brief = e => String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 220);
  const access = { dataSource: dsR.status === 'fulfilled' ? 'ok' : brief(dsR.reason), database: dbR.status === 'fulfilled' ? 'ok' : brief(dbR.reason) };
  const hint = (dsR.status !== 'fulfilled' && dbR.status !== 'fulfilled')
    ? `Notion refused both reads of ${cfg.log}, so the board has nothing to show. Share ${cfg.page} with the same integration the V6 boards use (page ••• → Connections) and this fills in on the next poll.`
    : null;
  const trades = dbRows.length > dsRows.length ? dbRows : dsRows;
  const source = `${dbRows.length > dsRows.length ? 'database' : 'data_source'} (ds ${dsRows.length}, db ${dbRows.length})`;
  assertSchema(trades, cfg.name, cfg.required);
  const rows = [], tests = [];
  for (const t of trades) {
    const title = getProp(t, 'Trade') || '';
    if (getProp(t, 'Stop Price (0 of Fib)') == null) continue;        // an empty "+ New" row
    const row = {
      id:        t.id,
      n:         getProp(t, '#'),
      Trade:     title,
      date:      getProp(t, 'Date'),
      Trader:    getProp(t, 'Trader'),          // POTUS on the 15s, Gonza on the 1m
      Session:   getProp(t, 'Session'),
      Pair:      getProp(t, 'Pair'),
      Direction: getProp(t, 'Direction'),
      Timeframe: getProp(t, 'Timeframe'),
      Type:      getProp(t, 'Type'),             // Replay / Paper / Live: the board's top toggle filters on it
      Timezone:  getProp(t, 'Timezone'),
      EntryTime: getProp(t, 'Entry Time (HHMM)'),
      // The clocks that give every exit its own time in trade (POTUS 2026-10-29). Back to Entry
      // Time doubles as the old checkbox: non-blank means price came back to entry after the partial.
      TpTime:    getProp(t, '0.618 Time (HHMM)'),
      T1272Time: getProp(t, '1.272 Time (HHMM)'),
      BackTime:  getProp(t, 'Back to Entry Time (HHMM)'),
      L1EntryTime: getProp(t, 'L1 to Entry Time (HHMM)'),
      ExitTime:  getProp(t, 'Exit Time (HHMM)'),
      // Context at the fill (POTUS 2026-11-01): the board buckets each entry against these.
      SessionVwap: getProp(t, 'Session VWAP at Entry'),
      DayPoc:      getProp(t, 'Day POC at Entry'),
      DayVah:      getProp(t, 'Day VAH at Entry'),
      DayVal:      getProp(t, 'Day VAL at Entry'),
      SessionPoc:  getProp(t, 'Session POC at Entry'),
      // The four typed prices: the two ends of the fib (stop at 0, swing at 1), Max Run and the exit.
      // The board solves entry / L1 / 0.618 / 1.272 from the first two and snaps each to the
      // instrument's tick (POTUS 2026-10-29); the log's own formulas do the same, for display.
      StopPrice:  getProp(t, 'Stop Price (0 of Fib)'),
      Anchor:     getProp(t, '1 of Fib Price'),
      MaxRun:     getProp(t, 'Max Run'),
      ExitPrice:  getProp(t, 'Exit Price'),         // settles the stop-out, the L1 fill and the runner
      // Facts, not choices: which branch scores the trade.
      L1Filled:     !!getProp(t, 'L1 Filled'),
      EmaAligned:   !!getProp(t, 'EMAs aligned'),
      HitEntry:     !!getProp(t, cfg.hitEntry || 'Hit entry after partial'),   // client logs: the checkbox in place of Back to Entry Time
      SwingHit:     !!getProp(t, 'Hit swing stop after 0.618'),                // Grant's log only: the stop under the swing low went,
      SwingStop:    getProp(t, 'Swing Stop Price'),                            // and where it was sitting
      // The log's own solved columns, passed through so the board can cross-check its
      // arithmetic against Notion's and flag a row where the two disagree.
      solved: { entry: getProp(t, 'Entry Price'), l1: getProp(t, 'L1 Price'),
                ...Object.fromEntries(Object.entries(cfg.solved || { tp: 'TP 0.618', t1272: 'Target 1.272' }).map(([k, col]) => [k, getProp(t, col)])),
                oneR: getProp(t, '1R (price)'), rangePct: getProp(t, 'Range %') },
      Notes:     getProp(t, 'Notes'),
    };
    // Scaffolding rows are returned separately so a probe can verify the formulas, but
    // they never reach the board's trades.
    if (title.toUpperCase().startsWith('TEST')) tests.push(row); else rows.push(row);
  }
  rows.sort((a, b) => (a.n ?? 1e9) - (b.n ?? 1e9));
  return { updated: new Date().toISOString(), generatedAt: new Date().toISOString(), source, access, hint, fetched: trades.length, tradeCount: rows.length, trades: rows, tests };
}

async function computeV6Obvs(token, ids = { ds: V6_OBVS_DATA_SOURCE, db: V6_OBVS_DB, name: 'v6-obvs', extra: ['200 EMA at Entry'] }) {
  // Same both-endpoints belt-and-braces as V4: /data_sources and /databases have disagreed
  // about this workspace's logs before, and an empty answer from one is indistinguishable
  // from an empty log. Take whichever yields more rows and report both counts.
  const [dsRows, dbRows] = await Promise.all([
    queryAllDataSource(ids.ds, token).catch(() => []),
    queryAll(ids.db, token).catch(() => []),
  ]);
  const trades = dbRows.length > dsRows.length ? dbRows : dsRows;
  const source = `${dbRows.length > dsRows.length ? 'database' : 'data_source'} (ds ${dsRows.length}, db ${dbRows.length})`;
  assertSchema(trades, ids.name, [
    '#','Trade','Date','Session','Pair','Direction','Timeframe',
    'Entry Price','Stop Price','Max Run','Trail Stop',
    // The confluence column(s) a given log carries — '200 EMA at Entry' on V6 and Eli,
    // 'VWAP Anchor' on V7. Asserted so a renamed or deleted column fails loudly here
    // rather than reading as "every trade unfilled" on the board.
    ...(ids.extra || []),
    'Notes',
  ]);
  // Stop Price must be a TYPED number. Under the structure-stop model it is the one price
  // no formula can produce; a formula here means the 2026-09-13 retype was never applied,
  // and every row would then score against a ratio the model no longer uses.
  const spType = trades[0]?.properties?.['Stop Price']?.type;
  if (spType && spType !== 'number') {
    throw new Error(`v6-obvs: "Stop Price" is type "${spType}", expected "number" — the structure-stop retype has not been applied to Trade Log — VCS`);
  }
  const rows = [];
  for (const t of trades) {
    const title = getProp(t, 'Trade') || '';
    if (title.toUpperCase().startsWith('TEST')) continue;  // scaffolding, not a trade
    if (getProp(t, 'Entry Price') == null) continue;       // an empty "+ New" row
    rows.push({
      id:        t.id,
      n:         getProp(t, '#'),
      Trade:     title,
      date:      getProp(t, 'Date'),
      Session:   getProp(t, 'Session'),
      Pair:      getProp(t, 'Pair'),
      Direction: getProp(t, 'Direction'),
      Timeframe: getProp(t, 'Timeframe'),
      // The 200 EMA is logged as a PRICE; the board places it against the box (stop → entry)
      // and orients it to the trade, so the logger never decides "protection or headwind".
      ema200:    getProp(t, '200 EMA at Entry'),
      // V7 only: which session open the AVWAP was anchored at. Null on logs without it.
      VWAPAnchor: getProp(t, 'VWAP Anchor'),
      // What the money flow indicator printed at entry: Buy or Sell, logged raw. The
      // board turns it into agreement with the trade, because that flip depends on
      // Direction and is the bit a human gets backwards on a short.
      // What sat at the AVWAP anchor — logged raw, split by the board. Multi-select, so a
      // trade can carry several; order blocks and FVGs carry their timeframe in the option.
      // The four prices that score everything. Stop Price is typed from structure.
      EntryPrice:getProp(t, 'Entry Price'),
      StopPrice: getProp(t, 'Stop Price'),
      MaxRun:    getProp(t, 'Max Run'),
      TrailStop: getProp(t, 'Trail Stop'),
      Notes:     getProp(t, 'Notes'),
    });
  }
  rows.sort((a, b) => (a.n ?? 1e9) - (b.n ?? 1e9));
  return { updated: new Date().toISOString(), generatedAt: new Date().toISOString(), source, fetched: trades.length, tradeCount: rows.length, trades: rows };
}

// ── Prop Firm Rotation Tracker (live Notion-backed dashboard) ─────────
// Read: GET ?view=prop returns accounts + trade log + payout log.
// Write: POST { token, action, ...} — token must match env.WRITE_TOKEN.
const PROP_ACCOUNTS_DB   = '62194cc58c014cbfbde3a0e5defd85d2';
const PROP_TRADE_LOG_DB  = '1f754291902c4d3bb671b7d7e83e22d2';
const PROP_PAYOUT_LOG_DB = 'ef64fac8910a4d4988970b7f5c28e1d5';
const PROP_FIRMS_DB      = 'b0efbedeffb84410ad9c3a55e80a9ed7';
const PORTFOLIO_HQ_PAGE  = '3a07e541-46b5-8191-9bdc-d67a995b6814';

async function notionCreatePage(dbId, properties, token) {
  const r = await fetch(`${NOTION_API}/pages`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Notion-Version': NOTION_VERSION, 'Content-Type': 'application/json' },
    body: JSON.stringify({ parent: { database_id: dbId }, properties }),
  });
  if (!r.ok) throw new Error(`Create page failed: ${r.status} ${await r.text()}`);
  return r.json();
}
async function notionPatchPage(pageId, properties, token) {
  const r = await fetch(`${NOTION_API}/pages/${pageId}`, {
    method: 'PATCH',
    headers: { 'Authorization': `Bearer ${token}`, 'Notion-Version': NOTION_VERSION, 'Content-Type': 'application/json' },
    body: JSON.stringify({ properties }),
  });
  if (!r.ok) throw new Error(`Patch page failed: ${r.status} ${await r.text()}`);
  return r.json();
}
async function notionQueryFiltered(dbId, filter, token) {
  const rows = [];
  let cursor;
  do {
    const body = { page_size: 100, ...(filter ? { filter } : {}) };
    if (cursor) body.start_cursor = cursor;
    const r = await fetch(`${NOTION_API}/databases/${dbId}/query`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Notion-Version': NOTION_VERSION, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`Query ${dbId} failed: ${r.status} ${await r.text()}`);
    const j = await r.json();
    rows.push(...j.results);
    cursor = j.has_more ? j.next_cursor : undefined;
  } while (cursor);
  return rows;
}
async function notionGetPage(pageId, token) {
  const r = await fetch(`${NOTION_API}/pages/${pageId}`, {
    headers: { 'Authorization': `Bearer ${token}`, 'Notion-Version': NOTION_VERSION },
  });
  if (!r.ok) throw new Error(`Get page failed: ${r.status} ${await r.text()}`);
  return r.json();
}

const relationIds = (page, name) => (page.properties?.[name]?.relation || []).map(r => r.id);

// Applies ONE new trade's P&L to an account's running stats and writes the delta back
// onto the Prop Firm Accounts row. Deliberately incremental (reads the account's current
// Current Balance / Peak Balance / Trading Days / Consistency / Completed Trades and adds
// to them) rather than rebuilding from the full Prop Trade Log history — a full-history
// rebuild silently discards any balance/peak/day-count that predates what's actually logged
// in the Trade Log, which is how a real account's tracked history got wiped out on 2026-08-03
// (its 51-day/$103,848 state existed only on the Account row, not as Trade Log rows).
//
// `priorTodayTotal` is the sum of this account's OTHER trades already logged for the same
// date (0 if none) — the caller must query this before creating the new Trade Log row, so
// the "is this a new trading day" and "best single day" math stays correct across multiple
// trades logged for the same account on the same day.
async function applyTradeToAccount(accountPageId, accountSize, pnl, priorTodayTotal, isNewDay, token) {
  const page = await notionGetPage(accountPageId, token);
  const prevBalance = getProp(page, 'Current Balance');
  const prevPeak = getProp(page, 'Peak Balance');
  const prevDays = getProp(page, 'Trading Days Completed') || 0;
  const prevConsistency = getProp(page, 'Consistency Rule %');
  const prevCompleted = getProp(page, 'Completed Trades') || 0;

  const baseBalance = prevBalance != null ? prevBalance : accountSize;
  const basePeak = prevPeak != null ? prevPeak : accountSize;

  const balance = baseBalance + pnl;
  const peak = Math.max(basePeak, balance);
  const tradingDays = prevDays + (isNewDay ? 1 : 0);
  const completedTrades = prevCompleted + 1;

  const prevTotalPnl = baseBalance - accountSize;
  const prevBestDay = (prevConsistency != null && prevTotalPnl !== 0) ? prevConsistency * prevTotalPnl : 0;
  const todayTotal = priorTodayTotal + pnl;
  const bestDay = Math.max(prevBestDay, todayTotal);
  const totalPnl = balance - accountSize;
  const consistency = totalPnl !== 0 ? bestDay / totalPnl : null;

  await notionPatchPage(accountPageId, {
    'Current Balance': { number: balance },
    'Peak Balance': { number: peak },
    'Trading Days Completed': { number: tradingDays },
    'Consistency Rule %': consistency === null ? { number: null } : { number: consistency },
    'Completed Trades': { number: completedTrades },
  }, token);

  return { balance, peak, tradingDays, consistency, completedTrades };
}

async function computePropData(token) {
  const [accountPages, tradePages, payoutPages, firmPages, hqPage] = await Promise.all([
    notionQueryFiltered(PROP_ACCOUNTS_DB, null, token),
    notionQueryFiltered(PROP_TRADE_LOG_DB, null, token),
    notionQueryFiltered(PROP_PAYOUT_LOG_DB, null, token),
    notionQueryFiltered(PROP_FIRMS_DB, null, token),
    notionGetPage(PORTFOLIO_HQ_PAGE, token),
  ]);
  const firmName = {};
  for (const f of firmPages) firmName[f.id] = getProp(f, 'Name') || getProp(f, 'Firm') || TITLE_of(f);

  function TITLE_of(page) {
    const titleProp = Object.values(page.properties || {}).find(p => p.type === 'title');
    return titleProp ? titleProp.title.map(t => t.plain_text).join('') : '';
  }

  const accounts = accountPages.map(pg => {
    const firmIds = relationIds(pg, 'Firm');
    const pendingUntil = getProp(pg, 'Pending Payout Until');
    return {
      id: pg.id,
      name: TITLE_of(pg),
      role: getProp(pg, 'Account Role'),
      size: getProp(pg, 'Account Size'),
      cohort: getProp(pg, 'Cohort'),
      status: getProp(pg, 'Status'),
      firm: firmIds.length ? (firmName[firmIds[0]] || null) : null,
      balance: getProp(pg, 'Current Balance'),
      peak: getProp(pg, 'Peak Balance'),
      tradingDays: getProp(pg, 'Trading Days Completed'),
      consistency: getProp(pg, 'Consistency Rule %'),
      completedTrades: getProp(pg, 'Completed Trades'),
      mdd: getProp(pg, 'MDD $'),
      isLocked: getProp(pg, 'Is Locked'),
      lockedFloor: getProp(pg, 'Locked Floor $'),
      nowTrading: getProp(pg, 'Now Trading'),
      platformId: getProp(pg, 'Platform Account ID'),
      pendingPayoutUntil: pendingUntil,
      onIce: !!(pendingUntil && new Date(pendingUntil).getTime() > Date.now()),
      notes: getProp(pg, 'Notes'),
    };
  });
  const accountName = {};
  for (const a of accounts) accountName[a.id] = a.name;

  const trades = tradePages.map(pg => {
    const accId = relationIds(pg, 'Account')[0] || null;
    return {
      id: pg.id,
      accountId: accId,
      accountName: accId ? accountName[accId] : null,
      date: getProp(pg, 'Date'),
      pnl: getProp(pg, 'P&L $'),
      tradeGroup: getProp(pg, 'Trade Group'),
      notes: getProp(pg, 'Notes'),
    };
  }).filter(t => t.date).sort((a, b) => a.date.localeCompare(b.date));

  const payouts = payoutPages.map(pg => {
    const accId = relationIds(pg, 'Account')[0] || null;
    return {
      id: pg.id,
      accountId: accId,
      accountName: accId ? accountName[accId] : null,
      date: getProp(pg, 'Date'),
      amount: getProp(pg, 'Payout Amount $'),
      maxCap: getProp(pg, 'Max Payout Cap $'),
      payoutType: getProp(pg, 'Payout Type'),
      edgeState: getProp(pg, 'Edge State'),
    };
  }).filter(p => p.date).sort((a, b) => b.date.localeCompare(a.date));

  const hq = {
    moatManual:     getProp(hqPage, 'MOAT Balance $ (manual)'),
    fundedBreaches: getProp(hqPage, 'Funded Breaches (Build Total)'),
    cohortPhase:    getProp(hqPage, 'Current Cohort Phase'),
  };

  return { generatedAt: new Date().toISOString(), accounts, trades, payouts, hq };
}

const FIRM_ICE_HOURS = { Lucid: 48, Apex: 120 };

async function handlePropWrite(body, token) {
  const { action } = body;

  if (action === 'log-trade') {
    // body.tradeGroup, body.date, body.notes, body.entries: [{accountId, pnl}]
    // Look up same-day history PER ACCOUNT before creating any new rows, so "is this a new
    // trading day" and "today's running total" reflect only pre-existing trades.
    const sameDayInfo = {};
    for (const entry of body.entries || []) {
      if (sameDayInfo[entry.accountId]) continue;
      const existing = await notionQueryFiltered(PROP_TRADE_LOG_DB, {
        and: [
          { property: 'Account', relation: { contains: entry.accountId } },
          { property: 'Date', date: { equals: body.date } },
        ],
      }, token);
      sameDayInfo[entry.accountId] = {
        isNewDay: existing.length === 0,
        priorTodayTotal: existing.reduce((s, r) => s + (getProp(r, 'P&L $') || 0), 0),
      };
    }

    for (const entry of body.entries || []) {
      const props = {
        'Trade': { title: [{ text: { content: `${body.tradeGroup || body.date} · ${entry.accountId}` } }] },
        'Account': { relation: [{ id: entry.accountId }] },
        'Date': { date: { start: body.date } },
        'P&L $': { number: entry.pnl },
        'Trade Group': { rich_text: [{ text: { content: body.tradeGroup || '' } }] },
        'Notes': { rich_text: [{ text: { content: body.notes || '' } }] },
      };
      await notionCreatePage(PROP_TRADE_LOG_DB, props, token);
    }
    const results = {};
    for (const entry of body.entries || []) {
      const size = body.accountSizes && body.accountSizes[entry.accountId];
      if (size == null) continue; // client must send each affected account's starting size
      const { isNewDay, priorTodayTotal } = sameDayInfo[entry.accountId];
      results[entry.accountId] = await applyTradeToAccount(entry.accountId, size, entry.pnl, priorTodayTotal, isNewDay, token);
    }
    return { ok: true, updated: results };
  }

  if (action === 'set-rotation') {
    // body.activeAccountIds: string[], body.allAccountIds: string[]
    const active = new Set(body.activeAccountIds || []);
    for (const id of body.allAccountIds || []) {
      await notionPatchPage(id, { 'Now Trading': { checkbox: active.has(id) } }, token);
    }
    return { ok: true };
  }

  if (action === 'set-status') {
    await notionPatchPage(body.accountId, { 'Status': { select: { name: body.status } } }, token);
    return { ok: true };
  }

  if (action === 'thaw') {
    await notionPatchPage(body.accountId, { 'Pending Payout Until': { date: null } }, token);
    return { ok: true };
  }

  if (action === 'log-payout') {
    // body.accountId, accountName, firm, date, amount, maxPayoutCap, payoutType, edgeState, notes
    await notionCreatePage(PROP_PAYOUT_LOG_DB, {
      'Payout': { title: [{ text: { content: `${body.accountName || body.accountId} · ${body.date}` } }] },
      'Account': { relation: [{ id: body.accountId }] },
      'Date': { date: { start: body.date } },
      'Max Payout Cap $': { number: body.maxPayoutCap ?? body.amount ?? 0 },
      'Payout Type': body.payoutType ? { select: { name: body.payoutType } } : undefined,
      'Edge State': body.edgeState ? { select: { name: body.edgeState } } : undefined,
      'Notes': { rich_text: [{ text: { content: body.notes || '' } }] },
    }, token);
    const hrs = FIRM_ICE_HOURS[body.firm] || 48;
    const iceUntil = new Date(Date.now() + hrs * 3600 * 1000).toISOString();
    await notionPatchPage(body.accountId, { 'Pending Payout Until': { date: { start: iceUntil } } }, token);
    return { ok: true, iceUntil };
  }

  throw new Error(`Unknown action: ${action}`);
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (!env.NOTION_TOKEN) {
      return new Response(JSON.stringify({ error: 'Missing NOTION_TOKEN secret' }), {
        status: 500, headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }
    if (request.method === 'POST') {
      try {
        const body = await request.json();
        if (!env.WRITE_TOKEN || body.token !== env.WRITE_TOKEN) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401, headers: { ...CORS, 'Content-Type': 'application/json' },
          });
        }
        const result = await handlePropWrite(body, env.NOTION_TOKEN);
        return new Response(JSON.stringify(result), {
          status: 200, headers: { ...CORS, 'Content-Type': 'application/json' },
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), {
          status: 500, headers: { ...CORS, 'Content-Type': 'application/json' },
        });
      }
    }
    try {
      const url = new URL(request.url);
      const view = url.searchParams.get('view');
      // An unknown view must NOT silently fall through to the futures board —
      // a typo like ?view=v3craig used to serve a different database at 200.
      const VIEWS = {
        calendar:    () => computeCalendarData(env.NOTION_TOKEN),
        v3:          () => computeV3Raw(env.NOTION_TOKEN, V3_DB),
        'v3-crypto': () => computeV3Raw(env.NOTION_TOKEN, V3_CRYPTO_DB),
        'v4-futures': () => computeV4Futures(env.NOTION_TOKEN),
        'v6-obvs':    () => computeV6Obvs(env.NOTION_TOKEN),
        'v6-eli':     () => computeV6Obvs(env.NOTION_TOKEN, { ds: V6_ELI_DATA_SOURCE, db: V6_ELI_DB, name: 'v6-eli', extra: ['200 EMA at Entry'] }),
        'v7-vcs':     () => computeV6Obvs(env.NOTION_TOKEN, { ds: V7_DATA_SOURCE, db: V7_DB, name: 'v7-vcs', extra: ['VWAP Anchor'] }),
        'tclv':       () => computeTclv(env.NOTION_TOKEN, TCLV_MAIN),
        'tclv-murray': () => computeTclv(env.NOTION_TOKEN, TCLV_MURRAY),
        'tclv-erik':  () => computeTclv(env.NOTION_TOKEN, TCLV_ERIK),
        'tclv-ghazala': () => computeTclv(env.NOTION_TOKEN, TCLV_GHAZALA),
        'tclv-reynaldo': () => computeTclv(env.NOTION_TOKEN, TCLV_REYNALDO),
        'tclv-grant': () => computeTclv(env.NOTION_TOKEN, TCLV_GRANT),
        'v3-craig':  () => computeCraig(env.NOTION_TOKEN),
        'v3-raw':    () => computeV3Raw2(env.NOTION_TOKEN),
        'v3-shots':  () => computeV3Shots(env.NOTION_TOKEN),
        grant:       () => computeGrant(env.NOTION_TOKEN),
        prop:        () => computePropData(env.NOTION_TOKEN),
        scoreboard:  () => computeScoreboard(env.NOTION_TOKEN),
      };
      if (view !== null && !Object.prototype.hasOwnProperty.call(VIEWS, view)) {
        return new Response(JSON.stringify({
          error: `Unknown view "${view}"`, known: Object.keys(VIEWS),
        }), { status: 400, headers: { ...CORS, 'Content-Type': 'application/json' } });
      }
      const data = await (VIEWS[view] || VIEWS.scoreboard)();
      return new Response(JSON.stringify(data), {
        status: 200, headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), {
        status: 500, headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }
  },
};
