import { describe, expect, it } from 'vitest';
import { TokenBucket } from '../src/lib/rateLimit.js';
import { BusMessageType, decodeBusMessage, encodeBusMessage } from '../src/collab/bus.js';
import { readCookie } from '../src/auth/tokens.js';

describe('TokenBucket', () => {
  it('allows a burst up to capacity, then refills over time', () => {
    let now = 0;
    const bucket = new TokenBucket(3, 1, () => now);
    expect([bucket.tryTake(), bucket.tryTake(), bucket.tryTake(), bucket.tryTake()]).toEqual([true, true, true, false]);
    now += 1000;
    expect(bucket.tryTake()).toBe(true);
    expect(bucket.tryTake()).toBe(false);
  });
});

describe('bus message codec', () => {
  it('round-trips', () => {
    const msg = { type: BusMessageType.SyncReply, origin: 'instance-1', data: new Uint8Array([1, 2, 3]) };
    const decoded = decodeBusMessage(encodeBusMessage(msg));
    expect(decoded.type).toBe(msg.type);
    expect(decoded.origin).toBe(msg.origin);
    expect([...decoded.data]).toEqual([1, 2, 3]);
  });
});

describe('readCookie', () => {
  it('finds a cookie among others', () => {
    expect(readCookie('a=1; inkwell_session=abc%3D; b=2', 'inkwell_session')).toBe('abc=');
    expect(readCookie(undefined, 'x')).toBeUndefined();
  });
});
