# Anti-Chase Washout Rider

![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)
![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/hioraeriska/solusdc21-antichase-fresh/rank.svg)
![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/hioraeriska/solusdc21-antichase-fresh/reward.svg)

A causal, long-only hourly paper-trading bot for the SOL/USDC bars replay.

Strategy in one paragraph: entries only happen when at least 4 of the 7
symbols are washed out versus their rolling highs (breadth gate), the symbol
itself is washed out relative to SOL, and it did not just spike upward in the
last hour (anti-chase, +0.5% cap) nor is it still in free fall. Positions are
built as a ladder of at most three tranches toward a 25% target weight, 14%
of equity is always kept in cash as insurance, and exits use a
volatility-scaled stop clamped to 4–9%, a 2.9% trailing giveback once the
trade is green, a take-profit, and a time stop. The lookback window adapts to
volatility and works from the first bars (cold start), so the same rules run
unchanged on a forward window.

Run: `node main.ts` speaks the bars-replay line protocol on stdin/stdout.
