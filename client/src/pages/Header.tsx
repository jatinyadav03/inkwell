import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../lib/auth';
import { colorFor, initials } from '../lib/colors';

export function Header({ children }: { children?: ReactNode }) {
  const { user, logout } = useAuth();
  return (
    <header className="app-header">
      <Link to="/" className="brand">Inkwell</Link>
      <div className="header-middle">{children}</div>
      {user && (
        <div className="user-menu">
          <span className="avatar" style={{ background: colorFor(user.id) }} title={user.email}>{initials(user.name)}</span>
          <button className="link" onClick={() => void logout()}>Sign out</button>
        </div>
      )}
    </header>
  );
}
