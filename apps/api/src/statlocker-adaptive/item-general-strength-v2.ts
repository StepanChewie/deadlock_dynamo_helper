import { StatlockerWpaPatchDataV1 } from './statlocker-adaptive.types';

/**
 * General WPA of every item on one hero. A hero-item pair is often a few hundred
 * purchases, so each value is pulled toward the item's mean over all heroes.
 */
export function itemGeneralStrengthV2(
  wpaPatchData: StatlockerWpaPatchDataV1 | undefined,
  heroId: number,
  samplePrior: number,
): (itemId: number) => number {
  const allHeroes = new Map<number, { count: number; weightedWpa: number }>();
  const ownHero = new Map<number, { count: number; weightedWpa: number }>();
  for (const row of wpaPatchData?.items ?? []) {
    if (!Number.isFinite(row.meanWpa) || !Number.isFinite(row.sampleSize) || row.sampleSize <= 0) continue;
    for (const target of row.heroId === heroId ? [allHeroes, ownHero] : [allHeroes]) {
      const total = target.get(row.itemId) ?? { count: 0, weightedWpa: 0 };
      total.count += row.sampleSize;
      total.weightedWpa += row.meanWpa * row.sampleSize;
      target.set(row.itemId, total);
    }
  }

  return (itemId) => {
    const pooled = allHeroes.get(itemId);
    if (!pooled) return 0;
    const prior = pooled.weightedWpa / pooled.count;
    const own = ownHero.get(itemId) ?? { count: 0, weightedWpa: 0 };
    return (own.weightedWpa + prior * samplePrior) / (own.count + samplePrior);
  };
}
