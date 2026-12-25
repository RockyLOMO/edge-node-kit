import { loadConfig } from './cli.mjs';

const [action, ...ids] = process.argv.slice(2);
if (!['pause', 'resume'].includes(action) || !ids.length ||
    ids.some(id => !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id))) {
  console.error('node job-policy.mjs <pause|resume> <batch UUID> [...]');
  process.exit(2);
}
const { base, token } = await loadConfig();
for (const id of new Set(ids)) {
  const res = await fetch(base + '/v1/jobs/' + id + '/policy', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ paused: action === 'pause' }),
  });
  if (!res.ok) throw new Error('Batch policy update rejected ' + id + ', HTTP ' + res.status);
  console.log(JSON.stringify(await res.json()));
}
