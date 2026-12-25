import { test } from '../helpers';
import { killServer, startServer, waitForServerPort } from '../start-server.mjs';

/** Run a clock-sensitive case with its own authoritative test server. */
export function testWithClock(time: string): typeof test {
  return test.extend({
    baseURL: async ({}, use) => {
      const child = startServer(0, undefined, { E2E_CLOCK: time });
      let port: number | undefined;
      try {
        port = await waitForServerPort(child);
        await use('http://127.0.0.1:' + port);
      } finally {
        if (port === undefined) child.kill();
        else await killServer(port);
      }
    },
  });
}
