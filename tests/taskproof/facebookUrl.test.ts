import { describe, expect, it } from 'vitest';
import {
  firstFacebookPostUrl,
  normalizeFacebookUrl,
  parseFacebookPostUrl,
} from '../../src/taskproof/commands/facebookUrl';

const FB_SHARE = 'https://www.facebook.com/share/v/1FS7f9MknZ/';

describe('facebook URL parser', () => {
  it('finds the first Facebook permalink stuck in other text', () => {
    const text = 'xem /task gấp https://example.com/x rồi https://www.facebook.com/share/v/1FS7f9MknZ/ nhé';
    expect(firstFacebookPostUrl(text)).toBe(FB_SHARE);
    expect(parseFacebookPostUrl('https://m.facebook.com/page/posts/99')?.host).toBe('m.facebook.com');
    expect(parseFacebookPostUrl('https://www.facebook.com/reel/1172205942011624/')).toBeTruthy();
    expect(parseFacebookPostUrl('https://fb.watch/AbCdEfGh/')).toBeTruthy();
    expect(parseFacebookPostUrl('https://example.com/share/v/1FS7f9MknZ/')).toBeNull();
    expect(parseFacebookPostUrl('https://www.facebook.com/profile.php?id=1')).toBeNull();
    expect(parseFacebookPostUrl('https://mbasic.facebook.com/share/r/AbCd/')).toBeTruthy();
  });

  it('canonicalizes host, path, and the allow-listed query', () => {
    expect(normalizeFacebookUrl('https://www.facebook.com/share/v/1FS7f9MknZ/')?.canonicalUrl).toBe(
      'facebook.com/share/v/1FS7f9MknZ'
    );
    expect(normalizeFacebookUrl('https://m.facebook.com/share/v/1FS7f9MknZ')?.isVideoUrl).toBe(true);
    expect(normalizeFacebookUrl('https://mbasic.facebook.com/share/r/AbCd/')?.canonicalUrl).toBe(
      'facebook.com/share/r/AbCd'
    );
    expect(normalizeFacebookUrl('https://mbasic.facebook.com/share/r/AbCd/')?.isVideoUrl).toBe(true);
    expect(
      normalizeFacebookUrl(
        'https://web.facebook.com/permalink.php?fbclid=zzz&story_fbid=9&id=1&tracking=no'
      )?.canonicalUrl
    ).toBe('facebook.com/permalink.php?id=1&story_fbid=9');
    expect(normalizeFacebookUrl('https://www.facebook.com/page/posts/99')?.isVideoUrl).toBe(false);
    expect(normalizeFacebookUrl('https://example.com/share/v/1FS7f9MknZ/')).toBeNull();
  });
});
