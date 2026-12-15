# Order-Block Retest Backtest

What happens when price comes back to an order block, measured on real history instead of a few days of alerts.

```bash
node --env-file-if-exists=.env scripts/backtest-ob.js --days 90      # fetches + caches Upstox 3-minute candles
node scripts/backtest-ob.js --offline                                  # rerun from data/backtest-cache/
```

Engine: [`src/engine/ob-backtest.js`](../src/engine/ob-backtest.js) · runner: [`scripts/backtest-ob.js`](../scripts/backtest-ob.js) · tests: `test/ob-backtest.test.js`.

## Method

- **Data:** Upstox 3-minute candles (the timeframe live detection uses), 218 F&O stocks, **13,080 sessions, 2026-08-31 → 2026-11-27**.
- **Blocks:** the same rules as `detectOrderBlocks` — last opposite candle before a 1–3 candle impulse that breaks the prior 7-candle extreme by ≥ 1.8 × the trailing average range. A block exists only from the first bar its rule is met **from closed candles** (no look-ahead).
- **Trade:** limit at the zone's near edge, filled on the first bar that trades into it. Stop: `zone25` = 0.25 × zone beyond the far edge (what the live reference plan uses) or `atr50` = 0.5 × ATR beyond it. Target 1.5R, else stop, else exit at the close.
- **Conservative fills:** on the fill bar only the stop can be hit; a later bar spanning stop and target counts the stop.
- **Control:** for every trade, the same side and risk entered at the open of a random later bar of the same session. The fill rules cost the control −0.025% per trade, so beating the control (not zero) is the edge.
- **Costs:** results are shown in % of price after a round-trip cost (default 0.05%: brokerage, STT, fees, slippage).
- **Stability:** every row is also split into the earlier / later half of the dates.

## Results

**Baseline (what the live code does: wick zone, `zone25` stop, first retest) — 40,258 trades**

| Target | Gross R | Control R | Gross % | Net % (0.05% cost) |
| :--- | ---: | ---: | ---: | ---: |
| 1R | −0.01 | −0.13 | −0.002% | −0.052% |
| 1.5R | +0.01 | −0.12 | +0.001% | −0.049% |
| 2R | +0.03 | −0.12 | +0.004% | −0.046% |

Order-block retests beat a random entry by **~0.13R in both halves**, but in price terms that is ~0.025% — **smaller than the cost of a trade**. With a median risk of only ~0.18% of price, a 0.05% cost is ~0.28R per trade.

**What moves the result (first retest, stable in both halves):**

| Factor | Better | Worse |
| :--- | :--- | :--- |
| Time since the block formed | retest within **3 bars** (+0.05R) | 60+ bars (−0.08R) |
| Session VWAP | trading **with** VWAP | against VWAP |
| Time of day | 10:00–14:30 | after 14:30 (−0.04R, half the follow-through) |
| Zone width | 0.5–1.5 ATR | ≥ 2.5 ATR or ≥ 0.6% of price |
| Impulse strength `str` | < 2.5 | ≥ 5 (−0.10R), ≥ 8 (−0.31R) |
| Touch | 1st | 2nd (slightly worse) |
| Zone | wick-to-wick | body only (tighter stop, worse after costs) |
| Stop | 0.5 × ATR beyond the zone | 0.25 × zone (slightly worse) |
| No effect | fair-value gap in the impulse, impulse volume (high volume is slightly worse) | |

**Best pre-chosen combination** — fresh retest (< 3 bars) + with VWAP + 10:00–14:30 + zone 0.5–1.5 ATR, ATR stop — 5,928 trades: **+0.022% gross per trade**, positive in Sep, Oct and Nov. Net of cost: −0.028% at 0.05%, ≈ 0 at 0.02% (futures-level costs).

## What it means

1. **An order-block retest alone is not a trade.** Zones do attract a reaction (they beat random entries every month), but the reaction is smaller than trading costs at intraday stop sizes.
2. **Use the block as a location, not a trigger.** The live alerts combine it with order flow; this backtest tests the block alone because no flow history is stored. Flow + location is still untested.
3. **The current ranking is upside down.** Live code prefers higher `str`; both the backtest and the live alerts say large impulses do worse. Freshness, VWAP side and time of day matter more.

## Applied to the live logic

All six are now in `src/engine/orderblocks.js` (`OB_RULES`), `orderblock-ranking.js`, `signals.js` and `flow-service.js`:

1. Blocks are ranked by status, then **quality** (freshness, impulse size, zone width, VWAP side, time of day), then distance; `str ≥ 5` is penalised instead of preferred.
2. Retests after 14:30 or against session VWAP lose quality, and their alerts fire one priority lower with a caution note.
3. Zones ≥ 2.5 ATR are dropped; zones outside 0.5–1.5 ATR lose quality.
4. The reference stop is 0.5 × ATR beyond the zone.
5. Only blocks within 1.5% of price are attached to a stock.
6. Each live in-session poll's flow state is stored in `flow_snapshots`, so flow + order-block can be backtested once a few weeks have accumulated.

Also fixed while applying them: detection ignored Upstox's object-shaped candles (no blocks were found on that path), and it ran on the still-forming last candle.

_Research only; not trading advice. Results depend on the period tested (a 3-month window)._
