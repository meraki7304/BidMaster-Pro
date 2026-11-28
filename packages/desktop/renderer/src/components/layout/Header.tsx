import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Bell, User, ChevronRight, LayoutDashboard, X, LogOut, Laptop, Server, Settings } from 'lucide-react';
import { useAppStore } from '../../stores/appStore';
import { authApi, formatDbType, getApiBase } from '../../services/api';

const pipelineMeta: Record<string, { label: string; step: number; color: string }> = {
  '/interpret': { label: '招标解读', step: 1, color: '#3b82f6' },
  '/generate': { label: '投标生成', step: 2, color: '#059669' },
  '/check': { label: '投标检查', step: 3, color: '#d97706' },
  '/format': { label: '文档输出', step: 4, color: '#475569' },
};

const allSteps = [
  { path: '/interpret', label: '解读', color: '#3b82f6' },
  { path: '/generate', label: '生成', color: '#059669' },
  { path: '/check', label: '检查', color: '#d97706' },
  { path: '/format', label: '输出', color: '#475569' },
];

export default function Header() {
  const location = useLocation();
  const navigate = useNavigate();
  const { currentProjectId, user, logout, authRequired, dbType } = useAppStore();
  const currentPath = location.pathname;
  const meta = pipelineMeta[currentPath];
  const [showNotif, setShowNotif] = useState(false);
  const [showUserMenu, setShowUserMenu] = useState(false);
  const dbLabel = formatDbType(dbType);

  const handleLogout = () => {
    // 同时通知后端销毁 session（fire-and-forget，失败不阻塞本地登出）
    authApi.logout().catch(() => undefined);
    logout();
    setShowUserMenu(false);
    navigate('/login');
  };

  return (
    <header
      style={{
        height: 'var(--header-height)',
        background: 'var(--color-surface)',
        borderBottom: '1px solid var(--color-border)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '0 24px',
        position: 'relative',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px' }}>
          <span
            onClick={() => navigate('/dashboard')}
            style={{ color: 'var(--color-text-secondary)', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '4px' }}
          >
            <LayoutDashboard size={14} />
            工作台
          </span>
          {meta && (
            <>
              <ChevronRight size={12} color="#cbd5e1" />
              <span style={{ color: meta.color, fontWeight: 600, display: 'flex', alignItems: 'center', gap: '4px' }}>
                <span style={{
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  width: '18px', height: '18px', borderRadius: '50%',
                  background: meta.color, color: 'white', fontSize: '10px', fontWeight: 700,
                }}>
                  {meta.step}
                </span>
                {meta.label}
              </span>
            </>
          )}
          {currentPath === '/knowledge' && (
            <>
              <ChevronRight size={12} color="#cbd5e1" />
              <span style={{ color: '#059669', fontWeight: 600 }}>企业知识库</span>
            </>
          )}
          {currentPath === '/news' && (
            <>
              <ChevronRight size={12} color="#cbd5e1" />
              <span style={{ color: '#3b82f6', fontWeight: 600 }}>资讯中心</span>
            </>
          )}
          {currentPath === '/settings' && (
            <>
              <ChevronRight size={12} color="#cbd5e1" />
              <span style={{ color: '#475569', fontWeight: 600 }}>平台设置</span>
            </>
          )}
        </div>

        {meta && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '3px', marginLeft: '8px' }}>
            {allSteps.map((s, idx) => {
              const isCurrent = s.path === currentPath;
              const isPast = meta.step > (idx + 1);
              return (
                <div key={s.path} style={{ display: 'flex', alignItems: 'center', gap: '3px' }}>
                  <div
                    onClick={() => navigate(s.path)}
                    style={{
                      width: isCurrent ? '24px' : '8px',
                      height: '8px',
                      borderRadius: '4px',
                      background: isCurrent ? s.color : isPast ? s.color : '#e2e8f0',
                      opacity: isCurrent ? 1 : isPast ? 0.7 : 0.5,
                      cursor: 'pointer',
                      transition: 'all 0.2s ease',
                    }}
                    title={s.label}
                  />
                </div>
              );
            })}
          </div>
        )}

        {currentProjectId && (
          <div style={{
            fontSize: '11px', color: 'var(--color-text-secondary)',
            background: '#f1f5f9', padding: '2px 10px',
            borderRadius: '10px', border: '1px solid #e2e8f0',
          }}>
            项目: {currentProjectId.slice(0, 8)}...
          </div>
        )}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
        <button
          type="button"
          onClick={() => {
            setShowNotif(false);
            setShowUserMenu(false);
            navigate('/settings?tab=connection');
          }}
          title={
            authRequired
              ? `当前为团队服务端模式（${dbLabel} · ${getApiBase()}），点击管理服务连接`
              : `当前为本地单机免登录模式（${dbLabel}），点击管理服务连接或切换远程团队服务器`
          }
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            padding: '4px 10px',
            borderRadius: '999px',
            fontSize: '12px',
            fontWeight: 600,
            cursor: 'pointer',
            border: authRequired ? '1px solid #bfdbfe' : '1px solid #a7f3d0',
            background: authRequired ? '#eff6ff' : '#ecfdf5',
            color: authRequired ? '#1d4ed8' : '#047857',
            whiteSpace: 'nowrap',
            transition: 'all 0.15s ease',
          }}
        >
          <span style={{
            width: '6px',
            height: '6px',
            borderRadius: '50%',
            background: authRequired ? '#2563eb' : '#10b981',
          }} />
          {authRequired ? <Server size={13} /> : <Laptop size={13} />}
          <span>{authRequired ? '团队服务端' : `本地单机 · ${dbLabel}`}</span>
        </button>

        <div style={{ position: 'relative' }}>
          <button
            onClick={() => {
              setShowNotif(!showNotif);
              setShowUserMenu(false);
            }}
            style={{
              background: 'none', border: 'none', cursor: 'pointer',
              color: 'var(--color-text-secondary)', display: 'flex', alignItems: 'center', position: 'relative',
            }}
          >
            <Bell size={18} />
            <div style={{
              position: 'absolute', top: '-2px', right: '-2px',
              width: '7px', height: '7px', borderRadius: '50%',
              background: '#ef4444', border: '1.5px solid white',
            }} />
          </button>
          {showNotif && (
            <div style={{
              position: 'absolute', top: '32px', right: '0',
              width: '280px', background: 'var(--color-surface)',
              borderRadius: '10px', border: '1px solid var(--color-border)',
              boxShadow: '0 8px 24px rgba(0,0,0,0.12)', zIndex: 100,
              overflow: 'hidden',
            }}>
              <div style={{
                display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                padding: '10px 14px', borderBottom: '1px solid var(--color-border)',
              }}>
                <span style={{ fontSize: '13px', fontWeight: 600 }}>通知</span>
                <button onClick={() => setShowNotif(false)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#94a3b8' }}>
                  <X size={14} />
                </button>
              </div>
              <div style={{ padding: '16px 14px', textAlign: 'center' }}>
                <Bell size={24} color="#cbd5e1" style={{ margin: '0 auto 8px' }} />
                <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>暂无新通知</p>
              </div>
            </div>
          )}
        </div>
        <div style={{ position: 'relative' }}>
          <div
            style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}
            onClick={() => {
              setShowUserMenu(!showUserMenu);
              setShowNotif(false);
            }}
          >
            <div style={{
              width: '30px', height: '30px', borderRadius: '8px',
              background: authRequired ? 'var(--color-primary-light)' : '#ecfdf5',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}>
              {authRequired ? (
                <User size={14} color="var(--color-primary)" />
              ) : (
                <Laptop size={14} color="#059669" />
              )}
            </div>
            <span style={{ fontSize: '13px', color: 'var(--color-text)', fontWeight: 500 }}>
              {authRequired ? (user?.name || '未登录') : (user?.name || '本地单机')}
            </span>
          </div>
          {showUserMenu && (
            <div style={{
              position: 'absolute', top: '40px', right: '0',
              width: '210px', background: 'var(--color-surface)',
              borderRadius: '10px', border: '1px solid var(--color-border)',
              boxShadow: '0 8px 24px rgba(0,0,0,0.12)', zIndex: 100,
              overflow: 'hidden',
            }}>
              {!authRequired ? (
                <>
                  <div style={{
                    padding: '10px 14px', borderBottom: '1px solid var(--color-border)',
                    background: '#f8fafc',
                  }}>
                    <div style={{ fontSize: '12px', fontWeight: 600, color: '#047857' }}>
                      本地单机模式（免登录）
                    </div>
                    <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
                      本地数据存储 · {dbLabel}
                    </div>
                  </div>
                  <button
                    onClick={() => { navigate('/settings'); setShowUserMenu(false); }}
                    style={{
                      width: '100%', padding: '10px 14px', background: 'none',
                      border: 'none', cursor: 'pointer', fontSize: '13px',
                      color: 'var(--color-text)', textAlign: 'left',
                      display: 'flex', alignItems: 'center', gap: '8px',
                    }}
                  >
                    <Settings size={14} /> 平台设置
                  </button>
                  <button
                    onClick={() => { navigate('/login?switch=1'); setShowUserMenu(false); }}
                    style={{
                      width: '100%', padding: '10px 14px', background: 'none',
                      border: 'none', cursor: 'pointer', fontSize: '13px',
                      color: 'var(--color-primary)', textAlign: 'left',
                      display: 'flex', alignItems: 'center', gap: '8px',
                      borderTop: '1px solid var(--color-border)',
                    }}
                  >
                    <Server size={14} /> 切换远程团队服务器
                  </button>
                </>
              ) : user ? (
                <>
                  <div style={{
                    padding: '10px 14px', borderBottom: '1px solid var(--color-border)',
                    fontSize: '12px', color: 'var(--color-text-secondary)',
                  }}>
                    {user.email}
                  </div>
                  <button
                    onClick={() => { navigate('/settings'); setShowUserMenu(false); }}
                    style={{
                      width: '100%', padding: '10px 14px', background: 'none',
                      border: 'none', cursor: 'pointer', fontSize: '13px',
                      color: 'var(--color-text)', textAlign: 'left',
                      display: 'flex', alignItems: 'center', gap: '8px',
                    }}
                  >
                    <User size={14} /> 个人设置
                  </button>
                  <button
                    onClick={() => { navigate('/settings?tab=connection'); setShowUserMenu(false); }}
                    style={{
                      width: '100%', padding: '10px 14px', background: 'none',
                      border: 'none', cursor: 'pointer', fontSize: '13px',
                      color: 'var(--color-text)', textAlign: 'left',
                      display: 'flex', alignItems: 'center', gap: '8px',
                      borderTop: '1px solid var(--color-border)',
                    }}
                  >
                    <Server size={14} /> 服务连接
                  </button>
                  <button
                    onClick={handleLogout}
                    style={{
                      width: '100%', padding: '10px 14px', background: 'none',
                      border: 'none', cursor: 'pointer', fontSize: '13px',
                      color: '#dc2626', textAlign: 'left',
                      display: 'flex', alignItems: 'center', gap: '8px',
                      borderTop: '1px solid var(--color-border)',
                    }}
                  >
                    <LogOut size={14} /> 退出登录
                  </button>
                </>
              ) : (
                <button
                  onClick={() => { navigate('/login'); setShowUserMenu(false); }}
                  style={{
                    width: '100%', padding: '12px 14px', background: 'none',
                    border: 'none', cursor: 'pointer', fontSize: '13px',
                    color: 'var(--color-primary)', textAlign: 'center',
                    fontWeight: 500,
                  }}
                >
                  前往登录
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
