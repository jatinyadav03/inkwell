import type { ConnectionStatus, PresenceUser } from '../lib/useCollab';
import { initials } from '../lib/colors';

export function Presence({ peers, selfId }: { peers: PresenceUser[]; selfId: string }) {
  const sorted = [...peers].sort((a, b) => (a.id === selfId ? -1 : b.id === selfId ? 1 : a.name.localeCompare(b.name)));
  const shown = sorted.slice(0, 5);
  return (
    <div className="presence" aria-label={`${peers.length} people here`}>
      {shown.map((p) => (
        <span key={p.id} className="avatar" style={{ background: p.color }} title={p.id === selfId ? `${p.name} (you)` : p.name}>
          {initials(p.name)}
        </span>
      ))}
      {sorted.length > shown.length && <span className="avatar more">+{sorted.length - shown.length}</span>}
    </div>
  );
}

const LABELS: Record<ConnectionStatus, string> = {
  connected: 'Live',
  connecting: 'Connecting…',
  offline: 'Offline: edits saved on this device',
};

export function StatusPill({ status, synced }: { status: ConnectionStatus; synced: boolean }) {
  const label = status === 'connected' && !synced ? 'Syncing…' : LABELS[status];
  return (
    <span className={`status status-${status}`} role="status">
      <span className="dot" />
      {label}
    </span>
  );
}
