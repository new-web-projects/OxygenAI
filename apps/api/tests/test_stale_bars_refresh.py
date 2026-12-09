"""
Defect 19 — persisted synthetic bars were returned forever.

`get_or_refresh_bars` read the stored bars and, once 60 existed, returned them on every request
for ever, so every symbol read "stale" from the second day on (`compute_freshness` documents a
refresh path that did not exist). A *partial* series (1-59 bars) was worse: a whole new series was
appended to it, mixing two differently-timestamped series into one.

These run against a real Postgres (skipped without DATABASE_URL, like the other DB modules) and
prove, on live rows:

* a fresh, complete series is returned untouched (no write, same row ids);
* a stale series is REPLACED -- still exactly 60 rows, all current -- not appended to;
* a partial series is replaced, not extended;
* only `demo` rows are ever deleted (real vendor bars survive);
* N concurrent requests for a stale or missing symbol leave exactly one 60-bar series
  (market_data has no unique key until the P7 adapters, so the advisory lock is the only guard);
* end to end, `POST /api/ai/analyze` reports `isStale: false` after the stored bars aged out.

Every row is for a ZZBARS* symbol and removed in teardown (market_data cascades from the instrument).
"""

from __future__ import annotations

import asyncio
import os
from datetime import datetime, timedelta, timezone

import pytest

pytestmark = pytest.mark.skipif(
    not os.environ.get("DATABASE_URL"),
    reason="DATABASE_URL is not set — stale-bar refresh tests require a live Postgres instance",
)


@pytest.fixture
async def pool():
    import app.db.client as db_client

    db_client._pool = None
    from app.db.client import get_pool

    created = await get_pool()
    yield created
    await created.close()
    db_client._pool = None


@pytest.fixture
async def client(monkeypatch):
    # Anonymous analyze (the documented local-development switch) keeps this file free of user rows.
    monkeypatch.setenv("AUTH_REQUIRED", "false")
    from app.config import get_settings

    get_settings(refresh=True)

    import httpx

    from app.main import app

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as c:
        yield c
    get_settings(refresh=True)


async def _seed(pool, symbol: str, count: int, *, age_days: int = 0) -> str:
    """Persist `count` demo bars for `symbol`, then age every one of them by `age_days`."""
    from app.db.market_data import get_or_create_instrument, insert_bars
    from app.indicators import generate_synthetic_ohlcv

    instrument_id = await get_or_create_instrument(symbol)
    await pool.execute("DELETE FROM market_data WHERE instrument_id = $1", instrument_id)
    await insert_bars(instrument_id, generate_synthetic_ohlcv(symbol, count))
    if age_days:
        await pool.execute(
            "UPDATE market_data SET ts = ts - make_interval(days => $2) WHERE instrument_id = $1",
            instrument_id,
            age_days,
        )
    return instrument_id


async def _cleanup(pool, *symbols: str) -> None:
    for symbol in symbols:
        await pool.execute("DELETE FROM market_instruments WHERE symbol = $1", symbol)


async def _rows(pool, instrument_id: str):
    return await pool.fetch(
        "SELECT id, ts, data_mode FROM market_data WHERE instrument_id = $1 ORDER BY ts", instrument_id
    )


def _is_current(ts: datetime) -> bool:
    return datetime.now(timezone.utc) - ts <= timedelta(days=2)


@pytest.mark.asyncio
async def test_fresh_complete_series_is_returned_untouched(pool):
    from app.routers.analyze import get_or_refresh_bars

    symbol = "ZZBARS_FRESH"
    try:
        instrument_id = await _seed(pool, symbol, 60)
        before = {r["id"] for r in await _rows(pool, instrument_id)}

        bars, got_id, persisted = await get_or_refresh_bars(symbol)

        after = {r["id"] for r in await _rows(pool, instrument_id)}
        assert persisted is True and got_id == instrument_id and len(bars) == 60
        assert after == before, "a current series must not be rewritten"
    finally:
        await _cleanup(pool, symbol)


@pytest.mark.asyncio
async def test_stale_series_is_replaced_not_appended(pool):
    from app.routers.analyze import get_or_refresh_bars
    from app.utils import compute_freshness

    symbol = "ZZBARS_STALE"
    try:
        instrument_id = await _seed(pool, symbol, 60, age_days=10)
        assert compute_freshness((await _rows(pool, instrument_id))[-1]["ts"].isoformat()) is True

        bars, _, persisted = await get_or_refresh_bars(symbol)

        rows = await _rows(pool, instrument_id)
        assert persisted is True and len(bars) == 60
        assert len(rows) == 60, "the stale series must be replaced, not appended to (was 60 → 120)"
        # The aged-out rows spanned 70..11 days ago; the replacement series spans 60..1 days ago.
        assert rows[0]["ts"] > datetime.now(timezone.utc) - timedelta(days=65), "an aged-out bar survived"
        assert _is_current(rows[-1]["ts"]), "the newest bar must be current after the refresh"
        assert compute_freshness(bars[-1].timestamp) is False
    finally:
        await _cleanup(pool, symbol)


@pytest.mark.asyncio
async def test_partial_series_is_replaced_not_extended(pool):
    from app.routers.analyze import get_or_refresh_bars

    symbol = "ZZBARS_PARTIAL"
    try:
        instrument_id = await _seed(pool, symbol, 30)

        bars, _, _ = await get_or_refresh_bars(symbol)

        rows = await _rows(pool, instrument_id)
        assert len(bars) == 60
        assert len(rows) == 60, "30 partial + 60 new would be 90 — two series mixed (the old behaviour)"
        assert len({r["ts"].date() for r in rows}) == 60, "each day must appear exactly once"
    finally:
        await _cleanup(pool, symbol)


@pytest.mark.asyncio
async def test_real_vendor_bars_are_never_deleted(pool):
    from app.routers.analyze import get_or_refresh_bars

    symbol = "ZZBARS_REAL"
    try:
        instrument_id = await _seed(pool, symbol, 60, age_days=10)
        long_ago = datetime.now(timezone.utc) - timedelta(days=400)
        await pool.execute(
            """
            INSERT INTO market_data (instrument_id, ts, open, high, low, close, volume, timeframe, source, data_mode)
            VALUES ($1, $2, 10, 11, 9, 10.5, 1000, '1d', 'test-vendor', 'live')
            """,
            instrument_id,
            long_ago,
        )

        await get_or_refresh_bars(symbol)

        rows = await _rows(pool, instrument_id)
        assert [r["data_mode"] for r in rows].count("live") == 1, "the real bar must survive a demo refresh"
        assert [r["data_mode"] for r in rows].count("demo") == 60
    finally:
        await _cleanup(pool, symbol)


@pytest.mark.asyncio
@pytest.mark.parametrize("starting_state", ["stale", "missing"])
async def test_concurrent_requests_leave_exactly_one_series(pool, starting_state):
    from app.db.market_data import get_or_create_instrument
    from app.routers.analyze import get_or_refresh_bars

    symbol = f"ZZBARS_RACE_{starting_state.upper()}"
    try:
        if starting_state == "stale":
            instrument_id = await _seed(pool, symbol, 60, age_days=10)
        else:
            instrument_id = await get_or_create_instrument(symbol)
            await pool.execute("DELETE FROM market_data WHERE instrument_id = $1", instrument_id)

        results = await asyncio.gather(*[get_or_refresh_bars(symbol) for _ in range(8)])

        rows = await _rows(pool, instrument_id)
        assert len(rows) == 60, f"8 concurrent refreshes produced {len(rows)} rows (expected exactly 60)"
        assert len({r["ts"] for r in rows}) == 60
        assert all(len(bars) == 60 for bars, _, _ in results)
        newest = {bars[-1].timestamp for bars, _, _ in results}
        assert len(newest) == 1, "every request must see the single series that was written"
    finally:
        await _cleanup(pool, symbol)


@pytest.mark.asyncio
async def test_analyze_reports_fresh_data_after_the_stored_bars_aged_out(client, pool):
    symbol = "ZZBARS_API"
    try:
        first = await client.post("/api/ai/analyze", json={"symbol": symbol, "provider": "mock"})
        assert first.status_code == 200 and first.json()["persisted"] is True
        assert first.json()["isStale"] is False

        # Time passes: every stored bar is now 10 days old (what day 11 of a long-running deployment looks like).
        instrument_id = await pool.fetchval("SELECT id FROM market_instruments WHERE symbol = $1", symbol)
        await pool.execute(
            "UPDATE market_data SET ts = ts - make_interval(days => 10) WHERE instrument_id = $1", instrument_id
        )

        second = await client.post("/api/ai/analyze", json={"symbol": symbol, "provider": "mock"})
        body = second.json()
        assert second.status_code == 200
        assert body["isStale"] is False, "defect 19: the aged-out series used to be served stale for ever"
        assert body["persisted"] is True
        assert (await pool.fetchval("SELECT count(*) FROM market_data WHERE instrument_id = $1", instrument_id)) == 60
    finally:
        await _cleanup(pool, symbol)
