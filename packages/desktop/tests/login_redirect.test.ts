import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_POST_LOGIN_PATH,
  getLoginRedirectFrom,
  resolvePostLoginPath,
} from '../renderer/src/utils/loginRedirect';

describe('登录回跳目标解析（loginRedirect）', () => {
  it('站内路由原样保留路径、查询参数与锚点', () => {
    assert.strictEqual(resolvePostLoginPath('/news'), '/news');
    assert.strictEqual(resolvePostLoginPath('/news?tab=monitor'), '/news?tab=monitor');
    assert.strictEqual(resolvePostLoginPath('/check?mode=project&x=1'), '/check?mode=project&x=1');
    assert.strictEqual(resolvePostLoginPath('/settings?tab=agents#llm'), '/settings?tab=agents#llm');
    assert.strictEqual(resolvePostLoginPath('/admin?tab=members&sub=sessions'), '/admin?tab=members&sub=sessions');
  });

  it('非字符串或空值回落到工作台', () => {
    assert.strictEqual(DEFAULT_POST_LOGIN_PATH, '/dashboard');
    for (const value of [undefined, null, 42, {}, [], '', true]) {
      assert.strictEqual(resolvePostLoginPath(value), '/dashboard');
    }
  });

  it('站外地址、协议相对地址与伪协议一律拒绝', () => {
    const rejected = [
      'https://evil.example.com/news',
      '//evil.example.com',
      '///evil.example.com',
      '/\\evil.example.com',
      '\\\\evil.example.com',
      '/\t/evil.example.com',
      'javascript:alert(1)',
      'news',
      ' /news',
    ];
    for (const value of rejected) {
      assert.strictEqual(resolvePostLoginPath(value), '/dashboard', `应拒绝：${JSON.stringify(value)}`);
    }
  });

  it('回跳到登录页本身时改去工作台，避免循环', () => {
    assert.strictEqual(resolvePostLoginPath('/login'), '/dashboard');
    assert.strictEqual(resolvePostLoginPath('/login?feishu_ticket=abc'), '/dashboard');
    assert.strictEqual(resolvePostLoginPath('/login/'), '/dashboard');
    assert.strictEqual(resolvePostLoginPath('/news/../login'), '/dashboard');
  });

  it('从路由 state 中只取字符串形式的 from', () => {
    assert.strictEqual(getLoginRedirectFrom({ from: '/news?tab=hot' }), '/news?tab=hot');
    assert.strictEqual(getLoginRedirectFrom({ from: 123 }), null);
    assert.strictEqual(getLoginRedirectFrom({}), null);
    assert.strictEqual(getLoginRedirectFrom(null), null);
    assert.strictEqual(getLoginRedirectFrom(undefined), null);
    assert.strictEqual(getLoginRedirectFrom('/news'), null);
  });
});
