import { describe, expect, it } from 'vitest';
import { lexicon } from '../src/app/reference';
import { judgeVosk } from '../src/speech/voskJudge';

const U = 'not a lesson word';
const j = (word: string, alts: string[], closest: string | null = null, tolerances: string[] = []) =>
  judgeVosk({ word, tolerances }, alts, closest, lexicon);

describe('judgeVosk (kind marking)', () => {
  it('passes a clear word', () => expect(j('Hamburger', ['hamburger'])).toMatchObject({ pass: true, how: 'clear' }));
  it('ignores unclear sounds around the word', () => {
    expect(j('Hamburger', [`${U} hamburger`])).toMatchObject({ pass: true, how: 'unclear sounds around it' });
    expect(j('Hamburger', [`hamburger ${U}`])).toMatchObject({ pass: true, how: 'unclear sounds around it' });
  });
  it('accepts most of a phrase', () => {
    expect(j('Grilled fish', [`${U} fish`])).toMatchObject({ pass: true, how: 'most of the phrase' });
    expect(j('Curry and rice', [`curry and ${U}`])).toMatchObject({ pass: true, how: 'most of the phrase' });
  });
  it('lets "and" be left out', () => expect(j('Curry and rice', ['curry rice'])).toMatchObject({ pass: true }));
  it('accepts tolerated forms', () => expect(j('Noodles', ['noodle'], null, ['noodle'])).toMatchObject({ pass: true }));
  it('uses the closest lesson word when nothing else was heard', () => {
    expect(j('Hamburger', [U], 'hamburger')).toMatchObject({ pass: true, how: 'closest lesson word', heard: '≈ hamburger' });
    expect(j('Curry and rice', [U], 'curry rice')).toMatchObject({ pass: true, how: 'closest lesson word' });
  });
  it('never accepts a different lesson word', () => {
    expect(j('Hamburger', ['pizza'], 'hamburger').pass).toBe(false);
    expect(j('Hamburger', [U], 'pizza')).toMatchObject({ pass: false, heard: U });
    expect(j('Hamburger', [`pizza ${U} hamburger`]).pass).toBe(false);
  });
  it('does not accept part of a phrase with nothing unclear', () => expect(j('Fried chicken', ['chicken']).pass).toBe(false));
  it('fails when nothing was heard', () => expect(j('Hamburger', [U], null).pass).toBe(false));
  // v0.3.9.Test-7: look-alike words (one sound different) are never accepted
  it('never accepts a look-alike word', () => {
    expect(j('Rice', ['lice'], 'rice').pass).toBe(false);
    expect(j('Rice', [`${U} lice`], 'rice').pass).toBe(false);
    expect(j('Rice', [U], 'lice')).toMatchObject({ pass: false });
    expect(j('Rice ball', ['lice ball']).pass).toBe(false);
    expect(j('Rice ball', [`${U} bore`], 'rice bore').pass).toBe(false);
    expect(j('Fried chicken', ['flied chicken']).pass).toBe(false);
    expect(j('Curry and rice', ['carry rice']).pass).toBe(false);
    expect(j('Bread', ['bled'], 'bread').pass).toBe(false);
  });
});
