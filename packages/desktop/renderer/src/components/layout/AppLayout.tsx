import { useEffect, useState } from 'react';
import { Outlet, Navigate, useNavigate } from 'react-router-dom';
import { AlertTriangle, Settings, X } from 'lucide-react';
import Sidebar from './Sidebar';
import Header from './Header';
import { useAppStore } from '../../stores/appStore';
import { subscribeAgentDisabled, type AgentDisabledNotice } from '../../services/api';

export default function AppLayout() {
  const navigate = useNavigate();
  const token = useAppStore((s) => s.token);
  const hydrated = useAppStore((s) => s._hydrated);
  const authRequired = useAppStore((s) => s.authRequired);
  const [disabledNotice, setDisabledNotice] = useState<AgentDisabledNotice | null>(null);

  useEffect(() => {
    return subscribeAgentDisabled((notice) => {
      setDisabledNotice(notice);
    });
  }, []);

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
            {disabledNotice && (
              <div
                className="bm-callout bm-callout-warning"
                style={{
                  marginBottom: '16px',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '12px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 320px' }}>
                  <AlertTriangle size={16} style={{ flexShrink: 0 }} />
                  <span>{disabledNotice.detail}</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                  <button
                    type="button"
                    onClick={() => {
                      setDisabledNotice(null);
                      navigate('/settings');
                    }}
                    className="bm-btn bm-btn-primary bm-btn-sm"
                  >
                    <Settings size={13} />
                    <span>前往平台设置</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDisabledNotice(null)}
                    className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                    title="关闭提示"
                  >
                    <X size={14} />
                  </button>
                </div>
              </div>
            )}
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
