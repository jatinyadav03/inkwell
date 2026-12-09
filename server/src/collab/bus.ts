/**
 * Cross-instance message bus (Redis pub/sub).
 *
 * Every server instance that has a document loaded subscribes to that document's
 * channel. Local edits are published so other instances can apply them to their copy
 * and forward them to their own WebSocket clients.
 *
 * Pub/sub is fire-and-forget: a message published while an instance is not yet
 * subscribed is lost. We cover that gap with a sync handshake on room load
 * (SyncRequest/SyncReply), and Postgres remains the source of truth.
 */
import { Redis } from 'ioredis';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';

export const BusMessageType = {
  /** A Yjs update produced by a client connected to the origin instance. */
  Update: 0,
  /** An awareness (presence/cursor) update. */
  Awareness: 1,
  /** "I just loaded this doc; here is my state vector, send me what I'm missing." */
  SyncRequest: 2,
  /** Reply to SyncRequest: a Yjs update containing the missing state. */
  SyncReply: 3,
  /** JSON control message, e.g. document deleted or a member's access revoked. */
  Control: 4,
} as const;
export type BusMessageType = (typeof BusMessageType)[keyof typeof BusMessageType];

export interface BusMessage {
  type: BusMessageType;
  origin: string;
  data: Uint8Array;
}

export type ControlMessage = { kind: 'deleted' } | { kind: 'revoked'; userId: string } | { kind: 'role-changed'; userId: string };

export interface Bus {
  readonly instanceId: string;
  subscribe(docId: string, handler: (msg: BusMessage) => void): Promise<void>;
  unsubscribe(docId: string): Promise<void>;
  publish(docId: string, type: BusMessageType, data: Uint8Array): void;
  publishControl(docId: string, msg: ControlMessage): void;
  close(): Promise<void>;
}

const channelFor = (docId: string) => `inkwell:doc:${docId}`;

export function encodeBusMessage(msg: BusMessage): Buffer {
  const enc = encoding.createEncoder();
  encoding.writeUint8(enc, msg.type);
  encoding.writeVarString(enc, msg.origin);
  encoding.writeVarUint8Array(enc, msg.data);
  return Buffer.from(encoding.toUint8Array(enc));
}

export function decodeBusMessage(buf: Uint8Array): BusMessage {
  const dec = decoding.createDecoder(buf);
  const type = decoding.readUint8(dec) as BusMessageType;
  const origin = decoding.readVarString(dec);
  const data = decoding.readVarUint8Array(dec);
  return { type, origin, data };
}

export class RedisBus implements Bus {
  private readonly pub: Redis;
  private readonly sub: Redis;
  private readonly handlers = new Map<string, (msg: BusMessage) => void>();

  constructor(
    redisUrl: string,
    readonly instanceId: string,
    private readonly onError: (err: unknown) => void = () => {},
  ) {
    this.pub = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
    this.sub = new Redis(redisUrl, { maxRetriesPerRequest: null });
    this.pub.on('error', onError);
    this.sub.on('error', onError);
    this.sub.on('messageBuffer', (channel: Buffer, payload: Buffer) => {
      const handler = this.handlers.get(channel.toString());
      if (!handler) return;
      let msg: BusMessage;
      try {
        msg = decodeBusMessage(payload);
      } catch (err) {
        this.onError(err);
        return;
      }
      if (msg.origin === this.instanceId) return; // our own echo
      handler(msg);
    });
  }

  async subscribe(docId: string, handler: (msg: BusMessage) => void): Promise<void> {
    this.handlers.set(channelFor(docId), handler);
    await this.sub.subscribe(channelFor(docId));
  }

  async unsubscribe(docId: string): Promise<void> {
    this.handlers.delete(channelFor(docId));
    await this.sub.unsubscribe(channelFor(docId));
  }

  publish(docId: string, type: BusMessageType, data: Uint8Array): void {
    const payload = encodeBusMessage({ type, origin: this.instanceId, data });
    this.pub.publish(channelFor(docId), payload).catch(this.onError);
  }

  publishControl(docId: string, msg: ControlMessage): void {
    this.publish(docId, BusMessageType.Control, new TextEncoder().encode(JSON.stringify(msg)));
  }

  async ping(): Promise<boolean> {
    return (await this.pub.ping()) === 'PONG';
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.sub.quit(), this.pub.quit()]);
  }
}
