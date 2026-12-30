import { readFileSync } from 'node:fs';

export const policyVersion = '42-ipad-v3';
export const ipadViewport = 'ipad-1180x820';
// 48 号新增公交公司（bus_company），52 号新增星光美容院（hair_salon），70 号新增星光时尚馆（boutique），共 7 个 active 物理场景域
export const activeDomains = ['home', 'town', 'supermarket', 'bank', 'bus_company', 'hair_salon', 'boutique'];
const businessScopes = {
  architecture: 'core', clock: 'core', service: 'core', movement: 'core', interaction: 'core', rendering: 'core',
  navigation: 'core', transit: 'core', actor: 'core', weather: 'core', kitchen: 'home', education: 'core',
  gm: 'platform', auth: 'platform', voice: 'platform', phone: 'platform',
  inventory: 'integration', economy: 'integration', save: 'integration',
};
export const businessDomainNames = [...activeDomains, ...Object.keys(businessScopes), 'core', 'integration', 'legacy', 'platform', 'server'];
export const scopes = [...businessDomainNames, 'active', 'all'];
const businessRoots = /^(?:game-client\/(?:src\/(?:core\/(?:scene\/|service\/venues\/)?|ui\/(?:scene\/)?|renderers\/|activities\/|scenes\/|styles\/|storage\/)?|tests\/(?:unit|e2e)\/)|game-server\/(?:src|tests)\/|shared\/)/;

function businessDirectory(path) {
  const root = businessRoots.exec(path)?.[0];
  const name = root && path.slice(root.length).split('/')[0];
  return businessDomainNames.includes(name) ? name : null;
}

function scopeOfBusiness(name) {
  return Object.hasOwn(businessScopes, name) ? businessScopes[name] : name;
}

/**
 * E2E 用例已实测为失效、默认门禁不执行的清单（按 deferred 记录，不算通过）。
 * 数据来自 main 全量与 iPad 全量的逐条对比；修复一条就从 quarantine.json 里删掉它。
 */
export const quarantine = JSON.parse(readFileSync(new URL('./quarantine.json', import.meta.url), 'utf8'));

/** 外壳模块：所有场景都经过它们。只作为调用方出现时不参与 legacy 覆盖判断；它们自己被改时按全量处理。 */
export const shell = /^(?:game-client\/src\/(?:game|main)\.ts|game-client\/src\/ui\/(?:shell|router)\.ts)$/;

// These inputs launch the browser or its test servers. They are exercised by startup specs.
export const browserHarnessInput = /^game-client\/(?:playwright\.config\.ts|tests\/e2e\/(?:start-server\.(?:mjs|d\.mts)|(?:teardown-server|static-server)\.mjs))$/;
const serverStartupInput = 'game-server/src/main.ts';
const localAdminInputs = /^game-server\/src\/(?:admin|cli)\.ts$/;
export const gmEntry = /^game-client\/(?:gm\/index\.html$|src\/gm\/)/;
export const viteBuildInput = /^game-client\/vite\.config\.[cm]?[jt]s$/;

const serviceVenues = ['supermarket', 'bank', 'bus_company', 'hair_salon', 'boutique'];
const sceneCross = [
  [/^game-client\/src\/(?:ui|core)\/scene\/transit\//, 'bus_company', 'town'],
  // Resident handbook, contact status and house signs read schedules without driving actor motion.
  [/^game-client\/src\/ui\/scene\/actor\/residentStatus\.ts$/, 'town'],
  [/\/(?:marketCommerce|marketSimulation)\.ts$/, 'home', 'integration', 'server'],
  [/^game-client\/src\/(?:core\/scene\/|renderers\/)(?:bus_company\/)?(?:busContracts|busRoutes|busSim|busSpeech|busArt)\.ts$|^shared\/bus_company\/bus\.ts$/, 'bus_company', 'town'],
  [/^game-client\/src\/core\/scene\/mapRegistry\.ts$/, ...activeDomains],
  [/^game-client\/src\/(?:core\/service\/(?!venues\/|serviceWorkOrder\.ts$)|ui\/scene\/(?:service\/|(?:actor\/)?(?:worldNpcs|npcProjection)\.ts$)|core\/scene\/gatePolicy\/)/, 'town', ...serviceVenues],
];

const venueAdapter = { supermarket: 'supermarket', bank: 'bank', busCompany: 'bus_company', beauty: 'hair_salon', boutique: 'boutique' };
const sharedTestDomains = new Map([
  ['gm-world-clock.spec.ts', ['clock']],
  ['doc59-service-recovery.spec.ts', ['bank', 'bus_company', 'hair_salon', 'boutique']],
  ['doc48BusLighting.test.ts', ['bus_company', 'town']],
  ['doc57H07RemainingScenes.test.ts', ['bank', 'bus_company', 'hair_salon', 'boutique', 'supermarket', 'town']],
  ['doc57SceneEntityAudit.test.ts', ['bank', 'bus_company', 'hair_salon', 'boutique', 'supermarket', 'town']],
  ['doc57SceneStands.test.ts', ['bank', 'hair_salon', 'town']],
  ['doc59FourVenues.test.ts', serviceVenues],
  ['doc59ServiceProjection.test.ts', serviceVenues],
  ['four-scenes-inventory.spec.ts', ['home', 'town', 'supermarket', 'bank']],
]);

function testedBusinesses(path) {
  const file = path.split('/').at(-1);
  const business = businessDirectory(path);
  const related = sharedTestDomains.get(file) ?? [];
  if (business === 'bus_company' && /^doc48Bus(?:RideFlow|Routes|SharedContract|Sim|Speech)\.test\.ts$/.test(file)) return [business, 'town'];
  return [...new Set([...(business ? [business] : []), ...related])];
}

function sourceBusiness(path) {
  const adapter = /^game-client\/src\/core\/service\/venues\/([^/]+)\.ts$/.exec(path)?.[1];
  if (adapter && Object.hasOwn(venueAdapter, adapter)) return venueAdapter[adapter];
  if (path === 'game-client/src/core/service/serviceClocks.ts') return 'clock';
  if (path === 'game-client/src/core/service/serviceWorkOrder.ts') return 'hair_salon';
  return businessDirectory(path);
}

export const frozenSpecs = /(?:^|\/)(?:20-pc-stage|22-ui-polish|25-room-clock-controls)(?:\.spec\.ts)$/;

export function isSceneSpec(path, domain) {
  return path === `game-client/tests/e2e/${domain}/${domain}.spec.ts`;
}

/** 现行测试文件的三种形状：游戏单测、服务端单测、游戏端到端。影响图、--only 的归类和 module-tests 共用这一份 */
export const gameUnitTest = /^game-client\/tests\/unit\/.*\.test\.ts$/;
export const serverUnitTest = /^game-server\/tests\/.*\.test\.ts$/;
export const gameE2eSpec = /^game-client\/tests\/e2e\/.*\.spec\.ts$/;

export function testDomains(path) {
  const businesses = testedBusinesses(path).filter((name) => name !== 'server');
  if (businesses.length) return [...new Set(businesses.map(scopeOfBusiness))];
  if (gameE2eSpec.test(path)) return [activeDomains.find((name) => isSceneSpec(path, name)) ?? 'legacy'];
  return ['core'];
}

/** 一个测试文件算哪个域的：服务端单测归 server（上面两张表只管游戏单测和端到端），其余按 testDomains。--only 按它筛 */
export function scopeDomains(path) {
  return serverUnitTest.test(path) ? ['server'] : testDomains(path);
}

export function matchesTestDomain(path, wanted) {
  return scopeDomains(path).some((domain) => wanted.has(domain))
    || businessDomains(path).some((domain) => wanted.has(domain));
}

// Stable names of business modules whose source or tests still live in flat directories.
const existingBusiness = {
  clock: /^(?:worldClock|worldSchedule|gm(?:World)?Clock|serviceClocks?|serviceHours|doc41WorldSchedule|doc43ShopOperation|doc48BusLighting|doc59HoursSource)/i,
  gm: /^(?:gmClock|gmWorldClock|gmMenu|gmRoutes|gmAdmin|gm-admin|gameSettings)/i,
  service: /^(?:service(?:-contracts|Lifecycle|Task|Projection|Runtime|WorkOrder|Events)|doc59Service|shop(?:Visit|Operation))/i,
  auth: /^(?:auth|account)(?:\.|[A-Z-])/,
  save: /^(?:saves?)(?:\.|[A-Z-])/,
  inventory: /^(?:inventory|doc66Stock)/i,
  economy: /^economy/i,
  movement: /^(?:actorMovement|actorMotion|gait|runCadence|walkBiomechanics)/i,
  voice: /^voice/i,
};

export function businessDomains(path) {
  path = path.replaceAll('\\', '/').replace(/\/$/, '');
  if (gmEntry.test(path)) return ['gm'];
  if (!/^(?:game-client\/(?:src|tests)\/|game-server\/(?:src|tests)\/|shared\/)/.test(path)) return [];
  if (/\/gm(?:World)?Clock(?:\.test)?\.ts$/.test(path)) return ['clock', 'gm'];
  if (/^(?:game-server\/(?:src|tests)|shared)\/(?:bus_company\/)?bus(?:\.test)?\.ts$/.test(path)) return ['bus_company', 'town'];
  const isTest = gameUnitTest.test(path) || gameE2eSpec.test(path) || serverUnitTest.test(path);
  if (isTest) {
    const names = testedBusinesses(path);
    if (names.length) return names;
  }
  const business = sourceBusiness(path);
  if (business) return [business];
  if (/^game-server\/(?:src|tests)\/beauty(?:\.test)?\.ts$/.test(path)) return ['hair_salon'];
  const filename = path.split('/').at(-1);
  const names = Object.entries(existingBusiness).filter(([, pattern]) => pattern.test(filename)).map(([name]) => name);
  if (names.length) return names;
  if (isTest) return scopeDomains(path);
  if (path.startsWith('game-server/src/')) return ['server'];
  return classify(path, { coverage: 'focused' })?.domains ?? [];
}

/** Placement advice for new paths. Existing flat files and edits use the normal impact planner. */
export function placementIssues(paths) {
  const issues = [];
  for (const input of new Set(paths)) {
    const path = input.replaceAll('\\', '/');
    const root = businessRoots.exec(path)?.[0];
    if (!root || !/\.(?:[cm]?[jt]sx?|css)$/.test(path) || businessDirectory(path)) continue;
    const filename = path.split('/').at(-1);
    if (root.includes('/tests/')) {
      if (!gameUnitTest.test(path) && !gameE2eSpec.test(path) && !serverUnitTest.test(path)) continue;
    } else if (/^(?:index|main|app|config|db|game|protocol|types|env|constants)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/.test(filename)
        || /^(?:utils?|types|fixtures|common|entry|motion)\//.test(path.slice(root.length))
        || (root.endsWith('/core/service/venues/') && sourceBusiness(path))) continue;
    const names = businessDomains(path).filter((name) => !['server', 'core', 'legacy'].includes(name));
    const words = filename.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/);
    const guessed = words.find((word) => activeDomains.includes(word) || Object.hasOwn(businessScopes, word));
    const suggestion = `${root}${names[0] ?? guessed ?? '<领域>'}/${filename}`;
    issues.push({ path, suggestion, reason: '新增业务代码或用例应放在已登记的领域目录' });
  }
  return issues;
}

/**
 * `--only home,supermarket` 的取值：数组或逗号隔开的字符串，去重、保持先后；`active` 展开成所有在用场景。
 * 只收登记过的域，`all` 不收（它不缩小任何东西）；写错了在这里就报错，入口还没开始干活
 */
export function parseOnlyDomains(only = []) {
  const listed = (Array.isArray(only) ? only : only ? [only] : [])
    .flatMap((value) => String(value).split(',')).map((value) => value.trim()).filter(Boolean);
  for (const domain of listed) {
    if (domain !== 'active' && !businessDomainNames.includes(domain)) {
      throw new Error(`Unknown --only domain: ${domain} (domains: ${[...businessDomainNames, 'active'].join(', ')})`);
    }
  }
  return [...new Set(listed.flatMap((domain) => domain === 'active' ? activeDomains : [domain]))];
}

export const SAFE_GITIGNORE_LINE_PATTERN = /^\/?(?:\.tmp|\.workbuddy|\.codex|\.worktrees|\.cursor|\.vscode|\.idea|\.cache|tmp|temp|logs?|coverage|test-results|playwright-report|blob-report|dist|dist-lab|\.vite|\.turbo|\.tsbuildinfo|\*\.log|\*\.tsbuildinfo|Thumbs\.db|\.DS_Store)\/?$/i;

export function isSafeGitignorePatterns(patterns) {
  if (!Array.isArray(patterns)) return false;
  for (const raw of patterns) {
    const clean = String(raw ?? '').trim();
    if (!clean || clean.startsWith('#')) continue;
    if (clean.startsWith('!') || clean.includes('..') || clean.includes('**')) return false;
    if (!SAFE_GITIGNORE_LINE_PATTERN.test(clean)) return false;
  }
  return true;
}

export function classify(path, options = {}) {
  if (/^(?:\.workbuddy|\.cursor|\.codex|\.vscode|\.idea|\.tmp|\.worktrees|test-results|playwright-report)(?:\/|$)/.test(path)) return { level: 0, nonInput: true };
  if (/^(?:game-client|game-server)\/(?:\.tmp|test-results|playwright-report|dist|dist-lab)(?:\/|$)/.test(path)) return { level: 0, nonInput: true };
  if (/(?:^|\/)\.gitignore$/.test(path)) {
    if (options.safeGitignore === true && /^(?:(?:game-client|game-server)\/)?\.gitignore$/.test(path)) {
      return { level: 0, nonInput: true };
    }
    if (options.safeGitignore === false) {
      return { level: 3, domains: ['core', 'integration', 'platform', 'server'], tooling: true, broad: true, gitignore: true };
    }
    return undefined;
  }
  if (/^(?:prototypes\/|starlight_princess_dreamhouse\.html$)/.test(path)) return { level: 0, frozen: true };
  if (/^(?:docs\/|\.agents\/skills\/|\.claude\/skills\/)/.test(path)) {
    // 文档目录里的图片、录像和留档的 JSON（截图、录屏、metrics）都没有运行时影响。2026-12-21 起补上视频格式：
    // 65 号提交了两段推车证据录像，选测不认识 .mp4，整轮 npm run verify 被「未映射的验证输入」挡住。
    if (/\.(?:md|png|jpe?g|webp|gif|svg|pdf|json|mp4|webm|mov|m4v)$/i.test(path)) return { level: 0, docs: true };
  }
  if (/^(?:AGENTS|CLAUDE|README)\.md$/.test(path) || (/\.md$/i.test(path) && !/^(?:game-client|game-server|shared)\/(?:src|public)\//.test(path))) return { level: 0, docs: true };
  // 46 号 §17.5：回归清单只作审计追溯，自己不抬高影响级别（历史清单一动就是四域回归的话，重构会反过来挡住新任务）；
  // 强制并集只由当前任务的 regressionTaskId 触发
  if (/^tools\/testing\/regressions\//.test(path)) return { level: 0 };
  if (path === 'game-client/tests/dynamic-visual/manifest.json') return { level: 0 };
  if (/^(?:tools\/|test-hub\/|scripts\/|\.github\/)/.test(path)) {
    return { level: 1, tooling: true };
  }
  if (browserHarnessInput.test(path)) return { level: 1, tooling: true, browserCheck: true, test: true };
  if (path === serverStartupInput) return { level: 1, domains: ['server'], browserCheck: true, targeted: true };
  if (localAdminInputs.test(path) || path === 'game-server/.env.example') return { level: 1, domains: ['server'], targeted: true };
  if (gmEntry.test(path)) return { level: 1, domains: ['platform'], targeted: true };
  if (options.coverage === 'focused' && viteBuildInput.test(path)) return { level: 2, domains: ['platform'], browserCheck: true };
  if (/(?:^|\/)(?:package(?:-lock)?\.json|tsconfig(?:\.[\w-]+)?\.json|(?:vite|vitest|playwright)\.config\.[^/]+)$/.test(path)) {
    return path.startsWith('game-server/')
      ? { level: 3, domains: ['server', 'integration'], tooling: true, browserCheck: true }
      : { level: 3, domains: ['core', 'integration', 'platform'], tooling: true, broad: true, browserCheck: true };
  }
  if (/^game-client\/tests\/(?:unit\/.*\.test\.ts|e2e\/.*\.spec\.ts)$/.test(path)) {
    return frozenSpecs.test(path) ? { level: 0, frozen: true } : { level: 1, domains: testDomains(path), test: true };
  }
  if (path.startsWith('game-server/tests/')) return { level: 1, domains: ['server'], test: true };
  // Test support files (helpers, fixtures, server scripts) are gates only when they themselves change;
  // as importers of production code they must not raise the level.
  if (/^game-client\/tests\//.test(path)) return { level: 1, test: true };
  if (/^game-client\/scripts\//.test(path)) return { level: 2, domains: ['core'], tooling: true, voice: /voice|ledger/.test(path) };
  const business = sourceBusiness(path);
  const relatedScenes = sceneCross.flatMap(([pattern, ...domains]) => pattern.test(path) ? domains : []);
  if (business || relatedScenes.length) {
    const domains = new Set(relatedScenes);
    if (path.startsWith('game-server/src/')) domains.add('server');
    else if (business) domains.add(scopeOfBusiness(business));
    if (path.startsWith('shared/')) {
      domains.add('core');
      domains.add('server');
    }
    return { level: domains.size > 1 ? 2 : 1, domains: [...domains], ...(business === 'voice' && { voice: true }) };
  }
  if (/^game-server\/src\/(?:security|weather)\.ts$/.test(path)) return { level: 1, domains: ['server'] };
  if (path === 'game-server/src/phone.ts') return { level: 2, domains: ['server', 'integration'] };
  if (/^(?:shared\/|game-server\/src\/)/.test(path)) return { level: 3, domains: ['core', 'integration', 'platform', 'server'] };
  if (shell.test(path) || path === 'game-client/index.html') {
    return { level: 3, domains: ['core', 'integration', 'legacy', 'platform'], broad: true };
  }
  // game-client/src 顶层的其余模块（如 weatherEnvironment）是各处共用的一层，和 core / ui / renderers 同级；
  // 66 号接力验证时它作为调用方被遍历到，以前没有规则，整份计划报「未映射的验证输入」
  if (/^game-client\/src\/[^/]+\.[cm]?[jt]s$/.test(path)) return { level: 2, domains: ['core'] };
  if (/^game-client\/src\/(?:storage\/|core\/(?:sync|save)|ui\/(?:phone|cloud))/.test(path)) {
    return { level: 2, domains: ['integration', 'platform'] };
  }
  if (/^game-client\/src\/(?:core\/voice\/|ui\/voice\.ts$)/.test(path)) {
    return { level: 2, domains: ['platform'], voice: true };
  }
  if (/^game-client\/src\/(?:core|ui|renderers|scenes|activities|storage|auth|styles)\//.test(path)) {
    return { level: 2, domains: ['core'] };
  }
  if (/^game-client\/(?:public\/|voice-ledger\/)/.test(path)) {
    return { level: 2, domains: ['core', 'platform'], voice: true };
  }
  return undefined;
}

/**
 * 仍然有效的 legacy / platform E2E 实际走到的源码路径。T3 只选「改动及其调用方」落在这些路径上的用例；
 * 没有在这里登记的文件按保守处理（T3 一律选）。
 */
const accountInput = /^game-client\/src\/(?:auth\/|scenes\/(?:auth\/|(?:auth|create|profiles)\.ts$))/;
const parentInput = /^game-client\/src\/(?:scenes\/(?:platform\/)?|activities\/)parent\.ts$/;
const preloadInput = /^game-client\/(?:src\/(?:sw|offline|resources|ui\/platform\/(?:preload|offline\.ts$))|public\/)/;
const entryInput = /^game-client\/(?:src\/(?:ui\/entry\/|styles\/platform\/entry\.css$|core\/platform\/entryShowcase\.)|public\/assets\/entry\/)/;
const voiceInput = /^game-client\/src\/(?:core\/voice\/|ui\/voice(?:\/|\.ts$))/;
const localSaveInput = /^game-client\/src\/(?:storage\/|core\/(?:sync|save))/;
const serverAuthInput = /^game-server\/src\/(?:auth\/|(?:app|auth|config|db|security)\.ts$)/;
const serverSaveInput = /^game-server\/src\/(?:save\/|saves\.ts$)/;
const sharedSaveInput = /^shared\/(?:save\/|(?:protocol|save-authority|save-merge|save-schema|png)\.ts$)/;
const coverage = {
  '04-profiles-data.spec.ts': [accountInput, parentInput, localSaveInput],
  '05-parent-center.spec.ts': [parentInput, localSaveInput, accountInput, voiceInput],
  '23-voice-preload.spec.ts': [voiceInput, preloadInput, /^game-client\/src\/(?:scenes|activities)\/(?:education\/)?english/],
  '24-offline-shell.spec.ts': [preloadInput, localSaveInput, accountInput],
  '30-account-auth.spec.ts': [accountInput, localSaveInput, serverAuthInput, /^shared\/protocol\.ts$/],
  '31-cloud-save.spec.ts': [localSaveInput, accountInput, serverAuthInput, serverSaveInput, sharedSaveInput],
  '32-parent-cloud.spec.ts': [parentInput, localSaveInput, accountInput, serverAuthInput, serverSaveInput, sharedSaveInput],
  '33-offline-play.spec.ts': [localSaveInput, accountInput, /^game-client\/src\/(?:sw|offline|ui\/platform\/offline\.ts$|scenes\/home|activities\/(?:home\/|roomEditor\.ts$))/],
  '34-resilience.spec.ts': [localSaveInput, preloadInput, voiceInput, serverAuthInput, accountInput],
  '35-https.spec.ts': [serverAuthInput, serverSaveInput, sharedSaveInput, accountInput, localSaveInput],
  '51-entry.spec.ts': [accountInput, entryInput],
  '52-entry-voice.spec.ts': [accountInput, entryInput, voiceInput, /^game-client\/src\/game\.ts$/],
};

// Tests that exercise a feature through the UI or a fixture and therefore do not import it directly.
const moduleTests = [
  [/^tools\/testing\/quarantine\.json$/, /^tools\/testing\/tests\/verification\.test\.mjs$/],
  // 独立目录 test-hub/ 的源码变更触发它自己的全部 node:test 自测
  [/^test-hub\//, /^test-hub\/tests\/.*\.test\.mjs$/],
  // 架构静态守卫不 import 业务源码，focused 模式下由源码/依赖/E2E 变更自动带出执行
  [/^(?:game-client\/src\/|game-client\/package\.json$|game-client\/tsconfig(?:\.core)?\.json$|game-server\/src\/|shared\/)/,
    /^game-client\/tests\/unit\/architecture\/(?:dependency-boundaries|layer-isolation|runtime-loops|render-and-svg-guard|deprecated-guard)\.test\.ts$/],
  [/^game-client\/tests\/e2e\//, /^game-client\/tests\/unit\/architecture\/e2e-hygiene\.test\.ts$/],
  [shell, /\/(?:24-offline-shell|51-entry|home\/home)\.spec\.ts$/],
  [viteBuildInput, /^game-client\/tests\/e2e\/(?:(?:platform\/)?24-offline-shell|(?:auth\/)?51-entry|gm\/.*|gm-admin)\.spec\.ts$/],
  [browserHarnessInput, /(?:\/24-offline-shell\.spec\.ts$|\/35-https\.spec\.ts$|^tools\/testing\/tests\/dynamic-shards\.test\.mjs$)/],
  [/^game-server\/src\/main\.ts$/, /(?:\/24-offline-shell\.spec\.ts$|\/35-https\.spec\.ts$|^game-server\/tests\/(?:platform\/)?app\.test\.ts$)/],
  [localAdminInputs, /^game-server\/tests\/(?:platform\/)?admin\.test\.ts$/],
  [/^game-server\/\.env\.example$/, /^game-server\/tests\/(?:platform\/)?app\.test\.ts$/],
  [gmEntry, /^game-client\/tests\/e2e\/gm\/gm-admin\.spec\.ts$/],
  [/^(?:game-server\/src\/gm\/(?:gmRoutes|gmClock)|shared\/gm\/adminProtocol)\.ts$/,
    /^(?:game-server\/tests\/gm\/(?:gmClock|gmAdmin)\.test|game-client\/tests\/e2e\/gm\/gm-admin\.spec)\.ts$/],
  [/^(?:game-server\/src\/gm\/gameSettings|shared\/gm\/gameSettings)\.ts$/,
    /^(?:game-server\/tests\/(?:gm\/(?:gmClock|gameSettings)|clock\/shopHours)\.test|game-client\/tests\/unit\/gm\/gameSettings\.test|game-client\/tests\/e2e\/gm\/gm-world-clock\.spec)\.ts$/],
  [/^shared\/gm\/gmClock\.ts$/,
    /^(?:(?:game-server\/tests\/gm|game-client\/tests\/unit\/gm)\/(?:gmClock|gmWorldClock)\.test|game-client\/tests\/e2e\/gm\/gm-world-clock\.spec)\.ts$/],
  [/^(?:game-client\/src\/core\/gm\/gmClock|game-client\/src\/core\/scene\/clock\/(?:worldClock|worldSchedule)|game-client\/src\/core\/service\/serviceClocks|shared\/clock\/worldSchedule)\.ts$/,
    /(?:\/(?:doc41WorldSchedule|doc43ShopOperation|doc48BusLighting|doc59HoursSource|gmClock|gmWorldClock)\.test\.ts$|^game-client\/tests\/e2e\/gm\/gm-world-clock\.spec\.ts$)/],
  [/^(?:game-client\/src\/(?:core\/scene\/bus_company\/|scenes\/bus_company\/)|game-server\/src\/bus_company\/|shared\/bus_company\/)/,
    /^game-client\/tests\/e2e\/town\/town\.doc48\.spec\.ts$/],
  [/^game-client\/src\/(?:core\/(?:actor\/)?petAi\.ts|core\/scene\/(?:actor\/)?surfaceAttachment\.ts|activities\/(?:home\/)?roomSimulation\.ts)/,
    /(?:\/(?:doc49Species|doc49Surface|petSpacing|homePosesAndBathroom|doc57PetCollision|doc54AnimalGait)\.test\.ts$|\/home\.doc56\.spec\.ts$)/],
  [/^game-client\/src\/(?:core\/scene\/(?:(?:movement|interaction|navigation)\/)?(?:actorMovement|actorMotion|gait|spatialAnchors|biomechanics)\.ts|ui\/scene\/(?:movement\/)?motionLab\.ts)/,
    /(?:\/(?:runCadence|walkBiomechanics|doc49Gait|doc49Movement|doc54Motion|doc56NaturalMotion|doc57Trace25d)\.test\.ts$|\/home\.doc54\.spec\.ts$)/],
  [/^(?:game-client\/src\/renderers\/(?:actor\/)?(?:character|clothing|wardrobe)\.ts|shared\/(?:actor\/)?clothing\.ts)/,
    /(?:\/(?:shortsHem|doc55Clothing|doc55Rig|doc55FullSkuAudit)\.test\.ts$|\/home\.doc54\.spec\.ts$)/],
  [voiceInput,
    /(?:\/voice[^/]*\.test\.ts$|\/23-voice-preload\.spec\.ts$)/],
  [localSaveInput,
    /(?:\/(?:sync[^/]*|saveSchema|storage)\.test\.ts$|\/(?:31-cloud-save|33-offline-play)\.spec\.ts$)/],
  [/^(?:game-server\/src|game-client\/src\/core\/scene)\/(?:weather\/)?weather\.ts$/,
    /(?:\/(?:weather|doc50Weather|doc52WeatherRace)\.test\.ts$)/],
  [/^game-client\/src\/core\/scene\/(?:(?:bank|supermarket|bus_company|hair_salon|boutique)\/)?(?:bankSceneDef|marketCatalog|busCompanySceneDef|beautyMap|boutiqueMap)\.ts$/,
    /(?:\/(?:doc59ServiceRegistry|doc59FourVenues)\.test\.ts$)/],
];

export function moduleTestMatch(source, test) {
  return moduleTests.some(([paths, tests]) => paths.test(source) && tests.test(test));
}

export function selectTests({
  level, domains, files, changedTests, affected = new Set(), forced = new Set(),
  coverage: coverageMode = 'domain', sourceChanged = true, wideDomains, moduleInputs = affected, changedInputs = [],
}) {
  const full = level >= 4;
  const domainSet = new Set(domains);
  const coverageHit = (path) => {
    if (affected === 'all') return true;
    const patterns = coverage[path.split('/').at(-1)];
    if (!patterns) return true;
    for (const candidate of affected) {
      if (/^(?:game-server\/src\/|shared\/)/.test(candidate) && !moduleInputs.has(candidate)) continue;
      if (!shell.test(candidate) && patterns.some((pattern) => pattern.test(candidate))) return true;
    }
    return false;
  };
  const selectedModules = moduleInputs === 'all' ? [] : moduleTests.filter(([source]) => [...moduleInputs].some((path) => source.test(path)));
  const domainMatch = (path, matcher = domainSet) => testDomains(path).some((domain) => matcher.has(domain));
  const domainWide = coverageMode === 'domain' || affected === 'all';
  const sourceInput = /^(?:game-client\/src\/|game-server\/src\/|shared\/)/;
  const changedSource = [...changedInputs].filter((path) => sourceInput.test(path));
  const sourceBusinesses = changedSource.map((path) => businessDirectory(path)
    ? businessDomains(path).filter((name) => activeDomains.includes(name) || Object.hasOwn(businessScopes, name))
    : []);
  const preciseDomains = new Set(sourceBusinesses.flat());
  // A domain batch can use the exact business folders when every source input is explicitly scoped.
  // Mixed work with flat legacy paths keeps its normal coverage and also picks the named business tests.
  const preciseBatch = changedSource.length > 0 && !forced.size && affected !== 'all'
    && sourceBusinesses.every((names) => names.length > 0)
    && [...changedInputs].every((path) => sourceInput.test(path) || classify(path)?.docs
      || gameUnitTest.test(path) || gameE2eSpec.test(path) || serverUnitTest.test(path));
  const businessMatch = (path) => businessDomains(path).some((name) => preciseDomains.has(name));
  const directlyCovered = (path) => changedTests.has(path) || (affected !== 'all' && affected.has(path))
    || selectedModules.some(([, tests]) => tests.test(path));
  const wanted = (path) => full || directlyCovered(path) || matchesTestDomain(path, forced)
    || (domainWide && (businessMatch(path) || (!preciseBatch && domainMatch(path, wideDomains))))
    || (sourceChanged && path.startsWith('game-client/tests/e2e/') && (
      activeDomains.some((domain) => domainSet.has(domain) && isSceneSpec(path, domain))
      || (Object.hasOwn(coverage, path.split('/').at(-1)) && coverageHit(path))
    ));
  const game = files.filter((path) => /^game-client\/tests\/unit\/.*\.test\.ts$/.test(path));
  const browser = files.filter((path) => /^game-client\/tests\/e2e\/.*\.spec\.ts$/.test(path));
  const server = files.filter((path) => /^game-server\/tests\/.*\.test\.ts$/.test(path));
  const e2e = browser.filter((path) => !frozenSpecs.test(path) && wanted(path));
  return {
    gameUnit: game.filter(wanted),
    e2e,
    serverUnit: server.filter((path) => full || directlyCovered(path) || matchesTestDomain(path, forced)
      || (domainWide && (businessMatch(path) || (!preciseBatch && (wideDomains ?? domainSet).has('server'))))),
    frozenFiles: browser.filter((path) => frozenSpecs.test(path)),
    quarantined: quarantine.tests.filter((entry) => e2e.includes(entry.file)),
  };
}
