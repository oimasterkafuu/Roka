export async function seedRatings(store, ratings, now = Date.now()) {
  for (const [username, rating] of Object.entries(ratings)) {
    const user = store.usersByKey.get(username.toLowerCase());
    if (!user) throw new Error(`Missing rating fixture user ${username}`);
    Object.assign(user, {
      rating,
      ratingDeviation: 80,
      ratingVolatility: 0.06,
      ratingGames: 20,
      ratingDeviationAt: now,
      lastPlayedAt: now,
      lastGameAt: now,
      ratingHistory: [{ t: now, r: rating }],
    });
  }
  await store.persist();
}
