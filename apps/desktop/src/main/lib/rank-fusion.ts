/** Fuses ranked id lists: each list adds `weight / (k + rank)` to an id, and ties break by id so the order is stable. */
export function reciprocalRankFusion(
  rankedLists: Array<Array<string>>,
  k = 60,
  weights?: ReadonlyArray<number>,
): Array<{ id: string; score: number }> {
  const scores = new Map<string, number>();
  for (const [listIndex, list] of rankedLists.entries()) {
    const weight = weights?.[listIndex] ?? 1;
    if (weight <= 0) continue;
    for (const [index, id] of [...new Set(list)].entries()) {
      scores.set(id, (scores.get(id) ?? 0) + weight / (k + index + 1));
    }
  }
  return [...scores]
    .map(([id, score]) => ({ id, score }))
    .sort(
      (left, right) =>
        right.score - left.score || left.id.localeCompare(right.id),
    );
}
