"""Read-only MT5 diagnostic for Windows. Prints real terminal data or the real error.

Usage (from the repository root):
    .\\.venv\\Scripts\\python.exe mt5-bridge\\check_connection.py [--json] [--symbols EURUSD,GBPUSD]

It never places, modifies or closes orders and never logs in with stored credentials.
Exit code 0 only when the terminal is connected and every enabled symbol returned usable data.
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from bridge_service import Mt5Service  # noqa: E402
from mt5_connection import Mt5Connection, Mt5ConnectionError  # noqa: E402
from symbols import allowed_symbols  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser(description="Read-only MT5 connection check")
    parser.add_argument("--json", action="store_true", help="print the full JSON report")
    parser.add_argument("--symbols", default="", help="comma-separated; defaults to MT5_ALLOWED_SYMBOLS")
    args = parser.parse_args()
    logging.basicConfig(level=logging.WARNING, stream=sys.stderr)
    if args.symbols:
        os.environ["MT5_ALLOWED_SYMBOLS"] = args.symbols
    symbols = list(allowed_symbols())

    conn = Mt5Connection()
    service = Mt5Service(conn)
    report: dict = {"health": service.health()}
    ok = bool(report["health"].get("connected"))
    try:
        if ok:
            report["account"] = service.account_snapshot()
            report["positions"] = service.open_positions()
            report["symbols"] = {}
            for symbol in symbols:
                entry: dict = {}
                try:
                    entry["specs"] = service.symbol_specs(symbol)
                    entry["tick"] = service.tick(symbol)
                    for tf in ("H4", "H1", "M15"):
                        data = service.closed_candles(symbol, tf, 50)
                        entry[tf] = {"quality": data["quality"], "last_3": data["candles"][-3:]}
                    if not entry["specs"]["eligible_for_trade_analysis"]:
                        ok = False
                except (RuntimeError, ValueError, Mt5ConnectionError) as exc:
                    entry["error"] = str(exc)
                    ok = False
                report["symbols"][symbol] = entry
    finally:
        conn.shutdown()

    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False, default=str))
        return 0 if ok else 1

    h = report["health"]
    print("== MT5 READ-ONLY CHECK ==")
    if not h.get("connected"):
        print(f"[FAIL] Not connected: {h.get('error')}")
        return 1
    acc = h["account"]
    print(f"[OK] Terminal {h['terminal']['name']} build {h['terminal']['build']}, "
          f"ping {h['terminal']['ping_last_ms']} ms")
    print(f"[OK] Broker {acc['broker']} | server {acc['server']} | currency {acc['currency']} | "
          f"type {acc['account_type'].upper()}")
    if acc["account_type"] == "real":
        print("[WARN] This is a REAL account. Use a demo account for testing.")
    a = report["account"]
    print(f"     Balance {a['balance']} | Equity {a['equity']} | Margin {a['margin']} | "
          f"Free {a['margin_free']} | Level {a['margin_level_pct']}")
    p = report["positions"]
    print(f"[OK] Open positions: {p['count']} (known risk {p['total_known_risk']:.2f}, "
          f"unknown {p['unknown_risk_count']})")
    for w in p["warnings"]:
        print(f"     [WARN] {w}")
    for symbol, entry in report["symbols"].items():
        if "error" in entry:
            print(f"[FAIL] {symbol}: {entry['error']}")
            continue
        s, t = entry["specs"], entry["tick"]
        tag = "OK" if s["eligible_for_trade_analysis"] else "FAIL"
        print(f"[{tag}] {symbol}: digits {s['digits']} point {s['point']} tick_value {s['trade_tick_value']} "
              f"contract {s['trade_contract_size']} vol {s['volume_min']}-{s['volume_max']} step {s['volume_step']} "
              f"stops {s['trade_stops_level']} freeze {s['trade_freeze_level']} mode {s['trade_mode_name']}")
        for problem in s["eligibility_problems"]:
            print(f"     [WARN] {problem}")
        print(f"     tick bid {t.get('bid')} ask {t.get('ask')} spread {t.get('spread_points')} pts "
              f"time {t.get('time_utc')} fresh={t.get('fresh')} {t.get('problems') or ''}")
        for tf in ("H4", "H1", "M15"):
            q = entry[tf]["quality"]
            status = "OK" if q["valid"] and not q["stale"] else ("STALE" if q["valid"] else "FAIL")
            print(f"     [{status}] {tf}: {q['closed_count']} closed, last close {q['last_closed_close_utc']}, "
                  f"missing {q['missing_bars_intraweek']}, errors {q['errors']} warnings {q['warnings']}")
    print("RESULT:", "PASS" if ok else "FAIL (see above)")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
