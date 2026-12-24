import { Logger } from '@nestjs/common';
import { StatlockerRefreshService } from '../src/statlocker-adaptive/statlocker-refresh.service';
import { statlockerV1Fixtures } from './fixtures/statlocker-v1';

const identity = {
  rulesetVersion: 'ruleset-a',
  catalogSha256: 'a'.repeat(64),
};

const EXPECTED_STATLOCKER_HERO_POOL = [
  1, 2, 3, 4, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
  25, 27, 31, 35, 50, 52, 58, 60, 63, 64, 65, 66, 67, 69, 72, 76, 77, 78, 79, 80, 81,
  84, 85, 86, 87, 88,
] as const;

function createHarness(options: {
  observeIdentity?: boolean;
  archetypeRefreshV2?: any;
  archetypeSnapshotStoreV2?: any;
} = {}) {
  let releaseCollector: (() => void) | undefined;
  let publishSequence = 0;
  const block = { enabled: false };
  const collector = {
    collectBatch: jest.fn(async (targets: readonly any[]) => {
      if (block.enabled) {
        await new Promise<void>((resolve) => { releaseCollector = resolve; });
      }
      return {
        statlockerPatchId: '15-1',
        fetchedAt: '2026-08-31T12:00:00.000Z',
        datasets: targets.map((target) => ({
          ...target,
          path: target.dataset,
          status: 200,
          fetchedAt: '2026-08-31T12:00:00.000Z',
          statlockerPatchId: '15-1',
          data:
            target.dataset === 'WPA_PATCH_DATA' ? statlockerV1Fixtures.patchData :
            target.dataset === 'VS_HERO_WPA' ? statlockerV1Fixtures.vsHero :
            target.dataset === 'T4_CHAINS' ? statlockerV1Fixtures.t4Chains :
            target.dataset === 'HERO_LEADERBOARD' ? statlockerV1Fixtures.leaderboard :
            target.dataset === 'PRO_BUILD_ANALYSIS' ? statlockerV1Fixtures.proBuild :
            statlockerV1Fixtures.filteredItems,
        })),
        failures: [],
      };
    }),
  };
  const normalizer = {
    normalizeWpaPatchData: jest.fn(() => ({ dataset: 'WPA_PATCH_DATA', scopeKey: 'patch:15-1', statlockerPatchId: '15-1', contentSha256: '1'.repeat(64), payload: { patchId: '15-1', items: [] } })),
    normalizeVsHeroWpa: jest.fn(() => ({ dataset: 'VS_HERO_WPA', scopeKey: 'global', statlockerPatchId: '15-1', contentSha256: '2'.repeat(64), payload: { slices: [] } })),
    normalizeT4Chains: jest.fn(() => ({ dataset: 'T4_CHAINS', scopeKey: 'global', statlockerPatchId: '15-1', contentSha256: '3'.repeat(64), payload: { chains: [] } })),
    normalizeHeroLeaderboard: jest.fn((_: unknown, __: string, heroId: number) => ({
      dataset: 'HERO_LEADERBOARD',
      scopeKey: `hero:${heroId}`,
      statlockerPatchId: '15-1',
      contentSha256: `${heroId}`.padStart(64, '0').slice(-64),
      payload: { heroId, profiles: [{ accountId: '101', heroId, rank: 1 }] },
    })),
    normalizeProBuildAnalysis: jest.fn((_: unknown, __: string, accountId: string, heroId: number) => ({
      dataset: 'PRO_BUILD_ANALYSIS',
      scopeKey: `hero:${heroId}:account:${accountId}`,
      statlockerPatchId: '15-1',
      contentSha256: `${heroId}${accountId}`.padStart(64, '0').slice(-64),
      payload: { accountId, heroId, items: [] },
    })),
    normalizeWpaFilteredItems: jest.fn((_: unknown, __: string, heroId: number) => ({
      dataset: 'WPA_FILTERED_ITEMS',
      scopeKey: `hero:${heroId}`,
      statlockerPatchId: '15-1',
      contentSha256: `life${heroId}`.padEnd(64, '0').slice(-64),
      payload: { heroId, items: [] },
    })),
  };
  const active = new Map<string, any>();
  const publish = jest.fn(async (input: any): Promise<any> => {
    const key = [input.dataset, input.rulesetVersion, input.catalogSha256, input.statlockerPatchId, input.scopeKey].join('|');
    const current = active.get(key);
    if (current?.contentSha256 === input.contentSha256) {
      current.fetchedAt = input.fetchedAt;
      return current;
    }
    publishSequence += 1;
    const saved: any = { ...input, snapshotId: `snapshot-${publishSequence}` };
    active.set(key, saved);
    return saved;
  });
  const store: any = {
    publish,
    getActive: jest.fn((lookup: any) => active.get([
      lookup.dataset,
      lookup.rulesetVersion,
      lookup.catalogSha256,
      lookup.statlockerPatchId,
      lookup.scopeKey,
    ].join('|'))),
    listActive: jest.fn(() => [...active.values()]),
  };
  const versionRepo = {
    find: jest.fn().mockResolvedValue([{
      rulesetKey: identity.rulesetVersion,
      payloadSha256: identity.catalogSha256,
      importedAt: new Date('2026-09-01T00:00:00.000Z'),
      catalogVersionId: 'catalog-a',
    }]),
  };
  let rawSnapshotSequence = 0;
  const rawVsHeroWpaStore = {
    persistCollected: jest.fn(async (input: any) => {
      rawSnapshotSequence += 1;
      return {
        snapshotId: `raw-snapshot-${rawSnapshotSequence}`,
        ingestStatus: 'PENDING',
        statlockerPatchId: input.statlockerPatchId,
      };
    }),
  };
  const vsHeroWpaRowNormalizer = {
    normalize: jest.fn(() => [
      { heroId: 10, enemyHeroId: 20, itemId: 1, count: 10, deltaWpa: 0.02, rankBucket: 'rank_8' },
    ]),
  };
  const vsHeroWpaPublisher = {
    publish: jest.fn(async (input: any) => ({ snapshotId: input.snapshotId, rowCount: input.rows.length })),
    markFailed: jest.fn(async () => undefined),
  };
  const service = new (StatlockerRefreshService as any)(
    collector,
    normalizer,
    store,
    undefined,
    versionRepo,
    rawVsHeroWpaStore,
    vsHeroWpaRowNormalizer,
    vsHeroWpaPublisher,
    undefined,
    options.archetypeRefreshV2,
    options.archetypeSnapshotStoreV2,
  ) as StatlockerRefreshService;
  if (options.observeIdentity !== false) service.observeGameIdentity(identity, 1_000);

  return {
    service,
    collector,
    normalizer,
    store,
    active,
    versionRepo,
    block,
    rawVsHeroWpaStore,
    vsHeroWpaRowNormalizer,
    vsHeroWpaPublisher,
    release: () => releaseCollector?.(),
  };
}

describe('StatlockerRefreshService', () => {
  it('gates global refresh by TTL', async () => {
    const h = createHarness();
    const vsHeroTargets = () => h.collector.collectBatch.mock.calls
      .flatMap(([targets]) => targets)
      .filter((target: any) => target.dataset === 'VS_HERO_WPA');

    await h.service.refreshGlobalNow(false, 1_000);
    // The first tick is what publishes the evidence the resolved patch is read from, so
    // the patch-keyed matchup target re-arms exactly once on the tick after it. Settle
    // that here so the assertions below are about the TTL and nothing else.
    await h.service.refreshGlobalNow(false, 1_001);
    const settledCollections = h.collector.collectBatch.mock.calls.length;
    const settledVsHero = vsHeroTargets().length;

    // Repeated scheduler ticks inside the TTLs re-fetch nothing.
    await h.service.refreshGlobalNow(false, 1_002);
    await h.service.refreshGlobalNow(false, 1_003);
    expect(h.collector.collectBatch).toHaveBeenCalledTimes(settledCollections);

    // 23h in, the small T4_CHAINS is due on its own 30 minute cadence, but the daily
    // WPA_PATCH_DATA and VS_HERO_WPA targets are still inside their 24h TTLs.
    await h.service.refreshGlobalNow(false, 1_001 + 23 * 60 * 60_000);
    expect(vsHeroTargets()).toHaveLength(settledVsHero);

    // Past the 24h TTL the daily matchup target is due again.
    await h.service.refreshGlobalNow(false, 1_001 + 24 * 60 * 60_000 + 1);
    expect(vsHeroTargets()).toHaveLength(settledVsHero + 1);
  });

  it('uses single-flight for the same global identity', async () => {
    const h = createHarness();
    h.block.enabled = true;
    const first = h.service.refreshGlobalNow(true, 1_000);
    const second = h.service.refreshGlobalNow(true, 1_000);
    expect(h.collector.collectBatch).toHaveBeenCalledTimes(1);
    h.release();
    await Promise.all([first, second]);
  });

  it('preserves published snapshots when a later refresh fails', async () => {
    const h = createHarness();
    await h.service.refreshGlobalNow(true, 1_000);
    const before = [...h.active.values()].map((entry) => entry.snapshotId);
    h.collector.collectBatch.mockRejectedValueOnce(new Error('collector failed'));

    await expect(h.service.refreshGlobalNow(true, 2_000)).rejects.toThrow('collector failed');
    expect([...h.active.values()].map((entry) => entry.snapshotId)).toEqual(before);
  });

  it('enqueueHeroRefresh is fire-and-forget and records active hero scope', () => {
    const h = createHarness();
    h.block.enabled = true;
    expect(h.service.enqueueHeroRefresh(10, 1_000)).toBeUndefined();
    expect(h.service.getStatus().activeHeroIds).toEqual([10]);
    h.release();
  });

  it('keeps duplicate normalized content on the same active snapshots', async () => {
    const h = createHarness();
    await h.service.refreshGlobalNow(true, 1_000);
    const snapshotIdsAfterFirst = [...h.active.values()].map((entry) => entry.snapshotId).sort();

    await h.service.refreshGlobalNow(true, 2_000);

    expect([...h.active.values()].map((entry) => entry.snapshotId).sort()).toEqual(snapshotIdsAfterFirst);
  });

  it('walks the complete current Statlocker hero pool without active-player observations', async () => {
    const h = createHarness();
    const startMs = Date.parse('2026-09-01T00:00:00.000Z');

    for (let index = 0; index < EXPECTED_STATLOCKER_HERO_POOL.length; index += 1) {
      await h.service.scheduledTick(startMs + index * 60_000);
    }

    const leaderboardHeroIds = h.collector.collectBatch.mock.calls
      .flatMap(([targets]) => targets)
      .filter((target: any) => target.dataset === 'HERO_LEADERBOARD')
      .map((target: any) => target.heroId);

    expect(leaderboardHeroIds).toEqual(EXPECTED_STATLOCKER_HERO_POOL);
  });

  it('refreshes hero data before the two-day freshness deadline', async () => {
    const h = createHarness();
    const startMs = Date.parse('2026-09-01T00:00:00.000Z');
    await h.service.refreshHeroNow(6, false, startMs);
    h.collector.collectBatch.mockClear();

    await h.service.refreshHeroNow(6, false, startMs + (35 * 60 * 60_000));
    expect(h.collector.collectBatch).not.toHaveBeenCalled();

    await h.service.refreshHeroNow(6, false, startMs + (37 * 60 * 60_000));
    expect(h.collector.collectBatch).toHaveBeenCalled();
  });

  it('refreshes a hero when its legacy evidence is fresh but the V2 snapshot is missing', async () => {
    const v2SnapshotStore = {
      hasActive: jest.fn().mockResolvedValue(false),
    };
    const archetypeRefreshV2 = {
      refreshHero: jest.fn().mockResolvedValue({ published: true }),
    };
    const h = createHarness({ archetypeRefreshV2, archetypeSnapshotStoreV2: v2SnapshotStore });
    const startMs = Date.parse('2026-09-01T00:00:00.000Z');

    await h.service.refreshGlobalNow(true, startMs);
    await h.service.refreshHeroNow(6, true, startMs);
    h.collector.collectBatch.mockClear();

    await h.service.refreshHeroNow(6, false, startMs + 60 * 60_000);

    expect(v2SnapshotStore.hasActive).toHaveBeenCalledWith({
      heroId: 6,
      rulesetVersion: identity.rulesetVersion,
      statlockerPatchId: '15-1',
      catalogSha256: identity.catalogSha256,
    });
    expect(h.collector.collectBatch).toHaveBeenCalledWith([
      { dataset: 'HERO_LEADERBOARD', scopeKey: 'hero:6', heroId: 6 },
    ]);
  });

  it('does not collect a hero again right after its archetype was refused', async () => {
    const v2SnapshotStore = { hasActive: jest.fn().mockResolvedValue(false) };
    const archetypeRefreshV2 = {
      refreshHero: jest.fn().mockResolvedValue({ published: false, reasonCodes: ['INSUFFICIENT_TOP_TEN_PROFILES'] }),
    };
    const h = createHarness({ archetypeRefreshV2, archetypeSnapshotStoreV2: v2SnapshotStore });
    const startMs = Date.parse('2026-09-01T00:00:00.000Z');
    await h.service.refreshGlobalNow(true, startMs);

    await h.service.refreshHeroNow(6, false, startMs);
    h.collector.collectBatch.mockClear();

    await h.service.refreshHeroNow(6, false, startMs + 5 * 60_000);
    expect(h.collector.collectBatch).not.toHaveBeenCalled();

    await h.service.refreshHeroNow(6, false, startMs + 16 * 60_000);
    expect(h.collector.collectBatch).toHaveBeenCalled();
  });

  it('collects a hero at once when only the startup recompile has failed for it', async () => {
    const v2SnapshotStore = { hasActive: jest.fn().mockResolvedValue(false) };
    const archetypeRefreshV2 = {
      refreshHero: jest.fn().mockResolvedValue({ published: false, reasonCodes: ['HERO_LEADERBOARD_SNAPSHOT_MISSING'] }),
    };
    const h = createHarness({ archetypeRefreshV2, archetypeSnapshotStoreV2: v2SnapshotStore });
    const startMs = Date.now();
    await h.service.refreshGlobalNow(true, startMs);
    h.service.onApplicationBootstrap();
    await new Promise((resolve) => setImmediate(resolve));
    expect(archetypeRefreshV2.refreshHero).toHaveBeenCalled();
    h.collector.collectBatch.mockClear();

    await h.service.refreshHeroNow(6, false, startMs + 60_000);

    expect(h.collector.collectBatch).toHaveBeenCalled();
  });

  it('walks every hero for V2 backfill even when all legacy evidence is fresh', async () => {
    const publishedHeroes = new Set<number>();
    const v2SnapshotStore = {
      hasActive: jest.fn(async ({ heroId }: { heroId: number }) => publishedHeroes.has(heroId)),
    };
    const archetypeRefreshV2 = {
      refreshHero: jest.fn(async (heroId: number) => {
        publishedHeroes.add(heroId);
        return { published: true };
      }),
    };
    const h = createHarness({ archetypeRefreshV2, archetypeSnapshotStoreV2: v2SnapshotStore });
    const startMs = Date.parse('2026-09-01T00:00:00.000Z');

    await h.service.refreshGlobalNow(true, startMs);
    for (const heroId of EXPECTED_STATLOCKER_HERO_POOL) {
      const common = {
        rulesetVersion: identity.rulesetVersion,
        catalogSha256: identity.catalogSha256,
        statlockerPatchId: '15-1',
        fetchedAt: new Date(startMs),
      };
      h.active.set([
        'HERO_LEADERBOARD',
        identity.rulesetVersion,
        identity.catalogSha256,
        '15-1',
        `hero:${heroId}`,
      ].join('|'), {
        ...common,
        dataset: 'HERO_LEADERBOARD',
        scopeKey: `hero:${heroId}`,
      });
      h.active.set([
        'CONSENSUS_SKELETON',
        identity.rulesetVersion,
        identity.catalogSha256,
        '15-1',
        `hero:${heroId}:consensus`,
      ].join('|'), {
        ...common,
        dataset: 'CONSENSUS_SKELETON',
        scopeKey: `hero:${heroId}:consensus`,
      });
    }

    for (let index = 0; index < EXPECTED_STATLOCKER_HERO_POOL.length; index += 1) {
      await h.service.scheduledTick(startMs + index * 60_000);
    }

    expect([...publishedHeroes].sort((left, right) => left - right)).toEqual(EXPECTED_STATLOCKER_HERO_POOL);
    expect(archetypeRefreshV2.refreshHero.mock.calls.map(([heroId]) => heroId)).toEqual(EXPECTED_STATLOCKER_HERO_POOL);
  });

  it('bootstraps collection identity from the latest serving catalog when no recommendation was served', async () => {
    const h = createHarness({ observeIdentity: false });
    const nowMs = Date.parse('2026-09-01T00:00:00.000Z');

    await h.service.scheduledTick(nowMs);

    expect(h.versionRepo.find).toHaveBeenCalledWith({
      order: { importedAt: 'DESC', catalogVersionId: 'DESC' },
      take: 1,
    });
    expect(h.service.getStatus().identity).toEqual(identity);
    const leaderboardTargets = h.collector.collectBatch.mock.calls
      .flatMap(([targets]) => targets)
      .filter((target: any) => target.dataset === 'HERO_LEADERBOARD');
    expect(leaderboardTargets).toHaveLength(1);
  });

  describe('startup archetype recompile', () => {
    let loggerError: jest.SpyInstance;

    beforeEach(() => {
      loggerError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      loggerError.mockRestore();
    });

    function seedPatchRow(h: ReturnType<typeof createHarness>, fetchedAt: Date): void {
      h.active.set([
        'WPA_PATCH_DATA',
        identity.rulesetVersion,
        identity.catalogSha256,
        '15-1',
        'patch:current',
      ].join('|'), {
        dataset: 'WPA_PATCH_DATA',
        scopeKey: 'patch:current',
        rulesetVersion: identity.rulesetVersion,
        catalogSha256: identity.catalogSha256,
        statlockerPatchId: '15-1',
        contentSha256: '1'.repeat(64),
        fetchedAt,
      });
    }

    it('recompiles every pool hero sequentially with the resolved identity on bootstrap', async () => {
      const pending: Array<() => void> = [];
      const archetypeRefreshV2 = {
        refreshHero: jest.fn((_heroId: number) => new Promise<void>((resolve) => { pending.push(resolve); })),
      };
      const h = createHarness({ archetypeRefreshV2 });
      seedPatchRow(h, new Date(Date.parse('2026-09-01T00:00:00.000Z')));

      h.service.onApplicationBootstrap();

      expect(archetypeRefreshV2.refreshHero).toHaveBeenCalledTimes(1);
      expect(archetypeRefreshV2.refreshHero).toHaveBeenCalledWith(1, {
        rulesetVersion: identity.rulesetVersion,
        catalogSha256: identity.catalogSha256,
        statlockerPatchId: '15-1',
      }, expect.any(Number));

      while (pending.length > 0) {
        pending.shift()!();
        await new Promise((resolve) => setImmediate(resolve));
      }

      expect(archetypeRefreshV2.refreshHero).toHaveBeenCalledTimes(EXPECTED_STATLOCKER_HERO_POOL.length);
      expect(archetypeRefreshV2.refreshHero.mock.calls.map(([heroId]) => heroId)).toEqual(EXPECTED_STATLOCKER_HERO_POOL);
    });

    it('continues the startup recompile when one hero fails', async () => {
      const archetypeRefreshV2 = {
        refreshHero: jest.fn(async (heroId: number) => {
          if (heroId === 6) throw new Error('recompile failed for hero');
          return { published: true };
        }),
      };
      const h = createHarness({ archetypeRefreshV2 });
      seedPatchRow(h, new Date(Date.parse('2026-09-01T00:00:00.000Z')));

      h.service.onApplicationBootstrap();
      await new Promise((resolve) => setImmediate(resolve));

      expect(archetypeRefreshV2.refreshHero.mock.calls.map(([heroId]) => heroId)).toEqual(EXPECTED_STATLOCKER_HERO_POOL);
      expect(loggerError).toHaveBeenCalledWith(expect.stringContaining('hero 6'));
    });

    it('skips the startup recompile when no identity is available', async () => {
      const archetypeRefreshV2 = {
        refreshHero: jest.fn(),
      };
      const h = createHarness({ observeIdentity: false, archetypeRefreshV2 });
      h.versionRepo.find.mockResolvedValue([]);

      h.service.onApplicationBootstrap();
      await new Promise((resolve) => setImmediate(resolve));

      expect(archetypeRefreshV2.refreshHero).not.toHaveBeenCalled();
    });

    it('does not start a second startup recompile while one is in flight', async () => {
      const pending: Array<() => void> = [];
      const archetypeRefreshV2 = {
        refreshHero: jest.fn((_heroId: number) => new Promise<void>((resolve) => { pending.push(resolve); })),
      };
      const h = createHarness({ archetypeRefreshV2 });
      seedPatchRow(h, new Date(Date.parse('2026-09-01T00:00:00.000Z')));

      h.service.onApplicationBootstrap();
      h.service.onApplicationBootstrap();
      expect(archetypeRefreshV2.refreshHero).toHaveBeenCalledTimes(1);

      while (pending.length > 0) {
        pending.shift()!();
        await new Promise((resolve) => setImmediate(resolve));
      }

      expect(archetypeRefreshV2.refreshHero.mock.calls.map(([heroId]) => heroId)).toEqual(EXPECTED_STATLOCKER_HERO_POOL);
    });
  });
});
