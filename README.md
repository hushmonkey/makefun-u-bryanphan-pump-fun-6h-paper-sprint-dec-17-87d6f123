# Pump.fun 6H Paper Sprint Entry

This is an entry for the [make.fun Pump.fun 6H Paper Sprint (Dec 17)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) competition.

## Strategy

Conservative momentum strategy for pump.fun bonding curve replay:
- Waits for curve maturity (800+ slots since creation)
- Requires strong buy pressure: 8+ buys from 8+ distinct wallets, net 3+ SOL inflow
- Price must be up 15%+ and near window high (98%)
- Accelerating momentum: newer half net inflow >= 1.5x older half
- Single entry per curve, no re-entry for 300 slots after exit
- Max 3 concurrent positions, 0.8 SOL per position
- Pyramiding into winners (add 0.15 SOL when position up 10%+ and price stepped up)
- Tight risk management: 10% stop loss, 20% trailing stop (arms at 3% gain)
- Fade exit on negative flow, big sell exit, 2000-slot max hold

## Run

```bash
node --experimental-strip-types main.ts
```

Requires Node 22+ with TypeScript stripping support.

## Competition

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/hushmonkey/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/hushmonkey/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

## License

MIT