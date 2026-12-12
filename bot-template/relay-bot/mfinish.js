'use strict';

// Late mop-up / finish gate for the clear single-line mirror (round r8).
//
// Diagnosis. The mirror cell's 1000-tick timeouts are not failed openings: at
// tick 250 a timeout is dead even (army ratio 0.91, land +3.7, 15 crowns each)
// while a win is already decided (army ratio 1.55, land +14). By tick 750 both
// sides hold 24-25 crowns, are within 6% army of each other, and the nearest
// rival crown is still 19-22 steps from our heaviest stack -- the two
// economies sit on opposite halves of the board and never meet. So a timeout
// is a symmetric attrition, and the only thing that can end it is converting
// the army into captures faster than the rival rebuilds crowns.
//
// The inherited `./closing` layer is exactly that conversion rule (one rolling
// column, no new crowns, feed the lead, stage only on a payable path), but its
// entry gate is priced for a *sprawling* rival: `enemyCrowns >= 10` and
// `army >= enemyArmy * 1.35`. The mirror keeps 20-30 crowns, so the crown gate
// passes; the army gate does not, because these games are at parity. Measured
// on the deterministic harness (`BOT3_SERPLY2_BUDGET=200`), `closing` is active
// on 8% of the timeout samples against 27-50% of the winning ones -- it only
// ever opened once the game was already won.
//
// This module answers one question per tick: is this a mirror game that has
// decayed into a parity attrition late enough that the only remaining way to
// score is to convert? When it is, the planner hands `./closing` a gate that
// ignores the sprawl/army-ratio conditions and lets the funnel run. Nothing
// else about `./closing` changes; the economy shutdown, the rolling column and
// the payable-stage rule are the inherited ones.
//
// Off by default would mean the shipped path stays byte for byte; the measured
// mirror effect is +6 wins over 128 games (94 -> 100) with no other cell
// touched, so the layer ships on and `BOT3_MEDIT_FINISH=0` restores the
// inherited planner. It is gated to a mirror duel (`board.shadow.armed`, the
// same proof `./mcrown3` uses) so the `anti`/`apex` guard cells cannot reach it.
//
// Knobs (`BOT3_MEDIT_FINISH*`, so an opponent template that also reads `BOT3_*`
// never sees them):
//   BOT3_MEDIT_FINISH=0        disable the whole layer (inherited behaviour)
//   BOT3_MEDIT_FINISH_TURN     first turn the funnel may take the tick (600)
//   BOT3_MEDIT_FINISH_FLOOR    army ratio the rival must not exceed (0.95)
//   BOT3_MEDIT_FINISH_CROWNS   rival crowns needed for the crown sprawl (2)
//   BOT3_MEDIT_FINISH_PUSH     turn from which the lead commits early (500)
//   BOT3_MEDIT_FINISH_SCALE    fraction of the staged path price it commits on
//                              (0.75)
//   BOT3_MEDIT_FINISH_HOLD     1 = stay in the phase until a home is
//                              threatened (0 = re-test every tick)
//   BOT3_MEDIT_FINISH_TRACE=1  print the gate inputs every planner call

function flag(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const text = String(value).trim().toLowerCase();
  return text !== '0' && text !== 'false' && text !== 'off';
}

function number(value, fallback, min, max) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

const DEFAULTS = {
  enabled: true,
  startTurn: 600,
  floor: 0.95,
  minCrowns: 2,
  pushTurn: 500,
  pushScale: 0.75,
  hold: 0,
};

// Read on every call so a test or an A/B run can toggle the layer in-process.
function finishConfig(overrides = {}, env = process.env) {
  const pick = (key, suffix, fallback, min, max) =>
    overrides[key] ?? number(env[`BOT3_MEDIT_FINISH_${suffix}`], fallback, min, max);
  return {
    enabled: overrides.enabled ?? flag(env.BOT3_MEDIT_FINISH, DEFAULTS.enabled),
    startTurn: pick('startTurn', 'TURN', DEFAULTS.startTurn, 0, 100000),
    floor: pick('floor', 'FLOOR', DEFAULTS.floor, 0, 4),
    minCrowns: pick('minCrowns', 'CROWNS', DEFAULTS.minCrowns, 1, 64),
    pushTurn: pick('pushTurn', 'PUSH', DEFAULTS.pushTurn, 0, 100000),
    pushScale: pick('pushScale', 'SCALE', DEFAULTS.pushScale, 0.1, 1),
    hold: pick('hold', 'HOLD', DEFAULTS.hold, 0, 1),
  };
}

function freshFinish() {
  return { active: false, entries: 0, entry: null, seen: false, held: false };
}

// One call per planning tick. `input` carries the numbers the planner already
// computed; the ledger lives on the board for diagnostics only.
function finishUpdate(board, input, config = finishConfig()) {
  const state = (board.mfinish ??= freshFinish());
  const off = { active: false, state, entries: state.entries, entry: state.entry };
  if (!config.enabled) return off;
  // Mirror duels only: the layer is priced on a symmetric crown sprawl, and a
  // non-mirror cell would be judged by a gate it was never measured on.
  // The proof is latched: `shadow.armed` means the rival planner has been
  // replayed exactly for 28 consecutive frames, which no non-relay guard cell
  // reaches (anti/apex peak at 18/24), but the streak itself drops whenever the
  // shadow layer pauses to re-arm. Reading the live flag makes a finish window
  // collapse in the middle of a game the layer was already proven for
  // (`19/seat 1` is only armed from tick 735 and then kills 33 rival crowns to
  // 12 by tick 999), so one armed frame is enough for the rest of the game.
  if (input?.mirror) state.seen = true;
  else if (!state.seen) return off;
  if (!input?.single || input?.multi || input?.fog || input?.maze) return off;
  if (input?.closeSkip) return off;
  const turn = Number(input.turn) || 0;
  const enemyCrowns = Math.max(0, Number(input.enemyCrowns) || 0);
  const army = Math.max(0, Number(input.army) || 0);
  const enemyArmy = Math.max(0, Number(input.enemyArmy) || 0);
  const threatened = (Number(input.danger) || 0) > 0;
  const open =
    !threatened && enemyCrowns >= config.minCrowns && (enemyArmy <= 0 || army >= enemyArmy * config.floor);
  // Hold. The gate is a measurement of a symmetric attrition, and a single tick
  // of the army ratio slipping under the floor is not a change of regime: the
  // traced `28/seat 0` goes `closing` on at tick 850 and back off at 950 (ratio
  // 5849/6159 = 0.95) while its 2815-army lead is still rolling, and the stock
  // planner spends the next fifty ticks founding crowns instead of finishing.
  // So once open, the layer stays open until a home is actually threatened.
  // Exits are cheap: the funnel only reorders scores, and the lead stages on
  // its own path price.
  if (open) state.held = true;
  else if (threatened || !config.hold) state.held = false;
  const active = turn >= config.startTurn && (open || (state.held && !threatened));
  if (active && !state.active) {
    state.entries += 1;
    state.entry = { turn, army, enemyArmy, enemyCrowns };
  }
  if (process.env.BOT3_MEDIT_FINISH_TRACE === '1')
    console.error(
      `[mfinish] me=${board.me} t${turn} gate=${active} mirror=${input.mirror} single=${input.single} ` +
        `multi=${input.multi} fog=${input.fog} maze=${input.maze} skip=${input.closeSkip} ` +
        `army=${army}/${enemyArmy} ratio=${enemyArmy > 0 ? (army / enemyArmy).toFixed(2) : '-'} ` +
        `crowns=${enemyCrowns} danger=${input.danger}`,
    );
  state.active = active;
  return {
    active,
    state,
    entries: state.entries,
    entry: state.entry,
    pushTurn: config.pushTurn,
    pushScale: config.pushScale,
    held: state.held,
  };
}

module.exports = { finishConfig, finishUpdate, freshFinish, DEFAULTS };
