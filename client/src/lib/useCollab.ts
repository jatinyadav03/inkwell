import { useEffect, useState } from 'react';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { IndexeddbPersistence } from 'y-indexeddb';
import type { User } from './api';
import { colorFor } from './colors';

export type ConnectionStatus = 'connecting' | 'connected' | 'offline';

export interface PresenceUser {
  clientId: number;
  id: string;
  name: string;
  color: string;
}

/** Close codes sent by the server (see RoomManager.applyControl). */
export const CLOSE_DELETED = 4404;
export const CLOSE_REVOKED = 4403;
export const CLOSE_ROLE_CHANGED = 4001;

export interface CollabSession {
  doc: Y.Doc;
  provider: WebsocketProvider;
  status: ConnectionStatus;
  /** True once we have content from either the local cache or the server. */
  ready: boolean;
  /** True once the server has acknowledged our state (all local edits are on the server). */
  synced: boolean;
  peers: PresenceUser[];
  /** Set when the server ended the session for good (deleted / access revoked). */
  fatal: string | null;
}

/**
 * One Y.Doc per open document, replicated to:
 *  - IndexedDB: instant load + edits survive refresh / going offline
 *  - the server over WebSocket: real-time sync with everyone else
 * Both are just Yjs "providers"; the CRDT merges whatever they deliver.
 */
export function useCollab(docId: string, user: User, onRoleChanged: () => void): CollabSession | null {
  const [session, setSession] = useState<CollabSession | null>(null);

  useEffect(() => {
    const doc = new Y.Doc();
    const local = new IndexeddbPersistence(`inkwell-${user.id}-${docId}`, doc);
    const wsBase = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/collab`;
    const provider = new WebsocketProvider(wsBase, docId, doc, { maxBackoffTime: 5000 });
    provider.awareness.setLocalStateField('user', { id: user.id, name: user.name, color: colorFor(user.id) });

    let current: CollabSession = {
      doc,
      provider,
      status: 'connecting',
      ready: false,
      synced: false,
      peers: [],
      fatal: null,
    };
    const update = (patch: Partial<CollabSession>) => {
      current = { ...current, ...patch };
      setSession(current);
    };
    setSession(current);

    local.on('synced', () => update({ ready: true }));
    provider.on('sync', (isSynced: boolean) => update({ synced: isSynced, ready: current.ready || isSynced }));
    // The provider retries with backoff and reports "connecting" on every attempt.
    // After the first failure, show "offline" until a connection actually succeeds.
    let lostConnection = false;
    provider.on('status', ({ status }: { status: string }) => {
      if (status === 'connected') {
        lostConnection = false;
        update({ status: 'connected' });
      } else {
        update({ status: lostConnection || status === 'disconnected' ? 'offline' : 'connecting' });
      }
    });
    provider.on('connection-error', () => {
      lostConnection = true;
      update({ status: 'offline' });
    });
    provider.on('connection-close', (event: CloseEvent | null) => {
      lostConnection = true;
      update({ status: 'offline', synced: false });
      if (!event) return;
      if (event.code === CLOSE_DELETED) {
        provider.disconnect();
        update({ fatal: 'This document was deleted.' });
      } else if (event.code === CLOSE_REVOKED) {
        provider.disconnect();
        update({ fatal: 'Your access to this document was removed.' });
      } else if (event.code === CLOSE_ROLE_CHANGED) {
        onRoleChanged(); // provider reconnects on its own with the new role
      }
    });

    // Awareness can change synchronously while React is rendering (the editor sets the
    // local cursor when it mounts), so batch updates into a microtask.
    let scheduled = false;
    const onAwareness = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (!destroyed) readPeers();
      });
    };
    let destroyed = false;
    const readPeers = () => {
      const seen = new Set<string>();
      const peers: PresenceUser[] = [];
      provider.awareness.getStates().forEach((state, clientId) => {
        const u = state.user as { id: string; name: string; color: string } | undefined;
        if (!u?.id || seen.has(u.id)) return;
        seen.add(u.id);
        peers.push({ clientId, ...u });
      });
      update({ peers });
    };
    provider.awareness.on('change', onAwareness);
    readPeers();

    const onOnline = () => provider.connect();
    window.addEventListener('online', onOnline);

    return () => {
      destroyed = true;
      window.removeEventListener('online', onOnline);
      provider.awareness.off('change', onAwareness);
      provider.destroy();
      void local.destroy();
      doc.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId, user.id]);

  return session;
}
