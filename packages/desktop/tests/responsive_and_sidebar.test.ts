import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DESKTOP_BREAKPOINT,
  MOBILE_BREAKPOINT,
  getResponsiveState,
} from '../renderer/src/hooks/useResponsive';
import { partializeAppState, resolveCurrentProjectId, useAppStore } from '../renderer/src/stores/appStore';

function ensureTestLocalStorage() {
  const store = new Map<string, string>();
  const current = globalThis.localStorage as Partial<Storage> | undefined;
  if (!current || typeof current.getItem !== 'function' || typeof current.removeItem !== 'function') {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, val: string) => {
          store.set(key, String(val));
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
        clear: () => {
          store.clear();
        },
        get length() {
          return store.size;
        },
        key: (index: number) => Array.from(store.keys())[index] ?? null,
      },
    });
  }
}

describe('useResponsive 断点判定契约', () => {
  it('准确区分手机 (<768)、平板 (768~1023) 与桌面 (>=1024) 视口状态', () => {
    assert.strictEqual(MOBILE_BREAKPOINT, 768);
    assert.strictEqual(DESKTOP_BREAKPOINT, 1024);

    const phone = getResponsiveState(390);
    assert.deepStrictEqual(phone, {
      width: 390,
      isMobile: true,
      isTablet: false,
      isCompact: true,
      isDesktop: false,
    });

    const phoneEdge = getResponsiveState(767);
    assert.strictEqual(phoneEdge.isMobile, true);
    assert.strictEqual(phoneEdge.isCompact, true);

    const tablet = getResponsiveState(768);
    assert.deepStrictEqual(tablet, {
      width: 768,
      isMobile: false,
      isTablet: true,
      isCompact: true,
      isDesktop: false,
    });

    const tabletEdge = getResponsiveState(1023);
    assert.strictEqual(tabletEdge.isTablet, true);
    assert.strictEqual(tabletEdge.isDesktop, false);

    const desktop = getResponsiveState(1024);
    assert.deepStrictEqual(desktop, {
      width: 1024,
      isMobile: false,
      isTablet: false,
      isCompact: false,
      isDesktop: true,
    });

    const wide = getResponsiveState(1440);
    assert.strictEqual(wide.isDesktop, true);
    assert.strictEqual(wide.isMobile, false);
  });

  it('非正数或非法视口宽度安全回落到 1280 桌面态', () => {
    assert.strictEqual(getResponsiveState(0).width, 1280);
    assert.strictEqual(getResponsiveState(-100).isDesktop, true);
    assert.strictEqual(getResponsiveState(Number.NaN).isDesktop, true);
  });
});

describe('侧边栏伸缩与手机抽屉状态管理 (appStore)', () => {
  it('桌面端侧边栏展开/收起切换正常且写入持久化，手机抽屉状态不持久化且登出自动重置', () => {
    ensureTestLocalStorage();
    useAppStore.setState({
      sidebarCollapsed: false,
      mobileSidebarOpen: false,
      currentProjectId: 'proj-1',
    });

    assert.strictEqual(useAppStore.getState().sidebarCollapsed, false);
    useAppStore.getState().toggleSidebar();
    assert.strictEqual(useAppStore.getState().sidebarCollapsed, true);
    useAppStore.getState().setSidebarCollapsed(false);
    assert.strictEqual(useAppStore.getState().sidebarCollapsed, false);
    useAppStore.getState().toggleSidebar();
    assert.strictEqual(useAppStore.getState().sidebarCollapsed, true);

    assert.strictEqual(useAppStore.getState().mobileSidebarOpen, false);
    useAppStore.getState().toggleMobileSidebar();
    assert.strictEqual(useAppStore.getState().mobileSidebarOpen, true);
    useAppStore.getState().setMobileSidebarOpen(false);
    assert.strictEqual(useAppStore.getState().mobileSidebarOpen, false);
    useAppStore.getState().setMobileSidebarOpen(true);
    assert.strictEqual(useAppStore.getState().mobileSidebarOpen, true);

    // Check persist partialize contract: sidebarCollapsed persisted, mobileSidebarOpen excluded
    const persistedSlice = partializeAppState(useAppStore.getState()) as Record<string, unknown>;
    assert.strictEqual(persistedSlice.sidebarCollapsed, true);
    assert.strictEqual('mobileSidebarOpen' in persistedSlice, false);

    // logout resets transient mobile drawer
    useAppStore.getState().logout();
    assert.strictEqual(useAppStore.getState().mobileSidebarOpen, false);
    assert.strictEqual(useAppStore.getState().currentProjectId, null);
  });
});

describe('跨设备项目进度接续自动选中策略 (PC → 手机)', () => {
  it('新设备首次登录 (currentProjectId=null) 自动选中首个非归档的最近活跃项目', () => {
    const projects = [
      { id: 'archived-latest', status: 'archived' },
      { id: 'pc-wip-project', status: 'generating' },
      { id: 'older-project', status: 'created' },
    ];
    assert.strictEqual(resolveCurrentProjectId(projects, null), 'pc-wip-project');
  });

  it('所有项目均为归档状态时兜底选中首个项目；列表为空返回 null', () => {
    const archivedOnly = [
      { id: 'arch-1', status: 'archived' },
      { id: 'arch-2', status: 'archived' },
    ];
    assert.strictEqual(resolveCurrentProjectId(archivedOnly, null), 'arch-1');
    assert.strictEqual(resolveCurrentProjectId([], null), null);
  });

  it('保留本机已选中的有效项目；若旧项目已删除则自动回落到最近活跃项目', () => {
    const projects = [
      { id: 'latest-project', status: 'generating' },
      { id: 'selected-project', status: 'created' },
    ];
    assert.strictEqual(resolveCurrentProjectId(projects, 'selected-project'), 'selected-project');
    assert.strictEqual(resolveCurrentProjectId(projects, 'deleted-project'), 'latest-project');
  });
});

describe('全局壳层、安全区与管理中心移动端契约静态检查', () => {
  const rendererDir = path.resolve(process.cwd(), 'renderer');
  const read = (relPath: string) => fs.readFileSync(path.join(rendererDir, relPath), 'utf8');

  it('index.html 启用 viewport-fit=cover 且 globals.css 具备完整响应式基础设施', () => {
    const html = read('index.html');
    assert.ok(html.includes('viewport-fit=cover'));

    const css = read('src/styles/globals.css');
    for (const token of [
      '.bm-app-shell',
      '100dvh',
      '.bm-responsive-2col',
      '.bm-responsive-3col',
      '.bm-sidebar-split',
      '.bm-scroll-tabs',
      '.bm-sidebar-mobile-drawer',
      'font-size: 16px;',
    ]) {
      assert.ok(css.includes(token), `globals.css 应包含 ${token}`);
    }
  });

  it('Sidebar / Header / AppLayout / FloatingAssistant / AdminDrawer 具备侧栏伸缩与手机适配实现', () => {
    const sidebar = read('src/components/layout/Sidebar.tsx');
    assert.ok(sidebar.includes('PanelLeftClose'));
    assert.ok(sidebar.includes('PanelLeftOpen'));
    assert.ok(sidebar.includes('bm-sidebar-mobile-drawer'));
    assert.ok(sidebar.includes('toggleSidebar'));

    const header = read('src/components/layout/Header.tsx');
    assert.ok(header.includes('toggleMobileSidebar'));
    assert.ok(header.includes('打开导航菜单'));
    assert.ok(header.includes('min(396px, calc(100vw - 24px))'));

    const layout = read('src/components/layout/AppLayout.tsx');
    assert.ok(layout.includes('bm-app-shell'));
    assert.ok(layout.includes('env(safe-area-inset-bottom'));

    const assistant = read('src/components/company/FloatingAssistant.tsx');
    assert.ok(assistant.includes('useResponsive'));
    assert.ok(assistant.includes('effectiveDocked'));

    const drawer = read('src/components/admin/AdminDrawer.tsx');
    assert.ok(drawer.includes('100dvh'));
    assert.ok(drawer.includes("width: isMobile ? '100vw' : width"));

    const overview = read('src/components/admin/OverviewTab.tsx');
    assert.ok(overview.includes('isNarrowOverview'));
  });
});
