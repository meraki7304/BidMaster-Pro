import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import {
  getApiBase,
  getApiErrorMessage,
  isElectronApp,
  isLocalApiBase,
  projectApi,
  registerUnauthorizedHandler,
  type Project,
  type LoginUser,
} from '../services/api';
import { ADMIN_PERMISSIONS, hasPermission, type PermissionUserLike } from '../utils/permissions';

export type ProjectScope = 'mine' | 'all';

export function canReadAllProjects(
  user: PermissionUserLike | null | undefined,
  authRequired: boolean,
): boolean {
  return authRequired && hasPermission(user, ADMIN_PERMISSIONS.PROJECTS_READ, authRequired);
}

export function resolveEffectiveProjectScope(
  requestedScope: ProjectScope | undefined,
  currentScope: ProjectScope,
  user: PermissionUserLike | null | undefined,
  authRequired: boolean,
): ProjectScope {
  if (!canReadAllProjects(user, authRequired)) {
    return 'mine';
  }
  const target = requestedScope ?? currentScope;
  return target === 'all' ? 'all' : 'mine';
}

export const DEFAULT_LOCAL_USER: LoginUser = {
  id: 'local-admin',
  name: '本地单机',
  email: 'local@sqlite',
  role: 'admin',
  avatar: null,
  roles: [{ id: 'local-admin-role', name: 'admin', display_name: '本地管理员' }],
};

export function resolveCurrentProjectId(
  projects: Pick<Project, 'id' | 'status'>[],
  currentProjectId: string | null,
): string | null {
  if (currentProjectId && projects.some((p) => p.id === currentProjectId)) {
    return currentProjectId;
  }
  if (projects.length === 0) return null;
  const firstActive = projects.find((p) => p.status !== 'archived');
  return (firstActive ?? projects[0]).id;
}

export interface AppState {
  currentProjectId: string | null;
  projectScope: ProjectScope;
  projects: Project[];
  projectsLoaded: boolean;
  projectsLoading: boolean;
  projectsError: string | null;
  sidebarCollapsed: boolean;
  mobileSidebarOpen: boolean;
  user: LoginUser | null;
  token: string | null;
  authRequired: boolean;
  dbType: string;
  _hydrated: boolean;
  setCurrentProject: (id: string | null) => void;
  setProjectScope: (scope: ProjectScope) => void;
  setProjects: (projects: Project[]) => void;
  upsertProject: (project: Project) => void;
  removeProject: (projectId: string) => void;
  resetProjects: () => void;
  refreshProjects: (explicitScope?: ProjectScope) => Promise<Project[]>;
  toggleSidebar: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setMobileSidebarOpen: (open: boolean) => void;
  toggleMobileSidebar: () => void;
  setUser: (user: LoginUser | null) => void;
  setToken: (token: string | null) => void;
  setAuthRequired: (required: boolean) => void;
  setDbType: (dbType: string) => void;
  setHydrated: () => void;
  logout: () => void;
}

export function partializeAppState(state: AppState) {
  return {
    currentProjectId: state.currentProjectId,
    sidebarCollapsed: state.sidebarCollapsed,
    token: state.token,
    user: state.user,
  };
}

const initialLocalDesktop = isElectronApp() && isLocalApiBase(getApiBase());
let refreshSeq = 0;

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => ({
      currentProjectId: null,
      projectScope: 'mine',
      projects: [],
      projectsLoaded: false,
      projectsLoading: false,
      projectsError: null,
      sidebarCollapsed: false,
      mobileSidebarOpen: false,
      user: null,
      token: null,
      authRequired: !initialLocalDesktop,
      dbType: 'sqlite',
      _hydrated: false,
      setCurrentProject: (id) => set({ currentProjectId: id }),
      setProjectScope: (scope) =>
        set((state) => ({
          projectScope: resolveEffectiveProjectScope(scope, state.projectScope, state.user, state.authRequired),
        })),
      setProjects: (projects) => set({ projects, projectsLoaded: true, projectsLoading: false, projectsError: null }),
      upsertProject: (project) =>
        set((state) => {
          const idx = state.projects.findIndex((p) => p.id === project.id);
          const nextProjects =
            idx >= 0
              ? state.projects.map((p, i) => (i === idx ? { ...p, ...project } : p))
              : [project, ...state.projects];
          return {
            projects: nextProjects,
            projectsLoaded: true,
            projectsError: null,
          };
        }),
      removeProject: (projectId) =>
        set((state) => {
          const nextProjects = state.projects.filter((p) => p.id !== projectId);
          const nextCurrentId =
            state.currentProjectId === projectId
              ? (nextProjects[0]?.id ?? null)
              : state.currentProjectId;
          return {
            projects: nextProjects,
            currentProjectId: nextCurrentId,
          };
        }),
      resetProjects: () => {
        refreshSeq += 1;
        set({
          projects: [],
          projectScope: 'mine',
          currentProjectId: null,
          projectsLoaded: false,
          projectsLoading: false,
          projectsError: null,
        });
      },
      refreshProjects: async (explicitScope) => {
        const seq = ++refreshSeq;
        const before = get();
        const canReadAll = canReadAllProjects(before.user, before.authRequired);
        const effectiveScope = resolveEffectiveProjectScope(
          explicitScope,
          before.projectScope,
          before.user,
          before.authRequired,
        );
        set({
          projectScope: effectiveScope,
          projectsLoading: true,
          projectsError: null,
        });
        try {
          const res = await projectApi.list(effectiveScope);
          let list: Project[] = Array.isArray(res.data?.projects) ? [...res.data.projects] : [];
          if (seq !== refreshSeq) {
            return list;
          }

          // 跨用户项目防踢丢保护：管理员在默认 mine 视角下查看/编辑成员项目（如从管理中心进入）时，
          // 业务页无参调用 refreshProjects() 刷新 mine 列表，保住当前正在处理的跨用户项目。
          if (!explicitScope && effectiveScope === 'mine' && canReadAll) {
            const latest = get();
            const activeId = latest.currentProjectId;
            if (activeId && !list.some((p) => p.id === activeId)) {
              const prevProject = latest.projects.find((p) => p.id === activeId) || null;
              const isKnownOwnProject = Boolean(
                prevProject &&
                  prevProject.user_id &&
                  latest.user?.id &&
                  prevProject.user_id === latest.user.id,
              );
              if (!isKnownOwnProject) {
                let preserved: Project | null = null;
                try {
                  const detailRes = await projectApi.get(activeId);
                  if (seq !== refreshSeq) {
                    return list;
                  }
                  const fetched = detailRes?.data;
                  if (fetched && typeof fetched.id === 'string' && fetched.id) {
                    preserved = prevProject ? { ...prevProject, ...fetched } : fetched;
                  }
                } catch (detailErr: unknown) {
                  if (seq !== refreshSeq) {
                    return list;
                  }
                  const status = (detailErr as { response?: { status?: number } })?.response?.status;
                  if (status !== 404 && status !== 403 && prevProject) {
                    preserved = prevProject;
                  }
                }
                if (preserved && !list.some((p) => p.id === preserved.id)) {
                  list = [preserved, ...list];
                }
              }
            }
          }

          if (seq !== refreshSeq) {
            return list;
          }
          set((state) => {
            const nextCurrentId = resolveCurrentProjectId(list, state.currentProjectId);
            return {
              projects: list,
              projectScope: effectiveScope,
              projectsLoaded: true,
              projectsLoading: false,
              projectsError: null,
              currentProjectId: nextCurrentId,
            };
          });
          return list;
        } catch (err) {
          if (seq === refreshSeq) {
            set({
              projectsLoading: false,
              projectsError: getApiErrorMessage(err, '加载项目列表失败'),
            });
          }
          throw err;
        }
      },
      toggleSidebar: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
      setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),
      setMobileSidebarOpen: (open) => set({ mobileSidebarOpen: open }),
      toggleMobileSidebar: () => set((state) => ({ mobileSidebarOpen: !state.mobileSidebarOpen })),
      setUser: (user) => set({ user }),
      setToken: (token) => set({ token }),
      setAuthRequired: (required) => set({ authRequired: required }),
      setDbType: (dbType) => set({ dbType }),
      setHydrated: () => set({ _hydrated: true }),
      logout: () => {
        refreshSeq += 1;
        localStorage.removeItem('bidmaster_token');
        localStorage.removeItem('bidmaster_user');
        set({
          user: null,
          token: null,
          projectScope: 'mine',
          currentProjectId: null,
          mobileSidebarOpen: false,
          projects: [],
          projectsLoaded: false,
          projectsLoading: false,
          projectsError: null,
        });
      },
    }),
    {
      name: 'bidmaster-app-store',
      partialize: partializeAppState,
      onRehydrateStorage: () => {
        return (state, error) => {
          if (!error) {
            state?.setHydrated();
          }
        };
      },
    }
  )
);

registerUnauthorizedHandler(() => {
  refreshSeq += 1;
  localStorage.removeItem('bidmaster_token');
  localStorage.removeItem('bidmaster_user');
  useAppStore.setState({
    user: null,
    token: null,
    authRequired: true,
    projectScope: 'mine',
    currentProjectId: null,
    mobileSidebarOpen: false,
    projects: [],
    projectsLoaded: false,
    projectsLoading: false,
    projectsError: null,
  });
});
