// Pump.fun 6H Paper Sprint (Dec 14) — deterministic paper-trading bot.
// Run by the grader as `node main.ts`. Strategy in strategy.ts, wire protocol
// in the vendored kit SDK (vendor/makefun-bot.ts, copied verbatim per its header).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

// Parameters were tuned on the kit's dev window with grade-local, then
// sanity-checked on its rebuilt stress copies; see README for the shape.
const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
