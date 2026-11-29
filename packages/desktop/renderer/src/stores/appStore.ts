import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import {
  getApiBase,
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

interface AppState {
  currentProjectId: string | null;
  projects: Project[];
  projectsLoaded: boolean;
  sidebarCollapsed: boolean;
  user: LoginUser | null;
  token: string | null;
  authRequired: boolean;
  dbType: string;
  _hydrated: boolean;
  setCurrentProject: (id: string | null) => void;
  setProjects: (projects: Project[]) => void;
  refreshProjects: () => Promise<Project[]>;
  toggleSidebar: () => void;
  setUser: (user: LoginUser | null) => void;
  setToken: (token: string | null) => void;
  setAuthRequired: (required: boolean) => void;
  setDbType: (dbType: string) => void;
  setHydrated: () => void;
  logout: () => void;
}

const initialLocalMode = isLocalApiBase(getApiBase());

export const useAppStore = create<AppState>()(
  persist(
    (set) => ({
      currentProjectId: null,
      projects: [],
      projectsLoaded: false,
      sidebarCollapsed: false,
      user: null,
      token: null,
      authRequired: !initialLocalMode,
      dbType: 'sqlite',
      _hydrated: false,
      setCurrentProject: (id) => set({ currentProjectId: id }),
      setProjects: (projects) => set({ projects, projectsLoaded: true }),
      refreshProjects: async () => {
        try {
          const res = await projectApi.list();
          const list = res.data.projects || [];
          set((state) => {
            const exists = state.currentProjectId
              ? list.some((p) => p.id === state.currentProjectId)
              : false;
            return {
              projects: list,
              projectsLoaded: true,
              currentProjectId: state.currentProjectId && !exists ? null : state.currentProjectId,
            };
          });
          return list;
        } catch (err) {
          set({ projectsLoaded: true });
          throw err;
        }
      },
      toggleSidebar: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
      setUser: (user) => set({ user }),
      setToken: (token) => set({ token }),
      setAuthRequired: (authRequired) => set({ authRequired }),
      setDbType: (dbType) => set({ dbType }),
      setHydrated: () => set({ _hydrated: true }),
      logout: () => {
        localStorage.removeItem('bidmaster_token');
        localStorage.removeItem('bidmaster_user');
        set({ user: null, token: null, currentProjectId: null, projects: [], projectsLoaded: false });
      },
    }),
    {
      name: 'bidmaster-app-store',
      partialize: (state) => ({
        currentProjectId: state.currentProjectId,
        sidebarCollapsed: state.sidebarCollapsed,
        token: state.token,
        user: state.user,
      }),
      onRehydrateStorage: () => {
        return (_state, error) => {
          if (!error) {
            useAppStore.getState().setHydrated();
          }
        };
      },
    }
  )
);

registerUnauthorizedHandler(() => {
  localStorage.removeItem('bidmaster_token');
  localStorage.removeItem('bidmaster_user');
  useAppStore.setState({
    user: null,
    token: null,
    authRequired: true,
  });
});
