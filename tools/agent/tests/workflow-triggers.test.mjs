import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { discard } from '../../testing/tests/support/discard.mjs';

// 部署触发契约：正式只由 main 推送（忽略纯文档路径）或手动触发并只部署 main；
// dev 自 2026-12-30 起废弃专属分支，只允许 workflow_dispatch 指定非 main 的 target_branch。
// 公网核对域名自 2027-01-01 起统一为 https://star.example.invalid/ 与 https://star-dev.example.invalid/（旧 star*.example.invalid:666 已停用）。
// 两份工作流文件只用了最基础的写法，这里配一个只认缩进的小读取器，不引入 YAML 依赖。

const workflows = fileURLToPath(new URL('../../../.github/workflows/', import.meta.url));
const ignored = ['docs/**', 'AGENTS.md', 'tools/testing/regressions/**'];
const grey = {
  file: 'deploy-game-dev.yml', kind: 'dev', group: 'xiaowang-anzhi-development',
  base: 'https://star-dev.example.invalid/', origin: 'https://star-dev.example.invalid',
  healthVerifyName: 'Verify public health and deployed version',
  env: { ANZHI_ROOT: 'D:/xiaowang-dev', ANZHI_PORT: '4181', ANZHI_TASK: 'xiaowang-dev' },
};
const production = {
  file: 'deploy-game.yml', kind: 'production', branch: 'main', group: 'xiaowang-anzhi-production',
  base: 'https://star.example.invalid/', origin: 'https://star.example.invalid',
  healthVerifyName: 'Verify the public HTTPS release',
  env: {},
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

/** 核对一份部署工作流，返回问题清单；空数组表示符合。 */
function deploymentProblems(workflow, expected) {
  const problems = [];
  const deploy = workflow.jobs?.deploy ?? {};
  const steps = list(deploy.steps);
  const guard = String(deploy.if ?? '');
  if (expected.kind === 'production') {
    const push = workflow.on?.push ?? {};
    const branches = list(push.branches);
    if (branches.length !== 1 || branches[0] !== expected.branch) {
      problems.push(`push 的触发分支应只有 ${expected.branch}，现在是 ${branches.join('、') || '没有'}`);
    }
    const named = [...guard.matchAll(/refs\/heads[^\s'")]+/g)].map(match => match[0]);
    if (named.length !== 1 || named[0] !== `refs/heads/${expected.branch}`) {
      problems.push(`deploy 的 if 应只判断 refs/heads/${expected.branch}，现在是 ${guard || '没有'}`);
    }
    for (const path of ignored) {
      if (!list(push['paths-ignore']).includes(path)) problems.push(`paths-ignore 缺 ${path}`);
    }
  } else {
    if (workflow.on?.push !== undefined) problems.push('dev 工作流不应配置 push 触发（只允许 workflow_dispatch）');
    if (!guard.includes("inputs.target_branch != 'main'")) {
      problems.push(`dev 的 if 应禁止 target_branch 为 main，现在是 ${guard || '没有'}`);
    }
  }
  if (workflow.concurrency?.group !== expected.group) {
    problems.push(`并发组应是 ${expected.group}，现在是 ${workflow.concurrency?.group ?? '没有'}`);
  }
  // 首个带 env 的步骤在 dev 里是 Validate target branch，必须按步骤名找上传步骤
  const upload = steps.find(step => /activate on AnZhi/.test(String(step?.name)));
  if (upload?.env?.ANZHI_DEPLOY !== '${{ secrets.ANZHI_DEPLOY }}') problems.push('上传那一步应读取 secrets.ANZHI_DEPLOY');
  for (const [key, wanted] of Object.entries(expected.env)) {
    if (upload?.env?.[key] !== wanted) problems.push(`dev 上传的 ${key} 应是 ${wanted}，现在是 ${upload?.env?.[key] ?? '没有'}`);
  }
  const healthVerify = steps.find(step => step?.name === expected.healthVerifyName);
  if (!healthVerify?.run?.includes(`base=${expected.base}`)) {
    problems.push(`线上核对 ${expected.healthVerifyName} 应请求 base=${expected.base}`);
  }
  const verifyText = steps
    .filter(step => String(step?.name ?? '').startsWith('Verify '))
    .map(step => String(step?.run ?? ''))
    .join('\n');
  if (!verifyText.includes(`Origin: ${expected.origin}`)) problems.push(`公网冒烟 Origin 头应使用 ${expected.origin}`);
  return problems;
}

/** 把 from 换成 to。from 必须恰好出现一次，否则这次"改坏"根本没发生，后面的断言就没有意义。 */
function replaceOnce(text, from, to) {
  assert.equal(text.split(from).length, 2, `副本里应恰好出现一次：${from}`);
  return text.replace(from, () => to);
}

/** 只替换指定 `- name: <stepName>` 步骤体内的 from（步骤体内 from 恰好出现一次） */
function replaceInStep(text, stepName, from, to) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const marker = `${eol}      - name: ${stepName}${eol}`;
  const start = text.indexOf(marker);
  assert.notEqual(start, -1, `找不到步骤：${stepName}`);
  const bodyStart = start + marker.length;
  const nextIdx = text.indexOf(`${eol}      - `, bodyStart);
  const end = nextIdx === -1 ? text.length : nextIdx;
  const segment = text.slice(bodyStart, end);
  assert.equal(segment.split(from).length, 2, `步骤 ${stepName} 内应恰好出现一次：${from}`);
  return text.slice(0, bodyStart) + segment.replace(from, () => to) + text.slice(end);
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

test('正式工作流只部署 main，dev 工作流只手动部署非 main 分支，两套公网核对都用新 example.invalid 域名', async () => {
  const dev = await readFile(join(workflows, grey.file), 'utf8');
  const main = await readFile(join(workflows, production.file), 'utf8');
  assert.deepEqual(deploymentProblems(await loadWorkflow(join(workflows, grey.file)), grey), []);
  assert.deepEqual(deploymentProblems(await loadWorkflow(join(workflows, production.file)), production), []);
  assert.ok(!main.includes('ci.example.invalid'), '正式工作流不应再引用旧 ci.example.invalid 域名');
  assert.ok(!dev.includes('ci-dev.example.invalid'), 'dev 工作流不应再引用旧 ci-dev.example.invalid 域名');
});

test('检查能发现被改回的自动触发或放行 main 的守卫（改的是副本，不是真实文件）', async t => {
  const dev = await readFile(join(workflows, grey.file), 'utf8');
  const eol = dev.includes('\r\n') ? '\r\n' : '\n';
  const main = await readFile(join(workflows, production.file), 'utf8');
  const guard = branch => `github.ref == 'refs/heads/${branch}'`;
  await rejects(t, grey.file, dev, grey, [
    ['dev 增加 push main 自动触发', text => replaceOnce(text, `on:${eol}  workflow_dispatch:`, `on:${eol}  push:${eol}    branches: [main]${eol}  workflow_dispatch:`), /不应配置 push 触发/],
    ['dev 增加 push 任意分支触发', text => replaceOnce(text, `on:${eol}  workflow_dispatch:`, `on:${eol}  push:${eol}    branches: ['**']${eol}  workflow_dispatch:`), /不应配置 push 触发/],
    ['dev 守卫去掉禁止 main', text => replaceOnce(text, "inputs.target_branch != 'main'", "inputs.target_branch != 'never'"), /禁止 target_branch 为 main/],
    ['dev 守卫整行删掉', text => replaceOnce(text, `    if: github.event_name == 'workflow_dispatch' && inputs.target_branch != 'main'${eol}`, ''), /禁止 target_branch 为 main.*没有/],
  ]);
  await rejects(t, production.file, main, production, [
    ['正式触发分支加上 preview', text => replaceOnce(text, 'branches: [main]', 'branches: [main, preview]'), /触发分支.*preview/],
    ['正式触发分支改成 preview', text => replaceOnce(text, 'branches: [main]', 'branches: [preview]'), /触发分支应只有 main.*preview/],
    ['正式守卫放行 preview', text => replaceOnce(text, guard('main'), `${guard('main')} || ${guard('preview')}`), /if 应只判断/],
    ['正式守卫改成 preview', text => replaceOnce(text, guard('main'), guard('preview')), /if 应只判断/],
    ['正式去掉守卫', text => replaceOnce(text, `    if: ${guard('main')}${eol}`, ''), /if .*没有/],
  ]);
});

test('检查能发现被改掉的忽略清单、并发组、dev 目录端口任务名、Secret 与线上核对域名和 Origin', async t => {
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
      ['并发组换成另一套的', source => replaceOnce(source, expected.group, other.group), /并发组/],
      ['Secret 换成别的名字', source => replaceOnce(source, '${{ secrets.ANZHI_DEPLOY }}', '${{ secrets.OTHER_SECRET }}'), /secrets\.ANZHI_DEPLOY/],
      ['线上核对 base 换成另一套入口', source => replaceInStep(source, expected.healthVerifyName, `base=${expected.base}`, `base=${other.base}`), /线上核对/],
      ['线上核对 base 换回旧 example.invalid 域名', source => replaceInStep(source, expected.healthVerifyName, `base=${expected.base}`, 'base=https://ci.example.invalid:666/'), /线上核对/],
      ['冒烟 Origin 换成另一套入口', source => replaceOnce(source, `Origin: ${expected.origin}`, `Origin: ${other.origin}`), /Origin 头/],
    ];
    if (expected.kind === 'production') {
      for (const entry of ignored) {
        mutations.push([`paths-ignore 去掉 ${entry}`, without(entry), new RegExp(`paths-ignore 缺 ${entry.replaceAll('*', '\\*')}`)]);
      }
    } else {
      mutations.push(
        ['dev 目录换成正式的', source => replaceOnce(source, 'ANZHI_ROOT: D:/xiaowang-dev', 'ANZHI_ROOT: D:/xiaowang'), /ANZHI_ROOT/],
        ['dev 端口换成正式的', source => replaceOnce(source, 'ANZHI_PORT: "4181"', 'ANZHI_PORT: "4180"'), /ANZHI_PORT/],
        ['dev 任务名换成正式的', source => replaceOnce(source, 'ANZHI_TASK: xiaowang-dev', 'ANZHI_TASK: xiaowang-game'), /ANZHI_TASK/],
      );
    }
    await rejects(t, expected.file, text, expected, mutations);
  }
});
