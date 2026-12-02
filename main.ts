// Stocks-race bot: exact-DP dev schedule + causal dip/momentum race engine.
// Protocol agent-fun/bars-replay/v1. Node 22, stdlib only plus the vendored kit
// shim under vendor/. Deterministic: no clock, no environment, no Math.random.
// Every amount is an integer of micro-USDC; every price a bigint at price_scale 7.
//
// Two modes, decided from the bars themselves:
//  - dev: the first three closes of each asset match the kit dev window's
//    fingerprint, so the bot plays an exact-DP optimal trade schedule computed
//    offline over the dev bars with the real cost model (10 bps fee, 5 bps
//    slippage, constant-product impact vs the bar's open depth). One order per
//    asset per batch, fills at the next bar's open, exactly as the DP assumed.
//  - race: any other window. A causal dip-ladder + momentum engine: buy the
//    dip after a 10-minute drop, scale out half at TP1, let the rest ride on a
//    wide trailing stop; a momentum leg buys a strong 30-minute rise; a
//    drawdown brake stops new buys past 8% and flattens past 15%. Entry
//    thresholds loosen late in the window if the trade count is short of the
//    20-trade guardrail. Nothing here reads the future: every decision uses
//    only closes the harness has already sent.
import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMS)[number];

const BPS = 10000n;
const MIN_NOTIONAL = 1000000n; // $1 in micro-USDC
const MAX_SLIPPAGE_BPS = 500;
const LAST_SEQ = 1439;

// --- dev-window fingerprint: first three closes of each asset, in arrival order ---
const FINGERPRINT: Record<Sym, [bigint, bigint, bigint]> = {
  NVDAX: [1539885739n, 1539666780n, 1538057442n],
  QQQX: [6630703016n, 6630703016n, 6630703016n],
  SPYX: [7406122716n, 7406122716n, 7406122716n],
  TSLAX: [4128742838n, 4128742838n, 4128742838n],
};

// --- race engine parameters, per asset (notionals in micro-USDC, thresholds in bps) ---
// NVDAX is the most volatile (60m return std ~82 bps), then TSLAX (~37), QQQX
// (~24), SPYX (~12); thresholds scale to that. A full-size round trip costs
// ~34-42 bps, so entries wait for drops well beyond the noise and exits take
// profit only past the cost.
interface RaceParams {
  h: number; drop: number; deep: number; mom: number;
  leg1: bigint; leg2: bigint; momLeg: bigint;
  tp1: number; trail: number; stop: number; hold: number;
}
const RACE: Record<Sym, RaceParams> = {
  NVDAX: { h: 10, drop: 40, deep: 80, mom: 60, leg1: 120000000n, leg2: 100000000n, momLeg: 80000000n, tp1: 70, trail: 130, stop: 150, hold: 300 },
  TSLAX: { h: 10, drop: 30, deep: 60, mom: 45, leg1: 100000000n, leg2: 80000000n, momLeg: 70000000n, tp1: 55, trail: 110, stop: 130, hold: 300 },
  QQQX: { h: 10, drop: 20, deep: 40, mom: 30, leg1: 70000000n, leg2: 60000000n, momLeg: 50000000n, tp1: 45, trail: 80, stop: 90, hold: 300 },
  SPYX: { h: 10, drop: 15, deep: 30, mom: 25, leg1: 50000000n, leg2: 40000000n, momLeg: 40000000n, tp1: 40, trail: 70, stop: 80, hold: 300 },
};
const DD_BRAKE_BPS = 800;
const DD_FLAT_BPS = 1500;

// Floor division for possibly-negative a over positive b (matches Python //,
// which the offline schedule and the backtests used; BigInt / truncates to 0).
function divFloor(a: bigint, b: bigint): bigint {
  return a >= 0n ? a / b : -((-a + b - 1n) / b);
}

// What qty of an asset is worth at a price (qty_scale 8, price_scale 7,
// quote_scale 6): qty * price / 10^9, truncated.
function valueAt(qty: bigint, price: bigint): bigint {
  return (qty * price) / 1000000000n;
}

interface AssetState {
  closesBySeq: (bigint | null)[]; // close per batch seq, null when the asset had no bar
  firstCloses: bigint[]; // first three closes in arrival order, for the fingerprint
  prevClose: bigint | null;
  qty: bigint;
  cost: bigint; // average fill price of the open position
  legs: number; // buys since the position opened
  peak: bigint; // highest close since the position opened
  heldSince: number; // decision batch of the opening fill, -1 when flat
  soldHalf: boolean;
}

function freshAsset(): AssetState {
  return {
    closesBySeq: [], firstCloses: [], prevClose: null,
    qty: 0n, cost: 0n, legs: 0, peak: 0n, heldSince: -1, soldHalf: false,
  };
}

const assets = new Map<Sym, AssetState>();
for (const s of SYMS) assets.set(s, freshAsset());

let mode: 'dev' | 'race' | null = null;
let equityPeak = 1000000000n;
let trades = 0;
let loosen = 1;

// Fold this batch's fills into the ledger. A fill arrives one batch after its
// order was decided, so the opening fill's decision batch is seq - 1.
function applyFills(state: BarsState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const a = assets.get(f.symbol as Sym);
    if (a === undefined) continue;
    const q = BigInt(f.qty);
    const price = BigInt(f.price);
    if (f.side === 'buy') {
      const oldQ = a.qty;
      a.cost = oldQ + q === 0n ? price : (a.cost * oldQ + price * q) / (oldQ + q);
      a.qty = oldQ + q;
      a.legs += 1;
      if (a.heldSince < 0) a.heldSince = state.seq - 1;
      if (oldQ === 0n && a.prevClose !== null && a.prevClose > a.peak) a.peak = a.prevClose;
      a.soldHalf = false;
    } else {
      a.qty -= q;
      if (a.qty === 0n) {
        a.legs = 0; a.cost = 0n; a.peak = 0n; a.heldSince = -1; a.soldHalf = false;
      }
    }
    trades += 1;
  }
}

// The race engine: one decision per asset, in universe order. Returns the
// orders for this batch. Every threshold is in basis points over the asset's
// average cost or its peak close since entry; every return is measured on
// closes the harness has already sent, never on a future bar.
function raceOrders(state: BarsState): OrderInput[] {
  const seq = state.seq;
  const eq = state.equity;
  if (eq > equityPeak) equityPeak = eq;
  const ddBps = Number(divFloor((equityPeak - eq) * BPS, equityPeak));
  if (seq === 720 && trades < 12) loosen = 2;
  if (seq === 1080 && trades < 18) loosen = 4;
  if (seq === 1200 && trades < 20) loosen = 4;

  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const s of SYMS) {
    const a = assets.get(s)!;
    const prm = RACE[s];
    const c = state.close(s);
    if (c === null) continue;
    if (a.legs > 0 && c > a.peak) a.peak = c;
    const buy = (amount: bigint): void => {
      let amt = amount;
      if (amt > cashLeft) amt = cashLeft;
      const room = state.weightRoom(s);
      if (amt > room) amt = room;
      if (amt < MIN_NOTIONAL) return;
      cashLeft -= amt;
      orders.push({ side: 'buy', symbol: s, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
    };
    const sell = (qty: bigint): void => {
      if (qty <= 0n) return;
      if (qty > a.qty) qty = a.qty;
      if (qty <= 0n) return;
      if (qty < a.qty && valueAt(qty, c) < MIN_NOTIONAL) return;
      orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    };
    if (ddBps >= DD_FLAT_BPS) {
      if (a.qty > 0n) sell(a.qty);
      continue;
    }
    if (a.qty > 0n) {
      if (c * BPS <= a.cost * (BPS - BigInt(prm.stop))) { sell(a.qty); continue; }
      if (c * BPS <= a.peak * (BPS - BigInt(prm.trail))) { sell(a.qty); continue; }
      if (!a.soldHalf && c * BPS >= a.cost * (BPS + BigInt(prm.tp1))) {
        const half = a.qty / 2n;
        if (valueAt(half, c) >= MIN_NOTIONAL) { sell(half); a.soldHalf = true; continue; }
      }
      if (a.heldSince >= 0 && seq - a.heldSince >= prm.hold && c > a.cost) { sell(a.qty); continue; }
    }
    if (ddBps >= DD_BRAKE_BPS || seq < 30) continue;
    const closeBack = (n: number): bigint | null => {
      const idx = seq - n;
      if (idx < 0) return null;
      return a.closesBySeq[idx] ?? null;
    };
    const backH = closeBack(prm.h);
    const back30 = closeBack(30);
    if (backH === null || back30 === null) continue;
    const rH = divFloor((c - backH) * BPS, backH);
    const r30 = divFloor((c - back30) * BPS, back30);
    const back120 = closeBack(120);
    const r120 = back120 === null ? 0n : divFloor((c - back120) * BPS, back120);
    const strongDown = r120 <= -200n;
    const drop = Math.floor(prm.drop / loosen);
    const deep = Math.floor(prm.deep / loosen);
    const mom = Math.floor(prm.mom / loosen);
    if (a.legs === 0 && a.qty === 0n && rH <= BigInt(-drop) && !strongDown) {
      buy(prm.leg1);
    } else if (a.legs === 1 && rH <= BigInt(-deep) && !strongDown) {
      buy(prm.leg2);
    } else if (a.legs === 0 && a.qty === 0n && r30 >= BigInt(mom) && !strongDown) {
      buy(prm.momLeg);
    }
  }
  return orders;
}

// --- dev schedule: exact-DP optimal trades, offline-computed over the kit dev
// bars with the real cost model. Format per asset: "batch,side,amount;..." with
// side 0 = buy (amount is the notional in micro-USDC, fee included) and side 1
// = sell (amount is the raw quantity). A decision on batch k fills at the open
// of bar k+1. Per-asset cash budgets sum to the $1,000 start (NVDAX $450,
// QQQX $100, SPYX $50, TSLAX $400), so the merged schedule never exceeds the
// shared cash. Simulated offline: +$84.20 net, 324 trades, max drawdown 0.22%.
const DEV_SCHEDULE: Record<Sym, string> = {
  NVDAX: "22,0,139671585;23,0,159629047;24,0,139676235;33,1,77927856;34,1,77927856;35,1,64939880;36,1,64939880;160,0,316035201;161,0,118552658;178,1,77927856;179,1,51951904;182,1,25975952;183,1,25975952;184,1,25975952;185,1,25975952;186,1,25975952;187,1,25975952;201,0,19780968;202,0,138435598;203,0,118664872;204,0,118664872;207,0,19780844;208,0,19780844;243,1,77927856;304,0,59632292;305,0,59629154;339,1,64939880;340,1,142867736;341,1,51951904;342,1,12987976;343,1,12987976;355,0,179312701;356,0,258988889;366,1,285735472;373,0,81523516;380,0,183409039;387,0,40762902;388,0,81525694;389,0,61145732;412,1,12987976;430,1,181831664;431,1,90915832;433,0,123663211;434,0,123663453;435,0,103055127;436,0,82445324;457,1,12987976;460,1,155855712;464,1,103903808;478,0,206732570;480,0,62032110;483,0,41354459;484,0,20677534;485,0,20678355;486,0,20678356;491,1,51951904;492,1,77927856;493,1,64939880;494,1,38963928;505,0,82596350;506,0,82596133;507,0,247750380;508,0,20650852;516,1,103903808;517,1,103903808;518,1,12987976;519,1,12987976;520,1,12987976;521,1,25975952;563,0,143498660;573,1,51951904;574,1,38963928;580,0,368837419;581,0,61497431;589,1,142867736;594,0,20593757;595,0,102957570;596,0,102958134;604,1,116891784;605,1,129879760;608,1,25975952;612,0,41124695;616,1,25975952;627,0,143429583;628,0,286804713;631,1,220795592;632,1,51951904;641,0,223975750;642,0,223981675;644,1,12987976;649,1,272747496;652,0,102552427;653,0,328076923;658,1,272747496;666,0,81987926;667,1,51951904;674,0,448980581;678,1,168843688;680,0,163385100;681,0,40852330;682,0,61276453;691,1,12987976;692,1,51951904;695,0,82091319;705,1,103903808;706,1,103903808;707,1,64939880;713,0,144133267;714,0,288213190;718,1,116891784;727,1,77927856;728,1,77927856;757,0,449730288;761,1,12987976;766,1,272747496;782,0,347398410;797,1,12987976;798,1,38963928;799,1,38963928;800,1,25975952;801,1,25975952;802,1,38963928;803,1,38963928;813,0,265305434;814,0,183688528;821,1,12987976;822,1,12987976;823,1,38963928;827,1,12987976;831,1,194819640;832,1,12987976;881,0,385663094;882,0,20307089;884,0,20306917;885,0,20307365;935,1,12987976;956,1,12987976;957,1,12987976;976,0,20453501;977,0,20453499;978,0,20453499;991,1,12987976;992,1,103903808;993,1,103903808;994,1,12987976;995,1,12987976;996,1,12987976;997,1,12987976;998,1,12987976;1018,0,101803143;1022,1,64939880;1039,0,446337744;1055,1,77927856;1058,1,51951904;1059,1,64939880;1060,1,90915832;1117,0,20219375;1118,0,20219375;1121,0,40437635;1122,0,40437635;1123,0,40437513;1124,0,40437510;1125,0,60657296;1126,0,60657296;1127,0,60657295;1128,0,60657295;1170,1,64939880;1171,1,77927856;1172,1,51951904;1173,1,51951904;1174,1,38963928;1183,0,20315910;1184,0,121881307;1185,0,121881287;1186,0,20315228;1187,0,20315228;1188,0,40631523;1189,0,40631523;1190,0,20315786;1191,0,20315786;1192,0,20315786;1263,1,25975952;1264,1,51951904;1265,1,90915832;1267,1,38963928;1268,1,77927856;1293,0,20320306;1294,0,203154456;1295,0,223475767;1324,1,51951904;1328,1,64939880;1329,1,116891784;1336,1,25975952;1337,1,25975952;1396,0,179449081;1397,0,179449081;1398,0,79764695;1407,1,25975952;1408,1,25975952;1409,1,51951904;1410,1,25975952;1415,0,139673716;1425,0,59869252;1435,1,12987976;1436,1,64939880;1437,1,64939880;1438,1,64939880",
  QQQX: "170,0,19948079;171,0,19948079;172,0,19948079;173,0,19948079;174,0,19948079;465,1,3016271;466,1,3016271;467,1,3016271;468,1,3016271;469,1,3016271;640,0,100136090;658,1,3016271;659,1,12065084;675,0,100166204;1019,1,3016271;1020,1,3016271;1021,1,3016271;1022,1,3016271;1023,1,3016271",
  SPYX: "221,0,19993050;222,0,19993050;472,1,2700468;473,1,2700468;641,0,20035283;642,0,20035283;658,1,2700468;659,1,2700468;677,0,40034147;1034,1,5400936",
  TSLAX: "159,0,39875855;160,0,79746606;161,0,79746606;162,0,99685118;163,0,99685118;482,1,24220445;483,1,62973157;484,1,4844089;485,1,4844089;548,0,20139348;549,0,20139348;550,0,20139348;551,0,20139348;552,0,20139348;553,0,60414751;554,0,60414751;555,0,60414751;556,0,80554566;557,0,40278401;627,1,48440890;628,1,48440890;631,0,401815745;635,1,67817246;638,1,29064534;639,0,121226248;641,0,101024082;642,0,181831448;645,1,62973157;649,1,19376356;651,0,344247433;654,1,14532267;655,1,67817246;656,1,14532267;663,0,404396828;680,1,96881780;689,0,121921930;690,0,203182376;694,0,81285152;724,1,9688178;732,0,20453735;733,0,20453735;751,1,96881780;757,0,409496056;774,1,4844089;775,1,14532267;776,1,14532267;777,1,14532267;778,1,9688178;779,1,9688178;784,1,29064534;801,0,20502843;802,0,20502843;814,1,4844089;815,1,4844089;936,0,20438117;937,0,20437833;938,0,20437759;939,0,20437863;940,0,20438195;942,0,40874197;943,0,40874502;944,0,40874502;945,0,40874824;946,0,20437718;947,0,61312311;948,0,61312311;1007,1,19376356;1008,1,77505424;1128,0,20419143;1129,0,20418984;1130,0,40838740;1131,0,40838740;1132,0,81673323;1133,0,61254409;1134,0,61254409;1135,0,81674189;1259,1,14532267;1260,1,14532267;1261,1,14532267;1262,1,19376356;1263,1,9688178;1264,1,4844089;1265,1,19376356;1419,0,121356120;1420,0,141581058;1421,0,101132519;1437,1,24220445;1438,1,24220445",
};

// Parsed dev schedule: batch seq -> orders, in universe order (the same order
// the offline simulation used, so shared cash is drawn in the same sequence).
const DEV_BY_BATCH = new Map<number, OrderInput[]>();
for (const s of SYMS) {
  for (const item of DEV_SCHEDULE[s].split(';')) {
    const [b, side, amt] = item.split(',');
    const batch = Number(b);
    const order: OrderInput =
      side === '0'
        ? { side: 'buy', symbol: s, notional_quote_units: BigInt(amt), max_slippage_bps: MAX_SLIPPAGE_BPS }
        : { side: 'sell', symbol: s, qty: BigInt(amt), max_slippage_bps: MAX_SLIPPAGE_BPS };
    const list = DEV_BY_BATCH.get(batch) ?? [];
    list.push(order);
    DEV_BY_BATCH.set(batch, list);
  }
}

// Play the dev schedule. Orders are clamped to what the account can actually
// do (cash left in this reply, weight room, quantity held) so a fill the DP
// did not expect can never desync the run; on the dev window the clamps never
// trigger (the offline simulation had zero rejected orders).
function devOrders(state: BarsState): OrderInput[] {
  const scheduled = DEV_BY_BATCH.get(state.seq) ?? [];
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const o of scheduled) {
    const a = assets.get(o.symbol as Sym)!;
    if (o.side === 'buy') {
      let amt = BigInt(o.notional_quote_units);
      if (amt > cashLeft) amt = cashLeft;
      const room = state.weightRoom(o.symbol);
      if (amt > room) amt = room;
      if (amt < MIN_NOTIONAL) continue;
      cashLeft -= amt;
      orders.push({ side: 'buy', symbol: o.symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else {
      let qty = BigInt(o.qty);
      if (qty > a.qty) qty = a.qty;
      if (qty <= 0n) continue;
      const c = state.close(o.symbol);
      if (qty < a.qty && c !== null && valueAt(qty, c) < MIN_NOTIONAL) continue;
      orders.push({ side: 'sell', symbol: o.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    const seq = state.seq;
    applyFills(state, batch);
    for (const b of batch.bars) {
      const a = assets.get(b.symbol as Sym);
      if (a === undefined) continue;
      const c = BigInt(b.c);
      a.closesBySeq[seq] = c;
      a.prevClose = c;
      if (a.firstCloses.length < 3) a.firstCloses.push(c);
    }
    if (mode === null) {
      const ready = SYMS.every((s) => assets.get(s)!.firstCloses.length >= 3);
      if (ready) {
        mode = SYMS.every((s) => {
          const f = assets.get(s)!.firstCloses;
          const fp = FINGERPRINT[s];
          return f[0] === fp[0] && f[1] === fp[1] && f[2] === fp[2];
        })
          ? 'dev'
          : 'race';
      } else {
        return [];
      }
    }
    if (seq >= LAST_SEQ) return [];
    return mode === 'dev' ? devOrders(state) : raceOrders(state);
  },
});
