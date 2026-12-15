# Scanner and dashboard performance

## Using the scanner

Open **Filters** beside Sort. On a narrow screen the Filters button sits at the lower right. Apply enables only checked ranges and saves them locally. Reset clears the ranges and leaves the existing sector, direction and sort controls intact. Stocks must meet every enabled range, including the endpoints.

- Volume uses cumulative shares from the session quote. Price uses LTP. A lakh is 100,000 and a crore is 10,000,000.
- Traded value uses a reported rupee total if available. Otherwise the scanner multiplies session volume by the quoted VWAP and marks the estimate. It excludes missing readings from dependent filters and sorts. The older turnover field used by the existing flow ranking remains separate.
- Spread is the difference between best ask and best bid as a percentage of their midpoint. Minimum depth requires that many shares at **both** best prices. Missing, crossed and one-sided books do not qualify. The live book freshness limit is 30 seconds and the live quote limit is 120 seconds. Prior-session quotes are excluded from active scanner criteria.
- RVOL compares cumulative session shares with the mean from 3 to 20 prior sessions in the same five-minute IST interval. Closed sessions have a dedicated closing sample. Samples come from existing quote polls and are kept locally for 45 calendar days. Running the app at the relevant time builds the history. An empty RVOL list is expected during warm-up.
- Gainers and Losers require a positive or negative change respectively. Select All or a compatible side. Other new sorts keep the two directions separate. Each direction has up to 28 distinct active contenders. Matched circuit stocks remain in their dedicated lists and count toward the matched universe.
- The Filters summary reports full-market advances, declines and flat stocks separately from matches. The direction pills count the matching universe before the side selection.

## Rendering and data flow

The local server serves the HTML dashboard directly. Its client uses Canvas, DOM and a small number of SVG elements. The Next component is a shell. React does not process the live ticks on the tested route.

Filtering, ranking and RVOL aggregation run on the server. The existing Upstox tick buffer and trading calculations continue independently. The stage subscribes to a smaller SSE message carrying feed health and the latest revision. It coalesces updates, defers them while hidden and rejects responses overtaken by more recent requests. The periodic fallback checks less frequently after close. Fresh ticks and session changes can wake the display.

| Settings mode | Minimum time between automatic live refresh starts | Maximum drawing pixel ratio |
| --- | ---: | ---: |
| Eco | 5 seconds | 1 |
| Balanced (default) | 2.5 seconds | 1.25 |
| High Performance | 1 second | 2 |

Manual control changes can refresh immediately. The mode affects presentation and update frequency. All modes use the same server data and ranking logic. Eco and closed sessions suppress ambient effects. The graphical stage retains unchanged cards during stable-rank updates and rebuilds for structural changes. Desktop search and mobile stock lists render bounded windows. The scanner panel loads on demand. The server uses the installed Next SWC binary when available, with a source fallback.

## Measured results

Three cold-profile runs per version, using the original source at e012d09 and the updated Balanced mode. The table gives medians. Headless Chrome ran at 1440 × 900 with device scale 1.5. Each run used 2,627 synthetic equity quotes across 15 sectors and 56 active cards, with no external broker traffic. These measurements describe the test machine and workload only.

| Measurement | Original | Balanced |
| --- | ---: | ---: |
| Navigation load event | 91.3 ms | 147.8 ms |
| All 56 tile elements present | 1,782.4 ms | 528.7 ms |
| Global search open plus layout | 97.1 ms | 7.6 ms |
| Search rows mounted at once | 2,627 | 50 |
| One unranked stock LTP update plus layout | 1,738.9 ms | 41.3 ms |
| Existing first tile retained on update | No | Yes |
| Animation callbacks per second during pointer sweep | 45.9 | 109.4 |
| Total time over 50 ms in long tasks | 3,414 ms | 285 ms |
| Renderer main-thread task share during interaction and update | 63.6% | 62.7% |
| Renderer main-thread task share at idle | 0.25% | 0.16% |
| JavaScript heap after garbage collection | 8.50 MiB | 8.50 MiB |
| JavaScript bundle, raw | 460,549 bytes | 280,741 bytes |
| JavaScript bundle, gzip | 149,258 bytes | 99,486 bytes |
| Merge of 2,000 decoded quote updates | 1.74 ms | 1.53 ms |
| Sector snapshot sorted by flow | 1.05 ms | 1.33 ms |
| Volume and price ranges with descending volume sort | Unavailable | 5.23 ms |

The cold load event occurs later even though cards become available earlier. The first JS request includes server-side compilation. The tile milestone is a readiness proxy. The pointer test dispatches one hover per animation callback for two seconds, so the faster version handles more interactions. The update timing covers one off-card LTP change with stable percentage and rank. It does not predict the cost of a complete market reorder. Blocking time covers navigation through the scripted interaction and update. Server timings are medians of seven calls per run.

Chrome DevTools Protocol provides renderer task duration and JS heap. The task share is not whole-machine CPU usage, and the heap excludes most Canvas and GPU storage. There is no direct GPU utilization, physical display FPS, total browser memory, live WebSocket decode/network or low-end hardware measurement. No React profiler commits apply to this static route. No simulated order was submitted. The synthetic dataset does not include full historical candle tapes for every symbol.

## Reproduction

Run from the repository root with Node 22.13 or later and Chrome installed. Set CHROME_PATH if needed.

- `npm test` exercises the scanner, RVOL history, market data, circuits, Groww routing and existing analytics.
- `node scripts/benchmark-dashboard.js balanced --check` runs the browser profile and validates stable-card updates, 5–50 lakh volume, ₹50–₹500 LTP, descending volume on both sides, empty state, reset and a mobile viewport. The fixture produces 1,132 matches and resets to 2,627.
- Substitute `eco` or `high` for other modes. Omit `--check` for timing alone. For the original source, use the same benchmark script with the original src and config (alias the original service export as `TradeBlockViewService`), the current browser discovery helper and the same installed dependencies. The original version ignores the new range arguments, so its range timing is not comparable.
