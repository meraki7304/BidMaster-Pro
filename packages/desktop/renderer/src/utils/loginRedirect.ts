/** 登录成功后没有可回跳的原路由时进入的页面 */
export const DEFAULT_POST_LOGIN_PATH = '/dashboard';

/** 被鉴权守卫拦截时，跳转登录页携带的路由 state：from 为原本要去的站内地址（路径 + 查询参数 + 锚点） */
export interface LoginRedirectState {
  from: string;
}

// 只用来解析相对地址的占位源，不会发出任何请求
const INTERNAL_ORIGIN = 'http://bidmaster.internal';

/** 从路由 state 中取出原本要去的地址。state 来自浏览历史，按未知数据处理 */
export function getLoginRedirectFrom(state: unknown): string | null {
  if (!state || typeof state !== 'object') return null;
  const from = (state as Partial<LoginRedirectState>).from;
  return typeof from === 'string' ? from : null;
}

/**
 * 校验登录成功后的回跳目标：只接受站内路由（以单个 / 开头的路径，可带查询参数与锚点），
 * 协议相对地址、外部地址、登录页本身以及无法解析的值一律回落到工作台。
 */
export function resolvePostLoginPath(from: unknown): string {
  if (typeof from !== 'string' || !from.startsWith('/') || from.startsWith('//')) {
    return DEFAULT_POST_LOGIN_PATH;
  }
  let url: URL;
  try {
    url = new URL(from, INTERNAL_ORIGIN);
  } catch {
    return DEFAULT_POST_LOGIN_PATH;
  }
  // 反斜杠、制表符等在解析时会被当成 // 或被剔除，解析后换了源即说明它指向站外
  if (url.origin !== INTERNAL_ORIGIN) return DEFAULT_POST_LOGIN_PATH;
  if (url.pathname === '/login' || url.pathname.startsWith('/login/')) return DEFAULT_POST_LOGIN_PATH;
  return `${url.pathname}${url.search}${url.hash}`;
}
