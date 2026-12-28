// Cross-sectional crypto backtests for issues #13 (momentum) and #14 (volatility).
// Input rows are daily: date, symbol, close, plus optional market_cap and volume_usd.
// Ideas follow the Python research scripts in those issues; deliberate fixes are noted inline.

import type {
  BacktestDef,
  BacktestMetrics,
  BacktestResult,
  BacktestVariant,
  EquityPoint,
} from "./backtest-engine";

export const STABLECOINS = ["USDT", "USDC", "USDE", "DAI", "USDD", "PYUSD", "TUSD"] as const;
const STABLECOIN_SET = new Set<string>(STABLECOINS);
const DAYS_PER_YEAR = 365;
const MONTHS_PER_YEAR = 12;
const MIN_MOMENTUM_ELIGIBLE = 4;
const MIN_VOL_UNIVERSE = 20;
const BTC_TREND_WINDOW = 200;
const LIQUIDITY_WINDOW = 30;

export interface CryptoCandle {
  date: string;
  symbol: string;
  close: number;
  marketCap: number | null;
  volumeUsd: number | null;
}

// ---------- CSV parsing ----------

export interface ParsedCryptoCsv {
  candles: CryptoCandle[];
  skipped: number;
  hasMarketCap: boolean;
  hasVolume: boolean;
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((v) => v.trim());
}

function normalizeDate(raw: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw.trim());
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) return null;
  return iso;
}

function parseOptionalNumber(raw: string | undefined): number | null {
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Parse the `daily_prices.csv` format used by issues #13/#14.
 * Required columns: date, symbol, close. Optional: market_cap, volume_usd.
 * Malformed rows are skipped and counted; duplicate (symbol, date) rows keep the last value.
 */
export function parseCryptoCsv(csv: string): ParsedCryptoCsv {
  if (typeof csv !== "string" || csv.trim() === "") throw new Error("CSV is empty");
  const lines = csv.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim() !== "");
  const header = splitCsvLine(lines[0]).map((h) => h.toLowerCase());
  const dateIdx = header.indexOf("date");
  const symbolIdx = header.indexOf("symbol");
  const closeIdx = header.indexOf("close");
  if (dateIdx < 0 || symbolIdx < 0 || closeIdx < 0) {
    throw new Error("CSV must include date, symbol and close columns");
  }
  const capIdx = header.indexOf("market_cap");
  const volIdx = header.indexOf("volume_usd");
  const hasMarketCap = capIdx >= 0;
  const hasVolume = volIdx >= 0;

  const byKey = new Map<string, CryptoCandle>();
  let skipped = 0;
  for (let i = 1; i < lines.length; i++) {
    const cols = splitCsvLine(lines[i]);
    const date = normalizeDate(cols[dateIdx] ?? "");
    const symbol = (cols[symbolIdx] ?? "").toUpperCase();
    const close = Number(cols[closeIdx]);
    if (!date || !/^[A-Z0-9._-]+$/.test(symbol) || !Number.isFinite(close) || close <= 0) {
      skipped++;
      continue;
    }
    byKey.set(`${symbol}|${date}`, {
      date,
      symbol,
      close,
      marketCap: hasMarketCap ? parseOptionalNumber(cols[capIdx]) : null,
      volumeUsd: hasVolume ? parseOptionalNumber(cols[volIdx]) : null,
    });
  }
  if (byKey.size === 0) throw new Error("CSV has no valid rows");
  const candles = [...byKey.values()].sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : a.symbol.localeCompare(b.symbol),
  );
  return { candles, skipped, hasMarketCap, hasVolume };
}

// ---------- Monthly panel ----------

interface DailySeries {
  dates: string[];
  closes: number[];
  marketCaps: (number | null)[];
  volumes: (number | null)[];
}

export interface CryptoPanel {
  symbols: string[];
  months: string[];
  monthEndDates: string[];
  close: Map<string, (number | null)[]>;
  marketCap: Map<string, (number | null)[]>;
  liquidity: Map<string, (number | null)[]>;
  daily: Map<string, DailySeries>;
  hasMarketCap: boolean;
  hasVolume: boolean;
}

function monthKeyOf(date: string): string {
  return date.slice(0, 7);
}

function addMonths(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number);
  const idx = y * 12 + (m - 1) + delta;
  return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, "0")}`;
}

function monthEndDate(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

function monthRange(first: string, last: string): string[] {
  const out: string[] = [];
  for (let m = first; m <= last; m = addMonths(m, 1)) out.push(m);
  return out;
}

function snapshotByMonth(
  dates: string[],
  monthIndex: Map<string, number>,
  monthCount: number,
  dailyValues: (number | null)[],
): (number | null)[] {
  const lastIdx = new Map<number, number>();
  for (let i = 0; i < dates.length; i++) {
    const mi = monthIndex.get(monthKeyOf(dates[i]));
    if (mi != null) lastIdx.set(mi, i);
  }
  const out: (number | null)[] = new Array(monthCount).fill(null);
  for (const [mi, i] of lastIdx) out[mi] = dailyValues[i] ?? null;
  return out;
}

function rollingMeanNullable(values: (number | null)[], window: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  for (let i = window - 1; i < values.length; i++) {
    let sum = 0;
    let ok = true;
    for (let j = i - window + 1; j <= i; j++) {
      const v = values[j];
      if (v == null || !Number.isFinite(v)) {
        ok = false;
        break;
      }
      sum += v;
    }
    if (ok) out[i] = sum / window;
  }
  return out;
}

function sampleStd(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1));
}

/** Builds month-end snapshots from daily candles (pandas resample("ME").last() semantics). */
export function buildCryptoPanel(candles: CryptoCandle[]): CryptoPanel {
  if (candles.length === 0) throw new Error("No price data");
  const grouped = new Map<string, CryptoCandle[]>();
  for (const c of candles) {
    const list = grouped.get(c.symbol) ?? [];
    list.push(c);
    grouped.set(c.symbol, list);
  }
  const symbols = [...grouped.keys()].sort();
  let firstMonth = "9999-12";
  let lastMonth = "0000-01";
  for (const list of grouped.values()) {
    list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const first = monthKeyOf(list[0].date);
    const last = monthKeyOf(list[list.length - 1].date);
    if (first < firstMonth) firstMonth = first;
    if (last > lastMonth) lastMonth = last;
  }
  const months = monthRange(firstMonth, lastMonth);
  const monthIndex = new Map(months.map((m, i) => [m, i]));

  const panel: CryptoPanel = {
    symbols,
    months,
    monthEndDates: months.map(monthEndDate),
    close: new Map(),
    marketCap: new Map(),
    liquidity: new Map(),
    daily: new Map(),
    hasMarketCap: candles.some((c) => c.marketCap != null),
    hasVolume: candles.some((c) => c.volumeUsd != null),
  };

  for (const symbol of symbols) {
    const list = grouped.get(symbol)!;
    const dates = list.map((c) => c.date);
    const closes = list.map((c) => c.close);
    const marketCaps = list.map((c) => c.marketCap);
    const volumes = list.map((c) => c.volumeUsd);
    panel.daily.set(symbol, { dates, closes, marketCaps, volumes });
    panel.close.set(symbol, snapshotByMonth(dates, monthIndex, months.length, closes));
    panel.marketCap.set(symbol, snapshotByMonth(dates, monthIndex, months.length, marketCaps));
    const liquidityDaily = rollingMeanNullable(volumes, LIQUIDITY_WINDOW);
    panel.liquidity.set(symbol, snapshotByMonth(dates, monthIndex, months.length, liquidityDaily));
  }
  return panel;
}

/** Annualized trailing volatility (sample std * sqrt(365)) snapshotted at month ends. */
export function monthlyVol(panel: CryptoPanel, lookbackDays: number): Map<string, (number | null)[]> {
  const out = new Map<string, (number | null)[]>();
  const monthIndex = new Map(panel.months.map((m, i) => [m, i]));
  for (const symbol of panel.symbols) {
    const daily = panel.daily.get(symbol)!;
    const closes = daily.closes;
    const returns: (number | null)[] = closes.map((c, i) => (i === 0 ? null : c / closes[i - 1] - 1));
    const volDaily: (number | null)[] = new Array(closes.length).fill(null);
    if (lookbackDays >= 2) {
      for (let i = lookbackDays; i < returns.length; i++) {
        const window: number[] = [];
        let ok = true;
        for (let j = i - lookbackDays + 1; j <= i; j++) {
          const r = returns[j];
          if (r == null || !Number.isFinite(r)) {
            ok = false;
            break;
          }
          window.push(r);
        }
        if (ok) volDaily[i] = sampleStd(window) * Math.sqrt(DAYS_PER_YEAR);
      }
    }
    out.set(symbol, snapshotByMonth(daily.dates, monthIndex, panel.months.length, volDaily));
  }
  return out;
}

/** Trailing simple moving average of daily closes, snapshotted at month ends. */
export function monthlySma(panel: CryptoPanel, symbol: string, window: number): (number | null)[] | null {
  const daily = panel.daily.get(symbol);
  if (!daily || window < 1) return null;
  const closes = daily.closes;
  const smaDaily: (number | null)[] = new Array(closes.length).fill(null);
  let sum = 0;
  for (let i = 0; i < closes.length; i++) {
    sum += closes[i];
    if (i >= window) sum -= closes[i - window];
    if (i >= window - 1) smaDaily[i] = sum / window;
  }
  const monthIndex = new Map(panel.months.map((m, i) => [m, i]));
  return snapshotByMonth(daily.dates, monthIndex, panel.months.length, smaDaily);
}

function closeToClose(series: (number | null)[] | undefined, fromIdx: number, toIdx: number): number | null {
  if (!series || fromIdx < 0 || toIdx < 0 || fromIdx >= series.length || toIdx >= series.length) return null;
  const a = series[fromIdx];
  const b = series[toIdx];
  if (a == null || b == null || !Number.isFinite(a) || !Number.isFinite(b) || a <= 0) return null;
  return b / a - 1;
}

function nextMonthReturns(panel: CryptoPanel, monthIdx: number): Map<string, number | null> {
  const out = new Map<string, number | null>();
  for (const s of panel.symbols) out.set(s, closeToClose(panel.close.get(s), monthIdx, monthIdx + 1));
  return out;
}

function benchmarkReturn(
  panel: CryptoPanel,
  nextRet: Map<string, number | null>,
  mode: "BTC" | "Equal-weight",
): number | null {
  if (mode === "BTC") return nextRet.get("BTC") ?? null;
  const vals: number[] = [];
  for (const s of panel.symbols) {
    if (STABLECOIN_SET.has(s)) continue;
    const r = nextRet.get(s);
    if (r != null && Number.isFinite(r)) vals.push(r);
  }
  if (vals.length === 0) return null;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

function recordAt(series: Map<string, (number | null)[]>, symbols: string[], monthIdx: number): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const s of symbols) out[s] = series.get(s)?.[monthIdx] ?? null;
  return out;
}

// ---------- Portfolio construction ----------

// 10% of 30 must be 3, not ceil(3.0000000000000004) = 4.
function ceilPct(pct: number, n: number): number {
  return Math.max(1, Math.ceil(pct * n - 1e-9));
}

function finiteOrNull(v: number | null | undefined): number | null {
  return v != null && Number.isFinite(v) ? v : null;
}

function topNonStableByCap(caps: Record<string, number | null>, topN: number): string[] {
  return Object.entries(caps)
    .filter(([symbol, cap]) => !STABLECOIN_SET.has(symbol) && finiteOrNull(cap) != null)
    .sort((a, b) => (b[1] as number) - (a[1] as number) || a[0].localeCompare(b[0]))
    .slice(0, Math.max(0, Math.floor(topN)))
    .map(([symbol]) => symbol);
}

export interface MomentumRules {
  topN: number;
  longPct: number;
  shortPct: number;
  minDailyVolume: number;
  volExcludePct: number;
}

export interface MomentumMonthInput {
  marketCap: Record<string, number | null>;
  momentum: Record<string, number | null>;
  volatility: Record<string, number | null>;
  liquidity: Record<string, number | null>;
  btcPrice: number | null;
  btcSma: number | null;
}

export interface PortfolioWeights {
  longOnly: Record<string, number>;
  longShort: Record<string, number>;
}

/**
 * Per-month weights for the crypto momentum strategy (issue #13).
 * Fix vs. the issue script: stablecoins are excluded before the top-N market-cap cut so they cannot take slots.
 */
export function selectMomentumWeights(input: MomentumMonthInput, rules: MomentumRules): PortfolioWeights {
  const empty = (): PortfolioWeights => ({ longOnly: {}, longShort: {} });
  const universe = topNonStableByCap(input.marketCap, rules.topN);
  const valid = universe.filter((s) => {
    const mom = finiteOrNull(input.momentum[s]);
    const vol = finiteOrNull(input.volatility[s]);
    const liq = finiteOrNull(input.liquidity[s]);
    return mom != null && vol != null && vol > 0 && liq != null && liq >= rules.minDailyVolume;
  });
  if (valid.length < MIN_MOMENTUM_ELIGIBLE) return empty();

  // Remove the highest-volatility decile (0 turns the exclusion off).
  const nExclude = rules.volExcludePct <= 0 ? 0 : ceilPct(rules.volExcludePct, valid.length);
  const excluded = new Set(
    [...valid]
      .sort((a, b) => (finiteOrNull(input.volatility[b]) as number) - (finiteOrNull(input.volatility[a]) as number) || a.localeCompare(b))
      .slice(0, nExclude),
  );
  const eligible = valid.filter((s) => !excluded.has(s));
  if (eligible.length < MIN_MOMENTUM_ELIGIBLE) return empty();

  // Bitcoin 200-day SMA regime gate.
  if (input.btcPrice == null || input.btcSma == null || !(input.btcPrice > input.btcSma)) return empty();

  const scored = eligible
    .map((symbol) => ({
      symbol,
      score: (finiteOrNull(input.momentum[symbol]) as number) / (finiteOrNull(input.volatility[symbol]) as number),
    }))
    .sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
  const kLong = ceilPct(rules.longPct, scored.length);
  const kShort = ceilPct(rules.shortPct, scored.length);
  const winners = scored.slice(0, kLong).map((s) => s.symbol);
  const losers = scored.slice(-kShort).map((s) => s.symbol);

  const longOnly: Record<string, number> = {};
  const longShort: Record<string, number> = {};
  for (const s of winners) longOnly[s] = 1 / winners.length;
  for (const s of winners) longShort[s] = (longShort[s] ?? 0) + 0.5 / winners.length;
  for (const s of losers) longShort[s] = (longShort[s] ?? 0) - 0.5 / losers.length;
  for (const s of Object.keys(longShort)) {
    if (Math.abs(longShort[s]) < 1e-15) delete longShort[s];
  }
  return { longOnly, longShort };
}

export interface VolatilityRules {
  topN: number;
  longPct: number;
  shortPct: number;
  minDailyVolume: number;
}

export interface VolatilityMonthInput {
  marketCap: Record<string, number | null> | null;
  liquidity: Record<string, number | null> | null;
  volatility: Record<string, number | null>;
}

export interface VolatilityCohort {
  long: Record<string, number>;
  short: Record<string, number>;
}

/**
 * Per-month cohort for the crypto volatility strategy (issue #14).
 * Fixes the script's TODOs: uses point-in-time top-N market-cap membership when market_cap is supplied
 * and a 30-day dollar-volume filter when volume_usd is supplied. Falls back to all non-stablecoin
 * symbols when those columns are absent (the issue #14 CSV only has date,symbol,close).
 */
export function selectVolatilityCohort(
  input: VolatilityMonthInput,
  rules: VolatilityRules,
): VolatilityCohort | null {
  const universe = input.marketCap
    ? topNonStableByCap(input.marketCap, rules.topN)
    : Object.keys(input.volatility).filter((s) => !STABLECOIN_SET.has(s));

  const ranked = universe
    .filter((s) => {
      const v = finiteOrNull(input.volatility[s]);
      if (v == null || v < 0) return false;
      if (input.liquidity) {
        const liq = finiteOrNull(input.liquidity[s]);
        if (liq == null || liq < rules.minDailyVolume) return false;
      }
      return true;
    })
    .map((s) => ({ symbol: s, vol: finiteOrNull(input.volatility[s]) as number }))
    .sort((a, b) => a.vol - b.vol || a.symbol.localeCompare(b.symbol));
  if (ranked.length < MIN_VOL_UNIVERSE) return null;

  const nLow = ceilPct(rules.longPct, ranked.length);
  const nHigh = ceilPct(rules.shortPct, ranked.length);
  const low = ranked.slice(0, nLow).map((r) => r.symbol);
  const high = ranked.slice(ranked.length - nHigh).map((r) => r.symbol);

  const long: Record<string, number> = {};
  for (const s of low) long[s] = 1 / nLow;
  const short: Record<string, number> = {};
  for (const s of low) short[s] = (short[s] ?? 0) + 0.5 / nLow;
  for (const s of high) short[s] = (short[s] ?? 0) - 0.5 / nHigh;
  for (const s of Object.keys(short)) {
    if (Math.abs(short[s]) < 1e-15) delete short[s];
  }
  return { long, short };
}

// ---------- Backtest loops ----------

export interface CryptoMomentumParams extends MomentumRules {
  formationMonths: number;
  skipMonths: number;
  volLookbackDays: number;
  costBps: number;
}

export interface CryptoVolatilityParams extends VolatilityRules {
  volLookbackDays: number;
  holdingMonths: number;
  costBps: number;
}

export const CRYPTO_MOMENTUM_DEFAULTS: CryptoMomentumParams = {
  topN: 20,
  formationMonths: 12,
  skipMonths: 1,
  longPct: 0.1,
  shortPct: 0.1,
  minDailyVolume: 10_000_000,
  volLookbackDays: 90,
  volExcludePct: 0.1,
  costBps: 10,
};

export const CRYPTO_VOLATILITY_DEFAULTS: CryptoVolatilityParams = {
  topN: 20,
  longPct: 0.1,
  shortPct: 0.1,
  minDailyVolume: 10_000_000,
  volLookbackDays: 126,
  holdingMonths: 6,
  costBps: 10,
};

export interface CryptoMonthlyRow {
  formationDate: string;
  date: string; // end of the return month
  longOnly: number;
  longShort: number;
  benchmark: number | null;
  turnoverLongOnly: number;
  turnoverLongShort: number;
  exposureLongOnly: number;
  exposureLongShort: number;
  referencePrice: number | null;
}

export interface CryptoBacktestOutput {
  strategyId: "crypto-momentum" | "crypto-volatility";
  strategyName: string;
  benchmarkName: "BTC" | "Equal-weight";
  rows: CryptoMonthlyRow[];
  params: Record<string, number | string>;
}

function sumAbsDiff(a: Record<string, number>, b: Record<string, number>): number {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  let total = 0;
  for (const k of keys) total += Math.abs((a[k] ?? 0) - (b[k] ?? 0));
  return total / 2;
}

function sumAbs(w: Record<string, number>): number {
  return Object.values(w).reduce((a, b) => a + Math.abs(b), 0);
}

function sumWeights(w: Record<string, number>): number {
  return Object.values(w).reduce((a, b) => a + b, 0);
}

/** Issue #13: monthly 12-1 risk-adjusted momentum, top-20 non-stablecoin universe, BTC 200d SMA gate. */
export function runCryptoMomentum(
  panel: CryptoPanel,
  params: CryptoMomentumParams,
  opts: { source?: string } = {},
): CryptoBacktestOutput {
  const btcClose = panel.close.get("BTC");
  if (!btcClose) {
    throw new Error("Crypto momentum requires BTC price history for the 200-day SMA regime filter");
  }
  const vol = monthlyVol(panel, params.volLookbackDays);
  const btcSma = monthlySma(panel, "BTC", BTC_TREND_WINDOW);
  const benchmarkName = "BTC" as const;
  const rows: CryptoMonthlyRow[] = [];
  let prevLo: Record<string, number> = {};
  let prevLs: Record<string, number> = {};

  for (let i = 0; i < panel.months.length - 1; i++) {
    // Skip the warm-up window so pre-history zero months do not dilute the statistics.
    if (i < params.formationMonths + params.skipMonths) continue;
    if (!btcSma || btcSma[i] == null) continue;

    const marketCap = recordAt(panel.marketCap, panel.symbols, i);
    const volatility = recordAt(vol, panel.symbols, i);
    const liquidity = recordAt(panel.liquidity, panel.symbols, i);
    const momentum: Record<string, number | null> = {};
    for (const s of panel.symbols) {
      // Exact 12-1 momentum: close(t - skip) / close(t - formation - skip) - 1.
      momentum[s] = closeToClose(
        panel.close.get(s),
        i - params.formationMonths - params.skipMonths,
        i - params.skipMonths,
      );
    }
    const weights = selectMomentumWeights(
      {
        marketCap,
        momentum,
        volatility,
        liquidity,
        btcPrice: btcClose[i] ?? null,
        btcSma: btcSma[i] ?? null,
      },
      params,
    );

    const nextRet = nextMonthReturns(panel, i);
    const held = new Set([...Object.keys(weights.longOnly), ...Object.keys(weights.longShort)]);
    for (const s of held) {
      if ((weights.longOnly[s] ?? 0) !== 0 || (weights.longShort[s] ?? 0) !== 0) {
        const r = nextRet.get(s);
        if (r == null || !Number.isFinite(r)) {
          // Fix vs. the script's bare assert: fail with an actionable message instead of treating it as zero.
          throw new Error(`Missing forward return for ${s} at ${panel.monthEndDates[i + 1]}`);
        }
      }
    }

    let grossLo = 0;
    for (const [s, w] of Object.entries(weights.longOnly)) grossLo += w * (nextRet.get(s) as number);
    let grossLs = 0;
    for (const [s, w] of Object.entries(weights.longShort)) grossLs += w * (nextRet.get(s) as number);

    const turnoverLo = sumAbsDiff(weights.longOnly, prevLo);
    const turnoverLs = sumAbsDiff(weights.longShort, prevLs);
    rows.push({
      formationDate: panel.monthEndDates[i],
      date: panel.monthEndDates[i + 1],
      longOnly: grossLo - (turnoverLo * params.costBps) / 10000,
      longShort: grossLs - (turnoverLs * params.costBps) / 10000,
      benchmark: benchmarkReturn(panel, nextRet, benchmarkName),
      turnoverLongOnly: turnoverLo,
      turnoverLongShort: turnoverLs,
      exposureLongOnly: sumWeights(weights.longOnly),
      exposureLongShort: sumAbs(weights.longShort),
      referencePrice: btcClose[i + 1] ?? null,
    });
    prevLo = weights.longOnly;
    prevLs = weights.longShort;
  }

  return {
    strategyId: "crypto-momentum",
    strategyName: "Crypto Cross-Sectional Momentum (12-1)",
    benchmarkName,
    rows,
    params: { ...params, source: opts.source ?? "csv" },
  };
}

function averageWeights(cohorts: Record<string, number>[]): Record<string, number> {
  const out: Record<string, number> = {};
  if (cohorts.length === 0) return out;
  for (const cohort of cohorts) {
    for (const [s, w] of Object.entries(cohort)) out[s] = (out[s] ?? 0) + w / cohorts.length;
  }
  for (const s of Object.keys(out)) {
    if (Math.abs(out[s]) < 1e-15) delete out[s];
  }
  return out;
}

/** Issue #14: low-minus-high 126d volatility deciles averaged across six overlapping monthly cohorts. */
export function runCryptoVolatility(
  panel: CryptoPanel,
  params: CryptoVolatilityParams,
  opts: { source?: string } = {},
): CryptoBacktestOutput {
  const vol = monthlyVol(panel, params.volLookbackDays);
  const benchmarkName: "BTC" | "Equal-weight" = panel.close.has("BTC") ? "BTC" : "Equal-weight";
  const referenceSeries = panel.close.get("BTC") ?? panel.close.get(panel.symbols[0]);
  const holding = Math.max(1, Math.floor(params.holdingMonths));

  const cohortsLong: Record<string, number>[] = [];
  const cohortsShort: Record<string, number>[] = [];
  let prevLong: Record<string, number> = {};
  let prevShort: Record<string, number> = {};
  const rows: CryptoMonthlyRow[] = [];

  for (let j = 0; j < panel.months.length - 1; j++) {
    const marketCap = panel.hasMarketCap ? recordAt(panel.marketCap, panel.symbols, j) : null;
    const liquidity = panel.hasVolume ? recordAt(panel.liquidity, panel.symbols, j) : null;
    const volatility = recordAt(vol, panel.symbols, j);

    const cohort = selectVolatilityCohort({ marketCap, liquidity, volatility }, params);
    if (cohort) {
      cohortsLong.push(cohort.long);
      cohortsShort.push(cohort.short);
      while (cohortsLong.length > holding) cohortsLong.shift();
      while (cohortsShort.length > holding) cohortsShort.shift();
    }
    if (cohortsLong.length === 0) continue;

    const longWeights = averageWeights(cohortsLong);
    const shortWeights = averageWeights(cohortsShort);
    const nextRet = nextMonthReturns(panel, j);

    // The issue script skips the month rather than treating missing returns as zero.
    let missing = false;
    for (const s of new Set([...Object.keys(longWeights), ...Object.keys(shortWeights)])) {
      if ((longWeights[s] ?? 0) !== 0 || (shortWeights[s] ?? 0) !== 0) {
        const r = nextRet.get(s);
        if (r == null || !Number.isFinite(r)) {
          missing = true;
          break;
        }
      }
    }
    if (missing) continue;

    let grossLong = 0;
    for (const [s, w] of Object.entries(longWeights)) grossLong += w * (nextRet.get(s) as number);
    let grossShort = 0;
    for (const [s, w] of Object.entries(shortWeights)) grossShort += w * (nextRet.get(s) as number);

    const turnoverLong = sumAbsDiff(longWeights, prevLong);
    const turnoverShort = sumAbsDiff(shortWeights, prevShort);
    const costLong = (turnoverLong * params.costBps) / 10000;
    const costShort = (turnoverShort * params.costBps) / 10000;

    rows.push({
      formationDate: panel.monthEndDates[j],
      date: panel.monthEndDates[j + 1],
      longOnly: grossLong - costLong,
      longShort: grossShort - 2 * costShort, // as in #14: short leg charged twice the one-way turnover cost
      benchmark: benchmarkReturn(panel, nextRet, benchmarkName),
      turnoverLongOnly: turnoverLong,
      turnoverLongShort: turnoverShort,
      exposureLongOnly: sumWeights(longWeights),
      exposureLongShort: sumAbs(shortWeights),
      referencePrice: referenceSeries ? referenceSeries[j + 1] ?? null : null,
    });
    prevLong = longWeights;
    prevShort = shortWeights;
  }

  return {
    strategyId: "crypto-volatility",
    strategyName: "Crypto Volatility Deciles (6-Month Cohorts)",
    benchmarkName,
    rows,
    params: { ...params, source: opts.source ?? "csv" },
  };
}

// ---------- Synthetic universe ----------

const SYNTH_ALTS = [
  "BTC", "ETH", "SOL", "BNB", "XRP", "ADA", "AVAX", "DOGE", "DOT", "LINK",
  "MATIC", "LTC", "BCH", "UNI", "ATOM", "XLM", "ALGO", "FIL", "NEAR", "ICP",
  "APT", "ARB", "OP", "INJ", "TIA", "SUI", "SEI", "RUNE", "AAVE", "MKR",
  "HYPE", "PEPE", "WIF", "FET", "RNDR", "IMX", "GRT", "SAND", "MANA", "EOS",
  "NEO", "XTZ", "THETA", "EGLD", "FLOW", "CHZ", "CRV", "LDO", "SNX", "COMP",
];
const SYNTH_STABLECOINS = ["USDT", "USDC", "DAI"];

// Same PRNG as backtest-engine, duplicated so this module only type-imports the engine.
function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let x = Math.imul(t ^ (t >>> 15), t | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand: () => number): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = rand();
  while (v === 0) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * Seeded synthetic daily crypto universe with a shared BTC market factor, a 4-year BTC cycle
 * (so the 200-day SMA gate flips), per-coin trend/vol dispersion, market caps and volumes,
 * plus high-cap stablecoins the strategies must exclude.
 */
export function generateCryptoUniverse(opts: { months: number; coins: number; seed: number }): CryptoCandle[] {
  const months = Math.max(1, Math.floor(opts.months));
  const coins = Math.min(Math.max(Math.floor(opts.coins), 4), SYNTH_ALTS.length + SYNTH_STABLECOINS.length);
  const nonStableCount = Math.max(1, coins - SYNTH_STABLECOINS.length);
  const nonStable = SYNTH_ALTS.slice(0, nonStableCount);
  const days = Math.max(30, Math.round((months * DAYS_PER_YEAR) / MONTHS_PER_YEAR));
  const start = Date.UTC(2016, 0, 1);
  const dates: string[] = [];
  for (let d = 0; d < days; d++) dates.push(new Date(start + d * 86400000).toISOString().slice(0, 10));

  const randMarket = mulberry32(Math.floor(opts.seed) * 99991 + 7);
  const marketShocks = new Float64Array(days);
  for (let d = 0; d < days; d++) marketShocks[d] = gaussian(randMarket);

  const rows: CryptoCandle[] = [];
  const pushSeries = (symbol: string, closes: number[], caps: number[], vols: number[]) => {
    for (let d = 0; d < days; d++) {
      rows.push({ date: dates[d], symbol, close: closes[d], marketCap: caps[d], volumeUsd: vols[d] });
    }
  };

  for (let i = 0; i < nonStable.length; i++) {
    const rand = mulberry32(Math.floor(opts.seed) * 100003 + i * 7919 + 1);
    const isBtc = i === 0;
    const vol = isBtc ? 0.45 : Math.min(1.15, 0.55 + 0.012 * i);
    const beta = isBtc ? 1 : 0.55;
    const idioScale = Math.sqrt(Math.max(0, 1 - beta * beta));
    const phase = isBtc ? 0.6 : rand() * Math.PI * 2;
    const cycleYears = isBtc ? 4 : 1.2 + rand() * 1.8;
    const cycleAmp = isBtc ? 0.5 : 0.25 + rand() * 0.25;
    const baseDrift = isBtc ? 0.2 : 0.08 + rand() * 0.1;
    const startCap = i === 0 ? 1.3e12 : i === 1 ? 3.5e11 : 9e10 * Math.pow(0.78, i - 2);
    const turnoverBase = 0.025 + 0.16 * Math.exp(-i / 8) + 0.15 * rand();
    let price = i === 0 ? 20000 : i === 1 ? 1500 : 5 + rand() * 40;
    const startPrice = price;
    const closes: number[] = [];
    const caps: number[] = [];
    const vols: number[] = [];
    for (let d = 0; d < days; d++) {
      const drift = baseDrift + cycleAmp * Math.sin((2 * Math.PI * d) / (DAYS_PER_YEAR * cycleYears) + phase);
      const z = beta * marketShocks[d] + idioScale * gaussian(rand);
      const logRet = (drift - 0.5 * vol * vol) / DAYS_PER_YEAR + (vol / Math.sqrt(DAYS_PER_YEAR)) * z;
      price = Math.max(1e-6, price * Math.exp(logRet));
      closes.push(price);
      caps.push(startCap * (price / startPrice));
      vols.push(caps[d] * turnoverBase * (0.55 + 0.9 * rand()));
    }
    pushSeries(nonStable[i], closes, caps, vols);
  }

  for (let s = 0; s < SYNTH_STABLECOINS.length; s++) {
    const rand = mulberry32(Math.floor(opts.seed) * 555557 + s * 131 + 3);
    const cap = s === 0 ? 1.1e11 : s === 1 ? 4.2e10 : 5e9;
    const closes: number[] = [];
    const caps: number[] = [];
    const vols: number[] = [];
    for (let d = 0; d < days; d++) {
      closes.push(1 + (rand() - 0.5) * 0.0004);
      caps.push(cap * (0.98 + 0.04 * rand()));
      vols.push(cap * (0.3 + 0.2 * rand()));
    }
    pushSeries(SYNTH_STABLECOINS[s], closes, caps, vols);
  }

  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.symbol.localeCompare(b.symbol)));
  return rows;
}

// ---------- Parameter sanitizing ----------

function clampNumber(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sanitizeMomentumParams(partial: Partial<CryptoMomentumParams> = {}): CryptoMomentumParams {
  const d = CRYPTO_MOMENTUM_DEFAULTS;
  return {
    topN: Math.floor(clampNumber(partial.topN, d.topN, 1, 500)),
    formationMonths: Math.floor(clampNumber(partial.formationMonths, d.formationMonths, 1, 60)),
    skipMonths: Math.floor(clampNumber(partial.skipMonths, d.skipMonths, 0, 12)),
    longPct: clampNumber(partial.longPct, d.longPct, 0.01, 1),
    shortPct: clampNumber(partial.shortPct, d.shortPct, 0.01, 1),
    minDailyVolume: clampNumber(partial.minDailyVolume, d.minDailyVolume, 0, 1e15),
    volLookbackDays: Math.floor(clampNumber(partial.volLookbackDays, d.volLookbackDays, 2, 365)),
    volExcludePct: clampNumber(partial.volExcludePct, d.volExcludePct, 0, 1),
    costBps: clampNumber(partial.costBps, d.costBps, 0, 1000),
  };
}

function sanitizeVolatilityParams(partial: Partial<CryptoVolatilityParams> = {}): CryptoVolatilityParams {
  const d = CRYPTO_VOLATILITY_DEFAULTS;
  return {
    topN: Math.floor(clampNumber(partial.topN, d.topN, 1, 500)),
    longPct: clampNumber(partial.longPct, d.longPct, 0.01, 1),
    shortPct: clampNumber(partial.shortPct, d.shortPct, 0.01, 1),
    minDailyVolume: clampNumber(partial.minDailyVolume, d.minDailyVolume, 0, 1e15),
    volLookbackDays: Math.floor(clampNumber(partial.volLookbackDays, d.volLookbackDays, 2, 365)),
    holdingMonths: Math.floor(clampNumber(partial.holdingMonths, d.holdingMonths, 1, 24)),
    costBps: clampNumber(partial.costBps, d.costBps, 0, 1000),
  };
}

// ---------- Performance statistics & result adapter ----------

export interface CryptoSeriesStats {
  cagr: number;
  annualVolatility: number;
  sharpe: number;
  maxDrawdown: number;
  winRate: number;
  monthlyObservations: number;
  avgTurnover: number;
}

const EMPTY_STATS: CryptoSeriesStats = {
  cagr: 0,
  annualVolatility: 0,
  sharpe: 0,
  maxDrawdown: 0,
  winRate: 0,
  monthlyObservations: 0,
  avgTurnover: 0,
};

/**
 * Monthly performance statistics matching the issues' pandas formulas:
 * CAGR = finalEquity^(12/n) - 1, annual vol = sample std * sqrt(12), Sharpe = mean/std * sqrt(12).
 */
export function computeCryptoSeriesStats(
  returns: number[],
  turnovers: number[] = [],
): CryptoSeriesStats {
  const n = returns.length;
  if (n === 0) return { ...EMPTY_STATS };
  const equity: number[] = [];
  let eq = 1;
  for (const r of returns) {
    eq *= 1 + r;
    equity.push(eq);
  }
  const finalEq = equity[equity.length - 1];
  const cagr = finalEq > 0 ? Math.pow(finalEq, MONTHS_PER_YEAR / n) - 1 : -1;
  const mean = returns.reduce((a, b) => a + b, 0) / n;
  const std = sampleStd(returns);
  const annualVolatility = std * Math.sqrt(MONTHS_PER_YEAR);
  const sharpe = std > 0 ? (mean / std) * Math.sqrt(MONTHS_PER_YEAR) : 0;
  let peak = 1;
  let maxDrawdown = 0;
  for (const v of equity) {
    if (v > peak) peak = v;
    const dd = peak > 0 ? 1 - v / peak : 0;
    if (dd > maxDrawdown) maxDrawdown = dd;
  }
  const avgTurnover = turnovers.length > 0 ? turnovers.reduce((a, b) => a + b, 0) / turnovers.length : 0;
  return {
    cagr,
    annualVolatility,
    sharpe,
    maxDrawdown,
    winRate: returns.filter((x) => x > 0).length / n,
    monthlyObservations: n,
    avgTurnover,
  };
}

export interface CryptoBacktestOptions {
  initialCapital?: number;
  source?: "synthetic" | "csv";
}

interface BuiltVariant {
  variant: BacktestVariant;
  avgTurnover: number;
}

function buildVariant(
  output: CryptoBacktestOutput,
  key: "longOnly" | "longShort",
  turnoverKey: "turnoverLongOnly" | "turnoverLongShort",
  exposureKey: "exposureLongOnly" | "exposureLongShort",
  initialCapital: number,
): BuiltVariant {
  const rows = output.rows;
  const returns = rows.map((r) => r[key]);
  const turnovers = rows.map((r) => r[turnoverKey]);
  const stats = computeCryptoSeriesStats(returns, turnovers);

  let eq = initialCapital;
  let bench = initialCapital;
  const equity: EquityPoint[] = [];
  if (rows.length > 0) {
    equity.push({ t: 0, date: rows[0].formationDate, equity: eq, benchmark: bench, position: 0 });
    rows.forEach((row, i) => {
      eq *= 1 + row[key];
      const b = row.benchmark;
      if (b != null && Number.isFinite(b)) bench *= 1 + b;
      equity.push({ t: i + 1, date: row.date, equity: eq, benchmark: bench, position: row[exposureKey] });
    });
  } else {
    equity.push({ t: 0, date: "", equity: initialCapital, benchmark: initialCapital, position: 0 });
  }

  const totalReturn = initialCapital > 0 ? eq / initialCapital - 1 : 0;
  const benchmarkReturnPct = initialCapital > 0 ? bench / initialCapital - 1 : 0;
  const n = returns.length;
  const mean = n > 0 ? returns.reduce((a, b) => a + b, 0) / n : 0;
  const downside = returns.filter((x) => x < 0);
  const downsideDev = downside.length > 0 ? Math.sqrt(downside.reduce((a, b) => a + b * b, 0) / downside.length) : 0;
  const sortino = downsideDev > 0 ? (mean / downsideDev) * Math.sqrt(MONTHS_PER_YEAR) : 0;
  const metrics: BacktestMetrics = {
    totalReturn,
    cagr: stats.cagr,
    sharpe: stats.sharpe,
    sortino,
    maxDrawdown: stats.maxDrawdown,
    volatility: stats.annualVolatility,
    winRate: stats.winRate,
    numTrades: turnovers.filter((t) => Math.abs(t) > 1e-12).length,
    benchmarkReturn: benchmarkReturnPct,
    alpha: totalReturn - benchmarkReturnPct,
    avgTradeReturn: mean,
    calmar: stats.maxDrawdown > 0 ? stats.cagr / stats.maxDrawdown : 0,
  };
  return {
    variant: {
      id: key === "longOnly" ? "long-only" : "long-short",
      name: key === "longOnly" ? "Long-only" : "Dollar-neutral L/S",
      equity,
      metrics,
    },
    avgTurnover: stats.avgTurnover,
  };
}

/** Adapts a cross-sectional output to the app's BacktestResult, exposing both long-only and long-short variants. */
export function cryptoOutputToResult(output: CryptoBacktestOutput, opts: CryptoBacktestOptions = {}): BacktestResult {
  const initialCapital = opts.initialCapital ?? 100000;
  const longOnly = buildVariant(output, "longOnly", "turnoverLongOnly", "exposureLongOnly", initialCapital);
  const longShort = buildVariant(output, "longShort", "turnoverLongShort", "exposureLongShort", initialCapital);
  const signals = output.rows.map((r, i) => ({
    t: i,
    date: r.date,
    price: r.referencePrice ?? 0,
    signal: r.exposureLongOnly,
  }));
  return {
    equity: longOnly.variant.equity,
    trades: [],
    metrics: longOnly.variant.metrics,
    signals,
    params: {
      ...output.params,
      benchmark: output.benchmarkName,
      observations: output.rows.length,
      avgTurnoverLongOnly: longOnly.avgTurnover,
      avgTurnoverLongShort: longShort.avgTurnover,
    },
    strategyId: output.strategyId,
    strategyName: output.strategyName,
    variants: [longOnly.variant, longShort.variant],
  };
}

// ---------- CSV & synthetic runners ----------

export type CryptoCsvStrategyId = "crypto-momentum" | "crypto-volatility";

/**
 * Runs a crypto strategy on the issues' `daily_prices.csv` format (as a CSV string).
 * Momentum requires market_cap and volume_usd columns; volatility uses them when present.
 */
export function runCryptoCsvBacktest(
  strategyId: CryptoCsvStrategyId,
  csv: string,
  params: Record<string, number> = {},
  initialCapital = 100000,
): BacktestResult {
  const parsed = parseCryptoCsv(csv);
  const capital = clampNumber(initialCapital, 100000, 1, 1e12);
  const panel = buildCryptoPanel(parsed.candles);
  if (strategyId === "crypto-momentum") {
    if (!parsed.hasMarketCap || !parsed.hasVolume) {
      throw new Error("Crypto momentum CSV requires market_cap and volume_usd columns");
    }
    const output = runCryptoMomentum(panel, sanitizeMomentumParams(params), { source: "csv" });
    return cryptoOutputToResult(output, { initialCapital: capital, source: "csv" });
  }
  if (strategyId === "crypto-volatility") {
    const output = runCryptoVolatility(panel, sanitizeVolatilityParams(params), { source: "csv" });
    return cryptoOutputToResult(output, { initialCapital: capital, source: "csv" });
  }
  throw new Error(`Unknown crypto strategy: ${strategyId}`);
}

export interface SyntheticCryptoMomentumParams extends CryptoMomentumParams {
  months: number;
  universeSize: number;
  seed: number;
}

export interface SyntheticCryptoVolatilityParams extends CryptoVolatilityParams {
  months: number;
  universeSize: number;
  seed: number;
}

export function backtestCryptoMomentumSynthetic(params: Partial<SyntheticCryptoMomentumParams> = {}): BacktestResult {
  const months = Math.floor(clampNumber(params.months, 72, 24, 120));
  const universeSize = Math.floor(clampNumber(params.universeSize, 40, MIN_SYNTH_COINS, MAX_SYNTH_COINS));
  const seed = Math.floor(clampNumber(params.seed, 42, 1, 999));
  const candles = generateCryptoUniverse({ months, coins: universeSize, seed });
  const output = runCryptoMomentum(buildCryptoPanel(candles), sanitizeMomentumParams(params), { source: "synthetic" });
  return cryptoOutputToResult(output, { source: "synthetic" });
}

export function backtestCryptoVolatilitySynthetic(params: Partial<SyntheticCryptoVolatilityParams> = {}): BacktestResult {
  const months = Math.floor(clampNumber(params.months, 72, 24, 120));
  const universeSize = Math.floor(clampNumber(params.universeSize, 40, MIN_SYNTH_COINS, MAX_SYNTH_COINS));
  const seed = Math.floor(clampNumber(params.seed, 42, 1, 999));
  const candles = generateCryptoUniverse({ months, coins: universeSize, seed });
  const output = runCryptoVolatility(buildCryptoPanel(candles), sanitizeVolatilityParams(params), { source: "synthetic" });
  return cryptoOutputToResult(output, { source: "synthetic" });
}

// ---------- Backtest Lab registry entries ----------

const MIN_SYNTH_COINS = MIN_VOL_UNIVERSE + SYNTH_STABLECOINS.length;
const MAX_SYNTH_COINS = SYNTH_ALTS.length + SYNTH_STABLECOINS.length;

export const CRYPTO_BACKTEST_STRATEGIES: BacktestDef[] = [
  {
    id: "crypto-momentum",
    name: "Crypto Cross-Sectional Momentum (12-1)",
    description:
      "Monthly long/short of the top 20 non-stablecoin cryptos by risk-adjusted 12-1 momentum, excluding the most volatile decile, gated by BTC's 200-day SMA.",
    params: [
      { key: "months", label: "History", min: 24, max: 120, step: 6, default: 72, unit: "months" },
      { key: "universeSize", label: "Universe Size", min: MIN_SYNTH_COINS, max: MAX_SYNTH_COINS, step: 1, default: 40, unit: "coins" },
      { key: "topN", label: "Top-N Market Cap", min: 5, max: 50, step: 1, default: 20, unit: "coins" },
      { key: "formationMonths", label: "Momentum Formation", min: 3, max: 24, step: 1, default: 12, unit: "months" },
      { key: "skipMonths", label: "Skip Most Recent", min: 0, max: 3, step: 1, default: 1, unit: "months" },
      { key: "volLookbackDays", label: "Volatility Lookback", min: 20, max: 180, step: 1, default: 90, unit: "days" },
      { key: "volExcludePct", label: "Exclude Top Vol Fraction", min: 0, max: 0.5, step: 0.05, default: 0.1 },
      { key: "longPct", label: "Long Fraction", min: 0.05, max: 0.5, step: 0.05, default: 0.1 },
      { key: "shortPct", label: "Short Fraction", min: 0.05, max: 0.5, step: 0.05, default: 0.1 },
      { key: "minDailyVolume", label: "Min 30d Volume", min: 0, max: 100_000_000, step: 5_000_000, default: 10_000_000, unit: "$" },
      { key: "costBps", label: "Transaction Cost", min: 0, max: 100, step: 1, default: 10, unit: "bps" },
      { key: "seed", label: "Random Seed", min: 1, max: 999, step: 1, default: 42 },
    ],
    run: (p) => backtestCryptoMomentumSynthetic(p),
  },
  {
    id: "crypto-volatility",
    name: "Crypto Volatility Deciles (6-Month Cohorts)",
    description:
      "Monthly long low-volatility / short high-volatility crypto deciles from the top 20 non-stablecoin market caps, averaged over six overlapping monthly cohorts.",
    params: [
      { key: "months", label: "History", min: 24, max: 120, step: 6, default: 72, unit: "months" },
      { key: "universeSize", label: "Universe Size", min: MIN_SYNTH_COINS, max: MAX_SYNTH_COINS, step: 1, default: 40, unit: "coins" },
      { key: "topN", label: "Top-N Market Cap", min: MIN_VOL_UNIVERSE, max: 50, step: 1, default: 20, unit: "coins" },
      { key: "volLookbackDays", label: "Volatility Lookback", min: 30, max: 250, step: 1, default: 126, unit: "days" },
      { key: "holdingMonths", label: "Cohort Holding", min: 1, max: 12, step: 1, default: 6, unit: "months" },
      { key: "longPct", label: "Long Decile Fraction", min: 0.05, max: 0.5, step: 0.05, default: 0.1 },
      { key: "shortPct", label: "Short Decile Fraction", min: 0.05, max: 0.5, step: 0.05, default: 0.1 },
      { key: "minDailyVolume", label: "Min 30d Volume", min: 0, max: 100_000_000, step: 5_000_000, default: 10_000_000, unit: "$" },
      { key: "costBps", label: "Transaction Cost", min: 0, max: 100, step: 1, default: 10, unit: "bps" },
      { key: "seed", label: "Random Seed", min: 1, max: 999, step: 1, default: 42 },
    ],
    run: (p) => backtestCryptoVolatilitySynthetic(p),
  },
];
