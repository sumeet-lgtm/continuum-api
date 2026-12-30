import { describe, expect, it } from 'vitest';
import { ownWords } from '../lib/replyText.js';

const quoted = '\n\nOn Tue, 29 Dec 2026, Sam <sam@example.com> wrote:\n> Hi Omar,\n> Unsubscribe: https://x.y/u/1';

describe('ownWords', () => {
  it('drops the quoted email and its unsubscribe line', () => {
    expect(ownWords(`Yes, call me at 3.${quoted}`)).toBe('Yes, call me at 3.');
  });
  it('keeps a real opt-out', () => {
    expect(ownWords(`Please unsubscribe me${quoted}`)).toBe('Please unsubscribe me');
  });
  it('reads an answer written under the quote', () => {
    expect(ownWords('> Are you free?\nTomorrow works')).toBe('Tomorrow works');
  });
});
