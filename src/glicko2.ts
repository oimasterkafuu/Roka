import type { GameResultEntry } from './types';

export const GLICKO2 = {
  scale: 173.7178,
  origin: 1500,
  tau: 0.5,
  initialVolatility: 0.06,
  minVolatility: 0.0001,
  maxVolatility: 0.2,
  minDeviation: 30,
  maxDeviation: 350,
  provisionalDeviation: 110,
  periodMs: 86_400_000,
  solverTolerance: 0.000001,
} as const;

export interface GlickoRating {
  rating: number;
  ratingDeviation: number;
  ratingVolatility: number;
}

export interface RatingView extends GlickoRating {
  ratingGames: number;
  provisional: boolean;
}

export interface RatingOpponent {
  rating: number;
  ratingDeviation: number;
  score: number;
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

export const isProvisionalRating = (deviation: number): boolean => deviation > GLICKO2.provisionalDeviation;

export const publicRating = (
  rating: number,
  ratingGames: number,
  initialRating: number = GLICKO2.origin,
): number => Math.max(0, Math.round(rating - initialRating / 2 ** ratingGames));

export const inflateDeviation = (deviation: number, volatility: number, elapsedMs: number): number =>
  clamp(
    Math.hypot(deviation, GLICKO2.scale * volatility * Math.sqrt(Math.max(0, elapsedMs) / GLICKO2.periodMs)),
    GLICKO2.minDeviation,
    GLICKO2.maxDeviation,
  );

const solveVolatility = (volatility: number, phi: number, variance: number, delta: number): number => {
  const { tau, solverTolerance } = GLICKO2;
  const logVariance = 2 * Math.log(volatility);
  const base = phi ** 2 + variance;
  const target = delta ** 2 - base;
  const evaluate = (value: number): number => {
    const exp = Math.exp(value);
    const ratio = exp / (base + exp);
    return (ratio * (target - exp)) / (2 * (base + exp)) - (value - logVariance) / tau ** 2;
  };
  let left = logVariance;
  let right = target > 0 ? Math.log(target) : logVariance - tau;
  if (target <= 0) {
    for (let step = 2; evaluate(right) < 0; step += 1) right = logVariance - step * tau;
  }
  let leftValue = evaluate(left);
  let rightValue = evaluate(right);
  for (let iteration = 0; Math.abs(right - left) > solverTolerance && iteration < 100; iteration += 1) {
    const pivot = left + ((left - right) * leftValue) / (rightValue - leftValue);
    const pivotValue = evaluate(pivot);
    if (pivotValue * rightValue <= 0) {
      left = right;
      leftValue = rightValue;
    } else {
      leftValue /= 2;
    }
    right = pivot;
    rightValue = pivotValue;
  }
  return clamp(Math.exp(left / 2), GLICKO2.minVolatility, GLICKO2.maxVolatility);
};

export const updateGlicko2 = (player: GlickoRating, opponents: readonly RatingOpponent[]): GlickoRating => {
  if (opponents.length === 0) return player;
  const { scale, minDeviation, maxDeviation, minVolatility, maxVolatility } = GLICKO2;
  const phi = clamp(player.ratingDeviation, minDeviation, maxDeviation) / scale;
  const volatility = clamp(player.ratingVolatility, minVolatility, maxVolatility);
  let information = 0;
  let surprise = 0;
  for (const opponent of [...opponents].sort(
    (first, second) =>
      first.rating - second.rating ||
      first.ratingDeviation - second.ratingDeviation ||
      first.score - second.score,
  )) {
    const weight = 1 / Math.sqrt(1 + (3 * (opponent.ratingDeviation / scale) ** 2) / Math.PI ** 2);
    const difference = clamp((player.rating - opponent.rating) / scale, -35, 35);
    const expected = 1 / (1 + Math.exp(-weight * difference));
    information += weight ** 2 * expected * (1 - expected);
    surprise += weight * (opponent.score - expected);
  }
  const variance = 1 / information;
  const ratingVolatility = solveVolatility(volatility, phi, variance, variance * surprise);
  const prior = Math.hypot(phi, ratingVolatility);
  const posteriorVariance = 1 / (1 / prior ** 2 + information);
  return {
    rating: player.rating + scale * posteriorVariance * surprise,
    ratingDeviation: clamp(scale * Math.sqrt(posteriorVariance), minDeviation, maxDeviation),
    ratingVolatility,
  };
};

export const compareTeams = (members: readonly (GameResultEntry & GlickoRating)[]) => {
  const teams = new Map<number, { rank: number; ratings: number[]; deviations: number[] }>();
  for (const member of members) {
    const team = teams.get(member.team) ?? { rank: member.rank, ratings: [], deviations: [] };
    team.rank = Math.min(team.rank, member.rank);
    team.ratings.push(member.rating);
    team.deviations.push(member.ratingDeviation);
    teams.set(member.team, team);
  }
  const summaries = [...teams].map(([team, { rank, ratings, deviations }]) => ({
    team,
    rank,
    rating: ratings
      .sort((first, second) => first - second)
      .reduce((sum, rating) => sum + rating / ratings.length, 0),
    ratingDeviation: Math.hypot(...deviations.sort((first, second) => first - second)) / deviations.length,
  }));
  return (team: number): RatingOpponent[] => {
    const own = teams.get(team);
    if (!own) return [];
    return summaries
      .filter((other) => other.team !== team)
      .map((other) => ({
        rating: other.rating,
        ratingDeviation: other.ratingDeviation,
        score: own.rank < other.rank ? 1 : own.rank === other.rank ? 0.5 : 0,
      }));
  };
};

export const ratingUsernameKey = (username: string): string => username.trim().toLowerCase();

export const settleGlicko2 = (
  result: readonly GameResultEntry[],
  getEligibleRating: (username: string) => GlickoRating | undefined,
  requireEstablishedOpponent = true,
): Map<string, GlickoRating> => {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const ranks = new Map<number, number>();
  const valid = result
    .filter((entry) => {
      const key = ratingUsernameKey(entry.uid);
      if (
        !key ||
        !Number.isSafeInteger(entry.team) ||
        entry.team < 1 ||
        !Number.isSafeInteger(entry.rank) ||
        entry.rank < 1
      )
        return false;
      if (seen.has(key)) duplicates.add(key);
      seen.add(key);
      return true;
    })
    .filter((entry) => !duplicates.has(ratingUsernameKey(entry.uid)));
  for (const entry of valid) ranks.set(entry.team, Math.min(entry.rank, ranks.get(entry.team) ?? entry.rank));
  const members = valid.flatMap((entry) => {
    const state = getEligibleRating(entry.uid);
    if (!state) return [];
    return [{ ...entry, ...state, rank: ranks.get(entry.team) ?? entry.rank }];
  });
  const opponentsFor = compareTeams(members);
  const establishedTeams = new Set(
    members.filter((member) => !isProvisionalRating(member.ratingDeviation)).map((member) => member.team),
  );
  const updates = new Map<string, GlickoRating>();
  for (const member of members) {
    const opponents = opponentsFor(member.team);
    if (
      !opponents.length ||
      (requireEstablishedOpponent &&
        isProvisionalRating(member.ratingDeviation) &&
        ![...establishedTeams].some((team) => team !== member.team))
    )
      continue;
    updates.set(ratingUsernameKey(member.uid), updateGlicko2(member, opponents));
  }
  return updates;
};
