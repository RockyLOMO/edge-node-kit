// 列出某几个域（模块）的测试：按阶段分组，和 `--only` 用同一条归类（registry.mjs 的 scopeDomains）。
// 「小屋 + 超市要跑哪些测试」不用每次去翻：node tools/testing/module-tests.mjs home supermarket [--json]
// 它只回答「哪些测试文件属于这些域」，不看这次改了什么（那是 npm run verify:plan -- --only … 的事）。
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { businessDomains, frozenSpecs, gameE2eSpec, gameUnitTest, matchesTestDomain, moduleTestMatch,
  parseOnlyDomains, placementIssues, quarantine, serverUnitTest } from './registry.mjs';
import { git, presentWorkspaceFiles } from './git.mjs';

const PHASES = [['game-unit', gameUnitTest], ['server-unit', serverUnitTest], ['game-e2e', gameE2eSpec]];
const TITLES = [['game-unit', '单测（vitest）'], ['game-e2e', '端到端（Playwright，iPad）'], ['server-unit', '服务端单测']];

// 中文需求描述没有代码路径时，只用明确的产品词生成候选领域。
const taskWords = {
  supermarket: /超市|购物车|结账|补货|收银|\bsupermarket\b/i,
  home: /小屋|家具|衣柜|浴缸|\bhome\b/i,
  town: /小镇地图|路灯|\btown\b/i,
  bank: /银行|票据|\bbank\b/i,
  bus_company: /公交|乘车|\bbus\b/i,
  hair_salon: /美容院|美发|\bsalon\b/i,
  clock: /世界时钟|世界时间|调时|营业时间|跨日|\bworldClock\b/i,
  service: /工单|门店服务|店铺服务|营业(?!时间|额)|班次|\bservice\b/i,
  gm: /后台管理|管理员|\bgm\b/i,
  inventory: /库存|物品转移|背包|\binventory\b/i,
  economy: /扣款|资产守恒|金币|钱包|经济|\beconomy\b/i,
  movement: /步态|行走|步行|\bmovement\b/i,
  actor: /角色|宠物|\bactor\b/i,
  interaction: /交互|手势|拖拽|\binteraction\b/i,
  navigation: /导航|寻路|碰撞|路线|地图跳转|\bnavigation\b/i,
  rendering: /渲染|显示层|\brendering\b/i,
  weather: /天气|下雨|雪景|\bweather\b/i,
  kitchen: /厨房|烹饪|做饭|食谱|\bkitchen\b/i,
  phone: /手机|短信|\bphone\b/i,
  education: /教学|英语练习|学习目标|\beducation\b/i,
  auth: /鉴权|登录|权限|会话|\bauth\b/i,
  save: /存档|云档|\bsave\b/i,
  voice: /语音|朗读|\bvoice\b/i,
};

const operatingHours = /开关门|开门|关门|闭店|打烊|营业|班次/;
const checkKinds = [
  [/边界|到期|截止|跨日|打烊|闭店|关门|开门|阈值|溢出|\bboundary\b/i, 'boundary', '在边界前、边界上和边界后断言结果'],
  [/离线|断网|弱网|恢复|重连|超时|重试|\boffline\b|\bretry\b/i, 'recovery', '覆盖故障、中断后的恢复及重复操作'],
  [/权限|鉴权|拒绝|非法|越权|匿名|无效|\bunauthorized\b/i, 'rejection', '覆盖拒绝条件，并断言没有附带写入'],
  [/并发|幂等|连点|双扣|冲突|重复|\bidempoten\w*\b/i, 'concurrency', '覆盖重复或并发请求及最终状态'],
  [/画面|动画|动效|遮挡|灯光|视觉|\bvisual\b/i, 'visual', '用实际界面核对变化和可见状态'],
];

const codePath = /^(?:game-client\/(?:src|tests|gm)\/|game-server\/(?:src|tests)\/|shared\/)/;
const productionPath = /^(?:game-client\/(?:src|gm)\/|game-server\/src\/|shared\/)/;
const normalizePath = (file) => file.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '');
const compareText = (left, right) => left.localeCompare(right, 'en');
const cleanTitle = (title) => title.normalize('NFKC').toLowerCase().replace(/@[\w-]+/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
const broadDomains = new Set(['core', 'integration', 'legacy', 'platform', 'server']);
const behaviorTerms = [
  /打烊|闭店|关门|营业截止/, /结算|结账|收银|支付/, /重复|幂等|防重|连点/, /离线|断网|掉线/,
  /超时|失效|过期|到期/, /取消|撤销|中止/, /恢复|重连|回落/, /借车|推车|购物车/,
  /存档|云档|同步/, /权限|越权|拒绝|鉴权/, /照明|灯光|路灯/, /冻结|运行|快进/,
];

function casesIn(source, file) {
  const declarations = /^\s*(?:await\s+)?(?:it|test|rawTest)(?:\.(?:only|concurrent|serial))?\s*\(\s*(['"`])((?:\\.|(?!\1)[^\r\n])+)\1\s*,/gm;
  const blocked = quarantine.tests.filter((entry) => file === entry.file);
  return [...source.matchAll(declarations)].flatMap((match) => {
    const title = match[2].trim();
    if (match[1] === '`' && /\$\{/.test(title)) return [];
    const location = match.index + match[0].search(/\b(?:it|test|rawTest)\b/);
    const start = source.lastIndexOf('\n', location) + 1;
    const end = source.indexOf('\n', location);
    const declaration = source.slice(start, end < 0 ? undefined : end);
    if (/@frozen-device\b/.test(declaration) || blocked.some(({ title: name, tag }) => name === title || (tag && declaration.includes(tag)))) return [];
    return [{ file, line: source.slice(0, start).split('\n').length, title }];
  });
}

function similarTitle(reference, title) {
  const left = cleanTitle(reference);
  const right = cleanTitle(title);
  if (left.length < 7 || right.length < 7) return false;
  if (left === right) return true;
  const pairs = (value) => new Set(value.slice(1).split('').map((char, index) => value[index] + char));
  const a = pairs(left);
  const b = pairs(right);
  const shared = [...a].filter((pair) => b.has(pair)).length;
  return shared >= 6 && 2 * shared / (a.size + b.size) >= 0.72;
}

function importsSource(code, testFile, sourceFiles) {
  const imports = code.matchAll(/\b(?:from\s+|import\s*\(\s*)['"](\.[^'"\r\n]+)['"]/g);
  return [...imports].some(([, specifier]) => {
    const direct = posix.normalize(posix.join(posix.dirname(testFile), specifier));
    return [direct, direct.replace(/\.[cm]?js$/, ''), direct + '/index'].some((path) => sourceFiles.has(path));
  });
}

function suggestedDirectories(domain, paths, candidates, hints) {
  const directories = new Set();
  const browser = candidates.some(({ file }) => gameE2eSpec.test(file)) || /页面|触控|按钮|界面|\bui\b/i.test(hints);
  if (paths.some(path => /^(?:game-server\/|shared\/)/.test(path)) || candidates.some(({ file }) => serverUnitTest.test(file))) {
    directories.add(`game-server/tests/${domain}/`);
  }
  if (!directories.size || paths.some(path => /^(?:game-client\/|shared\/)/.test(path)) || candidates.some(({ file }) => gameUnitTest.test(file))) {
    directories.add(`game-client/tests/unit/${domain}/`);
  }
  if (browser) directories.add(`game-client/tests/e2e/${domain}/`);
  return [...directories];
}

export function newAdvicePaths(changes) {
  return changes.filter(({ status }) => /^(?:[ACR]|\?)/.test(status)).map(({ path }) => path);
}

export function testAdvice({
  root, files, paths = [], text = '', selectedFiles = [], changedTests = [], newPaths = [], knownPaths = files, checkPlannedPaths = true,
}) {
  const listedFiles = [...new Set(files)].sort(compareText);
  const selected = new Set(selectedFiles);
  const changed = new Set(changedTests);
  const mentions = text.match(/(?:game-client[\\/](?:src|tests|gm)|game-server[\\/](?:src|tests)|shared)[\\/][\w./\\-]+/g) ?? [];
  const relativeMentions = [...text.matchAll(/`([\w.-]+[\\/][\w./\\-]+\.[cm]?[jt]sx?)`/g)].flatMap(([, path]) => {
    const normalized = normalizePath(path);
    if (codePath.test(normalized)) return [];
    const matches = listedFiles.filter(file => codePath.test(file) && file.endsWith('/' + normalized));
    return matches.length === 1 ? matches : [];
  });
  const inputs = [...new Set([...paths, ...mentions, ...relativeMentions].map(normalizePath).filter(path => codePath.test(path)))].sort(compareText);
  const known = new Set(knownPaths);
  const planned = checkPlannedPaths ? inputs.filter(path => !known.has(path)) : [];
  const placements = placementIssues([...new Set([...newPaths, ...planned])].sort(compareText));
  const domainPaths = new Map();
  const unmappedPaths = [];
  for (const path of inputs) {
    const domains = businessDomains(path).filter(domain => !broadDomains.has(domain));
    if (!domains.length) unmappedPaths.push(path);
    for (const domain of domains) {
      if (!domainPaths.has(domain)) domainPaths.set(domain, []);
      domainPaths.get(domain).push(path);
    }
  }
  const acceptance = [...text.matchAll(/^\s*\|\s*(A\d+)\s*\|([^\r\n]+)\|\s*$/gm)].map(([, id, columns]) => ({
    id, description: columns.split('|').at(-1).trim(),
  }));
  const foundBy = domainPaths.size ? 'paths' : 'keywords';
  if (domainPaths.size === 0) {
    for (const [domain, word] of Object.entries(taskWords)) if (word.test(text)) domainPaths.set(domain, []);
  }
  const readTests = new Map();
  const realRoot = realpathSync(root);
  const testsFor = (file) => {
    if (!readTests.has(file)) {
      try {
        const actual = realpathSync(join(realRoot, file));
        const path = relative(realRoot, actual);
        const inside = path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
        const stat = inside && statSync(actual);
        const source = stat && stat.isFile() ? readFileSync(actual, 'utf8') : '';
        readTests.set(file, { source, cases: casesIn(source, file) });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        readTests.set(file, { source: '', cases: [] });
      }
    }
    return readTests.get(file);
  };
  const testFiles = listedFiles.filter(file => PHASES.some(([, pattern]) => pattern.test(file)) && !frozenSpecs.test(file));
  const changedTitles = new Map();
  const keyOf = ({ file, line }) => `${file}:${line}`;
  for (const file of testFiles.filter(file => changed.has(file))) {
    const fileDomains = businessDomains(file);
    for (const entry of testsFor(file).cases) {
      const title = cleanTitle(entry.title);
      for (const domain of fileDomains) {
        const key = domain + '\0' + title;
        if (!changedTitles.has(key)) changedTitles.set(key, []);
        changedTitles.get(key).push(entry);
      }
    }
  }
  const domains = [...domainPaths.keys()].sort(compareText).map(domain => {
    const group = domainPaths.get(domain);
    const sourcePaths = group.filter(path => productionPath.test(path));
    const plannedTests = group.filter(path => PHASES.some(([, pattern]) => pattern.test(path)));
    const declaredSources = new Set(sourcePaths.flatMap(path => [path, path.replace(/\.[^.]+$/, '')]));
    const relatedAcceptance = acceptance.filter(({ description }) =>
      taskWords[domain]?.test(description) || (domain === 'clock' && operatingHours.test(description))
      || sourcePaths.some(path => description.includes(posix.basename(path))));
    const hints = acceptance.length ? relatedAcceptance.map(({ description }) => description).join('\n') : text;
    const concepts = behaviorTerms.filter(pattern => pattern.test(hints));
    const matchCount = title => concepts.filter(pattern => pattern.test(title)).length;
    const candidates = testFiles.flatMap(file => {
      const mapped = sourcePaths.some(path => moduleTestMatch(path, file));
      const sameDomain = businessDomains(file).includes(domain);
      const contextual = !acceptance.length && concepts.length >= 2 && taskWords[domain];
      if (!sameDomain && !mapped && !selected.has(file) && !contextual) return [];
      const { source, cases } = testsFor(file);
      const direct = importsSource(source, file, declaredSources);
      if (!sameDomain && !mapped && !direct) {
        return contextual ? cases.filter(({ title }) => contextual.test(title) && matchCount(title) >= 2)
          .map(candidate => ({ ...candidate, rank: 1, reason: '用例标题命中领域和行为' })) : [];
      }
      const rank = plannedTests.includes(file) ? 4 : direct || mapped ? 3 : selected.has(file) ? 2 : 1;
      const reason = ['同领域候选', '本次已选测', direct ? '直接导入改动源码' : '已有选测关联', '任务点名测试'][rank - 1];
      return cases.map(candidate => ({ ...candidate, rank, reason }));
    });
    const requestedTitles = [text.trim().split('\n', 1)[0], ...relatedAcceptance.map(({ description }) => description)].filter(Boolean);
    const reportedPairs = new Set();
    const duplicateCandidates = candidates.toSorted((left, right) => Number(changed.has(left.file)) - Number(changed.has(right.file))).flatMap(({ rank, ...candidate }) => {
      const key = keyOf(candidate);
      const changedMatch = changedTitles.get(domain + '\0' + cleanTitle(candidate.title))?.find(entry => keyOf(entry) !== key);
      if (changedMatch) {
        const pair = [keyOf(changedMatch), key].sort().join('\0');
        if (reportedPairs.has(pair)) return [];
        reportedPairs.add(pair);
        return [{ ...candidate, reason: '本次改动与已有用例标题一致', matchedCase: changedMatch }];
      }
      if (changed.has(candidate.file)) return [];
      const matchingTitle = requestedTitles.find(title => similarTitle(title, candidate.title));
      return matchingTitle ? [{ ...candidate, reason: '用例标题与需求描述相近', matchedText: matchingTitle }] : [];
    }).slice(0, 8);
    const relevantKinds = checkKinds.filter(([pattern]) => pattern.test(hints));
    const ranked = candidates.map(candidate => ({
      ...candidate, relevant: matchCount(candidate.title) +
        2 * Number(requestedTitles.some(title => similarTitle(title, candidate.title))),
    })).sort((a, b) => (acceptance.length ? b.rank - a.rank : 0) || b.relevant - a.relevant ||
      Number(!!concepts[0]?.test(b.title)) - Number(!!concepts[0]?.test(a.title)) ||
      b.rank - a.rank || compareText(a.file, b.file) || a.line - b.line);
    const existingCases = [];
    const byFile = new Map();
    for (const { rank, relevant, ...candidate } of ranked) {
      const count = byFile.get(candidate.file) ?? 0;
      if (count >= 2) continue;
      existingCases.push(candidate);
      if (existingCases.length === 8) break;
      byFile.set(candidate.file, count + 1);
    }
    const checks = [
      { kind: 'behavior', description: '先核对已有用例的触发条件和结果断言，补齐本次变化的行为' },
      ...relevantKinds.map(([, kind, description]) => ({ kind, description })),
    ];
    return { domain, sourcePaths, plannedTests, suggestedDirectories: suggestedDirectories(domain, group, existingCases, hints), checks, acceptance: relatedAcceptance, existingCases, duplicateCandidates };
  });
  const matchedAcceptance = new Set(domains.flatMap(({ acceptance }) => acceptance.map(({ id }) => id)));
  return { foundBy: domains.length ? foundBy : 'unknown', unmappedPaths, placementIssues: placements,
    unassignedAcceptance: acceptance.filter(({ id }) => !matchedAcceptance.has(id)), domains };
}

export function formatTestAdvice(advice) {
  const lines = ['测试设计建议 · 核对既有断言再决定复用、补强或新增'];
  if (!advice.domains.length) lines.push('  未识别出业务领域，可用代码路径定位。');
  for (const { domain, sourcePaths, suggestedDirectories, checks, acceptance, existingCases, duplicateCandidates } of advice.domains) {
    lines.push(`  ${domain} · ${suggestedDirectories.join('、')}`);
    for (const file of sourcePaths.slice(0, 4)) lines.push(`    改动线索 · ${file}`);
    if (sourcePaths.length > 4) lines.push(`    另有 ${sourcePaths.length - 4} 个路径，详见 JSON`);
    if (acceptance.length) lines.push(`    关联验收 · ${acceptance.map(({ id }) => id).join('、')}`);
    for (const { description } of checks) lines.push(`    检查 · ${description}`);
    for (const { file, line, title, reason } of existingCases.slice(0, 3)) lines.push(`    可核对 · ${file}:${line} · ${title}（${reason}）`);
    for (const { file, line, title, reason } of duplicateCandidates.slice(0, 3)) lines.push(`    可能重复 · ${file}:${line} · ${title}（${reason}）`);
  }
  for (const path of advice.unmappedPaths.slice(0, 4)) lines.push(`  待定位路径 · ${path}`);
  for (const { path, suggestion, reason } of advice.placementIssues.slice(0, 8)) {
    lines.push(`  目录建议 · ${path} → ${suggestion}（${reason}）`);
  }
  if (advice.placementIssues.length > 8) lines.push(`  另有 ${advice.placementIssues.length - 8} 个目录建议，详见 JSON`);
  if (advice.unassignedAcceptance.length) lines.push(`  待核对的验收项 · ${advice.unassignedAcceptance.map(({ id }) => id).join('、')}`);
  return lines;
}

/**
 * files 是仓库里现行的文件路径（git.mjs 的 workspaceFiles）；manifest 是动态视觉清单（夹具仓库可以没有）。
 * 返回按阶段分好的测试文件，每项带它属于的点名的域（按点名的先后）
 */
export function moduleTests(files, domains, manifest = null) {
  const wanted = parseOnlyDomains(domains);
  if (!wanted.length) throw new Error('Give at least one domain (the same domains as --only): node tools/testing/module-tests.mjs <域,域>');
  const dynamic = new Set((manifest?.runners ?? []).filter((runner) => !runner.wholeFile).map((runner) => runner.file));
  const out = { domains: wanted };
  const present = [...new Set(files)].sort();
  const groups = wanted.map(domain => [domain, new Set([domain])]);
  for (const [phase, pattern] of PHASES) {
    out[phase] = present.filter((path) => pattern.test(path)).map((file) => {
      return { file, domains: groups.filter(([, group]) => matchesTestDomain(file, group)).map(([domain]) => domain) };
    }).filter((entry) => entry.domains.length)
      .map((entry) => (dynamic.has(entry.file) ? { ...entry, dynamic: true } : entry));
  }
  return out;
}

function format(listed) {
  const count = (phase) => listed[phase].length;
  const lines = [`${listed.domains.join(', ')} · 单测 ${count('game-unit')} · 端到端 ${count('game-e2e')} · 服务端单测 ${count('server-unit')}`];
  for (const [phase, title] of TITLES) {
    lines.push(`${title}：`);
    for (const { file, domains, dynamic } of listed[phase]) {
      lines.push(`  ${file}  [${domains.join(', ')}]${dynamic ? '  动态视觉（按 case 选择）' : ''}`);
    }
  }
  lines.push('以上是点名的域各自的全部测试文件；AI Agent 执行统一走 TestHub（把文件路径写入列表文件后跑 node test-hub/cli.mjs run --branch <已推送分支> --tests-file <列表文件>），窄范围结果只作诊断。');
  return lines.join('\n');
}

async function main() {
  const argv = process.argv.slice(2);
  const root = resolve(git(process.cwd(), ['rev-parse', '--show-toplevel']).trim());
  let manifest = null;
  try {
    manifest = JSON.parse(readFileSync(join(root, 'game-client/tests/dynamic-visual/manifest.json'), 'utf8'));
  } catch { /* 没有动态视觉清单的仓库（夹具、老分支）只是不标动态视觉 */
  }
  const listed = moduleTests(presentWorkspaceFiles(root), argv.filter((arg) => !arg.startsWith('--')), manifest);
  console.log(argv.includes('--json') ? JSON.stringify(listed, null, 2) : format(listed));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('module-tests: ' + error.message);
    process.exitCode = 2;
  });
}
