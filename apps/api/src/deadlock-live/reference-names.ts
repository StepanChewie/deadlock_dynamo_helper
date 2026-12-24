import { HERO_REFERENCE_SEED, ITEM_REFERENCE_SEED } from './reference-data.seed';

/**
 * Hero and item names by id. Starts from the embedded seed and grows from the
 * assets API while the app runs, so a new hero or a renamed item does not need a
 * release. Entries are only ever added: an old name keeps resolving, and an empty
 * or partial API answer cannot remove a hero.
 */
interface ReferenceEntry {
  id: number;
  name: string;
}

/** Items Valve renamed after the seed was captured. A rename keeps the item id. */
const RENAMED_ITEMS: readonly ReferenceEntry[] = [
  { id: 1144549437, name: 'Spirit Shredder' }, // was "Spirit Shredder Bullets"
  { id: 673001892, name: 'Armor Piercer' }, // was "Armor Piercing Rounds"
];

const heroNameById = new Map<number, string>();
const heroIdByName = new Map<string, number>();
const itemIdByName = new Map<string, number>();

for (const hero of HERO_REFERENCE_SEED) addHero({ id: hero.hero_id, name: hero.name });
for (const item of ITEM_REFERENCE_SEED) {
  const key = normalizeName(item.name);
  if (!itemIdByName.has(key)) itemIdByName.set(key, item.itemId);
}
for (const item of RENAMED_ITEMS) itemIdByName.set(normalizeName(item.name), item.id);

export function referenceHeroIds(): readonly number[] {
  return [...heroNameById.keys()].sort((left, right) => left - right);
}

export function referenceHeroName(heroId: number): string | undefined {
  return heroNameById.get(heroId);
}

export function resolveReferenceHeroId(name: unknown): number | undefined {
  return typeof name === 'string' ? heroIdByName.get(normalizeName(name)) : undefined;
}

export function resolveReferenceItemId(name: unknown): number | undefined {
  return typeof name === 'string' ? itemIdByName.get(normalizeName(name)) : undefined;
}

/** Adds the playable heroes of an `/assets/heroes` answer and returns the new ones. */
export function registerReferenceHeroes(assets: readonly unknown[]): readonly ReferenceEntry[] {
  const added: ReferenceEntry[] = [];
  for (const asset of assets) {
    const entry = parseEntry(asset);
    if (!entry || entry.raw.player_selectable !== true || entry.raw.disabled === true) continue;
    if (!heroNameById.has(entry.id)) added.push({ id: entry.id, name: entry.name });
    addHero(entry);
  }
  return added;
}

/** Adds the current names of the shop items of an `/assets/items` answer. */
export function registerReferenceItems(assets: readonly unknown[]): void {
  for (const asset of assets) {
    const entry = parseEntry(asset);
    if (!entry || entry.raw.shopable !== true) continue;
    itemIdByName.set(normalizeName(entry.name), entry.id);
  }
}

function addHero(hero: ReferenceEntry): void {
  heroNameById.set(hero.id, hero.name);
  heroIdByName.set(normalizeName(hero.name), hero.id);
}

function parseEntry(value: unknown): (ReferenceEntry & { raw: Record<string, unknown> }) | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'number' || !Number.isSafeInteger(raw.id) || raw.id <= 0) return undefined;
  if (typeof raw.name !== 'string' || normalizeName(raw.name) === '') return undefined;
  return { id: raw.id, name: raw.name.trim(), raw };
}

function normalizeName(value: string): string {
  return value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
