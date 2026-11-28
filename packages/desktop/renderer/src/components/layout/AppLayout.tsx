import { Outlet, Navigate } from 'react-router-dom';
import Sidebar from './Sidebar';
import Header from './Header';
import { useAppStore } from '../../stores/appStore';

export default function AppLayout() {
  const token = useAppStore((s) => s.token);
  const hydrated = useAppStore((s) => s._hydrated);
  const authRequired = useAppStore((s) => s.authRequired);

  if (authRequired) {
    const hasToken = hydrated ? Boolean(token) : Boolean(localStorage.getItem('bidmaster_token'));
    if (!hasToken) {
      return <Navigate to="/login" replace />;
    }
  }

  return (
    <div style={{ display: 'flex', height: '100vh', overflow: 'hidden', background: 'var(--color-bg)' }}>
      <Sidebar />
      <div
        style={{
          flex: 1,
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          background: 'var(--color-bg)',
        }}
      >
        <Header />
        <main
          style={{
            flex: 1,
            overflow: 'auto',
            padding: '20px 28px',
            background: 'var(--color-bg)',
          }}
        >
          <div style={{ maxWidth: 'var(--content-max-width, 1480px)', margin: '0 auto', width: '100%' }}>
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
