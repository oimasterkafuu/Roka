import type { AiDifficulty, UnratedReason } from './types';

export function getMatchUnratedReason(
  difficulty: AiDifficulty,
  seatTeams: readonly number[],
): UnratedReason | undefined {
  if (difficulty === 'simple') return 'simple_mode';
  if (difficulty === 'very_easy') return 'very_easy_mode';
  const sizes = new Map<number, number>();
  for (const team of seatTeams) {
    if (Number.isSafeInteger(team) && team > 0) sizes.set(team, (sizes.get(team) ?? 0) + 1);
  }
  if (new Set(sizes.values()).size > 1) return 'unequal_team_sizes';
}
