import {
  referenceHeroIds,
  referenceHeroName,
  registerReferenceHeroes,
  registerReferenceItems,
  resolveReferenceHeroId,
  resolveReferenceItemId,
} from '../src/deadlock-live/reference-names';

describe('reference names', () => {
  it('knows every hero that is playable today without any network call', () => {
    expect(referenceHeroIds()).toHaveLength(44);
    expect([78, 84, 85, 86, 87, 88].map(referenceHeroName)).toEqual([
      'Deadman Danny', 'Rat King', 'Solomon', 'Violet', 'Nurse Harrow', 'Baba',
    ]);
    expect(resolveReferenceHeroId('Deadman_Danny')).toBe(78);
    expect(resolveReferenceHeroId('Mo_and_Krill')).toBe(18);
  });

  it('adds a newly released hero from the assets API and ignores unreleased ones', () => {
    registerReferenceHeroes([
      { id: 90, name: 'New Hero', player_selectable: true, disabled: false },
      { id: 91, name: 'Prototype', player_selectable: false, disabled: true },
      { id: 'broken', name: 'Broken', player_selectable: true },
      null,
    ]);

    expect(referenceHeroIds()).toContain(90);
    expect(referenceHeroIds()).not.toContain(91);
    expect(referenceHeroName(90)).toBe('New Hero');
    expect(resolveReferenceHeroId('new_hero')).toBe(90);
  });

  it('keeps the known heroes when the assets API answers with nothing', () => {
    const before = referenceHeroIds();
    registerReferenceHeroes([]);
    expect(referenceHeroIds()).toEqual(before);
  });

  it('follows an item rename and still resolves the old name', () => {
    expect(resolveReferenceItemId('Quicksilver Reload')).toBe(84321454);
    expect(resolveReferenceItemId('Mercury Reload')).toBeUndefined();

    registerReferenceItems([
      { id: 84321454, name: 'Mercury Reload', shopable: true },
      { id: 555, name: 'Hero Ability', shopable: false },
    ]);

    expect(resolveReferenceItemId('Mercury Reload')).toBe(84321454);
    expect(resolveReferenceItemId('Quicksilver Reload')).toBe(84321454);
    expect(resolveReferenceItemId('Hero Ability')).toBeUndefined();
  });
});
