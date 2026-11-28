import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Bell,
  User,
  ChevronRight,
  ChevronDown,
  LayoutDashboard,
  X,
  LogOut,
  Laptop,
  Server,
  Settings,
  FolderOpen,
  Plus,
  Check,
  RefreshCw,
} from 'lucide-react';
import { useAppStore } from '../../stores/appStore';
import {
  authApi,
  formatDbType,
  getApiBase,
  getApiErrorMessage,
  projectApi,
  subscribeApiBase,
} from '../../services/api';

const pipelineMeta: Record<string, { label: string; step: number; color: string }> = {
  '/interpret': { label: '招标解读', step: 1, color: '#3b82f6' },
  '/generate': { label: '投标生成', step: 2, color: '#059669' },
  '/export': { label: '标书导出', step: 3, color: '#0f766e' },
};

const allSteps = [
  { path: '/interpret', label: '招标解读', color: '#3b82f6' },
  { path: '/generate', label: '投标生成', color: '#059669' },
  { path: '/export', label: '标书导出', color: '#0f766e' },
];

const otherPageMeta: Record<string, { label: string; color: string }> = {
  '/check': { label: '标书合规审查', color: '#d97706' },
  '/format': { label: 'Word排版与模板', color: '#475569' },
  '/knowledge': { label: '企业知识库', color: '#059669' },
  '/news': { label: '资讯中心', color: '#3b82f6' },
  '/settings': { label: '平台设置', color: '#475569' },
};

const projectStatusMap: Record<string, { label: string; color: string }> = {
  created: { label: '已创建', color: '#64748b' },
  interpreting: { label: '解读中', color: '#3b82f6' },
  analyzing: { label: '分析中', color: '#3b82f6' },
  outlining: { label: '大纲中', color: '#059669' },
  generating: { label: '生成中', color: '#059669' },
  checking: { label: '检查中', color: '#d97706' },
  formatting: { label: '导出排版中', color: '#0f766e' },
  completed: { label: '已完成', color: '#059669' },
  archived: { label: '已归档', color: '#64748b' },
};

export default function Header() {
  const location = useLocation();
  const navigate = useNavigate();
  const {
    currentProjectId,
    projects,
    setCurrentProject,
    refreshProjects,
    user,
    token,
    logout,
    authRequired,
    dbType,
  } = useAppStore();

  const currentPath = location.pathname;
  const searchParams = new URLSearchParams(location.search);
  const meta = pipelineMeta[currentPath];
  const subMeta = otherPageMeta[currentPath];

  const isCheckProjectMode = currentPath === '/check' && searchParams.get('mode') === 'project';
  const isProjectRequiredPage = Boolean(meta) || isCheckProjectMode;
  const showProjectSelector = currentPath === '/dashboard' || isProjectRequiredPage;

  const [showProjectMenu, setShowProjectMenu] = useState(false);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [showQuickCreate, setShowQuickCreate] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [creatingProject, setCreatingProject] = useState(false);
  const [createError, setCreateError] = useState('');

  const [showNotif, setShowNotif] = useState(false);
  const [showUserMenu, setShowUserMenu] = useState(false);
  const [apiBaseKey, setApiBaseKey] = useState<string>(() => getApiBase());

  const headerRef = useRef<HTMLElement>(null);
  const dbLabel = formatDbType(dbType);

  const currentProject = projects.find((p) => p.id === currentProjectId) || null;
  const currentStatus = currentProject
    ? projectStatusMap[currentProject.status] || { label: currentProject.status, color: '#64748b' }
    : null;

  useEffect(() => {
    return subscribeApiBase((nextBase) => {
      setApiBaseKey(nextBase);
    });
  }, []);

  // 初始化及连接/登录身份变化时刷新项目列表
  useEffect(() => {
    if (authRequired && !token && !localStorage.getItem('bidmaster_token')) {
      return;
    }
    let cancelled = false;
    setProjectsLoading(true);
    refreshProjects()
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setProjectsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [apiBaseKey, authRequired, token, user?.id, refreshProjects]);

  // 如果外部新设了 currentProjectId 但尚未在缓存列表中，补拉一次列表同步名称
  useEffect(() => {
    if (!currentProjectId) return;
    if (projects.some((p) => p.id === currentProjectId)) return;
    void refreshProjects().catch(() => undefined);
  }, [currentProjectId, projects, refreshProjects]);

  // 点击外部或按 Esc 自动收起弹出菜单
  useEffect(() => {
    const handlePointerDown = (e: MouseEvent) => {
      if (headerRef.current && !headerRef.current.contains(e.target as Node)) {
        setShowProjectMenu(false);
        setShowNotif(false);
        setShowUserMenu(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowProjectMenu(false);
        setShowNotif(false);
        setShowUserMenu(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  const handleToggleProjectMenu = () => {
    const nextOpen = !showProjectMenu;
    setShowProjectMenu(nextOpen);
    setShowNotif(false);
    setShowUserMenu(false);
    setCreateError('');
    if (nextOpen) {
      setProjectsLoading(true);
      refreshProjects()
        .then((list) => {
          if (list.length === 0) {
            setShowQuickCreate(true);
          }
        })
        .catch(() => undefined)
        .finally(() => setProjectsLoading(false));
    }
  };

  const handleManualRefreshProjects = async () => {
    setProjectsLoading(true);
    try {
      await refreshProjects();
    } catch {
      // ignore
    } finally {
      setProjectsLoading(false);
    }
  };

  const handleQuickCreateProject = async () => {
    const trimmed = newProjectName.trim();
    if (!trimmed || creatingProject) return;
    setCreatingProject(true);
    setCreateError('');
    try {
      const res = await projectApi.create(trimmed);
      const newId: string | undefined = res.data?.project_id || res.data?.id;
      await refreshProjects();
      if (newId) {
        setCurrentProject(newId);
      }
      setNewProjectName('');
      setShowQuickCreate(false);
      setShowProjectMenu(false);
    } catch (e) {
      setCreateError(getApiErrorMessage(e, '创建项目失败'));
    } finally {
      setCreatingProject(false);
    }
  };

  const handleLogout = () => {
    // 同时通知后端销毁 session（fire-and-forget，失败不阻塞本地登出）
    authApi.logout().catch(() => undefined);
    logout();
    setShowUserMenu(false);
    navigate('/login');
  };

  const needsProjectAttention = isProjectRequiredPage && !currentProjectId;

  return (
    <header
      ref={headerRef}
      style={{
        height: 'var(--header-height)',
        background: 'var(--color-surface)',
        borderBottom: '1px solid var(--color-border)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '0 24px',
        position: 'relative',
        gap: '16px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '14px', minWidth: 0, flex: 1 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px', flexShrink: 0 }}>
          <span
            onClick={() => navigate('/dashboard')}
            style={{
              color: 'var(--color-text-secondary)',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
            }}
          >
            <LayoutDashboard size={14} />
            工作台
          </span>
          {meta && (
            <>
              <ChevronRight size={12} color="#cbd5e1" />
              <span style={{ color: meta.color, fontWeight: 600, display: 'flex', alignItems: 'center', gap: '4px' }}>
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: '18px',
                    height: '18px',
                    borderRadius: '50%',
                    background: meta.color,
                    color: 'white',
                    fontSize: '10px',
                    fontWeight: 700,
                  }}
                >
                  {meta.step}
                </span>
                {meta.label}
              </span>
            </>
          )}
          {subMeta && (
            <>
              <ChevronRight size={12} color="#cbd5e1" />
              <span style={{ color: subMeta.color, fontWeight: 600 }}>{subMeta.label}</span>
            </>
          )}
        </div>

        {meta && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '3px', marginLeft: '4px', flexShrink: 0 }}>
            {allSteps.map((s, idx) => {
              const isCurrent = s.path === currentPath;
              const isPast = meta.step > idx + 1;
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

        {showProjectSelector && (
          <div style={{ position: 'relative', minWidth: 0 }}>
            <button
              type="button"
              onClick={handleToggleProjectMenu}
              title={currentProject ? `当前项目：${currentProject.name}（点击切换或新建）` : '点击选择或新建投标项目'}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '7px',
                padding: '5px 11px',
                borderRadius: '9px',
                fontSize: '12px',
                cursor: 'pointer',
                maxWidth: '340px',
                background: needsProjectAttention
                  ? '#fffbeb'
                  : showProjectMenu
                    ? '#eff6ff'
                    : '#f8fafc',
                border: needsProjectAttention
                  ? '1px solid #fbbf24'
                  : showProjectMenu
                    ? '1px solid #93c5fd'
                    : '1px solid #e2e8f0',
                color: needsProjectAttention ? '#b45309' : 'var(--color-text)',
                transition: 'all 0.15s ease',
              }}
            >
              <FolderOpen
                size={13}
                color={needsProjectAttention ? '#d97706' : currentProject ? '#1a56db' : '#64748b'}
                style={{ flexShrink: 0 }}
              />
              <span style={{ color: needsProjectAttention ? '#b45309' : '#64748b', flexShrink: 0 }}>
                项目:
              </span>
              {currentProject ? (
                <>
                  <span
                    style={{
                      fontWeight: 600,
                      color: '#0f172a',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      maxWidth: '185px',
                    }}
                  >
                    {currentProject.name}
                  </span>
                  {currentStatus && (
                    <span
                      style={{
                        fontSize: '10px',
                        padding: '1px 6px',
                        borderRadius: '999px',
                        background: `${currentStatus.color}15`,
                        color: currentStatus.color,
                        fontWeight: 600,
                        flexShrink: 0,
                      }}
                    >
                      {currentStatus.label}
                    </span>
                  )}
                </>
              ) : (
                <span style={{ fontWeight: 600, color: needsProjectAttention ? '#b45309' : '#475569' }}>
                  {projects.length === 0 ? '点击新建项目' : '请选择项目'}
                </span>
              )}
              <ChevronDown
                size={13}
                color={needsProjectAttention ? '#d97706' : '#64748b'}
                style={{
                  flexShrink: 0,
                  transform: showProjectMenu ? 'rotate(180deg)' : 'rotate(0)',
                  transition: 'transform 0.15s ease',
                }}
              />
            </button>

            {showProjectMenu && (
              <div
                style={{
                  position: 'absolute',
                  top: 'calc(100% + 6px)',
                  left: 0,
                  width: '340px',
                  background: 'var(--color-surface)',
                  borderRadius: '12px',
                  border: '1px solid var(--color-border)',
                  boxShadow: '0 10px 28px rgba(15, 23, 42, 0.14)',
                  zIndex: 120,
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '10px 12px',
                    borderBottom: '1px solid var(--color-border)',
                    background: '#f8fafc',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <span style={{ fontSize: '12px', fontWeight: 600, color: '#0f172a' }}>切换投标项目</span>
                    <span
                      style={{
                        fontSize: '10px',
                        padding: '1px 6px',
                        borderRadius: '999px',
                        background: '#e2e8f0',
                        color: '#475569',
                        fontWeight: 600,
                      }}
                    >
                      {projects.length}
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <button
                      type="button"
                      onClick={handleManualRefreshProjects}
                      disabled={projectsLoading}
                      title="刷新项目列表"
                      style={{
                        padding: '4px',
                        background: 'white',
                        border: '1px solid var(--color-border)',
                        borderRadius: '6px',
                        cursor: projectsLoading ? 'not-allowed' : 'pointer',
                        color: '#64748b',
                        display: 'inline-flex',
                        alignItems: 'center',
                      }}
                    >
                      <RefreshCw size={12} />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowQuickCreate((v) => !v);
                        setCreateError('');
                      }}
                      style={{
                        padding: '4px 8px',
                        background: showQuickCreate ? '#eff6ff' : 'var(--color-primary)',
                        color: showQuickCreate ? '#1d4ed8' : 'white',
                        border: showQuickCreate ? '1px solid #bfdbfe' : 'none',
                        borderRadius: '6px',
                        cursor: 'pointer',
                        fontSize: '11px',
                        fontWeight: 600,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '3px',
                      }}
                    >
                      <Plus size={12} /> 新建项目
                    </button>
                  </div>
                </div>

                {showQuickCreate && (
                  <div
                    style={{
                      padding: '10px 12px',
                      background: '#f0f7ff',
                      borderBottom: '1px solid #dbeafe',
                    }}
                  >
                    <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                      <input
                        type="text"
                        value={newProjectName}
                        onChange={(e) => setNewProjectName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void handleQuickCreateProject();
                          }
                        }}
                        placeholder="输入新投标项目名称..."
                        autoFocus
                        style={{
                          flex: 1,
                          padding: '6px 9px',
                          border: '1px solid #93c5fd',
                          borderRadius: '6px',
                          fontSize: '12px',
                          background: 'white',
                          outline: 'none',
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => void handleQuickCreateProject()}
                        disabled={!newProjectName.trim() || creatingProject}
                        style={{
                          padding: '6px 11px',
                          background: !newProjectName.trim() || creatingProject ? '#94a3b8' : '#059669',
                          color: 'white',
                          border: 'none',
                          borderRadius: '6px',
                          cursor: !newProjectName.trim() || creatingProject ? 'not-allowed' : 'pointer',
                          fontSize: '12px',
                          fontWeight: 600,
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {creatingProject ? '创建中...' : '创建'}
                      </button>
                    </div>
                    {createError && (
                      <div style={{ fontSize: '11px', color: '#dc2626', marginTop: '5px' }}>{createError}</div>
                    )}
                  </div>
                )}

                <div style={{ maxHeight: '280px', overflowY: 'auto', padding: '6px' }}>
                  {projectsLoading && projects.length === 0 ? (
                    <div style={{ padding: '20px 12px', textAlign: 'center', fontSize: '12px', color: '#64748b' }}>
                      正在加载项目列表...
                    </div>
                  ) : projects.length === 0 ? (
                    <div style={{ padding: '20px 12px', textAlign: 'center', fontSize: '12px', color: '#64748b' }}>
                      暂无投标项目，请在上方输入名称直接创建
                    </div>
                  ) : (
                    projects.map((p) => {
                      const isSelected = p.id === currentProjectId;
                      const st = projectStatusMap[p.status] || { label: p.status, color: '#64748b' };
                      return (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => {
                            setCurrentProject(p.id);
                            setShowProjectMenu(false);
                          }}
                          style={{
                            width: '100%',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '8px',
                            padding: '8px 10px',
                            borderRadius: '8px',
                            border: 'none',
                            background: isSelected ? '#eff6ff' : 'transparent',
                            cursor: 'pointer',
                            textAlign: 'left',
                            transition: 'background 0.12s ease',
                          }}
                          onMouseEnter={(e) => {
                            if (!isSelected) e.currentTarget.style.background = '#f8fafc';
                          }}
                          onMouseLeave={(e) => {
                            if (!isSelected) e.currentTarget.style.background = 'transparent';
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: 1 }}>
                            <Check
                              size={13}
                              color={isSelected ? '#1a56db' : 'transparent'}
                              style={{ flexShrink: 0 }}
                            />
                            <span
                              style={{
                                fontSize: '12px',
                                fontWeight: isSelected ? 600 : 400,
                                color: isSelected ? '#1e40af' : '#0f172a',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {p.name}
                            </span>
                          </div>
                          <span
                            style={{
                              fontSize: '10px',
                              padding: '1px 6px',
                              borderRadius: '999px',
                              background: `${st.color}14`,
                              color: st.color,
                              fontWeight: 500,
                              flexShrink: 0,
                            }}
                          >
                            {st.label}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>

                {currentProjectId && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '8px 12px',
                      borderTop: '1px solid var(--color-border)',
                      background: '#fafafa',
                      fontSize: '11px',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setCurrentProject(null);
                        setShowProjectMenu(false);
                      }}
                      style={{
                        background: 'none',
                        border: 'none',
                        padding: 0,
                        color: '#64748b',
                        cursor: 'pointer',
                        fontSize: '11px',
                      }}
                    >
                      清除当前选择
                    </button>
                    {currentPath !== '/dashboard' && (
                      <button
                        type="button"
                        onClick={() => {
                          setShowProjectMenu(false);
                          navigate('/dashboard');
                        }}
                        style={{
                          background: 'none',
                          border: 'none',
                          padding: 0,
                          color: '#1a56db',
                          cursor: 'pointer',
                          fontSize: '11px',
                          fontWeight: 500,
                        }}
                      >
                        去工作台查看全部 →
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexShrink: 0 }}>
        <button
          type="button"
          onClick={() => {
            setShowProjectMenu(false);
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
          <span
            style={{
              width: '6px',
              height: '6px',
              borderRadius: '50%',
              background: authRequired ? '#2563eb' : '#10b981',
            }}
          />
          {authRequired ? <Server size={13} /> : <Laptop size={13} />}
          <span>{authRequired ? '团队服务端' : `本地单机 · ${dbLabel}`}</span>
        </button>

        <div style={{ position: 'relative' }}>
          <button
            onClick={() => {
              setShowNotif(!showNotif);
              setShowUserMenu(false);
              setShowProjectMenu(false);
            }}
            style={{
              background: 'none',
              border: 'none',
              cursor: 'pointer',
              color: 'var(--color-text-secondary)',
              display: 'flex',
              alignItems: 'center',
              position: 'relative',
            }}
          >
            <Bell size={18} />
            <div
              style={{
                position: 'absolute',
                top: '-2px',
                right: '-2px',
                width: '7px',
                height: '7px',
                borderRadius: '50%',
                background: '#ef4444',
                border: '1.5px solid white',
              }}
            />
          </button>
          {showNotif && (
            <div
              style={{
                position: 'absolute',
                top: '32px',
                right: '0',
                width: '280px',
                background: 'var(--color-surface)',
                borderRadius: '10px',
                border: '1px solid var(--color-border)',
                boxShadow: '0 8px 24px rgba(0,0,0,0.12)',
                zIndex: 100,
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '10px 14px',
                  borderBottom: '1px solid var(--color-border)',
                }}
              >
                <span style={{ fontSize: '13px', fontWeight: 600 }}>通知</span>
                <button
                  onClick={() => setShowNotif(false)}
                  style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#94a3b8' }}
                >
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
              setShowProjectMenu(false);
            }}
          >
            <div
              style={{
                width: '30px',
                height: '30px',
                borderRadius: '8px',
                background: authRequired ? 'var(--color-primary-light)' : '#ecfdf5',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              {authRequired ? <User size={14} color="var(--color-primary)" /> : <Laptop size={14} color="#059669" />}
            </div>
            <span style={{ fontSize: '13px', color: 'var(--color-text)', fontWeight: 500 }}>
              {authRequired ? user?.name || '未登录' : user?.name || '本地单机'}
            </span>
          </div>
          {showUserMenu && (
            <div
              style={{
                position: 'absolute',
                top: '40px',
                right: '0',
                width: '210px',
                background: 'var(--color-surface)',
                borderRadius: '10px',
                border: '1px solid var(--color-border)',
                boxShadow: '0 8px 24px rgba(0,0,0,0.12)',
                zIndex: 100,
                overflow: 'hidden',
              }}
            >
              {!authRequired ? (
                <>
                  <div
                    style={{
                      padding: '10px 14px',
                      borderBottom: '1px solid var(--color-border)',
                      background: '#f8fafc',
                    }}
                  >
                    <div style={{ fontSize: '12px', fontWeight: 600, color: '#047857' }}>本地单机模式（免登录）</div>
                    <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
                      本地数据存储 · {dbLabel}
                    </div>
                  </div>
                  <button
                    onClick={() => {
                      navigate('/settings');
                      setShowUserMenu(false);
                    }}
                    style={{
                      width: '100%',
                      padding: '10px 14px',
                      background: 'none',
                      border: 'none',
                      cursor: 'pointer',
                      fontSize: '13px',
                      color: 'var(--color-text)',
                      textAlign: 'left',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                    }}
                  >
                    <Settings size={14} /> 平台设置
                  </button>
                  <button
                    onClick={() => {
                      navigate('/login?switch=1');
                      setShowUserMenu(false);
                    }}
                    style={{
                      width: '100%',
                      padding: '10px 14px',
                      background: 'none',
                      border: 'none',
                      cursor: 'pointer',
                      fontSize: '13px',
                      color: 'var(--color-primary)',
                      textAlign: 'left',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      borderTop: '1px solid var(--color-border)',
                    }}
                  >
                    <Server size={14} /> 切换远程团队服务器
                  </button>
                </>
              ) : user ? (
                <>
                  <div
                    style={{
                      padding: '10px 14px',
                      borderBottom: '1px solid var(--color-border)',
                      fontSize: '12px',
                      color: 'var(--color-text-secondary)',
                    }}
                  >
                    {user.email}
                  </div>
                  <button
                    onClick={() => {
                      navigate('/settings');
                      setShowUserMenu(false);
                    }}
                    style={{
                      width: '100%',
                      padding: '10px 14px',
                      background: 'none',
                      border: 'none',
                      cursor: 'pointer',
                      fontSize: '13px',
                      color: 'var(--color-text)',
                      textAlign: 'left',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                    }}
                  >
                    <User size={14} /> 个人设置
                  </button>
                  <button
                    onClick={() => {
                      navigate('/settings?tab=connection');
                      setShowUserMenu(false);
                    }}
                    style={{
                      width: '100%',
                      padding: '10px 14px',
                      background: 'none',
                      border: 'none',
                      cursor: 'pointer',
                      fontSize: '13px',
                      color: 'var(--color-text)',
                      textAlign: 'left',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      borderTop: '1px solid var(--color-border)',
                    }}
                  >
                    <Server size={14} /> 服务连接
                  </button>
                  <button
                    onClick={handleLogout}
                    style={{
                      width: '100%',
                      padding: '10px 14px',
                      background: 'none',
                      border: 'none',
                      cursor: 'pointer',
                      fontSize: '13px',
                      color: '#dc2626',
                      textAlign: 'left',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      borderTop: '1px solid var(--color-border)',
                    }}
                  >
                    <LogOut size={14} /> 退出登录
                  </button>
                </>
              ) : (
                <button
                  onClick={() => {
                    navigate('/login');
                    setShowUserMenu(false);
                  }}
                  style={{
                    width: '100%',
                    padding: '12px 14px',
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    fontSize: '13px',
                    color: 'var(--color-primary)',
                    textAlign: 'center',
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
