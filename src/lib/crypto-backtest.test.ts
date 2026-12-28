import { describe, it, expect } from "vitest";
import {
  STABLECOINS,
  parseCryptoCsv,
  buildCryptoPanel,
  monthlyVol,
  monthlySma,
  selectMomentumWeights,
  selectVolatilityCohort,
  runCryptoMomentum,
  runCryptoVolatility,
  generateCryptoUniverse,
  computeCryptoSeriesStats,
  runCryptoCsvBacktest,
  backtestCryptoMomentumSynthetic,
  backtestCryptoVolatilitySynthetic,
  CRYPTO_MOMENTUM_DEFAULTS,
  CRYPTO_VOLATILITY_DEFAULTS,
  CRYPTO_BACKTEST_STRATEGIES,
  type CryptoCandle,
  type MomentumRules,
  type VolatilityRules,
} from "@/lib/crypto-backtest";
import { BACKTEST_STRATEGIES, getBacktestDef } from "@/lib/backtest-engine";

// ---------- Fixtures ----------

interface SeriesSpec {
  symbol: string;
  dailyDrift: number;
  cap: number;
  months: number;
  volume?: number;
  noise?: number;
  skipMonth?: number;
  noiseAfterDay?: number;
  lateNoise?: number;
}

/** Daily candles for one symbol with a constant daily drift and alternating +/- noise. */
function seriesFromSpec(spec: SeriesSpec, year = 2020): CryptoCandle[] {
  const out: CryptoCandle[] = [];
  const noise = spec.noise ?? 0.0002;
  const volume = spec.volume ?? 50_000_000;
  let price = 100;
  let cap = spec.cap;
  let dayCounter = 0;
  for (let m = 0; m < spec.months; m++) {
    const y = year + Math.floor(m / 12);
    const month = (m % 12) + 1;
    const daysInMonth = new Date(Date.UTC(y, month, 0)).getUTCDate();
    for (let d = 1; d <= daysInMonth; d++) {
      const date = `${y}-${String(month).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      const dayNoise =
        spec.noiseAfterDay != null && dayCounter >= spec.noiseAfterDay ? spec.lateNoise ?? noise : noise;
      const shock = dayCounter % 2 === 0 ? dayNoise : -dayNoise;
      price *= 1 + spec.dailyDrift + shock;
      cap *= 1 + spec.dailyDrift;
      dayCounter++;
      if (spec.skipMonth === m) continue;
      out.push({ date, symbol: spec.symbol, close: price, marketCap: cap, volumeUsd: volume });
    }
  }
  return out;
}

function monthlyCloseMap(candles: CryptoCandle[]): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const c of candles) {
    const m = c.date.slice(0, 7);
    let series = out.get(c.symbol);
    if (!series) {
      series = new Map();
      out.set(c.symbol, series);
    }
    series.set(m, c.close);
  }
  return out;
}

function monthReturn(closes: Map<string, Map<string, number>>, symbol: string, from: string, to: string): number {
  return closes.get(symbol)!.get(to)! / closes.get(symbol)!.get(from)! - 1;
}

function momentumFixture(opts: { months?: number; skipBtcMonth?: number; omitBtc?: boolean } = {}): CryptoCandle[] {
  const months = opts.months ?? 12;
  const specs: SeriesSpec[] = [
    { symbol: "BTC", dailyDrift: 0.003, cap: 1e12, months, skipMonth: opts.skipBtcMonth },
    { symbol: "ETH", dailyDrift: 0.002, cap: 8e11, months },
    { symbol: "SOL", dailyDrift: 0.001, cap: 6e11, months },
    { symbol: "ADA", dailyDrift: 0.0005, cap: 5e11, months },
    { symbol: "XRP", dailyDrift: -0.0005, cap: 4e11, months },
    { symbol: "DOGE", dailyDrift: -0.001, cap: 3e11, months },
    { symbol: "DOT", dailyDrift: -0.002, cap: 2e11, months },
    { symbol: "LINK", dailyDrift: -0.003, cap: 1e11, months },
    // High-cap stablecoin: must not consume a top-N slot.
    { symbol: "USDT", dailyDrift: 0, cap: 1e15, months, noise: 0.000001, volume: 9e9 },
  ];
  return specs.filter((s) => !(opts.omitBtc && s.symbol === "BTC")).flatMap((s) => seriesFromSpec(s));
}

const MOMENTUM_RULES: MomentumRules = {
  topN: 8,
  longPct: 0.25,
  shortPct: 0.25,
  minDailyVolume: 1_000_000,
  volExcludePct: 0,
};

const MOMENTUM_TEST_PARAMS = {
  ...CRYPTO_MOMENTUM_DEFAULTS,
  ...MOMENTUM_RULES,
  formationMonths: 3,
  skipMonths: 1,
  volLookbackDays: 30,
  costBps: 10,
};

function volatilityCandles(months = 12): CryptoCandle[] {
  const out: CryptoCandle[] = [];
  for (let i = 1; i <= 20; i++) {
    out.push(
      ...seriesFromSpec({
        symbol: `V${String(i).padStart(2, "0")}`,
        dailyDrift: 0,
        cap: (21 - i) * 1e10,
        months,
        noise: 0.0005 * i,
      }),
    );
  }
  for (const [idx, symbol] of ["USDT", "USDC"].entries()) {
    out.push(
      ...seriesFromSpec({
        symbol,
        dailyDrift: 0,
        cap: 1e15 / (idx + 1),
        months,
        noise: 0.00001,
        volume: 1e9,
      }),
    );
  }
  return out;
}

const VOL_RULES: VolatilityRules = {
  topN: 20,
  longPct: 0.1,
  shortPct: 0.1,
  minDailyVolume: 10_000_000,
};

// ---------- CSV parsing ----------

describe("parseCryptoCsv", () => {
  it("parses valid rows, normalizes symbols, and keeps the last duplicate", () => {
    const csv = [
      "date,symbol,close,market_cap,volume_usd",
      "2020-01-01,BTC,100,1000000,50000",
      "2020-01-02,btc,101,1100000,60000",
      "2020-01-02,BTC,102,1200000,70000",
      "2020-01-03,ETH,200,500000,40000",
    ].join("\r\n");
    const parsed = parseCryptoCsv(csv);
    expect(parsed.skipped).toBe(0);
    expect(parsed.hasMarketCap).toBe(true);
    expect(parsed.hasVolume).toBe(true);
    expect(parsed.candles).toHaveLength(3);
    const btcJan2 = parsed.candles.filter((c) => c.symbol === "BTC" && c.date === "2020-01-02");
    expect(btcJan2).toHaveLength(1);
    expect(btcJan2[0].close).toBe(102);
    expect(btcJan2[0].marketCap).toBe(1200000);
  });

  it("skips malformed rows and counts them", () => {
    const csv = [
      "\uFEFFdate,symbol,close",
      "2020-01-01,BTC,100",
      "not-a-date,BTC,100",
      "2020-02-30,BTC,100",
      "2020-01-02,,100",
      "2020-01-03,BTC,-5",
      "2020-01-04,ETH,abc",
      "2020-01-05,ETH,200",
    ].join("\n");
    const parsed = parseCryptoCsv(csv);
    expect(parsed.candles).toHaveLength(2);
    expect(parsed.skipped).toBe(5);
    expect(parsed.hasMarketCap).toBe(false);
    expect(parsed.hasVolume).toBe(false);
  });

  it("supports quoted CSV fields", () => {
    const parsed = parseCryptoCsv('date,symbol,close\n"2020-01-01","BTC","100"\n');
    expect(parsed.candles[0]).toMatchObject({ date: "2020-01-01", symbol: "BTC", close: 100 });
  });

  it("throws on empty input, missing columns, or no valid rows", () => {
    expect(() => parseCryptoCsv("")).toThrow(/empty/i);
    expect(() => parseCryptoCsv("date,symbol\n2020-01-01,BTC")).toThrow(/close/);
    expect(() => parseCryptoCsv("date,symbol,close\nbad,BTC,abc")).toThrow(/no valid rows/i);
  });
});

// ---------- Monthly panel helpers ----------

describe("monthly panel", () => {
  it("snapshots month-end values and computes point-in-time volatility", () => {
    const candles = seriesFromSpec({ symbol: "BTC", dailyDrift: 0, cap: 1e12, months: 2, noise: 0.0001 });
    const panel = buildCryptoPanel(candles);
    expect(panel.months).toEqual(["2020-01", "2020-02"]);
    expect(panel.close.get("BTC")![0]).toBe(candles[30].close);
    expect(panel.close.get("BTC")![1]).toBe(candles[59].close);

    // January has 31 candles, so its month-end has 30 returns and a full 30-return window.
    const vol = monthlyVol(panel, 30).get("BTC")!;
    expect(vol[0]).not.toBeNull();
    expect(vol[1]).not.toBeNull();
    const slowVol = monthlyVol(panel, 31).get("BTC")!;
    expect(slowVol[0]).toBeNull();
    expect(slowVol[1]).not.toBeNull();
  });

  it("computes annualized sample std * sqrt(365) matching pandas rolling().std()", () => {
    const rows = [
      [100, "2020-01-01"],
      [110, "2020-01-02"],
      [99, "2020-01-03"],
      [108.9, "2020-01-04"],
    ] as const;
    const candles: CryptoCandle[] = rows.map(([close, date]) => ({
      date,
      symbol: "X",
      close,
      marketCap: null,
      volumeUsd: null,
    }));
    const panel = buildCryptoPanel(candles);
    // Returns are +0.1, -0.1, +0.1. At index 3 with lookback 2 the window is [-0.1, +0.1]:
    // sample std = sqrt(((-0.1)^2 + 0.1^2) / 1) = sqrt(0.02).
    const vol = monthlyVol(panel, 2).get("X")!;
    expect(vol[0]).toBeCloseTo(Math.sqrt(0.02) * Math.sqrt(365), 10);
  });

  it("computes rolling SMA snapshots", () => {
    const candles: CryptoCandle[] = [
      { date: "2020-01-01", symbol: "X", close: 100, marketCap: null, volumeUsd: null },
      { date: "2020-01-02", symbol: "X", close: 110, marketCap: null, volumeUsd: null },
      { date: "2020-01-03", symbol: "X", close: 120, marketCap: null, volumeUsd: null },
    ];
    const panel = buildCryptoPanel(candles);
    expect(monthlySma(panel, "X", 2)).toEqual([115]);
    expect(monthlySma(panel, "X", 4)).toEqual([null]);
    expect(monthlySma(panel, "MISSING", 2)).toBeNull();
  });

  it("handles 31/30-day months and pads missing months with null", () => {
    const candles: CryptoCandle[] = [
      { date: "2020-01-31", symbol: "A", close: 10, marketCap: 100, volumeUsd: 500 },
      { date: "2020-03-31", symbol: "A", close: 12, marketCap: 120, volumeUsd: 500 },
    ];
    const panel = buildCryptoPanel(candles);
    expect(panel.months).toEqual(["2020-01", "2020-02", "2020-03"]);
    expect(panel.monthEndDates).toEqual(["2020-01-31", "2020-02-29", "2020-03-31"]);
    expect(panel.close.get("A")).toEqual([10, null, 12]);
    expect(panel.hasMarketCap).toBe(true);
    expect(panel.hasVolume).toBe(true);
  });
});

// ---------- Momentum selection ----------

describe("selectMomentumWeights", () => {
  const rules = { topN: 5, longPct: 0.2, shortPct: 0.2, minDailyVolume: 10_000_000, volExcludePct: 0 };

  function baseInput() {
    return {
      marketCap: { USDT: 1e15, A: 9, B: 8, C: 7, D: 6, E: 5 } as Record<string, number | null>,
      momentum: { USDT: 50, A: 0.1, B: 0.2, C: 0.3, D: 0.4, E: 0.5 } as Record<string, number | null>,
      volatility: { USDT: 0.001, A: 0.5, B: 0.5, C: 0.5, D: 0.5, E: 0.5 } as Record<string, number | null>,
      liquidity: { USDT: 1e9, A: 2e7, B: 2e7, C: 2e7, D: 2e7, E: 2e7 } as Record<string, number | null>,
      btcPrice: 100,
      btcSma: 90,
    };
  }

  it("excludes stablecoins before the top-N market-cap cut (issue #13 bias fix)", () => {
    const w = selectMomentumWeights(baseInput(), rules);
    expect(w.longOnly).toEqual({ E: 1 });
    expect(w.longShort).toEqual({ E: 0.5, A: -0.5 });
  });

  it("returns empty weights when BTC is not above its 200-day SMA", () => {
    expect(selectMomentumWeights({ ...baseInput(), btcPrice: 90, btcSma: 90 }, rules)).toEqual({ longOnly: {}, longShort: {} });
    expect(selectMomentumWeights({ ...baseInput(), btcPrice: 89.99 }, rules)).toEqual({ longOnly: {}, longShort: {} });
    expect(selectMomentumWeights({ ...baseInput(), btcPrice: null, btcSma: 90 }, rules)).toEqual({ longOnly: {}, longShort: {} });
    expect(selectMomentumWeights({ ...baseInput(), btcPrice: 100, btcSma: null }, rules)).toEqual({ longOnly: {}, longShort: {} });
  });

  it("removes the highest-volatility decile before ranking", () => {
    const input = baseInput();
    input.volatility = { USDT: 0.001, A: 0.5, B: 0.5, C: 0.5, D: 0.1, E: 0.4 };
    input.momentum = { USDT: 50, A: 0.9, B: 0.1, C: 0.2, D: 0.5, E: 0.4 };
    const w = selectMomentumWeights(input, { ...rules, volExcludePct: 0.2 });
    // A has the top momentum but the highest volatility and is excluded (1 of 5 => ceil(0.2*5)=1).
    expect(Object.keys(w.longShort)).not.toContain("A");
    // Eligible B,C,D,E => k=1; risk-adjusted scores: D=5, E=1, C=0.4, B=0.2 -> winner D, loser B.
    expect(w.longOnly).toEqual({ D: 1 });
    expect(w.longShort).toEqual({ D: 0.5, B: -0.5 });
  });

  it("ranks by momentum divided by volatility, not raw momentum", () => {
    const input = baseInput();
    input.marketCap = { A: 9, B: 8, C: 7, D: 6 };
    input.momentum = { A: 0.5, B: 0.3, C: 0.2, D: 0.1 };
    input.volatility = { A: 0.5, B: 0.2, C: 0.2, D: 0.2 };
    input.liquidity = { A: 2e7, B: 2e7, C: 2e7, D: 2e7 };
    const w = selectMomentumWeights(input, { ...rules, topN: 4, longPct: 0.25, shortPct: 0.25 });
    // Scores: B=1.5, A=1.0, C=1.0, D=0.5 => B wins, D loses.
    expect(w.longOnly).toEqual({ B: 1 });
    expect(w.longShort).toEqual({ B: 0.5, D: -0.5 });
  });

  it("requires liquidity, valid momentum/vol, and at least 4 eligible names", () => {
    const input = baseInput();
    input.liquidity.A = 9_999_999;
    const w = selectMomentumWeights(input, { ...rules, topN: 8 });
    expect(Object.keys(w.longShort)).not.toContain("A");
    // Only B,C,D,E valid => k=ceil(0.2*4)=1 -> E wins, B loses.
    expect(w.longOnly).toEqual({ E: 1 });

    input.liquidity.B = null;
    expect(selectMomentumWeights(input, { ...rules, topN: 8 })).toEqual({ longOnly: {}, longShort: {} });

    const noVol = baseInput();
    noVol.volatility.C = 0;
    expect(Object.keys(selectMomentumWeights(noVol, { ...rules, topN: 8 }).longShort)).not.toContain("C");
  });

  it("handles non-finite inputs defensively", () => {
    const input = baseInput();
    input.marketCap.E = NaN;
    input.momentum.D = Infinity;
    const w = selectMomentumWeights(input, { ...rules, topN: 8, longPct: 0.25, shortPct: 0.25 });
    expect(Object.keys(w.longShort)).not.toContain("E");
    expect(Object.keys(w.longShort)).not.toContain("D");
  });
});

// ---------- Volatility selection ----------

describe("selectVolatilityCohort", () => {
  function volInput(n = 25) {
    const volatility: Record<string, number | null> = {};
    const marketCap: Record<string, number | null> = {};
    const liquidity: Record<string, number | null> = {};
    for (let i = 1; i <= n; i++) {
      const s = `C${String(i).padStart(2, "0")}`;
      volatility[s] = i * 0.1;
      marketCap[s] = (n + 1 - i) * 1e9;
      liquidity[s] = 50_000_000;
    }
    volatility.USDT = 0.0001;
    marketCap.USDT = 1e15;
    liquidity.USDT = 1e12;
    return { volatility, marketCap, liquidity };
  }

  it("selects the top-N non-stablecoin market caps and 10% low/high volatility deciles", () => {
    const input = volInput(25);
    const cohort = selectVolatilityCohort(input, VOL_RULES);
    expect(cohort).not.toBeNull();
    // Top 20 by cap are C01..C20 (highest caps); stablecoin excluded before the cut.
    // Their vols are 0.1..2.0, so low = C01,C02 and high = C19,C20.
    expect(cohort!.long).toEqual({ C01: 0.5, C02: 0.5 });
    expect(cohort!.short).toEqual({ C01: 0.25, C02: 0.25, C19: -0.25, C20: -0.25 });
  });

  it("excludes stablecoins from the fallback universe", () => {
    const input = volInput(25);
    const cohort = selectVolatilityCohort({ volatility: input.volatility, marketCap: null, liquidity: null }, VOL_RULES);
    expect(cohort).not.toBeNull();
    // 25 non-stablecoins => n = ceil(2.5) = 3.
    expect(Object.keys(cohort!.long).sort()).toEqual(["C01", "C02", "C03"]);
    expect(cohort!.short.USDT).toBeUndefined();
    expect(Object.keys(cohort!.short).sort()).toEqual(["C01", "C02", "C03", "C23", "C24", "C25"]);
    expect(cohort!.long.C01).toBeCloseTo(1 / 3, 12);
  });

  it("applies the liquidity filter when volume data is supplied", () => {
    const input = volInput(25);
    input.liquidity.C05 = 1_000_000; // below 10M
    // Only 19 names remain among the top-20 cap universe => no cohort.
    expect(selectVolatilityCohort(input, VOL_RULES)).toBeNull();
    // In fallback mode (no market cap), C21..C25 backfill and 24 names remain.
    const fallback = selectVolatilityCohort(
      { volatility: input.volatility, marketCap: null, liquidity: input.liquidity },
      VOL_RULES,
    );
    expect(fallback).not.toBeNull();
    // 25 - 1 illiquid = 24 names => n = ceil(2.4) = 3.
    expect(Object.keys(fallback!.long).length).toBe(3);
  });

  it("returns null for empty market-cap snapshots or fewer than 20 names", () => {
    const input = volInput(19);
    expect(selectVolatilityCohort(input, VOL_RULES)).toBeNull();
    const emptyCaps = selectVolatilityCohort({ ...input, marketCap: {} }, VOL_RULES);
    expect(emptyCaps).toBeNull();
    const withNulls = volInput(25);
    withNulls.volatility.C01 = null;
    expect(selectVolatilityCohort(withNulls, VOL_RULES)).toBeNull();
  });

  it("uses separate long/short fractions when provided", () => {
    const input = volInput(25);
    const cohort = selectVolatilityCohort(input, { ...VOL_RULES, longPct: 0.05, shortPct: 0.2 });
    // nLow = ceil(0.05*20)=1, nHigh = ceil(0.2*20)=4.
    expect(cohort!.long).toEqual({ C01: 1 });
    expect(cohort!.short).toEqual({ C01: 0.5, C17: -0.125, C18: -0.125, C19: -0.125, C20: -0.125 });
  });
});

// ---------- Momentum strategy execution ----------

describe("runCryptoMomentum", () => {
  it("produces exact 12-1 timing, weights, benchmark, and turnover costs on a deterministic fixture", () => {
    const candles = momentumFixture();
    const panel = buildCryptoPanel(candles);
    const out = runCryptoMomentum(panel, MOMENTUM_TEST_PARAMS);
    const closes = monthlyCloseMap(candles);

    // With 12 months of data, 3-month formation, 1-month skip and a 200-day SMA:
    // first tradable formation is 2020-07-31 (SMA becomes available in July), last is 2020-11-30.
    expect(out.rows).toHaveLength(5);
    expect(out.rows[0].formationDate).toBe("2020-07-31");
    expect(out.rows[0].date).toBe("2020-08-31");
    expect(out.rows[4].date).toBe("2020-12-31");

    const rBtc = monthReturn(closes, "BTC", "2020-07", "2020-08");
    const rEth = monthReturn(closes, "ETH", "2020-07", "2020-08");
    const rDot = monthReturn(closes, "DOT", "2020-07", "2020-08");
    const rLink = monthReturn(closes, "LINK", "2020-07", "2020-08");
    const cost = 0.5 * (10 / 10000); // initial long-only / L/S weights sum to 1 -> one-way turnover 0.5

    expect(out.rows[0].longOnly).toBeCloseTo(0.5 * (rBtc + rEth) - cost, 12);
    expect(out.rows[0].longShort).toBeCloseTo(0.25 * (rBtc + rEth) - 0.25 * (rDot + rLink) - cost, 12);
    expect(out.rows[0].benchmark).toBeCloseTo(rBtc, 12);
    expect(out.rows[0].turnoverLongOnly).toBeCloseTo(0.5, 12);
    expect(out.rows[0].turnoverLongShort).toBeCloseTo(0.5, 12);
    expect(out.rows[0].exposureLongOnly).toBeCloseTo(1, 12);
    expect(out.rows[0].exposureLongShort).toBeCloseTo(1, 12);

    // Same winners/losers every month, so turnover is zero after the first rebalance.
    expect(out.rows[1].turnoverLongOnly).toBeCloseTo(0, 12);
    expect(out.rows[1].turnoverLongShort).toBeCloseTo(0, 12);
    expect(out.rows[1].longOnly).toBeCloseTo(
      0.5 * (monthReturn(closes, "BTC", "2020-08", "2020-09") + monthReturn(closes, "ETH", "2020-08", "2020-09")),
      12,
    );
    expect(out.benchmarkName).toBe("BTC");
    expect(out.params.source).toBe("csv");
  });

  it("goes flat when BTC is below its 200-day SMA", () => {
    const candles = momentumFixture().map((c) =>
      c.symbol === "BTC" ? { ...c, close: c.close * Math.pow(0.99, 0) } : c,
    );
    // Rebuild BTC with a persistent downtrend instead of the uptrend fixture.
    const others = candles.filter((c) => c.symbol !== "BTC");
    const btcDown = seriesFromSpec({ symbol: "BTC", dailyDrift: -0.004, cap: 1e12, months: 12 });
    const panel = buildCryptoPanel([...others, ...btcDown]);
    const out = runCryptoMomentum(panel, MOMENTUM_TEST_PARAMS);
    expect(out.rows.length).toBeGreaterThan(0);
    for (const row of out.rows) {
      expect(row.longOnly).toBe(0);
      expect(row.longShort).toBe(0);
      expect(row.turnoverLongOnly).toBe(0);
      expect(row.exposureLongOnly).toBe(0);
      expect(row.exposureLongShort).toBe(0);
    }
  });

  it("throws instead of crashing on a missing forward return for a held name", () => {
    const candles = momentumFixture({ skipBtcMonth: 11 });
    const panel = buildCryptoPanel(candles);
    expect(() => runCryptoMomentum(panel, MOMENTUM_TEST_PARAMS)).toThrow(
      /Missing forward return for BTC at 2020-12-31/,
    );
  });

  it("requires BTC history", () => {
    const panel = buildCryptoPanel(momentumFixture({ omitBtc: true }));
    expect(() => runCryptoMomentum(panel, MOMENTUM_TEST_PARAMS)).toThrow(/BTC/);
  });

  it("skips warm-up months before formation+skip history exists", () => {
    const candles = momentumFixture({ months: 20 });
    const panel = buildCryptoPanel(candles);
    const out = runCryptoMomentum(panel, MOMENTUM_TEST_PARAMS);
    // First row formation is 2020-07-31 (6 months in) because of the 200-day SMA;
    // with a longer formation window it should shift accordingly.
    const slow = runCryptoMomentum(panel, { ...MOMENTUM_TEST_PARAMS, formationMonths: 6 });
    expect(slow.rows[0].formationDate > out.rows[0].formationDate).toBe(true);
  });
});

// ---------- Volatility strategy execution ----------

describe("runCryptoVolatility", () => {
  it("builds low-minus-high decile cohorts and charges the issue #14 turnover costs", () => {
    const candles = volatilityCandles();
    const panel = buildCryptoPanel(candles);
    const out = runCryptoVolatility(panel, { ...CRYPTO_VOLATILITY_DEFAULTS, ...VOL_RULES });
    const closes = monthlyCloseMap(candles);

    // 126 daily returns become available on 2020-05-31 (month index 4), so the first row earns June.
    expect(out.rows).toHaveLength(7);
    expect(out.rows[0].formationDate).toBe("2020-05-31");
    expect(out.rows[0].date).toBe("2020-06-30");

    const r = (s: string) => monthReturn(closes, s, "2020-05", "2020-06");
    const grossLong = 0.5 * (r("V01") + r("V02"));
    const grossShort = 0.25 * (r("V01") + r("V02")) - 0.25 * (r("V19") + r("V20"));
    expect(out.rows[0].longOnly).toBeCloseTo(grossLong - 0.5 * (10 / 10000), 12);
    expect(out.rows[0].longShort).toBeCloseTo(grossShort - 2 * 0.5 * (10 / 10000), 12);
    const symbols20 = Array.from({ length: 20 }, (_, i) => `V${String(i + 1).padStart(2, "0")}`);
    const equalWeight = symbols20.reduce((a, s) => a + monthReturn(closes, s, "2020-05", "2020-06"), 0) / 20;
    expect(out.rows[0].benchmark).toBeCloseTo(equalWeight, 12);
    expect(out.rows[0].turnoverLongOnly).toBeCloseTo(0.5, 12);
    expect(out.rows[0].turnoverLongShort).toBeCloseTo(0.5, 12);
    expect(out.rows[0].exposureLongOnly).toBeCloseTo(1, 12);
    expect(out.rows[0].exposureLongShort).toBeCloseTo(1, 12);
    expect(out.benchmarkName).toBe("Equal-weight"); // no BTC in fixture

    // No stablecoin appears in the first row's return inputs.
    const withoutStables = volatilityCandles().filter((c) => !STABLECOINS.includes(c.symbol as any));
    const outNoStables = runCryptoVolatility(buildCryptoPanel(withoutStables), { ...CRYPTO_VOLATILITY_DEFAULTS, ...VOL_RULES });
    expect(outNoStables.rows[0].longOnly).toBeCloseTo(out.rows[0].longOnly, 12);
    expect(outNoStables.rows[0].longShort).toBeCloseTo(out.rows[0].longShort, 12);
  });

  it("averages the last six cohorts equally and drops older cohorts", () => {
    // V01's volatility jumps mid-history so the low/high decile membership changes over time.
    const base = volatilityCandles(14).filter((c) => c.symbol !== "V01");
    const v01 = seriesFromSpec({
      symbol: "V01",
      dailyDrift: 0,
      cap: 20 * 1e10,
      months: 14,
      noise: 0.0005,
      noiseAfterDay: 140,
      lateNoise: 0.025,
    });
    const candles = [...base, ...v01];
    const panel = buildCryptoPanel(candles);
    const rules = { ...CRYPTO_VOLATILITY_DEFAULTS, ...VOL_RULES, costBps: 0 };
    const out = runCryptoVolatility(panel, rules);
    const volBySymbol = monthlyVol(panel, 126);
    const closes = monthlyCloseMap(candles);

    const snap = (series: Map<string, (number | null)[]>, j: number) => {
      const rec: Record<string, number | null> = {};
      for (const s of panel.symbols) rec[s] = series.get(s)?.[j] ?? null;
      return rec;
    };
    const cohorts: { long: Record<string, number>; short: Record<string, number> }[] = [];
    let rowIdx = 0;
    for (let j = 0; j < panel.months.length - 1; j++) {
      const cohort = selectVolatilityCohort(
        {
          marketCap: snap(panel.marketCap, j),
          liquidity: snap(panel.liquidity, j),
          volatility: snap(volBySymbol, j),
        },
        rules,
      );
      if (cohort) cohorts.push(cohort);
      if (cohorts.length === 0) continue;
      const active = cohorts.slice(-6);
      const average = (key: "long" | "short") => {
        const weights: Record<string, number> = {};
        for (const c of active) {
          for (const [s, w] of Object.entries(c[key])) {
            weights[s] = (weights[s] ?? 0) + w / active.length;
          }
        }
        return weights;
      };
      const longW = average("long");
      const shortW = average("short");
      const ret = (s: string) =>
        closes.get(s)!.get(panel.months[j + 1])! / closes.get(s)!.get(panel.months[j])! - 1;
      const expectedLong = Object.entries(longW).reduce((a, [s, w]) => a + w * ret(s), 0);
      const expectedShort = Object.entries(shortW).reduce((a, [s, w]) => a + w * ret(s), 0);
      const row = out.rows[rowIdx++];
      expect(row.formationDate).toBe(panel.monthEndDates[j]);
      expect(row.longOnly).toBeCloseTo(expectedLong, 12);
      expect(row.longShort).toBeCloseTo(expectedShort, 12);
    }
    expect(out.rows).toHaveLength(9);

    // A one-month holding period must differ somewhere, proving cohort weights actually changed over time.
    const oneMonth = runCryptoVolatility(panel, { ...rules, holdingMonths: 1 });
    expect(oneMonth.rows.some((r, i) => Math.abs(r.longShort - out.rows[i].longShort) > 1e-9)).toBe(true);
  });

  it("handles a close-only panel with stablecoins present", () => {
    const candles = volatilityCandles(14).map((c) => ({ ...c, marketCap: null, volumeUsd: null }));
    const panel = buildCryptoPanel(candles);
    expect(panel.hasMarketCap).toBe(false);
    expect(panel.hasVolume).toBe(false);
    const out = runCryptoVolatility(panel, { ...CRYPTO_VOLATILITY_DEFAULTS, ...VOL_RULES, costBps: 0 });
    const closes = monthlyCloseMap(candles);
    // Fallback universe is 22 symbols minus 2 stablecoins = 20 names; deciles are V01,V02 / V19,V20.
    const r = (s: string) => monthReturn(closes, s, "2020-05", "2020-06");
    expect(out.rows[0].formationDate).toBe("2020-05-31");
    expect(out.rows[0].longOnly).toBeCloseTo(0.5 * (r("V01") + r("V02")), 12);
    expect(out.rows[0].longShort).toBeCloseTo(0.25 * (r("V01") + r("V02")) - 0.25 * (r("V19") + r("V20")), 12);
  });
});

// ---------- Statistics & adapter ----------

describe("computeCryptoSeriesStats", () => {
  it("computes monthly CAGR, volatility, Sharpe, drawdown, win rate and turnover", () => {
    const returns = [0.1, -0.05, 0.02];
    const stats = computeCryptoSeriesStats(returns, [0.5, 0, 0.2]);
    const equity = [1.1, 1.1 * 0.95, 1.1 * 0.95 * 1.02];
    const finalEq = equity[2];
    const mean = returns.reduce((a, b) => a + b, 0) / 3;
    const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / 2;
    const std = Math.sqrt(variance);
    expect(stats.cagr).toBeCloseTo(Math.pow(finalEq, 12 / 3) - 1, 12);
    expect(stats.annualVolatility).toBeCloseTo(std * Math.sqrt(12), 12);
    expect(stats.sharpe).toBeCloseTo((mean / std) * Math.sqrt(12), 12);
    expect(stats.maxDrawdown).toBeCloseTo(1 - equity[1] / equity[0], 12);
    expect(stats.winRate).toBeCloseTo(2 / 3, 12);
    expect(stats.monthlyObservations).toBe(3);
    expect(stats.avgTurnover).toBeCloseTo(0.7 / 3, 12);
  });

  it("returns zero stats for no observations and handles total loss", () => {
    expect(computeCryptoSeriesStats([])).toEqual({
      cagr: 0,
      annualVolatility: 0,
      sharpe: 0,
      maxDrawdown: 0,
      winRate: 0,
      monthlyObservations: 0,
      avgTurnover: 0,
    });
    const wiped = computeCryptoSeriesStats([-1.2]);
    expect(wiped.cagr).toBe(-1);
    expect(Number.isFinite(wiped.sharpe)).toBe(true);
  });
});

describe("synthetic universe & Backtest Lab integration", () => {
  it("generates deterministic multi-asset data with BTC and stablecoins", () => {
    const a = generateCryptoUniverse({ months: 12, coins: 26, seed: 7 });
    const b = generateCryptoUniverse({ months: 12, coins: 26, seed: 7 });
    expect(a).toEqual(b);
    const symbols = new Set(a.map((c) => c.symbol));
    expect(symbols.has("BTC")).toBe(true);
    expect(symbols.has("USDT")).toBe(true);
    expect(a.every((c) => c.close > 0 && c.date >= "2016-01-01")).toBe(true);
    const c = generateCryptoUniverse({ months: 12, coins: 26, seed: 8 });
    expect(c.find((r) => r.symbol === "BTC")!.close).not.toBe(a.find((r) => r.symbol === "BTC")!.close);
  });

  it("runs the synthetic momentum backtest end-to-end through the registry", () => {
    const def = getBacktestDef("crypto-momentum");
    expect(def).toBeDefined();
    expect(BACKTEST_STRATEGIES.map((s) => s.id)).toContain("crypto-momentum");
    const result = def!.run({ months: 36, universeSize: 30, seed: 42 });
    expect(result.strategyId).toBe("crypto-momentum");
    expect(result.variants).toHaveLength(2);
    expect(result.variants!.map((v) => v.id)).toEqual(["long-only", "long-short"]);
    expect(result.equity[0].equity).toBe(100000);
    const obs = result.params.observations as number;
    expect(obs).toBeGreaterThan(0);
    expect(result.equity).toHaveLength(obs + 1);
    expect(result.variants![1].equity).toHaveLength(obs + 1);
    expect(result.signals).toHaveLength(obs);
    expect(Object.values(result.metrics).every((v) => Number.isFinite(v))).toBe(true);
    expect(Object.values(result.variants![1].metrics).every((v) => Number.isFinite(v))).toBe(true);

    const again = backtestCryptoMomentumSynthetic({ months: 36, universeSize: 30, seed: 42 });
    expect(again.metrics).toEqual(result.metrics);
    expect(again.variants).toEqual(result.variants);
  });

  it("runs the synthetic volatility backtest end-to-end through the registry", () => {
    const def = getBacktestDef("crypto-volatility");
    expect(def).toBeDefined();
    const result = def!.run({ months: 36, universeSize: 30, seed: 42 });
    expect(result.strategyId).toBe("crypto-volatility");
    expect(result.variants).toHaveLength(2);
    expect(result.equity[0].equity).toBe(100000);
    expect(Number(result.params.observations)).toBeGreaterThan(0);
    expect(Object.values(result.metrics).every((v) => Number.isFinite(v))).toBe(true);
    const again = backtestCryptoVolatilitySynthetic({ months: 36, universeSize: 30, seed: 42 });
    expect(again.metrics).toEqual(result.metrics);
  });

  it("sanitizes bad params and still returns a valid result", () => {
    const result = backtestCryptoMomentumSynthetic({
      months: NaN,
      universeSize: -10,
      seed: 0,
      topN: -1,
      costBps: Number.POSITIVE_INFINITY,
    });
    expect(result.strategyId).toBe("crypto-momentum");
    expect(Object.values(result.metrics).every((v) => Number.isFinite(v))).toBe(true);
    expect(result.equity.length).toBeGreaterThan(1);
  });

  it("exposes both crypto definitions with unique ids and slider params inside bounds", () => {
    const ids = BACKTEST_STRATEGIES.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(CRYPTO_BACKTEST_STRATEGIES.map((s) => s.id)).toEqual(["crypto-momentum", "crypto-volatility"]);
    for (const def of CRYPTO_BACKTEST_STRATEGIES) {
      expect(def.params.length).toBeGreaterThan(0);
      for (const p of def.params) {
        expect(p.default).toBeGreaterThanOrEqual(p.min);
        expect(p.default).toBeLessThanOrEqual(p.max);
      }
    }
  });
});

// ---------- CSV end-to-end ----------

function toCsv(candles: CryptoCandle[], columns: ("date" | "symbol" | "close" | "market_cap" | "volume_usd")[]): string {
  const lines = [columns.join(",")];
  for (const c of candles) {
    lines.push(
      columns
        .map((col) => {
          if (col === "market_cap") return c.marketCap ?? "";
          if (col === "volume_usd") return c.volumeUsd ?? "";
          return String(c[col]);
        })
        .join(","),
    );
  }
  return lines.join("\n");
}

describe("runCryptoCsvBacktest", () => {
  it("runs momentum from CSV and matches the in-memory result", () => {
    const csv = toCsv(momentumFixture(), ["date", "symbol", "close", "market_cap", "volume_usd"]);
    const result = runCryptoCsvBacktest("crypto-momentum", csv, MOMENTUM_TEST_PARAMS, 250000);
    expect(result.strategyId).toBe("crypto-momentum");
    expect(result.params.source).toBe("csv");
    expect(result.params.observations).toBe(5);
    expect(result.equity[0].equity).toBe(250000);
    expect(result.equity[result.equity.length - 1].equity).toBeCloseTo(
      250000 * (1 + result.metrics.totalReturn),
      6,
    );
    expect(result.variants).toHaveLength(2);
  });

  it("rejects momentum CSV without market_cap/volume_usd columns", () => {
    const csv = toCsv(momentumFixture(), ["date", "symbol", "close"]);
    expect(() => runCryptoCsvBacktest("crypto-momentum", csv, MOMENTUM_TEST_PARAMS)).toThrow(
      /market_cap and volume_usd/,
    );
  });

  it("runs volatility from a close-only CSV using the fallback universe", () => {
    const csv = toCsv(volatilityCandles(), ["date", "symbol", "close"]);
    const result = runCryptoCsvBacktest("crypto-volatility", csv, {});
    expect(result.strategyId).toBe("crypto-volatility");
    expect(result.params.observations).toBe(7);
    expect(result.variants![0].metrics.totalReturn).toBeCloseTo(result.metrics.totalReturn, 12);
    expect(Object.values(result.metrics).every((v) => Number.isFinite(v))).toBe(true);
  });

  it("handles invalid CSV and unknown strategy ids with clear errors", () => {
    expect(() => runCryptoCsvBacktest("crypto-volatility", "date,symbol\n2020-01-01,BTC")).toThrow(/close/);
    expect(() =>
      runCryptoCsvBacktest("bogus" as any, "date,symbol,close\n2020-01-01,BTC,100", {}),
    ).toThrow(/Unknown crypto strategy/);
  });

  it("returns a flat, safe result when parameters produce no tradable months", () => {
    const csv = toCsv(volatilityCandles(4), ["date", "symbol", "close"]);
    const result = runCryptoCsvBacktest("crypto-volatility", csv, {}, 100000);
    expect(result.params.observations).toBe(0);
    expect(result.equity).toEqual([{ t: 0, date: "", equity: 100000, benchmark: 100000, position: 0 }]);
    expect(result.variants).toHaveLength(2);
    expect(result.metrics.totalReturn).toBe(0);
  });
});
