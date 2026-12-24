import { Injectable } from '@nestjs/common';
import {
  BuildArchetypeFamilyV2,
  BuildArchetypeGroupV2,
  BuildArchetypeV2,
  BuildFamilyRequirementV2,
} from './build-archetype-v2';
import { itemGeneralStrengthV2 } from './item-general-strength-v2';
import { StatlockerWpaPatchDataV1 } from './statlocker-adaptive.types';
import { STATLOCKER_BUILD_V2_CONFIG } from './statlocker-build-v2.config';
import { StatlockerVsHeroWpaAggregateSourceV1 } from './statlocker-vs-hero-wpa-repository-v1.service';
import {
  EnemyThreatWeightV1,
  ThreatWeightedMatchupScoreV1,
  ThreatWeightedMatchupV1Service,
} from './threat-weighted-matchup-v1.service';

export interface DesiredFamilySourceProfileV2 {
  accountId: string;
  playerName?: string;
}

export type DesiredFamilyGoalKindV2 =
  | 'REQUIRED'
  | 'CHOICE_SELECTED'
  | 'OPTIONAL'
  | 'SITUATIONAL_MATCHUP_SELECTED'
  | 'FLEX_PROVISIONAL';

export interface DesiredFamilyStateV2 {
  familyId: number;
  requirement: BuildFamilyRequirementV2 | 'CHOICE';
  goalKind: DesiredFamilyGoalKindV2;
  selectedTerminalItemId: number;
  selectedTerminalKind: 'DEFAULT_TERMINAL' | 'OPTIONAL_TERMINAL';
  groupId?: string;
  /** Matchup score of the selected terminal; it decides CHOICE groups and optional terminals. */
  score: number;
  confidence: number;
  /**
   * How much the family is worth having in the build: popularity among the source
   * players, plus general item strength, plus a small matchup correction.
   */
  selectionValue?: number;
  reasonCodes: readonly string[];
  sourceProfiles?: readonly DesiredFamilySourceProfileV2[];
}

export interface DesiredBuildStateV2 {
  families: readonly DesiredFamilyStateV2[];
  selectedChoiceFamilyIdsByGroup: Readonly<Record<string, readonly number[]>>;
  reasonCodes: readonly string[];
}

export interface ResolveDesiredBuildStateV2Input {
  heroId: number;
  archetype: BuildArchetypeV2;
  enemyHeroIds: readonly number[];
  enemyThreats: readonly EnemyThreatWeightV1[];
  vsHeroRows: readonly StatlockerVsHeroWpaAggregateSourceV1[];
  /** All-hero general WPA; without it families are valued by popularity and matchup alone. */
  wpaPatchData?: StatlockerWpaPatchDataV1;
  /**
   * Number of goals the full build should present. Slots left after REQUIRED and
   * CHOICE goals, which are never truncated, go to the OPTIONAL and SITUATIONAL
   * families with the highest selection value. A SITUATIONAL family without a
   * matchup advantage on this roster is presented as FLEX_PROVISIONAL.
   */
  flexGoalCapacity?: number;
  /**
   * Current inventory investment context for flex ranking. When supplied,
   * a flex item whose purchase closes the invest on its track takes a flex slot
   * before the other flex items regardless of its selection value.
   */
  flexInvestment?: {
    slotTypeByItemId: (itemId: number) => 'weapon' | 'vitality' | 'spirit' | undefined;
    costByItemId: (itemId: number) => number | undefined;
    currentValueByType: Readonly<Record<'weapon' | 'vitality' | 'spirit', number>>;
  };
}

interface FamilyEvaluationV2 {
  state: DesiredFamilyStateV2;
  familyOrder: number;
}

@Injectable()
export class BuildDesiredStateV2Service {
  constructor(private readonly matchup: ThreatWeightedMatchupV1Service) {}

  resolve(input: ResolveDesiredBuildStateV2Input): DesiredBuildStateV2 {
    validateInput(input);
    const strength = itemGeneralStrengthV2(
      input.wpaPatchData,
      input.heroId,
      STATLOCKER_BUILD_V2_CONFIG.familySelection.strengthSamplePrior,
    );
    const families = input.archetype.families ?? [];
    if (families.length === 0) {
      throw new Error('Build desired state v2: family-first archetype is required');
    }

    const familyById = new Map(families.map((family, index) => [family.familyId, { family, index }]));
    const itemToFamily = new Map(
      families.flatMap((family) => family.progressionNodes.map((node) => [node.itemId, family.familyId] as const)),
    );
    const choiceGroups = input.archetype.groups.filter((group) => group.type === 'CHOICE');
    const choiceFamilyIds = new Set(choiceGroups.flatMap((group) => resolveGroupFamilyIds(group, itemToFamily)));
    const selected: FamilyEvaluationV2[] = [];
    const selectedChoiceFamilyIdsByGroup: Record<string, readonly number[]> = {};

    for (const { family, index } of familyById.values()) {
      if (family.requirement !== 'REQUIRED' || choiceFamilyIds.has(family.familyId)) continue;
      selected.push({
        state: this.evaluateFamily(input, strength, family, family.requirement, 'REQUIRED'),
        familyOrder: index,
      });
    }

    for (const group of choiceGroups) {
      const candidateFamilyIds = resolveGroupFamilyIds(group, itemToFamily);
      const candidates = candidateFamilyIds
        .map((familyId) => familyById.get(familyId))
        .filter((entry): entry is { family: BuildArchetypeFamilyV2; index: number } => entry !== undefined)
        .map(({ family, index }) => ({
          state: this.evaluateFamily(input, strength, family, 'CHOICE', 'CHOICE_SELECTED', group.groupId),
          familyOrder: index,
        }))
        .sort(compareFamilyEvaluation);
      const count = Math.min(Math.max(0, group.minSelect), candidates.length);
      if (count < group.minSelect) {
        throw new Error(`Build desired state v2: CHOICE ${group.groupId} cannot satisfy minSelect`);
      }
      const chosen = candidates.slice(0, count);
      selected.push(...chosen);
      selectedChoiceFamilyIdsByGroup[group.groupId] = chosen
        .map((entry) => entry.state.familyId)
        .sort((a, b) => a - b);
    }

    const mandatoryCount = selected.length;
    const alreadySelected = new Set(selected.map((entry) => entry.state.familyId));
    const flexPool: FlexPoolEntryV2[] = [];
    for (const [index, family] of families.entries()) {
      if (alreadySelected.has(family.familyId) || choiceFamilyIds.has(family.familyId)) continue;

      if (family.requirement === 'OPTIONAL') {
        selected.push({
          state: this.evaluateFamily(input, strength, family, 'OPTIONAL', 'OPTIONAL'),
          familyOrder: index,
        });
        continue;
      }

      if (family.requirement !== 'SITUATIONAL') continue;
      const evaluation = this.evaluateFamily(
        input,
        strength,
        family,
        'SITUATIONAL',
        'SITUATIONAL_MATCHUP_SELECTED',
      );
      const config = STATLOCKER_BUILD_V2_CONFIG.outsideMatchupDiscovery;
      if (
        evaluation.confidence < config.minConfidence ||
        evaluation.score < config.minNormalizedSupport
      ) {
        flexPool.push({
          family,
          evaluation: { ...evaluation, goalKind: 'FLEX_PROVISIONAL' },
          defaultTerminalItemId: family.terminalCandidates.find(
            (candidate) => candidate.kind === 'DEFAULT_TERMINAL',
          )!.itemId,
        });
        continue;
      }
      selected.push({ state: evaluation, familyOrder: index });
    }

    const { primary, flex } = input.flexGoalCapacity === undefined
      ? { primary: selected, flex: [] }
      : fillAdaptiveSlots(
          selected.slice(0, mandatoryCount),
          selected.slice(mandatoryCount),
          flexPool,
          input.flexGoalCapacity,
          input.flexInvestment,
        );
    const flexStates = flex.map(({ evaluation, defaultTerminalItemId }): DesiredFamilyStateV2 => ({
      ...evaluation,
      selectedTerminalItemId: defaultTerminalItemId,
      selectedTerminalKind: 'DEFAULT_TERMINAL',
      reasonCodes: ['FLEX_PROVISIONAL_FILL'],
    }));

    return {
      families: [
        ...[...primary]
          .sort((left, right) => left.familyOrder - right.familyOrder || left.state.familyId - right.state.familyId)
          .map((entry) => entry.state),
        ...flexStates,
      ],
      selectedChoiceFamilyIdsByGroup,
      reasonCodes: [],
    };
  }

  private evaluateFamily(
    input: ResolveDesiredBuildStateV2Input,
    strength: (itemId: number) => number,
    family: BuildArchetypeFamilyV2,
    requirement: BuildFamilyRequirementV2 | 'CHOICE',
    goalKind: DesiredFamilyGoalKindV2,
    groupId?: string,
  ): DesiredFamilyStateV2 {
    const defaultTerminal = family.terminalCandidates.find((candidate) => candidate.kind === 'DEFAULT_TERMINAL');
    if (!defaultTerminal) {
      throw new Error(`Build desired state v2: family ${family.familyId} has no default terminal`);
    }

    const sourceProfiles = resolveFamilySourceProfiles(input.archetype, family);
    const defaultScore = this.scoreTerminal(input, defaultTerminal.itemId);
    const optionalCandidates = family.terminalCandidates
      .filter((candidate) => candidate.kind === 'OPTIONAL_TERMINAL')
      .map((candidate) => ({
        candidate,
        matchup: this.scoreTerminal(input, candidate.itemId),
      }))
      .map((entry) => ({
        ...entry,
        improvement: entry.matchup.normalized - defaultScore.normalized,
      }))
      .sort((left, right) =>
        right.improvement - left.improvement ||
        right.matchup.confidence - left.matchup.confidence ||
        left.candidate.itemId - right.candidate.itemId,
      );

    const promoted = optionalCandidates.find((entry) =>
      entry.improvement >= STATLOCKER_BUILD_V2_CONFIG.optionalTerminal.minImprovement &&
      entry.matchup.confidence >= STATLOCKER_BUILD_V2_CONFIG.optionalTerminal.minConfidence,
    );

    if (promoted) {
      return {
        familyId: family.familyId,
        requirement,
        goalKind,
        selectedTerminalItemId: promoted.candidate.itemId,
        selectedTerminalKind: 'OPTIONAL_TERMINAL',
        ...(groupId === undefined ? {} : { groupId }),
        score: promoted.matchup.normalized,
        confidence: promoted.matchup.confidence,
        selectionValue: familySelectionValue(family, strength(promoted.candidate.itemId), promoted.matchup.raw),
        reasonCodes: ['OPTIONAL_TERMINAL_WPA_SELECTED'],
        ...(sourceProfiles.length === 0 ? {} : { sourceProfiles }),
      };
    }

    const reasonCodes = optionalCandidates.length > 0
      ? ['DEFAULT_TERMINAL_SELECTED', 'OPTIONAL_TERMINAL_WPA_REJECTED']
      : ['DEFAULT_TERMINAL_SELECTED'];
    return {
      familyId: family.familyId,
      requirement,
      goalKind,
      selectedTerminalItemId: defaultTerminal.itemId,
      selectedTerminalKind: 'DEFAULT_TERMINAL',
      ...(groupId === undefined ? {} : { groupId }),
      score: defaultScore.normalized,
      confidence: defaultScore.confidence,
      selectionValue: familySelectionValue(family, strength(defaultTerminal.itemId), defaultScore.raw),
      reasonCodes,
      ...(sourceProfiles.length === 0 ? {} : { sourceProfiles }),
    };
  }

  private scoreTerminal(
    input: ResolveDesiredBuildStateV2Input,
    itemId: number,
  ): ThreatWeightedMatchupScoreV1 {
    return this.matchup.scoreItem({
      ourHeroId: input.heroId,
      itemId,
      enemyHeroIds: input.enemyHeroIds,
      rows: input.vsHeroRows,
      enemyThreats: input.enemyThreats,
    });
  }
}

function resolveFamilySourceProfiles(
  archetype: BuildArchetypeV2,
  family: BuildArchetypeFamilyV2,
): DesiredFamilySourceProfileV2[] {
  const accountIds = [...(family.sourceProfileAccountIds ?? [])].sort();
  if (accountIds.length === 0) return [];
  const byAccountId = new Map((archetype.sourceProfiles ?? []).map((profile) => [profile.accountId, profile]));
  return accountIds.map((accountId) => {
    const profile = byAccountId.get(accountId);
    return {
      accountId,
      ...(profile?.playerName ? { playerName: profile.playerName } : {}),
    };
  });
}

function resolveGroupFamilyIds(
  group: BuildArchetypeGroupV2,
  itemToFamily: ReadonlyMap<number, number>,
): number[] {
  if (group.candidateFamilyIds && group.candidateFamilyIds.length > 0) {
    return [...new Set(group.candidateFamilyIds)].sort((a, b) => a - b);
  }
  return [...new Set(
    group.candidateItemIds
      .map((itemId) => itemToFamily.get(itemId))
      .filter((familyId): familyId is number => familyId !== undefined),
  )].sort((a, b) => a - b);
}

function compareFamilyEvaluation(left: FamilyEvaluationV2, right: FamilyEvaluationV2): number {
  const leftHasEvidence = left.state.confidence > 0;
  const rightHasEvidence = right.state.confidence > 0;
  if (leftHasEvidence !== rightHasEvidence) return leftHasEvidence ? -1 : 1;
  return right.state.score - left.state.score ||
    right.state.confidence - left.state.confidence ||
    left.state.familyId - right.state.familyId;
}

interface FlexPoolEntryV2 {
  family: BuildArchetypeFamilyV2;
  evaluation: DesiredFamilyStateV2;
  defaultTerminalItemId: number;
}

function familySelectionValue(
  family: BuildArchetypeFamilyV2,
  generalWpa: number,
  matchupWpa: number,
): number {
  const config = STATLOCKER_BUILD_V2_CONFIG.familySelection;
  return family.profileCoverage * family.purchaseRate +
    generalWpa * config.strengthWeight +
    matchupWpa * config.matchupWeight;
}

export function compareSelectionValue(left: DesiredFamilyStateV2, right: DesiredFamilyStateV2): number {
  return (right.selectionValue ?? right.score) - (left.selectionValue ?? left.score) ||
    right.confidence - left.confidence ||
    left.familyId - right.familyId;
}

/**
 * Fills the slots left after mandatory goals with the most valuable adaptive
 * families. Value alone decides how many slots go to flex items; inside those
 * slots an item that closes an invest track goes first.
 */
function fillAdaptiveSlots(
  mandatory: readonly FamilyEvaluationV2[],
  adaptive: readonly FamilyEvaluationV2[],
  flexPool: readonly FlexPoolEntryV2[],
  goalCapacity: number,
  investment: ResolveDesiredBuildStateV2Input['flexInvestment'],
): { primary: FamilyEvaluationV2[]; flex: FlexPoolEntryV2[] } {
  const winners = new Set(
    [...adaptive.map((entry) => entry.state), ...flexPool.map((entry) => entry.evaluation)]
      .sort(compareSelectionValue)
      .slice(0, Math.max(0, goalCapacity - mandatory.length))
      .map((state) => state.familyId),
  );
  const closes = (entry: FlexPoolEntryV2) =>
    investment !== undefined && closesInvestBreakpoint(entry.defaultTerminalItemId, investment);
  const flexSlots = flexPool.filter((entry) => winners.has(entry.family.familyId)).length;
  return {
    primary: [...mandatory, ...adaptive.filter((entry) => winners.has(entry.state.familyId))],
    flex: [...flexPool]
      .sort((left, right) =>
        Number(closes(right)) - Number(closes(left)) ||
        compareSelectionValue(left.evaluation, right.evaluation),
      )
      .slice(0, flexSlots),
  };
}

/**
 * A flex item closes the invest only as an exact top-up: its cost fills the
 * remaining gap on its track without overshoot. Big items that cross the
 * breakpoint on their own are never closers — closing with an expensive
 * purchase is not a flex priority.
 */
function closesInvestBreakpoint(
  itemId: number,
  investment: NonNullable<ResolveDesiredBuildStateV2Input['flexInvestment']>,
): boolean {
  const slotType = investment.slotTypeByItemId(itemId);
  const cost = investment.costByItemId(itemId);
  if (!slotType || cost === undefined) return false;
  const remaining = STATLOCKER_BUILD_V2_CONFIG.investBreakpointSouls - investment.currentValueByType[slotType];
  return remaining > 0 && cost === remaining;
}

function validateInput(input: ResolveDesiredBuildStateV2Input): void {
  if (!Number.isInteger(input.heroId) || input.heroId <= 0 || input.archetype.heroId !== input.heroId) {
    throw new Error('Build desired state v2: hero identity is invalid');
  }
  if (input.enemyHeroIds.some((heroId) => !Number.isInteger(heroId) || heroId <= 0)) {
    throw new Error('Build desired state v2: enemyHeroIds are invalid');
  }
}
