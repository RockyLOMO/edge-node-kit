import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { discard } from '../../testing/tests/support/discard.mjs';

// 46 号 T33（2026-12-29 更新）：灰度只由 dev 触发（preview 已退役、不再能触发部署），正式只由 main 触发，bugfix 不再能触发部署。
// 两份工作流文件只用了最基础的写法，这里配一个只认缩进的小读取器，不引入 YAML 依赖。

const workflows = fileURLToPath(new URL('../../../.github/workflows/', import.meta.url));
const ignored = ['docs/**', 'AGENTS.md', 'tools/testing/regressions/**'];
const grey = {
  file: 'deploy-game-dev.yml', branch: 'dev', group: 'xiaowang-anzhi-development',
  base: 'https://ci-dev.example.invalid:666/', env: { ANZHI_ROOT: 'D:/xiaowang-dev', ANZHI_PORT: '4181', ANZHI_TASK: 'xiaowang-dev' },
};
const production = {
  file: 'deploy-game.yml', branch: 'main', group: 'xiaowang-anzhi-production',
  base: 'https://ci.example.invalid:666/', env: {},
};

const isItem = body => /^-(\s|$)/.test(body);

/** 一行的缩进和去掉首尾空白后的内容 */
function line(text) {
  const body = text.trim();
  return { indent: text.length - text.trimStart().length, body };
}

/** 去掉一对引号；`[a, b]` 读成数组 */
function value(raw) {
  const text = raw.trim().replace(/\s+#.*$/, '');
  const quote = text[0];
  if ((quote === '"' || quote === "'") && text.length > 1 && text.endsWith(quote)) return text.slice(1, -1);
  if (text.startsWith('[') && text.endsWith(']')) return text.slice(1, -1).split(',').map(value).filter(Boolean);
  return text;
}

/** 后面第一个有内容的行的缩进；到结尾返回 -1 */
function nextIndent(lines, i) {
  for (; i < lines.length; i++) {
    const { indent, body } = line(lines[i]);
    if (body && !body.startsWith('#')) return indent;
  }
  return -1;
}

/** 缩进为 indent 的一层映射，返回 [对象, 下一行下标] */
function readMapping(lines, i, indent) {
  const out = {};
  for (; i < lines.length;) {
    const { indent: pad, body } = line(lines[i]);
    if (!body || body.startsWith('#')) { i += 1; continue; }
    if (pad < indent || isItem(body)) break;
    const match = /^("?[^\s"#][^:]*"?)\s*:(?:\s+(.*))?$/.exec(body);
    if (!match || pad > indent) throw new Error(`工作流里有读不懂的一行：${body}`);
    const [, key, raw = ''] = match;
    if (/^[|>][-+0-9]*$/.test(raw)) {
      // `run: |` 后面是脚本原文，按原文收进来，不当成键
      const start = i + 1;
      for (i = start; i < lines.length; i++) {
        const inner = line(lines[i]);
        if (inner.body && inner.indent <= indent) break;
      }
      out[value(key)] = lines.slice(start, i).join('\n').trim();
    } else if (raw === '') {
      const child = nextIndent(lines, i + 1);
      if (child > indent) [out[value(key)], i] = readBlock(lines, i + 1, child);
      else {
        out[value(key)] = null;
        i += 1;
      }
    } else {
      out[value(key)] = value(raw);
      i += 1;
    }
  }
  return [out, i];
}

/** 缩进为 indent 的一层列表（`- 项`），返回 [数组, 下一行下标] */
function readSequence(lines, i, indent) {
  const out = [];
  for (; i < lines.length;) {
    const { indent: pad, body } = line(lines[i]);
    if (!body || body.startsWith('#')) { i += 1; continue; }
    if (pad !== indent || !isItem(body)) break;
    const rest = body.replace(/^-\s?/, '');
    if (rest && /^\S+\s*:(\s|$)/.test(rest)) {
      // `- key: value`：把这一行右移两格当映射读，下面缩进相同的键跟着接上
      lines[i] = ' '.repeat(pad + 2) + rest;
      [out[out.length], i] = readMapping(lines, i, pad + 2);
    } else if (rest) {
      out.push(value(rest));
      i += 1;
    } else {
      [out[out.length], i] = readBlock(lines, i + 1, nextIndent(lines, i + 1));
    }
  }
  return [out, i];
}

function readBlock(lines, i, indent) {
  return isItem(line(lines[i]).body) ? readSequence(lines, i, indent) : readMapping(lines, i, indent);
}

function readWorkflow(text) {
  const lines = text.split(/\r?\n/);
  return readBlock(lines, 0, nextIndent(lines, 0))[0];
}

const list = items => (items == null || items === '' ? [] : Array.isArray(items) ? items : [items]);
const loadWorkflow = async path => readWorkflow(await readFile(path, 'utf8'));

/** 对照 T33 核对一份部署工作流，返回问题清单；空数组表示符合。 */
function deploymentProblems(workflow, expected) {
  const problems = [];
  const push = workflow.on?.push ?? {};
  const deploy = workflow.jobs?.deploy ?? {};
  const branches = list(push.branches);
  if (branches.length !== 1 || branches[0] !== expected.branch) {
    problems.push(`push 的触发分支应只有 ${expected.branch}，现在是 ${branches.join('、') || '没有'}`);
  }
  const guard = String(deploy.if ?? '');
  const named = [...guard.matchAll(/refs\/heads[^\s'")]+/g)].map(match => match[0]);
  if (named.length !== 1 || named[0] !== `refs/heads/${expected.branch}`) {
    problems.push(`deploy 的 if 应只判断 refs/heads/${expected.branch}，现在是 ${guard || '没有'}`);
  }
  for (const path of ignored) {
    if (!list(push['paths-ignore']).includes(path)) problems.push(`paths-ignore 缺 ${path}`);
  }
  if (workflow.concurrency?.group !== expected.group) {
    problems.push(`并发组应是 ${expected.group}，现在是 ${workflow.concurrency?.group ?? '没有'}`);
  }
  const steps = list(deploy.steps);
  const upload = steps.find(step => step?.env);
  if (upload?.env.ANZHI_DEPLOY !== '${{ secrets.ANZHI_DEPLOY }}') problems.push('上传那一步应读取 secrets.ANZHI_DEPLOY');
  for (const [key, wanted] of Object.entries(expected.env)) {
    if (upload?.env[key] !== wanted) problems.push(`灰度上传的 ${key} 应是 ${wanted}，现在是 ${upload?.env[key] ?? '没有'}`);
  }
  const verify = steps.find(step => /Verify the public HTTPS release/.test(String(step?.name)));
  if (!verify?.run?.includes(`base=${expected.base}`)) problems.push(`线上核对应请求 ${expected.base}`);
  return problems;
}

/** 把 from 换成 to。from 必须恰好出现一次，否则这次"改坏"根本没发生，后面的断言就没有意义。 */
function replaceOnce(text, from, to) {
  assert.equal(text.split(from).length, 2, `副本里应恰好出现一次：${from}`);
  return text.replace(from, () => to);
}

/** 临时目录：系统临时目录下的 ai/20261211/plan46-workflow-triggers/run-*，用完删掉 */
async function scratch(t) {
  const root = join(tmpdir(), 'ai', '20261211', 'plan46-workflow-triggers');
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'run-'));
  t.after(() => discard(dir));
  return dir;
}

/** 每一种改法都写成副本落盘再读回来（和读真实文件走同一个读取器），必须被同一个检查发现，而且只报出这一处 */
async function rejects(t, name, text, expected, mutations) {
  const dir = await scratch(t);
  for (const [label, mutate, problem] of mutations) {
    await writeFile(join(dir, name), mutate(text));
    const found = deploymentProblems(await loadWorkflow(join(dir, name)), expected);
    assert.equal(found.length, 1, `${label}：应报出 1 处问题，实际是 ${found.length} 处（${found.join('；') || '没有'}）`);
    assert.match(found[0], problem, label);
  }
}

test('T33 灰度工作流只由 dev 触发、正式工作流只由 main 触发，换分支不动各自的部署环境', async () => {
  assert.deepEqual(deploymentProblems(await loadWorkflow(join(workflows, grey.file)), grey), []);
  assert.deepEqual(deploymentProblems(await loadWorkflow(join(workflows, production.file)), production), []);
});

test('T33 检查能发现被重新引入的 bugfix 触发（改的是副本，不是真实文件）', async t => {
  const dev = await readFile(join(workflows, grey.file), 'utf8');
  const eol = dev.includes('\r\n') ? '\r\n' : '\n';
  const main = await readFile(join(workflows, production.file), 'utf8');
  const guard = branch => `github.ref == 'refs/heads/${branch}'`;
  await rejects(t, grey.file, dev, grey, [
    ['触发分支改回 bugfix', text => replaceOnce(text, 'branches: [dev]', 'branches: [bugfix]'), /bugfix/],
    ['触发分支加上 bugfix', text => replaceOnce(text, 'branches: [dev]', 'branches: [dev, bugfix]'), /触发分支.*bugfix/],
    ['触发分支改成列表写法并夹带 bugfix', text => replaceOnce(text, 'branches: [dev]', `branches:${eol}      - dev${eol}      - 'bugfix'`), /触发分支.*bugfix/],
    ['守卫改回 bugfix', text => replaceOnce(text, guard('dev'), guard('bugfix')), /if .*bugfix/],
    ['守卫放行 bugfix', text => replaceOnce(text, guard('dev'), `${guard('dev')} || ${guard('bugfix')}`), /if .*bugfix/],
    ['去掉守卫', text => replaceOnce(text, `    if: ${guard('dev')}${eol}`, ''), /if .*没有/],
    ['触发分支改回已退役的 preview', text => replaceOnce(text, 'branches: [dev]', 'branches: [preview]'), /preview/],
    ['守卫改回已退役的 preview', text => replaceOnce(text, guard('dev'), guard('preview')), /preview/],
  ]);
  await rejects(t, production.file, main, production, [
    ['触发分支加上 bugfix', text => replaceOnce(text, 'branches: [main]', 'branches: [main, bugfix]'), /触发分支.*bugfix/],
    ['守卫放行 bugfix', text => replaceOnce(text, guard('main'), `${guard('main')} || ${guard('bugfix')}`), /if .*bugfix/],
    ['触发分支改成 preview', text => replaceOnce(text, 'branches: [main]', 'branches: [preview]'), /触发分支应只有 main.*preview/],
    ['守卫改成 preview', text => replaceOnce(text, guard('main'), guard('preview')), /if 应只判断 refs\/heads\/main.*preview/],
    ['触发分支改成 dev', text => replaceOnce(text, 'branches: [main]', 'branches: [dev]'), /触发分支应只有 main.*dev/],
    ['守卫改成 dev', text => replaceOnce(text, guard('main'), guard('dev')), /if 应只判断 refs\/heads\/main.*dev/],
  ]);
});

test('T33 检查能发现被改掉的忽略清单、并发组和灰度环境的目录、端口、任务名、Secret 与线上核对', async t => {
  const dev = await readFile(join(workflows, grey.file), 'utf8');
  const main = await readFile(join(workflows, production.file), 'utf8');
  // `AGENTS.md` 在工作流里不带引号，另外两项带引号，两种写法都认；恰好一条才删
  const without = entry => text => {
    const pattern = new RegExp(`      - '?${entry.replaceAll('*', '\\*')}'?\\r?\\n`, 'g');
    assert.equal([...text.matchAll(pattern)].length, 1, `副本里应恰好有一条忽略项：${entry}`);
    return text.replace(pattern, '');
  };
  for (const [expected, text, other] of [[grey, dev, production], [production, main, grey]]) {
    const mutations = [
      ...ignored.map(entry => [
        `paths-ignore 去掉 ${entry}`,
        without(entry),
        new RegExp(`paths-ignore 缺 ${entry.replaceAll('*', '\\*')}`),
      ]),
      ['并发组换成另一套的', source => replaceOnce(source, expected.group, other.group), /并发组/],
      ['线上核对换成另一套入口', source => replaceOnce(source, `base=${expected.base}`, `base=${other.base}`), /线上核对/],
    ];
    if (expected === grey) {
      mutations.push(
        ['灰度目录换成正式的', source => replaceOnce(source, 'ANZHI_ROOT: D:/xiaowang-dev', 'ANZHI_ROOT: D:/xiaowang'), /ANZHI_ROOT/],
        ['灰度端口换成正式的', source => replaceOnce(source, 'ANZHI_PORT: "4181"', 'ANZHI_PORT: "4180"'), /ANZHI_PORT/],
        ['灰度任务名换成正式的', source => replaceOnce(source, 'ANZHI_TASK: xiaowang-dev', 'ANZHI_TASK: xiaowang-game'), /ANZHI_TASK/],
        ['Secret 换成别的名字', source => replaceOnce(source, '${{ secrets.ANZHI_DEPLOY }}', '${{ secrets.OTHER }}'), /secrets\.ANZHI_DEPLOY/],
      );
    }
    await rejects(t, expected.file, text, expected, mutations);
  }
});
