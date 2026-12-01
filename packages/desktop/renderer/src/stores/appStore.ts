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
  setProjects: (projects: Project[]) => void;
  upsertProject: (project: Project) => void;
  removeProject: (projectId: string) => void;
  resetProjects: () => void;
  refreshProjects: (scope?: 'mine' | 'all') => Promise<Project[]>;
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
    (set) => ({
      currentProjectId: null,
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
          currentProjectId: null,
          projectsLoaded: false,
          projectsLoading: false,
          projectsError: null,
        });
      },
      refreshProjects: async (scope) => {
        const seq = ++refreshSeq;
        set({ projectsLoading: true, projectsError: null });
        try {
          const res = await projectApi.list(scope);
          const list = res.data.projects || [];
          if (seq !== refreshSeq) {
            return list;
          }
          set((state) => {
            const nextCurrentId = resolveCurrentProjectId(list, state.currentProjectId);
            return {
              projects: list,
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
    currentProjectId: null,
    mobileSidebarOpen: false,
    projects: [],
    projectsLoaded: false,
    projectsLoading: false,
    projectsError: null,
  });
});
