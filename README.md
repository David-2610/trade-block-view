# Trade Block View by David

![Node.js 22.13+](https://img.shields.io/badge/Node.js-22.13%2B-339933) ![Express 5](https://img.shields.io/badge/Express-5-333333) ![SQLite](https://img.shields.io/badge/SQLite-local-003B57) ![Upstox WebSocket V3](https://img.shields.io/badge/Upstox-WebSocket%20V3-6940A5)

## Project introduction

Trade Block View is a local market intelligence dashboard for discovering intraday moves in NSE cash equities. Follow market breadth, narrow the universe by liquidity and price, and inspect individual setups alongside their sector. Upstox supplies market data. Supported stocks open in Groww for manual trading.

![Dark dashboard with bullish and bearish flows, ranked movers and detailed analysis](docs/preview-dark.jpg)

Both screenshots show the running dashboard with **2,627 synthetic stocks**. The symbols, prices and charts illustrate the interface. They do not represent a trading session.

### Contents

[Introduction](#project-introduction) · [Features](#key-features) · [Stack](#technology-stack) · [Architecture](#system-architecture) · [Setup](#installation-and-setup) · [Usage](#dashboard-usage) · [Performance](#performance-optimizations) · [Directory](#project-directory-structure) · [Security](#security-and-privacy) · [Disclaimer](#disclaimer) · [License](#license-and-acknowledgements) · [Maintainer](#maintainer)

## Key features

- **Market flow** connects sector performance and market breadth to bullish and bearish rankings. Up to 28 distinct active cards per side feed the detailed panels.
- **Scanner** combines share volume, LTP, traded value, spread and best-level depth. Sort by price movement, volume, relative volume (RVOL), turnover, price, setup score or flow.
- **Circuit monitoring** separates stocks trading at the reported upper or lower limit from the active rankings. The displayed change reflects the stock's actual move.
- **Analysis** includes support and resistance, order blocks, volume profiles, flow confluence and tracked alert outcomes. Flow is an estimate of activity. It cannot identify an institution.
- **Trading links** resolve individual Groww destinations on demand. A companion Chrome extension can open background tabs.
- **Display controls** include light and dark themes, three performance modes and reduced rendering when closed or hidden.

## Technology stack

| Layer | Implementation |
| --- | --- |
| Browser | JavaScript, HTML, CSS, Canvas, SVG, GSAP and locally served fonts |
| Server | Node.js, Express 5, compression and built-in SQLite |
| Market data | Upstox REST, WebSocket V3, ws and Protocol Buffers |
| State | In-memory symbol maps, SQLite history, browser preferences and a theme cookie |
| Secondary frontend | Next.js 16 and React 19 route components |

## System architecture

```mermaid
flowchart LR
  U[Upstox REST and WebSocket] --> F[Quote and candle ingestion]
  F --> S[In-memory market state]
  S --> A[Flow, levels and order blocks]
  A --> DB[(Local SQLite)]
  DB --> R[Scanner and rankings]
  A --> R
  R -->|HTTP snapshots| D[Dashboard]
  S -->|Server-sent events| D
  D -->|Symbol and ISIN| L[Groww link resolver]
  L -->|Verified destination| T[Manual trading tab]
```

The service polls the equity universe and merges incoming ticks by symbol. WebSocket coverage is capped at 2,000 instruments. Other equities depend on quote refreshes. Feed updates notify the browser, which requests snapshots at a controlled cadence. The server applies scanner criteria, separates circuits and ranks the remaining candidates. The browser draws the flow and updates cards. Read the [ranking guide](docs/ORDER_FLOW_RANKING.md) for scoring details.

## Installation and setup

Use Git, Node.js **22.13 or newer** with npm, a current browser and a writable working directory. Node 24 was used for verification. Live operation requires an Upstox account with the appropriate market data access.

```sh
git clone https://github.com/David-2610/trade-block-view.git
cd trade-block-view
npm ci
node -e "const fs=require('node:fs'); fs.copyFileSync('.env.example','.env',fs.constants.COPYFILE_EXCL)"
npm run dev
```

The copy command protects an existing `.env`. Skip it when upgrading. Open [the dashboard](http://localhost:4600/app/orderblock) and [Settings](http://localhost:4600/app/settings). Without credentials, the server can start but live quotes will be unavailable.

### Configure Upstox

Choose one authentication path in Settings. Save an eligible analytics token with **Save 1-Year Token**, or expand **Daily OAuth Login**, enter the application credentials and complete the provider sign-in. Register the exact redirect URI with Upstox. Alternatively, populate the matching entries in [the environment template](.env.example) locally.

| Variable | Purpose |
| --- | --- |
| `PORT` | Local port, default 4600 |
| `UPSTOX_API_KEY`, `UPSTOX_API_SECRET` | OAuth application credentials |
| `UPSTOX_REDIRECT_URI` | Defaults to `http://localhost:4600/api/upstox/callback`. Update it alongside any port change |
| `UPSTOX_ACCESS_TOKEN`, `UPSTOX_EXTENDED_TOKEN` | Access or extended token, according to authentication method |
| `POLL_ALWAYS` | Leave false for normal market-hours polling |
| `CHROME_PATH` | Optional Chromium executable override for previews. Export it in the shell when running the benchmark directly |

### Build and deployment

```sh
npm test
npm run build
npm start
```

Stop the development service before starting another instance on the same port. Both `npm run dev` and `npm start` launch the Express dashboard on loopback. On Windows, `start-orderblock.bat` also opens the browser. Run a single service from the checkout root with persistent private storage for `data/` and `.env`. The [macOS launch agent example](scripts/com.tradeblockview.server.plist.example) requires absolute paths for the checkout and Node executable.

`npm run build` builds the separate Next.js pages. `npm run next:dev` previews that shell on port 3000. The live dashboard needs the Express API, event stream and asset routes. Deploying only the Next.js output omits those services.

## Dashboard usage

1. Search by symbol with **Ctrl+K** or **⌘K**. Select a result, flow card or circuit entry. Ordinary selection offers symbol copying and a **Trade on Groww** link.
2. Choose a sector and **All**, **Bullish** or **Bearish**. The expanded layers show the next qualifying stocks. The detailed panels repeat leaders for closer inspection.
3. Open **Filters**. For example, enable **Volume Filter**, select lakhs and enter 5 to 50. Enable **Price Filter** and enter ₹50 to ₹500. Press **Apply Filters**. Both ranges are inclusive. Blank endpoints leave that side open. **Reset Filters** clears stored ranges.
4. Check the matching count alongside overall breadth. Use **Top Gainers** or **Top Losers** for directional percentage ranking. **Top Movers · Volume & Flow** includes an activity adjustment. Other choices include absolute percentage or rupee change, ascending or descending volume or price, highest traded value, RVOL, Setup Score and Strongest Flow.
5. Check the circuit lists separately. The scanner compares LTP to instrument-specific limits. It does not impose a universal 20% threshold.
6. In Settings, choose **Eco**, **Balanced** or **High Performance**. The selection persists locally. Explore tracked alert outcomes in the [Edge Report](http://localhost:4600/app/edge).

![Light dashboard with the scanner open and market breadth summary](docs/preview-light.jpg)

### Reading liquidity

Volume counts cumulative session shares. K, L and Cr represent 1,000, 100,000 and 10,000,000. Traded value uses a reported total when available. Volume multiplied by quoted VWAP is marked as an estimate. Spread uses the bid-ask midpoint. Minimum depth applies to both best quotes. Missing or stale readings cannot qualify for filters requiring those readings.

RVOL compares cumulative volume with 3–20 prior local sessions at the same five-minute interval or close. Allow time to accumulate history. See [scanner rules](docs/SCANNER_PERFORMANCE.md) for freshness limits and warm-up behavior.

### Trading through Groww

The resolver checks the NSE symbol and ISIN against Groww search and confirms the terminal link on the matching listing. Missing, ambiguous or unavailable matches leave trading disabled. Verify the instrument in Groww and place any order yourself.

For inactive tabs, open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked** and select [groww-tabs](groww-tabs/). Reload the local dashboard. Hold **Windows** or **Ctrl** while clicking a supported stock. Use Ctrl if the operating system intercepts Windows-key clicks. Without the extension, use the regular trading link. Browser settings control focus for ordinary links.

## Performance optimizations

The browser coalesces live refreshes, retains unchanged cards during stable rankings and mounts bounded windows for long lists. The scanner loads on demand. The server caches unchanged closed-market rankings. Hidden tabs defer rendering and closed sessions suspend ambient effects. New activity resumes updates.

| Mode | Minimum automatic refresh interval | Drawing pixel ratio cap |
| --- | ---: | ---: |
| Eco | 5 s | 1 |
| Balanced (default) | 2.5 s | 1.25 |
| High Performance | 1 s | 2 |

Eco reduces decorative work and drawing resolution for laptops with integrated graphics. Modes use the same ranking engine and market inputs.

### Measured comparison

Medians of three cold-profile runs per version in headless Chrome at 1440 × 900, with 2,627 synthetic quotes. These measurements compare commit `e012d09` with the scanner optimization before rebranding.

| Measurement | Baseline | Balanced |
| --- | ---: | ---: |
| Navigation load event | 91.3 ms | 147.8 ms |
| All 56 cards present | 1,782.4 ms | 528.7 ms |
| Search open and layout | 97.1 ms | 7.6 ms |
| One off-card price update and layout | 1,738.9 ms | 41.3 ms |
| Mounted search rows | 2,627 | 50 |
| Main-thread blocking time | 3,414 ms | 285 ms |
| JavaScript heap after collection | 8.50 MiB | 8.50 MiB |
| Compressed dashboard JavaScript | 149,258 B | 99,486 B |

Cold navigation took longer with first-request compilation, while cards appeared sooner. These runs did not measure hardware GPU utilization or establish performance on a physical Core i3 laptop. The live route renders outside React. See the [full benchmark and limitations](docs/SCANNER_PERFORMANCE.md).

With Chrome installed, run the isolated browser checks or regenerate the illustrated screenshots from synthetic data.

```sh
node scripts/benchmark-dashboard.js balanced --check
node scripts/benchmark-dashboard.js balanced --screenshots
```

## Project directory structure

| Path | Responsibility |
| --- | --- |
| [src/index.js](src/index.js), [config.json](config.json) | Server entry point and rule configuration |
| [src/service](src/service), [src/upstox](src/upstox) | Polling, live feed, state and snapshot assembly |
| [src/engine](src/engine), [src/store](src/store) | Scanner, scoring, levels, outcomes and SQLite |
| [src/server](src/server) | Express routes, HTML pages and Groww resolver |
| [src/client](src/client) | Flow rendering, controls, scanner and settings |
| [src/app](src/app), [src/components](src/components) | Next.js routes and React components |
| [public](public), [groww-tabs](groww-tabs) | Shared brand asset and optional Chrome extension |
| [scripts](scripts), [test](test), [docs](docs) | Benchmarks, backtests, automation, tests and guides |

## Security and privacy

- Keep the service on loopback. Local settings can change credentials. Avoid public exposure or shared machines without access controls.
- Protect `.env`, browser sessions and `data/`. Settings can write secrets locally. Never commit credentials, exported data or private screenshots.
- Back up the data directory with the service stopped. New installations use `data/trade-block-view.db`. Existing installations continue using their original database when the new file is absent.
- The Groww lookup sends the selected symbol to Groww. Authentication and order entry stay in Groww. The application does not submit orders.

## Disclaimer

Trade Block View provides market information and analysis. Data may be delayed, estimated or incomplete. You are responsible for verifying quotes, making trading decisions and executing orders.

## License and acknowledgements

This project builds on [rohitprasad-code/tredye-noti](https://github.com/rohitprasad-code/tredye-noti). The inherited scoring and order-block code credits Tredye. The earlier README described an MIT license, but the inherited [LICENSE](LICENSE) and upstream license file were empty when checked. The license terms remain unconfirmed. Obtain clarification from the rights holders before redistribution.

Upstox and Groww provide their respective external services. Dependencies and bundled fonts retain their own licenses and notices.

## Maintainer

**David Tembhare** maintains [trade-block-view](https://github.com/David-2610/trade-block-view).
