import { NextRequest, NextResponse } from "next/server";
import { runCryptoCsvBacktest } from "@/lib/crypto-backtest";

export const dynamic = "force-dynamic";

// POST /api/backtest-crypto
// Body: { strategyId: "crypto-momentum" | "crypto-volatility", csv: string, params?: Record<string, number>, initialCapital?: number }
// CSV columns: date,symbol,close,market_cap,volume_usd (last two optional for crypto-volatility).
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { strategyId, csv, params = {}, initialCapital } = body as {
      strategyId?: string;
      csv?: string;
      params?: Record<string, number>;
      initialCapital?: number;
    };
    if (strategyId !== "crypto-momentum" && strategyId !== "crypto-volatility") {
      return NextResponse.json(
        { error: "strategyId must be crypto-momentum or crypto-volatility" },
        { status: 400 },
      );
    }
    if (typeof csv !== "string" || csv.trim() === "") {
      return NextResponse.json({ error: "csv is required" }, { status: 400 });
    }
    const result = runCryptoCsvBacktest(strategyId, csv, params ?? {}, initialCapital);
    return NextResponse.json(result);
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Crypto backtest failed" }, { status: 400 });
  }
}
