'use strict';

// Crown-founding horizon for clear single-line 1v1 rooms (round r7-apex).
//
// Diagnosis. A crown is 100 army converted into +1 army per tick -- `b` (city)
// costs 50 and the `c` upgrade another 50 -- so it only pays back after ~100
// ticks, and only if it survives that long. Against apex the traced losses keep
// founding crowns long after that trade stops paying:
//
//   seed  result  our builds  apex builds  our crowns lost to one raid
//   36    loss        -            10                3 (t125-135)
//   18    loss        20           10               10 (three 3-crown cascades)
//   23    loss        22           10                8
//   47    loss        16           10                6
//   3/10  win         10           10                0-1
//
// `seed 53 seat 0` is the clean trace of what the extra crowns cost. Both seats
// are at parity at tick 100 (land 67, army 656, 5 crowns against 6). Over the
// next 25 ticks the inherited planner founds three more crowns and is at 467
// army while apex is at 479; the stack that then has to fight is 300 army
// smaller, loses the tick-125 exchange, and the game is over by tick 178. With
// the horizon the same seat is at 741 army on tick 125, wins the exchange, and
// kills apex on tick 218. Every traced loss is that same shape: parity to tick
// 100, then a compounding army deficit, then a doom stack decapitates us at
// t230-300 -- and every traced win is the mirror image (our army 708 -> 724 ->
// 758 while apex decays).
//
// The discriminator is not the clock but the *shape of the rival*. Apex holds a
// visible 100-200 stack from tick ~75, so the game is an army race that ends in
// a killing blow at tick ~230 and the army spent on a crown is army the fight
// does not have. `anti` and the relay mirror never hold more than a 30-70 stack
// (traced maxima 71 / 26 / 55 at ticks 100-150): those games are land-and-income
// races that run to 400-1000 ticks, and the inherited crown economy is exactly
// what wins them. Measured negatives on a plain turn horizon confirm it: with
// the horizon applied unconditionally the `anti/clear` guard collapses to
// 12W/0L/4T (three wins become 1000-tick timeouts) while `apex/clear` reaches
// 96.9%; gating the horizon on our land lead over the rival (110-140%) does not
// separate the two either (87.5% on the `anti` guard at every threshold) because
// we hold the board in those games too.
//
// So the layer prices one question per tick: may a *new* crown be founded? Past
// `turn` it is answered no while the rival holds a stack of `stack` army or
// more, and yes otherwise. Nothing else changes: the crown ceiling, the site
// scoring and the economy are the inherited ones, and existing cities can still
// pay income. Everything is gated to a clear single-line room by the caller.
//
// Knobs (`BOT3_MEDIT_CROWN3*`, so an opponent template that also reads `BOT3_*`
// never sees them):
//   BOT3_MEDIT_CROWN3=0        disable the whole layer (inherited behaviour)
//   BOT3_MEDIT_CROWN3_SITE     allow crowns founded on the planner's chosen site
//   BOT3_MEDIT_CROWN3_OUTPOST  allow crowns founded on the outpost rule (a 85+
//                              army cell five steps from our nearest building)
//   BOT3_MEDIT_CROWN3_TURN     last turn a new crown may be founded (0 = never
//                              apply the horizon)
//   BOT3_MEDIT_CROWN3_STACK    the horizon only applies while the largest
//                              visible rival stack is at least this size
//                              (0 = always apply)
//   BOT3_MEDIT_CROWN3_RESUME   resume founding new crowns after this turn: a game
//                              still running past it is a long attrition, not the
//                              short kill race the horizon prices (0 = off)
//   BOT3_MEDIT_CROWN3_MIRROR   apply the horizon in a mirror duel too (0 = skip:
//                              the same planner is on the other seat, the crown
//                              trade is symmetric, and the measured effect there
//                              is pure mirror noise -- 113/128 games flip)
//   BOT3_MEDIT_CROWN3_DIST     an outpost crown additionally needs this many
//                              steps to the nearest visible rival cell (0 = off)

function flag(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const text = String(value).trim().toLowerCase();
  return text !== '0' && text !== 'false' && text !== 'off';
}

function integer(value, fallback, min, max) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

const DEFAULTS = {
  enabled: true,
  site: true,
  outpost: true,
  turn: 100,
  stack: 100,
  resume: 150,
  mirror: 0,
  dist: 0,
};

// Read on every call so a test or an A/B run can toggle the layer in-process.
function crown3Config(overrides = {}, env = process.env) {
  const pick = (key, suffix, fallback, min, max) =>
    overrides[key] ?? integer(env[`BOT3_MEDIT_CROWN3_${suffix}`], fallback, min, max);
  return {
    enabled: overrides.enabled ?? flag(env.BOT3_MEDIT_CROWN3, DEFAULTS.enabled),
    site: overrides.site ?? flag(env.BOT3_MEDIT_CROWN3_SITE, DEFAULTS.site),
    outpost: overrides.outpost ?? flag(env.BOT3_MEDIT_CROWN3_OUTPOST, DEFAULTS.outpost),
    turn: pick('turn', 'TURN', DEFAULTS.turn, 0, 100000),
    stack: pick('stack', 'STACK', DEFAULTS.stack, 0, 10000),
    resume: pick('resume', 'RESUME', DEFAULTS.resume, 0, 100000),
    mirror: pick('mirror', 'MIRROR', DEFAULTS.mirror, 0, 1),
    dist: pick('dist', 'DIST', DEFAULTS.dist, 0, 32),
  };
}

// A `null` config is the fog/multi/maze room the layer does not price, and an
// explicit `enabled: false` is the A/B switch: both keep the inherited planner.
//
// `ctx`: `{ turn, rivalStack, enemyDist }` -- `rivalStack` is the largest army on
// a visible rival cell this tick.
function founderAllowed(config, ctx = {}) {
  if (!config || !config.enabled) return true;
  // A mirror duel (the shadow model proves the rival runs this planner) is
  // excluded by default: there the crown trade is symmetric and the layer's
  // measured effect is mirror noise rather than an economics edge.
  if (!config.mirror && ctx.mirror) return true;
  const turn = Number(ctx.turn) || 0;
  if (!(config.turn > 0) || turn <= config.turn) return true;
  if (config.resume > 0 && turn > config.resume) return true;
  if (config.stack > 0 && (Number(ctx.rivalStack) || 0) < config.stack) return true;
  return false;
}

function siteAllowed(config, ctx = {}) {
  if (!config || !config.enabled) return true;
  if (!config.site) return false;
  return founderAllowed(config, ctx);
}

function outpostAllowed(config, ctx = {}) {
  if (!config || !config.enabled) return true;
  if (!config.outpost) return false;
  if (config.dist > 0 && (Number(ctx.enemyDist) || 0) < config.dist) return false;
  return founderAllowed(config, ctx);
}

module.exports = {
  crown3Config,
  founderAllowed,
  siteAllowed,
  outpostAllowed,
  DEFAULTS,
};
