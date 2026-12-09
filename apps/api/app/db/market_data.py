"""
Port of lib/db/marketData.ts — instrument upsert, reading persisted bars,
appending new ones.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime

from .client import get_pool
from ..schemas import OHLCVBar


def _parse_ts(ts: str) -> datetime:
    return datetime.fromisoformat(ts.replace("Z", "+00:00"))


async def get_or_create_instrument(symbol: str, exchange: str = "NSE", instrument_type: str = "EQUITY") -> str:
    pool = await get_pool()
    row = await pool.fetchrow(
        """
        INSERT INTO market_instruments (symbol, exchange, instrument_type)
        VALUES ($1, $2, $3)
        ON CONFLICT (symbol, exchange) DO UPDATE SET symbol = EXCLUDED.symbol
        RETURNING id
        """,
        symbol,
        exchange,
        instrument_type,
    )
    return str(row["id"])


async def get_recent_bars(instrument_id: str, limit: int, timeframe: str = "1d") -> list[OHLCVBar]:
    pool = await get_pool()
    rows = await pool.fetch(
        """
        SELECT ts, open, high, low, close, volume FROM market_data
        WHERE instrument_id = $1 AND timeframe = $2
        ORDER BY ts DESC LIMIT $3
        """,
        instrument_id,
        timeframe,
        limit,
    )
    return _rows_to_bars(rows)


def _rows_to_bars(rows) -> list[OHLCVBar]:
    """Rows arrive newest-first (ORDER BY ts DESC LIMIT n); the indicator engine wants oldest-to-newest."""
    bars = [
        OHLCVBar(
            timestamp=r["ts"].isoformat().replace("+00:00", "Z"),
            open=float(r["open"]),
            high=float(r["high"]),
            low=float(r["low"]),
            close=float(r["close"]),
            volume=float(r["volume"]),
        )
        for r in rows
    ]
    return list(reversed(bars))


async def insert_bars(
    instrument_id: str, bars: list[OHLCVBar], timeframe: str = "1d", source: str = "synthetic-demo"
) -> None:
    if not bars:
        return
    pool = await get_pool()
    # data_mode is left to its schema default ('demo') — accurate, since
    # this is still synthetic data, not a real vendor feed.
    await pool.executemany(
        """
        INSERT INTO market_data (instrument_id, ts, open, high, low, close, volume, timeframe, source)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        """,
        [
            (
                instrument_id,
                _parse_ts(bar.timestamp),
                bar.open,
                bar.high,
                bar.low,
                bar.close,
                bar.volume,
                timeframe,
                source,
            )
            for bar in bars
        ],
    )


async def replace_demo_bars_if_needed(
    instrument_id: str,
    make_bars: Callable[[], list[OHLCVBar]],
    *,
    needed: int,
    is_stale: Callable[[str], bool],
    timeframe: str = "1d",
    source: str = "synthetic-demo",
) -> tuple[list[OHLCVBar], bool]:
    """
    Make sure the stored bars for an instrument are complete and current; return `(bars, refreshed)`.

    Defect 19: bars used to be persisted once and returned forever, so every symbol read "stale"
    from the second day on, and a partial series (fewer than `needed` bars) had a whole new
    series appended to it -- mixing two differently-timestamped series into one.

    Now, if the newest `needed` bars are missing, too few, or stale, the instrument's *demo* bars
    are REPLACED with a freshly generated series, in one transaction:

    * Only `data_mode = 'demo'` rows are deleted. Bars from a real vendor feed (P7: 'paper' /
      'live') are never touched -- this function must not be able to erase real data.
    * A per-instrument advisory lock serialises concurrent refreshes, and the check is repeated
      *inside* the lock: of N simultaneous requests for a stale symbol exactly one writes, and
      the rest read what it wrote -- so the series cannot end up duplicated (market_data has no
      unique key until the P7 adapters land, so nothing else would stop that).
    * `make_bars` is only called when a refresh is actually needed.
    """
    pool = await get_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            await conn.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
                f"market_data:{instrument_id}:{timeframe}",
            )
            rows = await conn.fetch(
                """
                SELECT ts, open, high, low, close, volume FROM market_data
                WHERE instrument_id = $1 AND timeframe = $2
                ORDER BY ts DESC LIMIT $3
                """,
                instrument_id,
                timeframe,
                needed,
            )
            current = _rows_to_bars(rows)
            if len(current) >= needed and not is_stale(current[-1].timestamp):
                return current, False

            fresh = make_bars()
            await conn.execute(
                "DELETE FROM market_data WHERE instrument_id = $1 AND timeframe = $2 AND data_mode = 'demo'",
                instrument_id,
                timeframe,
            )
            await conn.executemany(
                """
                INSERT INTO market_data (instrument_id, ts, open, high, low, close, volume, timeframe, source)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                """,
                [
                    (
                        instrument_id,
                        _parse_ts(bar.timestamp),
                        bar.open,
                        bar.high,
                        bar.low,
                        bar.close,
                        bar.volume,
                        timeframe,
                        source,
                    )
                    for bar in fresh
                ],
            )
            return fresh, True
