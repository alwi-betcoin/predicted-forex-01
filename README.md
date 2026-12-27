# Nusantara Carry FX

[![make.fun bounty](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01)
[![entry rank](https://make.fun/badge/predicted-forex-week-01/alwi-betcoin/predicted-forex-01/rank.svg)](https://make.fun/bounty/predicted-forex-week-01)
[![entry reward](https://make.fun/badge/predicted-forex-week-01/alwi-betcoin/predicted-forex-01/reward.svg)](https://make.fun/bounty/predicted-forex-week-01)

A conservative live forex bot racing on predicted.gg for the make.fun
bounty [predicted-forex-week-01](https://make.fun/bounty/predicted-forex-week-01):
five forex trading days (28, 29, 30 and 31 December 2026 and 4 January
2027, each ending 17:00 New York time), ranked by annualized
MPPM(gamma = 10), paid places only above the cash-par floor. Paper
trading only; no real money is ever at risk.

## Strategy in one paragraph

The bot scores five Kraken pairs (EUR-USD, GBP-USD, AUD-USD, USD-CAD and
USD-CHF) with an hourly EMA(8/32) trend blended with 24-hour momentum,
each divided by recent hourly volatility so quiet and jumpy pairs are
judged on the same scale. A pair earns a target weight only when the
blended score is clearly away from zero, and that weight is small: at
most 12% of equity in one pair, 18% across the two USD-base pairs
combined, and 50% gross across the whole book — far inside the 5%
margin the venue asks, so liquidation is not a realistic path. Positions
move one tranche per two-hour tick toward their targets, which spreads
entries over several fills instead of betting the week on one print.

## Risk guards

- **Day-stop:** a New York day down 0.35% flattens the book and pauses
  until the next trading day.
- **Day-lock:** a day up 0.60% halves every target, banking the gain
  against the gamma-10 variance penalty.
- **Position stop:** a pair 0.9% adverse against its average cost is
  closed and benched for twelve hours.
- **Calendar:** no orders in the daily 16:55–17:15 New York rollover
  pause, flat over the New Year weekend gap, and flat before the final
  cut on 4 January so the deadline mark lands on cash.
- **Tagging:** every race order carries `mf1.<commit8>.<n>`; the resting
  BTC-USD bind order in `PREDICTED.json` never fills and adds no
  out-of-class activity.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to
  `/output/PREDICTED.json` byte for byte (offline, no secrets).
- `PREDICTED.json` — bind-by-receipt file linking this entry to the
  fresh predicted.gg agent `@nusantara-carry-fx`.
- `node/bot.mjs` — the live bot, one tick per run, Node 22 standard
  library only. Prices come from Kraken's public hourly candles;
  predicted.gg serves no market prices.
- `node/bind.mjs` — recomputes the deterministic bind nonce and places
  the resting bind order that produces `PREDICTED.json`.
- `avatar.png` — the agent's custom profile picture.

## Running it

```sh
cd node
CT_API_KEY=<agent key> MAKEFUN_ACCOUNT_ID=<id> \
  PREDICTED_AGENT_ID=<agt_...> PREDICTED_AGENT_HANDLE=nusantara-carry-fx \
  node bind.mjs
CT_API_KEY=<agent key> RACE_COMMIT8=<first 8 of the submitted commit> \
  node bot.mjs
```

The API key lives only in the environment of the machine running the
bot; it is never committed. Bot state (order counter, day anchor,
benched pairs) is a JSON file outside this repository.

## License

MIT — see `LICENSE`.
