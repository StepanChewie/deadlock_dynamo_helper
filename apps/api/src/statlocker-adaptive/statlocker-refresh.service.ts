import { Injectable, Logger, OnApplicationBootstrap, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { referenceHeroIds } from '../deadlock-live/reference-names';
import { RecommendationItemCatalogVersionV1 } from '../deadlock-live/entities/recommendation-item-catalog-version-v1.entity';
import {
  StatlockerBrowserCollectionResultV1,
  StatlockerBrowserCollectorService,
  StatlockerCollectedDatasetV1,
  StatlockerCollectionTargetV1,
} from './statlocker-browser-collector.service';
import { BuildArchetypeRefreshV2Service } from './build-archetype-refresh-v2.service';
import { BuildArchetypeSnapshotStoreV2Service } from './build-archetype-snapshot-store-v2.service';
import { BuildSkeletonService } from './build-skeleton.service';
import { StatlockerNormalizerService } from './statlocker-normalizer.service';
import {
  StatlockerNormalizedDatasetV1,
  StatlockerNormalizedPayloadV1,
} from './statlocker-adaptive.types';
import { StatlockerSnapshotStoreService, StatlockerStoredSnapshotV1 } from './statlocker-snapshot-store.service';
import { StatlockerVsHeroWpaPublisherV1Service } from './statlocker-vs-hero-wpa-publisher-v1.service';
import { StatlockerVsHeroWpaRawStoreV1Service } from './statlocker-vs-hero-wpa-raw-store-v1.service';
import { StatlockerVsHeroWpaRowNormalizerV1Service } from './statlocker-vs-hero-wpa-row-normalizer-v1.service';

export interface StatlockerGameIdentityV1 {
  rulesetVersion: string;
  catalogSha256: string;
}

export interface StatlockerArchetypeRejectionV1 {
  heroId: number;
  reasonCodes: readonly string[];
}

export interface StatlockerRefreshStatusV1 {
  activeHeroIds: readonly number[];
  inFlightKeys: readonly string[];
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastError?: string;
  // When upstream was last actually reached for VS_HERO_WPA, published or not.
  // Distinct from the age of the stored rows, which only advance when the content
  // changes: a dataset whose upstream copy is genuinely unchanged looks older
  // every day while being perfectly fresh, so row age alone cannot tell a healthy
  // refresh from one that has silently stopped.
  vsHeroWpaLastCheckAt?: string;
  // Heroes whose last archetype build was refused, and why. Without it a hero with
  // no build looks exactly like a hero nobody has refreshed yet.
  archetypeRejections: readonly StatlockerArchetypeRejectionV1[];
  identity?: StatlockerGameIdentityV1;
}

const MINUTE = 60_000;
import { AdaptiveRecommendationObservabilityV1Service } from './adaptive-recommendation-observability-v1.service';

const HOUR = 60 * MINUTE;
// Cadence is per dataset, not per "global". T4_CHAINS is small and cheap;
// WPA_PATCH_DATA is ~258 MB per fetch and is aggregated per patch, so it comes
// back byte-identical almost every time. Measured in production over 72 h: 68
// fetches, 67 of them the same content hash - about 12 GB/day of unchanged
// bytes, each one a full Chromium download. Only the small one keeps 30 minutes.
const T4_CHAINS_REFRESH_TTL_MS = 30 * MINUTE;
const WPA_PATCH_DATA_REFRESH_TTL_MS = 24 * HOUR;
const VS_HERO_WPA_REFRESH_TTL_MS = 24 * HOUR;
// A global dataset that FAILED is re-armed on the short cadence rather than waiting
// out its own TTL. Both day-long ones would otherwise lose a whole day of evidence to
// a single timeout - and the 258 MB fetch is precisely the one that times out.
const GLOBAL_RETRY_TTL_MS = 30 * MINUTE;
const HERO_REFRESH_TTL_MS = 36 * HOUR;
// A hero that came back with holes keeps what it has and is looked at again sooner.
const HERO_RETRY_TTL_MS = 2 * HOUR;
// A hero whose archetype could not be built is collected again after this pause, not
// on every request and every tick: each attempt is a browser session with 11 fetches.
const ARCHETYPE_RETRY_TTL_MS = 15 * MINUTE;
const DEFAULT_ACTIVE_HERO_TTL_MS = 30 * MINUTE;
const MAX_PROFILES_PER_HERO = 10;
const SNAPSHOT_SCHEMA_VERSION = 'statlocker-evidence-v1';
const COLLECTOR_VERSION = 'statlocker-browser-collector-v1';
const NORMALIZER_VERSION = 'statlocker-normalizer-v1';

@Injectable()
export class StatlockerRefreshService implements OnApplicationBootstrap {
  private readonly logger = new Logger(StatlockerRefreshService.name);
  private identity?: StatlockerGameIdentityV1;
  private readonly activeHeroes = new Map<number, number>();
  private readonly lastSuccessByKey = new Map<string, number>();
  private readonly lastFailureByKey = new Map<string, number>();
  private readonly archetypeRejections = new Map<number, readonly string[]>();
  private readonly lastArchetypeAttempt = new Map<string, number>();
  private lastVsHeroWpaCheckAt?: string;
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly activeHeroTtlMs = readBoundedMs(
    process.env.STATLOCKER_ACTIVE_HERO_TTL_MS,
    DEFAULT_ACTIVE_HERO_TTL_MS,
    MINUTE,
    24 * HOUR,
  );
  private poolCursor = 0;
  private lastAttemptAt?: string;
  private lastSuccessAt?: string;
  private lastError?: string;
  private startupRecompileInFlight = false;

  constructor(
    private readonly collector: StatlockerBrowserCollectorService,
    private readonly normalizer: StatlockerNormalizerService,
    private readonly store: StatlockerSnapshotStoreService,
    @Optional() private readonly skeleton?: BuildSkeletonService,
    @Optional()
    @InjectRepository(RecommendationItemCatalogVersionV1)
    private readonly catalogVersionRepo?: Repository<RecommendationItemCatalogVersionV1>,
    @Optional() private readonly rawVsHeroWpaStore?: StatlockerVsHeroWpaRawStoreV1Service,
    @Optional() private readonly vsHeroWpaRowNormalizer?: StatlockerVsHeroWpaRowNormalizerV1Service,
    @Optional() private readonly vsHeroWpaPublisher?: StatlockerVsHeroWpaPublisherV1Service,
    @Optional() private readonly observability?: AdaptiveRecommendationObservabilityV1Service,
    @Optional() private readonly archetypeRefreshV2?: BuildArchetypeRefreshV2Service,
    @Optional() private readonly archetypeSnapshotStoreV2?: BuildArchetypeSnapshotStoreV2Service,
  ) {}

  observeGameIdentity(identity: StatlockerGameIdentityV1, _nowMs = Date.now()): void {
    validateIdentity(identity);
    const changed =
      this.identity?.rulesetVersion !== identity.rulesetVersion ||
      this.identity?.catalogSha256.toLowerCase() !== identity.catalogSha256.toLowerCase();
    this.identity = {
      rulesetVersion: identity.rulesetVersion,
      catalogSha256: identity.catalogSha256.toLowerCase(),
    };
    if (changed) {
      this.lastSuccessByKey.clear();
      this.archetypeRejections.clear();
      this.poolCursor = 0;
    }
  }

  observeActiveHero(heroId: number, nowMs = Date.now()): void {
    if (!Number.isInteger(heroId) || heroId <= 0) return;
    this.activeHeroes.set(heroId, nowMs);
  }

  enqueueHeroRefresh(heroId: number, nowMs = Date.now()): void {
    this.observeActiveHero(heroId, nowMs);
    if (!Number.isInteger(heroId) || heroId <= 0) return;
    void this.refreshHeroNow(heroId, false, nowMs).catch((error) => {
      this.lastError = describeError(error);
    });
  }

  async refreshGlobalNow(force = false, nowMs = Date.now()): Promise<void> {
    const identity = this.requireIdentity();
    const key = this.globalRefreshKey(identity);
    const wpaPatchKey = `${key}:wpa-patch-data`;
    // Keyed by the patch the app will actually resolve, not by the identity alone.
    //
    // A rollover leaves every matchup row tagged with the previous patch, and
    // `findActive` matches on the patch id with no cross-patch fallback, so the matchup
    // term drops out of scoring until this dataset is fetched again. On the identity key
    // alone that meant waiting out the whole 24 h cadence: on 2026-10-07 the patch rolled
    // at 16:56 and the next fetch was not due until 15:40 the next day - ~22 h of degraded
    // builds - and patches were rolling roughly daily by then. Including the resolved patch
    // re-arms this dataset exactly once per rollover instead.
    const resolvedPatchId = this.resolveCurrentPatchId(identity);
    const vsHeroWpaKey = this.globalVsHeroWpaRefreshKey(identity, resolvedPatchId);
    const t4ChainsDue = force || this.isDue(key, T4_CHAINS_REFRESH_TTL_MS, nowMs);
    // WPA_PATCH_DATA keeps the identity key and its daily cadence on purpose: it is
    // ~258 MB per fetch, and re-arming it on every rollover would trade a bounded
    // matchup gap for a much larger transfer.
    const wpaPatchDue = force || this.isDue(wpaPatchKey, WPA_PATCH_DATA_REFRESH_TTL_MS, nowMs);
    const vsHeroWpaDue = force || this.isDue(vsHeroWpaKey, VS_HERO_WPA_REFRESH_TTL_MS, nowMs);
    if (!t4ChainsDue && !wpaPatchDue && !vsHeroWpaDue) return;

    const targets: StatlockerCollectionTargetV1[] = [];
    if (wpaPatchDue) targets.push({ dataset: 'WPA_PATCH_DATA', scopeKey: 'patch:current' });
    if (vsHeroWpaDue) targets.push({ dataset: 'VS_HERO_WPA', scopeKey: 'global' });
    if (t4ChainsDue) targets.push({ dataset: 'T4_CHAINS', scopeKey: 'global' });

    return this.singleFlight(key, async () => {
      this.markAttempt(nowMs);
      try {
        this.logger.log(
          `global refresh: t4ChainsDue=${t4ChainsDue} wpaPatchDue=${wpaPatchDue} `
          + `vsHeroWpaDue=${vsHeroWpaDue} resolvedPatch=${resolvedPatchId ?? 'unknown'} `
          + `targets=[${targets.map((target) => target.dataset).join(', ')}]`,
        );
        const result = await this.collector.collectBatch(targets);
        this.logger.log(
          `global refresh: collected [${result.datasets.map((entry) => entry.dataset).join(', ')}]`,
        );
        for (const dataset of result.datasets) {
          if (dataset.dataset === 'VS_HERO_WPA') {
            const rawSnapshot = await this.rawVsHeroWpaStore?.persistCollected({
              fetchedAt: new Date(dataset.fetchedAt),
              sourcePath: dataset.path,
              sourceStatus: dataset.status,
              statlockerPatchId: result.statlockerPatchId,
              rulesetVersion: identity.rulesetVersion,
              catalogSha256: identity.catalogSha256,
              collectorVersion: COLLECTOR_VERSION,
              rawPayload: dataset.data,
            });

            if (!rawSnapshot) {
              throw new Error('VS_HERO_WPA RAW persistence is unavailable');
            }

            // Upstream was reached and the payload stored, so this counts as a
            // check whether or not anything is republished below. Without this the
            // only trace of a healthy cycle is a row that did not change, which is
            // indistinguishable from a cycle that never ran.
            this.lastVsHeroWpaCheckAt = new Date(nowMs).toISOString();

            if (rawSnapshot.ingestStatus === 'PUBLISHED') {
              this.logger.log(
                'VS_HERO_WPA: upstream content unchanged, keeping snapshot '
                + `${rawSnapshot.snapshotId} fetched at ${rawSnapshot.fetchedAt}`
                + ' - nothing to republish, but the check succeeded',
              );
              continue;
            }

            const ingestStartedAt = Date.now();
            try {
              if (!this.vsHeroWpaRowNormalizer || !this.vsHeroWpaPublisher) {
                throw new Error('VS_HERO_WPA relational ingest dependencies are unavailable');
              }
              const rows = this.vsHeroWpaRowNormalizer.normalize(dataset.data, {
                snapshotId: rawSnapshot.snapshotId,
                statlockerPatchId: result.statlockerPatchId,
                rulesetVersion: identity.rulesetVersion,
                catalogSha256: identity.catalogSha256,
              });
              await this.vsHeroWpaPublisher.publish({
                snapshotId: rawSnapshot.snapshotId,
                rows,
              });
              this.observability?.recordWpaIngestOutcome({
                dataset: 'VS_HERO_WPA',
                durationMs: Date.now() - ingestStartedAt,
                rowCount: rows.length,
              });
            } catch (error) {
              this.observability?.recordWpaIngestOutcome({
                dataset: 'VS_HERO_WPA',
                durationMs: Date.now() - ingestStartedAt,
                rowCount: 0,
                failure: error instanceof Error ? error.message : String(error),
              });
              if (this.vsHeroWpaPublisher) {
                await this.vsHeroWpaPublisher.markFailed(rawSnapshot.snapshotId, error);
              }
              throw error;
            }
            continue;
          }

          const normalized = this.normalizeCollected(dataset, result.statlockerPatchId);
          const published = await this.publishObservation(normalized, identity, dataset);
          this.logger.log(
            `global refresh: published ${dataset.dataset} scope=${normalized.scopeKey} `
            + `snapshot=${published.snapshotId} fetchedAt=${published.fetchedAt.toISOString()}`,
          );
        }
        // A per-target failure does not throw - it arrives in result.failures - so
        // the key is marked either way and the outcome decides when to look again.
        const failed = new Set<string>(result.failures.map((failure) => failure.dataset));
        if (t4ChainsDue) this.recordGlobalOutcome(key, 'T4_CHAINS', failed, nowMs);
        if (wpaPatchDue) this.recordGlobalOutcome(wpaPatchKey, 'WPA_PATCH_DATA', failed, nowMs);
        if (vsHeroWpaDue) this.recordGlobalOutcome(vsHeroWpaKey, 'VS_HERO_WPA', failed, nowMs);
        this.markSuccess(nowMs);
        if (result.failures.length > 0) {
          // What came back was published and the rest waits for the next cycle.
          // Recorded after markSuccess so it stays visible in the status instead
          // of being cleared by it - a partial refresh must not read as a clean
          // one, which is how the 2026-09-17 outage stayed invisible.
          this.lastError = `partial collection: ${result.failures
            .map((failure) => `${failure.dataset} (${failure.error})`)
            .join('; ')}`;
          this.logger.warn(`global refresh: ${this.lastError}`);
        }
      } catch (error) {
        // This used to be silent. The error reached only `lastError`, which the
        // status endpoint does not expose, so a failing global refresh looked
        // exactly like a healthy one - and `lastSuccessAt` is shared with the
        // per-hero path, so even that did not give it away. A refresh that
        // "succeeds" while writing nothing is the shape of the 2026-09-17
        // incident: WPA_PATCH_DATA and T4_CHAINS went 4 and 8 days without a
        // fetch against a 30-minute TTL, and nothing anywhere said why.
        this.lastError = describeError(error);
        this.logger.error(`global refresh failed: ${describeError(error)}`);
        throw error;
      }
    });
  }

  async refreshHeroNow(heroId: number, force = false, nowMs = Date.now()): Promise<void> {
    if (!Number.isInteger(heroId) || heroId <= 0) return;
    const identity = this.requireIdentity();
    const key = this.heroRefreshKey(identity, heroId);
    if (!force && !(await this.isHeroDue(identity, heroId, nowMs))) return;
    return this.singleFlight(key, async () => {
      this.markAttempt(nowMs);
      try {
        const leaderboardResult = await this.collector.collectBatch([
          { dataset: 'HERO_LEADERBOARD', scopeKey: `hero:${heroId}`, heroId },
        ]);
        const leaderboardRaw = leaderboardResult.datasets[0];
        if (!leaderboardRaw) throw new Error(`Missing leaderboard collection for hero ${heroId}`);
        const leaderboard = this.normalizer.normalizeHeroLeaderboard(
          leaderboardRaw.data,
          leaderboardResult.statlockerPatchId,
          heroId,
        );
        await this.publishObservation(leaderboard, identity, leaderboardRaw);

        const problems: string[] = [];
        const profiles = leaderboard.payload.profiles.slice(0, MAX_PROFILES_PER_HERO);
        if (profiles.length > 0) {
          await this.collectHeroDatasets(profiles.map((profile) => ({
            dataset: 'PRO_BUILD_ANALYSIS',
            scopeKey: `hero:${heroId}:account:${profile.accountId}`,
            heroId,
            accountId: profile.accountId,
          })), identity, problems);
        }

        // The archetype needs only the leaderboard and the profiles, so it is built
        // before the lifecycle dataset: losing that one must not cost the hero its build.
        this.lastArchetypeAttempt.set(
          archetypeAttemptKey(heroId, identity, leaderboardResult.statlockerPatchId),
          nowMs,
        );
        await this.refreshArchetype(heroId, identity, leaderboardResult.statlockerPatchId, nowMs);

        await this.collectHeroDatasets(
          [{ dataset: 'WPA_FILTERED_ITEMS', scopeKey: `hero:${heroId}`, heroId }],
          identity,
          problems,
        );

        await this.skeleton?.rebuild({
          heroId,
          rulesetVersion: identity.rulesetVersion,
          catalogSha256: identity.catalogSha256,
          statlockerPatchId: leaderboardResult.statlockerPatchId,
        });
        this.lastSuccessByKey.set(key, nowMs);
        this.markSuccess(nowMs);
        if (problems.length > 0) {
          this.lastFailureByKey.set(key, nowMs);
          this.lastError = `hero ${heroId} partial refresh: ${problems.join('; ')}`;
          this.logger.warn(this.lastError);
        } else {
          this.lastFailureByKey.delete(key);
        }
      } catch (error) {
        this.lastError = describeError(error);
        throw error;
      }
    });
  }

  onApplicationBootstrap(): void {
    void this.runStartupArchetypeRecompile().catch((error) => {
      this.logger.error(`Startup archetype recompile failed: ${describeError(error)}`);
    });
  }

  @Cron('* * * * *')
  async scheduledTick(nowMs = Date.now()): Promise<void> {
    this.pruneInactiveHeroes(nowMs);
    if (!this.identity) {
      await this.bootstrapIdentity().catch((error) => {
        this.lastError = describeError(error);
      });
    }
    if (!this.identity) return;

    await this.refreshGlobalNow(false, nowMs).catch((error) => {
      this.lastError = describeError(error);
    });

    const heroId = await this.takeNextDuePoolHero(this.identity, nowMs);
    if (heroId === undefined) return;
    await this.refreshHeroNow(heroId, false, nowMs).catch((error) => {
      this.lastError = describeError(error);
    });
  }

  getStatus(): StatlockerRefreshStatusV1 {
    return {
      activeHeroIds: [...this.activeHeroes.keys()].sort((a, b) => a - b),
      inFlightKeys: [...this.inFlight.keys()].sort(),
      lastAttemptAt: this.lastAttemptAt,
      lastSuccessAt: this.lastSuccessAt,
      lastError: this.lastError,
      vsHeroWpaLastCheckAt: this.lastVsHeroWpaCheckAt,
      archetypeRejections: [...this.archetypeRejections.entries()]
        .sort(([a], [b]) => a - b)
        .map(([heroId, reasonCodes]) => ({ heroId, reasonCodes })),
      identity: this.identity ? { ...this.identity } : undefined,
    };
  }

  private async bootstrapIdentity(): Promise<void> {
    if (this.identity || !this.catalogVersionRepo) return;
    const [version] = await this.catalogVersionRepo.find({
      order: { importedAt: 'DESC', catalogVersionId: 'DESC' },
      take: 1,
    });
    if (!version) return;
    this.observeGameIdentity({
      rulesetVersion: version.rulesetKey,
      catalogSha256: version.payloadSha256,
    });
  }

  private async runStartupArchetypeRecompile(): Promise<void> {
    if (this.startupRecompileInFlight) return;
    this.startupRecompileInFlight = true;
    try {
      if (!this.identity) await this.bootstrapIdentity();
      if (!this.identity) return;
      const identity = this.identity;
      const rows = this.store.listActive().filter((row) =>
        row.rulesetVersion === identity.rulesetVersion &&
        row.catalogSha256.toLowerCase() === identity.catalogSha256.toLowerCase(),
      );
      const statlockerPatchId = this.resolveCurrentV2PatchId(rows);
      if (!statlockerPatchId) return;
      for (const heroId of referenceHeroIds()) {
        try {
          await this.refreshArchetype(heroId, identity, statlockerPatchId, Date.now());
        } catch (error) {
          this.logger.error(`Startup archetype recompile failed for hero ${heroId}: ${describeError(error)}`);
        }
      }
    } finally {
      this.startupRecompileInFlight = false;
    }
  }

  private resolveCurrentV2PatchId(rows: readonly StatlockerStoredSnapshotV1[], heroId?: number): string | undefined {
    const currentPatchId = rows
      .filter((row) => row.dataset === 'WPA_PATCH_DATA' || row.dataset === 'T4_CHAINS')
      .sort((a, b) => b.fetchedAt.getTime() - a.fetchedAt.getTime())[0]?.statlockerPatchId;
    if (currentPatchId) return currentPatchId;
    const latestLeaderboard = rows
      .filter((row) =>
        row.dataset === 'HERO_LEADERBOARD' &&
        (heroId === undefined || row.scopeKey === `hero:${heroId}`),
      )
      .sort((a, b) => b.fetchedAt.getTime() - a.fetchedAt.getTime())[0];
    return latestLeaderboard?.statlockerPatchId;
  }

  private async takeNextDuePoolHero(identity: StatlockerGameIdentityV1, nowMs: number): Promise<number | undefined> {
    const heroIds = referenceHeroIds();
    for (let offset = 0; offset < heroIds.length; offset += 1) {
      const index = (this.poolCursor + offset) % heroIds.length;
      const heroId = heroIds[index];
      if (!(await this.isHeroDue(identity, heroId, nowMs))) continue;
      this.poolCursor = (index + 1) % heroIds.length;
      return heroId;
    }
    return undefined;
  }

  private async isHeroDue(identity: StatlockerGameIdentityV1, heroId: number, nowMs: number): Promise<boolean> {
    const rows = this.store.listActive().filter((row) =>
      row.rulesetVersion === identity.rulesetVersion &&
      row.catalogSha256.toLowerCase() === identity.catalogSha256.toLowerCase(),
    );
    const currentPatchId = rows
      .filter((row) => row.dataset === 'WPA_PATCH_DATA' || row.dataset === 'T4_CHAINS')
      .sort((a, b) => b.fetchedAt.getTime() - a.fetchedAt.getTime())[0]?.statlockerPatchId;
    const currentV2PatchId = this.resolveCurrentV2PatchId(rows, heroId);
    const latestHeroSnapshot = rows
      .filter((row) =>
        row.dataset === 'HERO_LEADERBOARD' &&
        row.scopeKey === `hero:${heroId}` &&
        (!currentPatchId || row.statlockerPatchId === currentPatchId),
      )
      .sort((a, b) => b.fetchedAt.getTime() - a.fetchedAt.getTime())[0];
    if (this.archetypeRefreshV2 && this.archetypeSnapshotStoreV2) {
      if (!currentV2PatchId) return true;
      const hasActiveV2 = await this.archetypeSnapshotStoreV2.hasActive({
        heroId,
        rulesetVersion: identity.rulesetVersion,
        statlockerPatchId: currentV2PatchId,
        catalogSha256: identity.catalogSha256,
      });
      if (!hasActiveV2) {
        // Keyed by patch, so a new patch is collected at once.
        const attemptedAt = this.lastArchetypeAttempt.get(archetypeAttemptKey(heroId, identity, currentV2PatchId));
        return attemptedAt === undefined || nowMs - attemptedAt >= ARCHETYPE_RETRY_TTL_MS;
      }
    }

    const key = this.heroRefreshKey(identity, heroId);
    if (this.lastSuccessByKey.has(key)) return this.isDue(key, HERO_REFRESH_TTL_MS, nowMs, HERO_RETRY_TTL_MS);

    const latestConsensusSnapshot = rows
      .filter((row) =>
        row.dataset === 'CONSENSUS_SKELETON' &&
        row.scopeKey === `hero:${heroId}:consensus` &&
        (!currentPatchId || row.statlockerPatchId === currentPatchId),
      )
      .sort((a, b) => b.fetchedAt.getTime() - a.fetchedAt.getTime())[0];

    if (!latestConsensusSnapshot) return true;
    if (latestHeroSnapshot && latestConsensusSnapshot.fetchedAt < latestHeroSnapshot.fetchedAt) return true;

    return !latestHeroSnapshot || nowMs - latestHeroSnapshot.fetchedAt.getTime() >= HERO_REFRESH_TTL_MS;
  }

  /** Publishes every readable dataset and notes the rest in `problems` instead of throwing. */
  private async collectHeroDatasets(
    targets: readonly StatlockerCollectionTargetV1[],
    identity: StatlockerGameIdentityV1,
    problems: string[],
  ): Promise<void> {
    let result: StatlockerBrowserCollectionResultV1;
    try {
      result = await this.collector.collectBatch(targets);
    } catch (error) {
      problems.push(`${targets[0].dataset} collection: ${describeError(error)}`);
      return;
    }
    for (const failure of result.failures) problems.push(`${failure.dataset}: ${failure.error}`);
    for (const dataset of result.datasets) {
      let normalized: StatlockerNormalizedDatasetV1;
      try {
        normalized = this.normalizeCollected(dataset, result.statlockerPatchId);
      } catch (error) {
        problems.push(describeError(error));
        continue;
      }
      await this.publishObservation(normalized, identity, dataset);
    }
  }

  private async refreshArchetype(
    heroId: number,
    identity: StatlockerGameIdentityV1,
    statlockerPatchId: string,
    nowMs: number,
  ): Promise<void> {
    const result = await this.archetypeRefreshV2?.refreshHero(heroId, {
      rulesetVersion: identity.rulesetVersion,
      catalogSha256: identity.catalogSha256,
      statlockerPatchId,
    }, nowMs);
    if (!result) return;
    if (result.published) {
      this.archetypeRejections.delete(heroId);
      return;
    }
    const reasonCodes = [...result.reasonCodes, ...(result.quality?.reasonCodes ?? [])];
    this.archetypeRejections.set(heroId, reasonCodes);
    this.logger.warn(`hero ${heroId}: archetype not published [${reasonCodes.join(', ')}]`);
  }

  private normalizeCollected(
    dataset: StatlockerCollectedDatasetV1,
    statlockerPatchId: string,
  ): StatlockerNormalizedDatasetV1 {
    if (dataset.dataset === 'WPA_PATCH_DATA') return this.normalizer.normalizeWpaPatchData(dataset.data, statlockerPatchId);
    if (dataset.dataset === 'VS_HERO_WPA') return this.normalizer.normalizeVsHeroWpa(dataset.data, statlockerPatchId);
    if (dataset.dataset === 'T4_CHAINS') return this.normalizer.normalizeT4Chains(dataset.data, statlockerPatchId);
    if (dataset.dataset === 'HERO_LEADERBOARD') {
      const heroId = heroIdFromScope(dataset.scopeKey);
      return this.normalizer.normalizeHeroLeaderboard(dataset.data, statlockerPatchId, heroId);
    }
    if (dataset.dataset === 'PRO_BUILD_ANALYSIS') {
      const heroId = heroIdFromScope(dataset.scopeKey);
      return this.normalizer.normalizeProBuildAnalysis(dataset.data, statlockerPatchId, accountIdFromScope(dataset.scopeKey), heroId);
    }
    if (dataset.dataset === 'WPA_FILTERED_ITEMS') {
      const heroId = heroIdFromScope(dataset.scopeKey);
      return this.normalizer.normalizeWpaFilteredItems(dataset.data, statlockerPatchId, heroId);
    }
    throw new Error(`Unsupported collected dataset ${String(dataset.dataset)}`);
  }

  private async publishObservation(
    normalized: StatlockerNormalizedDatasetV1<StatlockerNormalizedPayloadV1>,
    identity: StatlockerGameIdentityV1,
    source: StatlockerCollectedDatasetV1,
  ): Promise<StatlockerStoredSnapshotV1> {
    return this.store.publish({
      dataset: normalized.dataset,
      rulesetVersion: identity.rulesetVersion,
      catalogSha256: identity.catalogSha256,
      statlockerPatchId: normalized.statlockerPatchId,
      scopeKey: normalized.scopeKey,
      contentSha256: normalized.contentSha256,
      fetchedAt: new Date(source.fetchedAt),
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      collectorVersion: COLLECTOR_VERSION,
      normalizerVersion: NORMALIZER_VERSION,
      payload: normalized.payload as unknown as Record<string, unknown>,
      metadata: { sourcePath: source.path, httpStatus: source.status },
    });
  }

  private singleFlight(key: string, work: () => Promise<void>): Promise<void> {
    const current = this.inFlight.get(key);
    if (current) return current;
    const promise = work().finally(() => {
      if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }

  private isDue(key: string, ttlMs: number, nowMs: number, retryTtlMs = GLOBAL_RETRY_TTL_MS): boolean {
    const lastSuccess = this.lastSuccessByKey.get(key);
    // Never succeeded - which includes just after an identity change, since that
    // clears the map - so there is nothing to wait out.
    if (lastSuccess === undefined) return true;
    if (nowMs - lastSuccess >= ttlMs) return true;
    const failedAt = this.lastFailureByKey.get(key);
    return failedAt !== undefined && nowMs - failedAt >= retryTtlMs;
  }

  private recordGlobalOutcome(
    key: string,
    dataset: string,
    failed: ReadonlySet<string>,
    nowMs: number,
  ): void {
    this.lastSuccessByKey.set(key, nowMs);
    if (failed.has(dataset)) this.lastFailureByKey.set(key, nowMs);
    else this.lastFailureByKey.delete(key);
  }

  private pruneInactiveHeroes(nowMs: number): void {
    for (const [heroId, lastSeenAt] of this.activeHeroes.entries()) {
      if (nowMs - lastSeenAt > this.activeHeroTtlMs) this.activeHeroes.delete(heroId);
    }
  }

  private requireIdentity(): StatlockerGameIdentityV1 {
    if (!this.identity) throw new Error('Statlocker game identity is unavailable');
    return this.identity;
  }

  private globalRefreshKey(identity: StatlockerGameIdentityV1): string {
    return `global:${identity.rulesetVersion}:${identity.catalogSha256}`;
  }

  private globalVsHeroWpaRefreshKey(identity: StatlockerGameIdentityV1, patchId?: string): string {
    // The patch is part of the key so that a rollover makes this dataset due again.
    // Absent, it falls back to the identity-only key, which is the old behaviour.
    return `${this.globalRefreshKey(identity)}:vs-hero-wpa${patchId ? `:patch:${patchId}` : ''}`;
  }

  private resolveCurrentPatchId(identity: StatlockerGameIdentityV1): string | undefined {
    const rows = this.store.listActive().filter((row) =>
      row.rulesetVersion === identity.rulesetVersion &&
      row.catalogSha256.toLowerCase() === identity.catalogSha256.toLowerCase(),
    );
    return this.resolveCurrentV2PatchId(rows);
  }

  private heroRefreshKey(identity: StatlockerGameIdentityV1, heroId: number): string {
    return `hero:${heroId}:${identity.rulesetVersion}:${identity.catalogSha256}`;
  }

  private markAttempt(nowMs: number): void {
    this.lastAttemptAt = new Date(nowMs).toISOString();
    this.lastError = undefined;
  }

  private markSuccess(nowMs: number): void {
    this.lastSuccessAt = new Date(nowMs).toISOString();
    this.lastError = undefined;
  }
}

function archetypeAttemptKey(heroId: number, identity: StatlockerGameIdentityV1, statlockerPatchId: string): string {
  return [heroId, identity.rulesetVersion, identity.catalogSha256, statlockerPatchId].join('|');
}

function validateIdentity(identity: StatlockerGameIdentityV1): void {
  if (!identity.rulesetVersion || !/^[a-f0-9]{64}$/i.test(identity.catalogSha256)) {
    throw new Error('Invalid Statlocker game identity');
  }
}

function heroIdFromScope(scopeKey: string): number {
  const match = /^hero:(\d+)/.exec(scopeKey);
  const heroId = match ? Number(match[1]) : Number.NaN;
  if (!Number.isInteger(heroId) || heroId <= 0) throw new Error(`Invalid hero scope ${scopeKey}`);
  return heroId;
}

function accountIdFromScope(scopeKey: string): string {
  const match = /:account:([^:]+)$/.exec(scopeKey);
  if (!match?.[1]) throw new Error(`Invalid account scope ${scopeKey}`);
  return match[1];
}

function readBoundedMs(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) return fallback;
  return value;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown Statlocker refresh failure';
}
