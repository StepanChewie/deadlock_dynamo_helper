import { itemGeneralStrengthV2 } from '../src/statlocker-adaptive/item-general-strength-v2';
import { StatlockerWpaPatchDataV1 } from '../src/statlocker-adaptive/statlocker-adaptive.types';

function patchData(rows: readonly [heroId: number, itemId: number, meanWpa: number, sampleSize: number][]) {
  return {
    patchId: 'p1',
    items: rows.map(([heroId, itemId, meanWpa, sampleSize]) => ({
      heroId, itemId, meanWpa, sampleSize, gameState: {}, purchaseTiming: {},
    })),
  } as unknown as StatlockerWpaPatchDataV1;
}

describe('itemGeneralStrengthV2', () => {
  it('trusts a large hero sample and pulls a small one toward the all-hero mean', () => {
    const data = patchData([
      [1, 10, 0.05, 100_000],
      [1, 20, 0.05, 30],
      [2, 10, 0, 1_000_000],
      [2, 20, 0, 1_000_000],
    ]);

    const strength = itemGeneralStrengthV2(data, 1, 300);

    expect(strength(10)).toBeCloseTo(0.05, 3);
    expect(strength(20)).toBeGreaterThan(0);
    expect(strength(20)).toBeLessThan(0.006);
  });

  it('uses the all-hero mean when the hero has no data and zero for an unknown item', () => {
    const strength = itemGeneralStrengthV2(patchData([[2, 10, 0.02, 1_000]]), 1, 300);

    expect(strength(10)).toBeCloseTo(0.02);
    expect(strength(99)).toBe(0);
    expect(itemGeneralStrengthV2(undefined, 1, 300)(10)).toBe(0);
  });
});
