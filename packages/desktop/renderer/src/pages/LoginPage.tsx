import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertCircle, Laptop, Loader2 } from 'lucide-react';
import logoImg from '../assets/logo.png';
import WindowControls from '../components/layout/WindowControls';
import {
  authApi,
  getApiErrorMessage,
  isElectronApp,
  setApiBase,
} from '../services/api';
import { DEFAULT_LOCAL_USER, useAppStore } from '../stores/appStore';

export default function LoginPage() {
  const navigate = useNavigate();
  const { setUser, setToken, setAuthRequired, setDbType, resetProjects, logout } = useAppStore();

  const isElectron = isElectronApp();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [switchingLocal, setSwitchingLocal] = useState(false);
  const [error, setError] = useState('');

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      const res = await authApi.login(email.trim(), password);
      const { token: nextToken, user: nextUser } = res.data;
      resetProjects();
      localStorage.setItem('bidmaster_token', nextToken);
      localStorage.setItem('bidmaster_user', JSON.stringify(nextUser));
      setToken(nextToken);
      setUser(nextUser);
      navigate('/dashboard', { replace: true });
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'response' in err) {
        const axiosErr = err as { response?: { data?: { detail?: string } } };
        setError(axiosErr.response?.data?.detail || '登录失败');
      } else {
        setError('登录失败，请检查网络连接或服务端状态');
      }
    } finally {
      setLoading(false);
    }
  };

  const handleReturnToLocalMode = async () => {
    if (!window.electronAPI?.saveConfig || switchingLocal) return;
    setError('');
    setSwitchingLocal(true);
    try {
      const saved = await window.electronAPI.saveConfig({ mode: 'local' });
      const status = saved.backendStatus || (await window.electronAPI.getBackendStatus());
      const nextBase = status.apiBase || saved.effectiveApiBase;
      logout();
      setApiBase(nextBase);
      setDbType('sqlite');
      setAuthRequired(false);
      setUser(DEFAULT_LOCAL_USER);
      navigate('/dashboard', { replace: true });
    } catch (err: unknown) {
      setError(getApiErrorMessage(err, '切换回本地单机模式失败'));
    } finally {
      setSwitchingLocal(false);
    }
  };

  return (
    <div
      style={{
        minHeight: '100vh',
        position: 'relative',
        overflowY: 'auto',
        overflowX: 'hidden',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: isElectron ? '48px 16px 28px' : '28px 16px',
        background: 'var(--color-bg)',
      }}
    >
      {/* Integrated Frameless Titlebar Drag Strip & Window Controls (Electron only) */}
      {isElectron && (
        <div
          className="bm-titlebar-drag"
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            height: '40px',
            zIndex: 50,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
          }}
        >
          <WindowControls height="40px" />
        </div>
      )}

      {/* Subtle SVG Background */}
      <img
        src="/login-bg.svg"
        alt=""
        style={{ position: 'fixed', inset: 0, width: '100%', height: '100%', objectFit: 'cover', zIndex: 0 }}
      />

      {/* Restrained ambient glow */}
      <div style={{ position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 1 }}>
        <div
          style={{
            position: 'absolute',
            top: '12%',
            right: '10%',
            width: '220px',
            height: '220px',
            borderRadius: '50%',
            background: 'radial-gradient(circle, rgba(37,99,235,0.08) 0%, transparent 70%)',
            animation: 'loginFloat1 9s ease-in-out infinite',
          }}
        />
        <div
          style={{
            position: 'absolute',
            bottom: '16%',
            left: '8%',
            width: '180px',
            height: '180px',
            borderRadius: '50%',
            background: 'radial-gradient(circle, rgba(37,99,235,0.06) 0%, transparent 70%)',
            animation: 'loginFloat2 11s ease-in-out infinite',
          }}
        />
      </div>

      {/* Login Card */}
      <div
        className="page-fade-in"
        style={{
          width: '420px',
          maxWidth: '100%',
          background: 'rgba(255, 255, 255, 0.98)',
          borderRadius: '16px',
          padding: '32px 34px',
          border: '1px solid rgba(226, 232, 240, 0.9)',
          boxShadow: '0 20px 50px rgba(15, 23, 42, 0.22), 0 4px 12px rgba(15, 23, 42, 0.08)',
          position: 'relative',
          zIndex: 10,
          backdropFilter: 'blur(16px)',
        }}
      >
        {/* Brand Identity */}
        <div style={{ textAlign: 'center', marginBottom: '26px' }}>
          <div
            style={{
              width: '50px',
              height: '50px',
              borderRadius: '12px',
              background: 'var(--color-surface)',
              border: '1px solid var(--color-border)',
              boxShadow: 'var(--shadow-sm)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              marginBottom: '12px',
              padding: '6px',
            }}
          >
            <img
              src={logoImg}
              alt="BidMaster Pro"
              style={{ width: '100%', height: '100%', objectFit: 'contain' }}
            />
          </div>
          <h1
            style={{
              fontSize: '22px',
              fontWeight: 700,
              letterSpacing: '-0.02em',
              color: 'var(--color-text)',
              margin: 0,
            }}
          >
            BidMaster Pro
          </h1>
          <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginTop: '4px', marginBottom: 0 }}>
            全流程智能招投标平台
          </p>
        </div>

        <form onSubmit={handleLogin}>
          <div style={{ marginBottom: '16px' }}>
            <label className="bm-label" htmlFor="login-email">
              邮箱
            </label>
            <input
              id="login-email"
              type="email"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="请输入账号邮箱"
              required
              className="bm-input bm-input-lg"
            />
          </div>

          <div style={{ marginBottom: '20px' }}>
            <label className="bm-label" htmlFor="login-password">
              密码
            </label>
            <input
              id="login-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="请输入登录密码"
              required
              className="bm-input bm-input-lg"
            />
          </div>

          {error && (
            <div className="bm-callout bm-callout-danger" style={{ marginBottom: '16px' }}>
              <AlertCircle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>{error}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={loading || switchingLocal}
            className="bm-btn bm-btn-primary bm-btn-lg"
            style={{ width: '100%' }}
          >
            {loading && <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />}
            <span>{loading ? '登录中...' : '登 录'}</span>
          </button>
        </form>

        {isElectron && (
          <div style={{ marginTop: '14px', textAlign: 'center' }}>
            <button
              type="button"
              onClick={() => void handleReturnToLocalMode()}
              disabled={switchingLocal || loading}
              className="bm-btn bm-btn-ghost bm-btn-sm"
              style={{ color: 'var(--color-text-secondary)', fontSize: '12.5px' }}
            >
              {switchingLocal ? (
                <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <Laptop size={13} />
              )}
              <span>{switchingLocal ? '正在切回本地单机模式...' : '返回本地单机模式'}</span>
            </button>
          </div>
        )}
      </div>

      {/* Subtle ambient background float keyframes */}
      <style>{`
        @keyframes loginFloat1 {
          0%, 100% { transform: translateY(0px) scale(1); }
          50% { transform: translateY(-16px) scale(1.04); }
        }
        @keyframes loginFloat2 {
          0%, 100% { transform: translateY(0px) scale(1); }
          50% { transform: translateY(14px) scale(1.06); }
        }
      `}</style>
    </div>
  );
}
