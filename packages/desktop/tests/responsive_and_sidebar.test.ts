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

  it('index.html 启用 viewport-fit=cover 且响应式基础设施完整（外壳高度、响应式网格、页签横滚、手机抽屉、输入框 16px）', () => {
    const html = read('index.html');
    assert.ok(html.includes('viewport-fit=cover'));

    // 应用外壳的 100vh → 100dvh 回退链仍由 globals.css 的全局类提供
    const css = read('src/styles/globals.css');
    for (const token of ['.bm-app-shell', '100dvh']) {
      assert.ok(css.includes(token), `globals.css 应包含 ${token}`);
    }

    // 其余能力原由 globals.css 的旧类提供，现由页面的响应式工具类和基础组件承接。
    // hasClasses：源码里是否有某个字符串字面量（单 / 双 / 反引号）同时含有给定的全部类名。
    const classLists = (source: string) =>
      [...source.matchAll(/'([^'\n]*)'|"([^"\n]*)"|`([^`]*)`/g)].map(
        (m) => new Set((m[1] ?? m[2] ?? m[3] ?? '').split(/\s+/)),
      );
    const hasClasses = (source: string, classes: string[]) =>
      classLists(source).some((list) => classes.every((c) => list.has(c)));

    // 原 .bm-responsive-2col：手机单列，md 起两列
    assert.ok(
      hasClasses(read('src/pages/CheckPage.tsx'), ['grid', 'grid-cols-1', 'md:grid-cols-2']),
      'CheckPage 应使用手机单列、md 起两列的响应式网格',
    );
    // 原 .bm-responsive-3col：单列 → 两列 → lg 起三列
    assert.ok(
      hasClasses(read('src/pages/FormatPage.tsx'), ['grid', 'grid-cols-1', 'sm:grid-cols-2', 'lg:grid-cols-3']),
      'FormatPage 应使用单列 / 两列 / 三列逐级展开的响应式网格',
    );
    // 原 .bm-sidebar-split：md 起左侧 280px 定宽、右侧自适应，手机单列
    assert.ok(
      hasClasses(read('src/pages/SettingsPage.tsx'), [
        'grid',
        'grid-cols-1',
        'items-start',
        'md:grid-cols-[280px_minmax(0,1fr)]',
      ]),
      'SettingsPage 应使用 md 起左右分栏、手机单列的网格',
    );

    // 原 .bm-scroll-tabs：页签放不下时横向滚动、隐藏滚动条、各项不收缩不换行
    const tabs = read('src/components/ui/tabs.tsx');
    const scrollingLists = classLists(tabs).filter((list) =>
      ['max-w-full', 'overflow-x-auto', 'overflow-y-hidden', 'no-scrollbar'].every((c) => list.has(c)),
    );
    assert.ok(scrollingLists.length >= 2, '分段与下划线两种 TabsList 都应横向滚动并隐藏滚动条');
    assert.ok(hasClasses(tabs, ['shrink-0', 'whitespace-nowrap']), 'TabsTrigger 应不收缩、不换行');
    const toggleGroup = read('src/components/ui/toggle-group.tsx');
    assert.ok(
      toggleGroup.includes('segmentedListClass') && toggleGroup.includes('segmentedItemClass'),
      '分段 ToggleGroup 应复用 TabsList 的横向滚动列表',
    );
    assert.match(css, /@utility no-scrollbar\s*\{[^}]*scrollbar-width:\s*none;/);

    // 原 .bm-sidebar-mobile-drawer：左侧抽屉贴满视口高度、宽度不超过视口、避开安全区
    const sheetLeft = read('src/components/ui/sheet.tsx').match(/\bleft:\s*'([^']*)'/);
    assert.ok(sheetLeft, 'sheet.tsx 应定义 left 方向的抽屉样式');
    const sheetLeftClasses = new Set(sheetLeft[1].split(/\s+/));
    for (const c of ['inset-y-0', 'left-0', 'w-[min(20rem,85vw)]', 'pt-[env(safe-area-inset-top,0px)]']) {
      assert.ok(sheetLeftClasses.has(c), `左侧抽屉应包含 ${c}`);
    }
    assert.ok(
      hasClasses(read('src/components/layout/Sidebar.tsx'), [
        'w-67',
        'max-w-[84vw]',
        'pb-[env(safe-area-inset-bottom,0px)]',
      ]),
      '手机导航抽屉应为 268px 宽、不超过 84vw，并留出底部安全区',
    );

    // 原手机端输入框 font-size: 16px（防 iOS 聚焦缩放）：输入类控件手机端 text-lg（16px），md 起才缩小；
    // 下拉触发器与输入框同一字号（同一表单里不一大一小）
    for (const file of ['input.tsx', 'textarea.tsx', 'command.tsx', 'select.tsx']) {
      assert.ok(
        hasClasses(read(`src/components/ui/${file}`), ['text-lg', 'md:text-sm']),
        `${file} 手机端输入字号应为 16px`,
      );
    }
    const inputGroup = read('src/components/ui/input-group.tsx');
    assert.match(inputGroup, /function InputGroupInput[\s\S]*?<Input\b/);
    assert.match(inputGroup, /function InputGroupTextarea[\s\S]*?<Textarea\b/);
    assert.ok(
      hasClasses(inputGroup, ['md:group-data-[size=sm]/input-group:text-xs']),
      'InputGroup 的 sm 小字号应只在 md 起生效',
    );
  });

  it('Sidebar / Header / AppLayout / FloatingAssistant / 管理中心抽屉 具备侧栏伸缩与手机适配实现', () => {
    const sidebar = read('src/components/layout/Sidebar.tsx');
    assert.ok(sidebar.includes('PanelLeftClose'));
    assert.ok(sidebar.includes('PanelLeftOpen'));
    assert.match(sidebar, /<SheetContent\s[^>]*side="left"/);
    assert.ok(sidebar.includes('toggleSidebar'));

    const header = read('src/components/layout/Header.tsx');
    assert.ok(header.includes('toggleMobileSidebar'));
    assert.ok(header.includes('打开导航菜单'));
    assert.ok(header.includes('w-[min(396px,calc(100vw-1.5rem))]'));

    const layout = read('src/components/layout/AppLayout.tsx');
    assert.ok(layout.includes('bm-app-shell'));
    assert.ok(layout.includes('env(safe-area-inset-bottom'));

    const assistant = read('src/components/company/FloatingAssistant.tsx');
    assert.ok(assistant.includes('useResponsive'));
    assert.ok(assistant.includes('effectiveDocked'));

    // 管理中心详情抽屉由右侧 Sheet 承接：贴满视口高度（fixed + inset-y-0）且手机端占满全宽，桌面端按档位且不超过 94vw
    // （桌面宽度写成不带前缀的类，调用方的普通 w-* 可以覆盖）
    const sheet = read('src/components/ui/sheet.tsx');
    assert.ok(sheet.includes("'inset-y-0 right-0 max-md:w-full"));
    assert.ok(sheet.includes("{ side: 'right', size: 'default', className: 'w-[min(640px,94vw)]' }"));

    const overview = read('src/components/admin/OverviewTab.tsx');
    assert.ok(overview.includes('isNarrowOverview'));
  });
});
