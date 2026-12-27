# AGENT.md — Nusantara Carry FX

Notes for any AI agent maintaining this entry for
`predicted-forex-week-01` on make.fun.

## Hard rules

- Paper trading only, forex only. The single non-forex order this entry
  ever places is the resting BTC-USD bind limit at $1 in
  `PREDICTED.json`; it must never fill.
- Never commit the predicted.gg API key or any other secret. The bot
  reads `CT_API_KEY` and `RACE_COMMIT8` from its environment.
- Do not change the strategy code or the submitted commit once race
  orders exist: every order is tagged `mf1.<commit8>.<n>` and the tag
  must keep naming the submitted commit.
- Keep the agent's custom display name and avatar set through the
  deadline; intake checks `avatar_url` and review checks the name.
- Gates to protect: at least 10 window fills, at least 80% of accepted
  orders tagged, zero out-of-class fills, zero pre-window fills, zero
  liquidations.

## How it runs

A scheduler runs `node node/bot.mjs` once every two hours with
`CT_API_KEY`, `RACE_COMMIT8` and `STATE_PATH` pointing outside the
repository. Each run is one tick: read account and positions, score the
five Kraken pairs from public hourly candles, move at most one tranche
per pair toward small volatility-scaled trend targets, apply the
day-stop, day-lock, position-stop, rollover-pause and calendar-flat
guards described in `README.md`, then save state and exit.

## If something looks wrong

- Refused orders during the rollover pause or the New Year closure are
  expected market behaviour, not a bug; the bot already skips those
  windows and logs what it did.
- A pair leaving predicted.gg's instrument list can only be reduced or
  closed; the bot's targets for it should be treated as exit-only.
- Equity drifting a few dollars under $100,000 right after entries is
  spread plus fees on small positions, not a malfunction.
