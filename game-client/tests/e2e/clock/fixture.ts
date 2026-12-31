import { fastTest, test } from '../helpers';
import { killServer, startServer, waitForServerPort } from '../start-server.mjs';

function withClockBaseURL(time: string) {
  return async ({}, use: (url: string) => Promise<void>) => {
    const child = startServer(0, undefined, { E2E_CLOCK: time });
    let port: number | undefined;
    try {
      port = await waitForServerPort(child);
      await use('http://127.0.0.1:' + port);
    } finally {
      if (port === undefined) child.kill();
      else await killServer(port);
    }
  };
}

/** Run a clock-sensitive case with its own authoritative test server. */
export function testWithClock(time: string): typeof test {
  return test.extend({ baseURL: withClockBaseURL(time) });
}

/** Fault-injection variant without trackInto's strict network/4xx teardown gate. */
export function fastTestWithClock(time: string): typeof fastTest {
  return fastTest.extend({ baseURL: withClockBaseURL(time) });
}
