import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test as base, type APIRequestContext, type Page, type TestInfo } from '@playwright/test';
import { API_ROOT, CSRF_HEADER, CSRF_VALUE } from '../../../../shared/protocol';
import { killServer, startServer, waitForHealth, waitForServerPort } from '../start-server.mjs';
import { E2E_PASSWORD } from '../test-accounts';

export const headers = { [CSRF_HEADER]: CSRF_VALUE };
export type Role = 'admin' | 'viewer' | 'operator' | 'publisher';
interface Server {
  base: string;
  api: string;
  users: Record<Role, { username: string; id: string }>;
}

export const test = base.extend<{ gm: Server }>({
  gm: async ({ playwright }, use) => {
    // Register through the public API, then restart only this run's private database.
    const env = { GM_ADMIN_IDS: '', GM_VIEWER_IDS: '', GM_OPERATOR_IDS: '', E2E_CLOCK: '10:30' };
    const child = startServer(0, undefined, env);
    let port: number | undefined;
    try {
      port = await waitForServerPort(child);
      const base = 'http://127.0.0.1:' + port + '/xiaowang/';
      const api = base + API_ROOT;
      const users = {} as Server['users'];
      for (const role of ['admin', 'publisher', 'viewer', 'operator'] as const) {
        const ctx = await playwright.request.newContext();
        try {
          const username = 'gmtest' + role;
          const result = await ctx.post(api + 'auth/register', { data: { username, password: E2E_PASSWORD }, headers });
          expect(result.status()).toBe(201);
          users[role] = { username, id: (await result.json()).session.user.id };
          expect((await ctx.get(api + 'gm/overview')).status()).toBe(403);
          await ctx.post(api + 'auth/logout', { headers, data: {} });
        } finally { await ctx.dispose(); }
      }
      await killServer(port);
      startServer(port, undefined, { ...env, GM_ADMIN_IDS: users.admin.id + ',' + users.publisher.id,
        GM_VIEWER_IDS: users.viewer.id, GM_OPERATOR_IDS: users.operator.id });
      await waitForHealth(port);
      await use({ base, api, users });
    } finally {
      if (port === undefined) child.kill();
      else await killServer(port);
    }
  },
});
export async function signIn(request: APIRequestContext, gm: Server, role: Role) {
  const result = await request.post(gm.api + 'auth/login', { data: { username: gm.users[role].username, password: E2E_PASSWORD }, headers });
  expect((await result.json()).status).toBe('ok');
}
export function evidencePath(info: TestInfo, filename: string) {
  const dir = process.env.GM_EVIDENCE_DIR;
  if (!dir) return info.outputPath(filename);
  mkdirSync(dir, { recursive: true });
  return join(dir, filename);
}
export async function capture(page: Page, info: TestInfo, name: string) {
  await page.screenshot({ path: evidencePath(info, name + '.png'), fullPage: true, animations: 'disabled', scale: 'css' });
}
