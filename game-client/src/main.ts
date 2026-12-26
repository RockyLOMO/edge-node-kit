/**
 * 应用入口：启动、路由、把各模块接起来。
 */
import './styles/base.css';
import './styles/scenes.css';
import './styles/bus_company/bus.css';
import './styles/platform/entry.css';
import { Game } from './game';
import { profilesScene } from './scenes/auth/profiles';
import { authScene } from './scenes/auth/auth';
import { createScene } from './scenes/auth/create';
import { townScene } from './scenes/town/town';
import { homeScene } from './scenes/home/home';
import { bakeryScene } from './scenes/service/bakery';
import { mountScene, RestTimer, type Scene, type ShellScene } from './ui/shell';
import { StarPhonePoller } from './activities/phone/starPhone';
import { presentJournal } from './ui/kit';
import { consumeRouteIntent, parseHash, restoreRoute, startRouter } from './ui/router';
import { h, mount } from './ui/dom';
import { candyBtn, closeAllModals, toast } from './ui/feedback';
import { loadingScreen } from './ui/platform/loading';
import { createOrientationGuard, type OrientationGuardHandle } from './ui/platform/orientationGuard';
import { registerOfflineShell } from './ui/platform/offline';
import { showUpdateOverlay } from './ui/platform/update-overlay';
import { ResourceLoader } from './ui/platform/preload';
import { downloadStatus } from './ui/platform/download-status';
import { keepKeys, packFingerprint, packTasks } from './ui/platform/preload-pack';
import { changeMap } from './ui/scene/save/mapTransition';
import { captureClientError, installClientErrors, setClientErrorScene } from './ui/scene/platform/clientErrors';
import type { SceneId } from './core/types';
import { worldClock } from './core/scene/clock/worldClock';
try {
  sessionStorage.removeItem('xw.gm.unlocked');
  sessionStorage.removeItem('xw.gm.time');
} catch { /* 存储被禁用时无需清理。 */ }

const app = document.getElementById('app') as HTMLElement;
// 73 号：在 new Game 前安装异常采集（API 根路径与 Game 内 new ApiClient(base) 完全一致）
const clientErrors = installClientErrors({ apiRoot: new URL('api/v1/', new URL('.', location.href)).href, surface: 'game' });
const game = new Game();
const rest = new RestTimer(game);
const phonePoller = new StarPhonePoller(game);
const loading = loadingScreen(document.getElementById('loading-root') as HTMLElement);
let orientation: OrientationGuardHandle | null = null;
let loader: ResourceLoader | null = null;
const download = downloadStatus();
let packJob: { voiceId: string; abort: AbortController; result: Promise<boolean> } | null = null;
/** 这次页面加载里已经通过「开始游戏」这道门的角色；每次打开页面、每个角色都要过一次 */
const gatePassed = new Set<string>();
let gateRun: Promise<void> | null = null;
let gateAbort: AbortController | null = null;
let current: Scene | null = null;
let routeToken = 0;
/** 当前场景顶部栏的订阅，换场景时取消 */
let hudOff: (() => void) | null = null;
let displayedPath = '/';
let leavingProfile = false;
let lastStorageNotice = 0;
/** 正在进行的角色加载（打开角色 → 下载资源 → 等点击）：换角色、回角色选择、取消时都要停掉它 */
let entering = 0;

/** 首屏和最常去的场景直接打包；其余的进站时再按需加载（见 LAZY_SCENES） */
const SCENES: Record<string, (g: Game, entry?: string) => Scene> = {
  town: townScene,
  home: homeScene,
  bakery: bakeryScene,
};

/** 不在首屏的场景：第一次进入时才下载各自的代码，路由和玩法不变 */
const LAZY_SCENES: Record<string, () => Promise<(g: Game, entry?: string) => Scene>> = {
  supermarket: async () => (await import('./scenes/supermarket/supermarket')).supermarketScene,
  bank: async () => (await import('./scenes/bank/bank')).bankScene,
  bus_company: async () => (await import('./scenes/bus_company/busCompany')).busCompanyScene,
  hair_salon: async () => (await import('./scenes/hair_salon/hairSalon')).hairSalonScene,
  boutique: async () => (await import('./scenes/boutique/boutique')).boutiqueScene,
  shop: async () => (await import('./scenes/service/shop')).shopScene,
  garden: async () => (await import('./scenes/home/garden')).gardenScene,
  parent: async () => (await import('./scenes/platform/parent')).parentScene,
  english: async () => (await import('./scenes/education/english')).englishScene,
};

function fatal(message: string, detail: string): void {
  mount(
    app,
    h('main', { class: 'scene bare' }, h('div', { class: 'glass-card fatal' }, h('h1', { class: 'game-title' }, '暂时进不了小镇'), h('p', null, message), h('p', { class: 'muted small' }, detail), candyBtn('🔄 重新加载', 'pink', () => window.location.reload()))),
  );
}

function show(scene: Scene, sceneId: ShellScene | null): void {
  setClientErrorScene(sceneId ?? 'other');
  const keepVoice = sceneId !== null && sceneId !== 'parent' && sceneId !== 'english' && game.shouldPreserveVoiceOnTransition();
  hudOff?.();
  hudOff = null;
  current?.unmount();
  game.consumePreserveVoiceOnTransition();
  if (!keepVoice) game.voice.stop();
  closeAllModals();
  current = scene;
  delete app.dataset.gameScene;
  window.scrollTo({ top: 0 });
  if (sceneId) hudOff = mountScene(app, game, sceneId, scene, { preserveVoice: keepVoice });
  else {
    const view = h('div', { class: 'view' });
    mount(app, h('main', { class: 'scene bare' }, view));
    scene.mount(view);
  }
  orientation?.setScene(sceneId);
}

function startPack(voiceId: string): Promise<boolean> {
  if (packJob?.voiceId === voiceId) return packJob.result;
  const resourceLoader = loader;
  if (!resourceLoader) return Promise.resolve(false);
  packJob?.abort.abort();
  const abort = new AbortController();
  const tasks = packTasks(game.content, voiceId);
  const fingerprint = packFingerprint(tasks);
  game.voice.setDownloadingPack(voiceId);
  const result = (async (): Promise<boolean> => {
    // 整包闸门（43 号 H03）：这一版清单上次已经整包装好、抽样也都还在，就不再逐段查表、不重新清理
    if (resourceLoader.isPackVerified(voiceId, fingerprint) && (await resourceLoader.probe(tasks))) {
      if (abort.signal.aborted) return false;
      resourceLoader.notePackGateSkipped(tasks.length);
    } else {
      const status = await resourceLoader.loadWithBackoff(tasks, {
        signal: abort.signal,
        onProgress: (progress) => {
          if (!abort.signal.aborted) download.update(progress);
        },
        onRetryWait: (attempt, maxAttempts, delayMs) => {
          if (!abort.signal.aborted) download.retrying(attempt, maxAttempts, delayMs);
        },
      });
      if (abort.signal.aborted) return false;
      if (status.failures.length) {
        download.fail(() => {
          packJob = null;
          void startPack(voiceId);
        }, status.failures.length);
        return false;
      }
      resourceLoader.markPackVerified(voiceId, fingerprint);
      void resourceLoader.prune(keepKeys(game.content, resourceLoader));
    }
    game.voice.setDownloadingPack(null);
    download.hide();
    resourceLoader.markReady();
    performance.clearMarks('dreamtown:voice-ready');
    performance.mark('dreamtown:voice-ready');
    return true;
  })();
  packJob = { voiceId, abort, result };
  return result;
}

/** 取消当前角色的等待。页面启动的预加载可以继续给下一个角色用。 */
function cancelGate(): void {
  gateAbort?.abort();
  gateAbort = null;
  loading.cancel();
  loading.hide();
}

/** 加载中正在做的那一轮（打开角色 → 下载资源 → 等点击）：还没点「开始游戏」时不进任何场景 */
function cancelAll(): void {
  entering += 1;
  cancelGate();
}

/** 启动后自动放行进入游戏，声音包在后台下载；首次任意触摸/按键静默解锁浏览器音频。 */
async function passGate(): Promise<void> {
  const id = game.s.profile.characterId;
  const token = entering;
  if (gatePassed.has(id)) return;
  if (gateRun) {
    await gateRun;
    if (!game.hasProfile || entering !== token || game.s.profile.characterId !== id) return;
    if (gatePassed.has(id)) return;
  }
  const abort = new AbortController();
  gateAbort = abort;
  gateRun = (async () => {
    void startPack(game.s.settings.voiceEn);
    game.audio.unlock();
    const unlockOnGesture = () => game.audio.unlock();
    window.addEventListener('pointerdown', unlockOnGesture, { once: true, capture: true });
    window.addEventListener('keydown', unlockOnGesture, { once: true, capture: true });
    if (abort.signal.aborted || !game.hasProfile || entering !== token) return;
    loading.hide();
    gatePassed.add(id);
  })();
  try {
    await gateRun;
  } finally {
    gateRun = null;
    if (gateAbort === abort) gateAbort = null;
  }
}

async function handleRoute(path: string, parts: string[]): Promise<void> {
  const explicit = consumeRouteIntent(path);
  const token = ++routeToken;
  const name = parts[0] ?? '';
  const entry = !name || name === 'auth' || name === 'create';
  if (name === 'auth' && game.hasProfile && game.account.status === 'expired') {
    displayedPath = '/auth';
    restoreRoute(displayedPath);
    rest.stop();
    phonePoller.stop();
    show(authScene(game), null);
    return;
  }
  if (entry || !game.account.ready) {
    if (game.hasProfile) {
      restoreRoute(displayedPath);
      if (leavingProfile) return;
      leavingProfile = true;
      try { if (!await game.closeProfile()) return; }
      finally { leavingProfile = false; }
    }
    rest.stop();
    phonePoller.stop();
    cancelAll();
    displayedPath = name === 'create' && game.account.ready ? '/create' : '/';
    restoreRoute(displayedPath);
    if (name === 'auth' || !game.account.ready) {
      show(authScene(game), null);
      performance.clearMarks('dreamtown:login-ready');
      performance.mark('dreamtown:login-ready');
    } else show(name === 'create' ? createScene(game) : profilesScene(game), null);
    return;
  }
  // 新页面必须先选角，任何地址都不能绕过在线打开及当前地图的检查。
  const play = game.play;
  if (!play) { game.goHome(); return; }
  if ((name === 'parent' && !explicit) || name === 'album' || (!Object.hasOwn(SCENES, name) && !Object.hasOwn(LAZY_SCENES, name))) {
    restoreRoute(displayedPath);
    if (name !== 'parent' && name !== 'album') toast('Please update your game. / 这个入口已关闭，请更新游戏。', 'gentle');
    return;
  }
  const sceneId = name as SceneId;
  const cross = name !== 'parent' && name !== play.mapId;
  const valid = () => token === routeToken && play === game.play;
  if (cross) {
    restoreRoute(displayedPath);
    if (!explicit) return;
    if (!game.isUnlocked(sceneId) && name !== 'english' && name !== 'town') {
      toast(game.content.sceneUnlocked(sceneId, game.s.progress.unlocks).hint, 'gentle');
      return;
    }
  }
  let factory = SCENES[name];
  const prepare = async () => { if (!factory) factory = await LAZY_SCENES[name](); };
  try {
    if (cross) {
      if (!await changeMap(game, sceneId, prepare, valid)) return;
    } else await prepare();
  } catch (routeErr) {
    if (valid()) {
      captureClientError('route', routeErr);
      restoreRoute(displayedPath);
      toast('这个场景暂时没有加载成功，请稍后再试。', 'gentle');
    }
    return;
  }
  if (!valid()) return;
  const gateToken = ++entering;
  rest.ensure();
  phonePoller.ensure();
  await passGate();
  if (!valid() || gateToken !== entering) return;
  displayedPath = path;
  restoreRoute(path);
  show(factory(game, parts[1]), name as ShellScene);
  if (performance.getEntriesByName('dreamtown:choose-profile', 'mark').length) {
    performance.clearMeasures('dreamtown:profile-to-scene');
    performance.measure('dreamtown:profile-to-scene', 'dreamtown:choose-profile');
    performance.clearMarks('dreamtown:choose-profile');
  }
}

async function boot(): Promise<void> {
  // 第一阶段：内容、素材清单和存档初始化。进度是真实的下载份数
  loading.setStage('world');
  loading.setProgress({ done: 0, total: 8, failed: 0, bytesDone: 0, bytesTotal: 0 });
  try {
    if (import.meta.env.DEV && new URLSearchParams(location.search).get('motionLab')==='1') {
      const { mountMotionLab }=await import('./ui/scene/movement/motionLab');
      const { loadContentFromNetwork }=await import('./core/content');
      mountMotionLab(app,await loadContentFromNetwork(game.base));
      loading.hide();
      return;
    }
    await game.init((done, total) => loading.setProgress({ done, total, failed: 0, bytesDone: 0, bytesTotal: 0 }));
  } catch (e) {
    captureClientError('boot', e);
    loading.hide();
    fatal('游戏内容没有加载成功。', e instanceof Error ? e.message : String(e));
    return;
  }
  loader = new ResourceLoader({ base: game.base });
  game.voice.setClipSource(loader);
  // 小伙伴的真实叫声：地址和版本取自素材清单（sfx.pet-*），第一次叫的时候才下载；清单里没有的伙伴沿用合成提示音
  for (const kind of ['cat', 'dog', 'rabbit', 'duck'] as const) {
    const asset = game.content.assets.get(`sfx.pet-${kind}`);
    if (asset?.type === 'audio' && asset.path && asset.status === 'ready') game.audio.setPetCallUrl(kind, `${game.base}${asset.path}?v=${encodeURIComponent(asset.version)}`);
  }
  // 选角色之前先下载默认声音。选中角色后接着用同一轮下载及进度。
  void startPack(game.content.defaultVoice());
  let stopWaiting: (() => void) | undefined;
  const requestUpdate = () => {
    stopWaiting?.();
    const play = game.play;
    if (!play?.pending) { showUpdateOverlay(() => !game.play?.pending, requestUpdate); return; }
    stopWaiting = play.subscribe(() => {
      if (game.play !== play || play.pending) return;
      stopWaiting?.();
      stopWaiting = undefined;
      showUpdateOverlay(() => !game.play?.pending, requestUpdate);
    });
  };
  const offline = registerOfflineShell(game.base, requestUpdate);
  const updateTimer = window.setInterval(() => {
    if (document.visibilityState === 'visible') offline.check();
  }, 60_000);
  let clockBadge: HTMLElement | null = null;
  const syncClockBadge = () => {
    clockBadge?.remove();
    clockBadge = worldClock.devClockActive
      ? h('div', { class: 'dev-clock-badge', 'data-dev-clock': 'true' }, 'DEV TIME · 只影响本地预览')
      : null;
    if (clockBadge) document.body.appendChild(clockBadge);
  };
  worldClock.onClockChange(syncClockBadge);
  syncClockBadge();
  document.body.appendChild(h('div', { class: 'world-clock-sync-badge', role: 'status' }, '世界时间同步中'));
  game.hooks = {
    journal: (entries) => presentJournal(game, entries),
    prepareVoice: (voiceId) => startPack(voiceId),
    storageError: (err) => {
      captureClientError('storage', err);
      const now = Date.now();
      if (!game.account.ready || now - lastStorageNotice < 10_000) return;
      lastStorageNotice = now;
      toast('这一步没有完成，请再试一次。', 'gentle');
    },
  };
  // 浏览器要求先有用户操作才能出声
  orientation = createOrientationGuard({
    getLanguageMode: () => (game.hasProfile ? game.s.settings.languageMode : 'en-zh'),
    onPauseChange: (paused) => {
      if (paused) {
        game.voice.stop();
        game.audio.pause();
      } else if (document.visibilityState === 'visible') {
        game.audio.resume();
      }
    },
  });
  document.addEventListener('pointerdown', () => game.audio.unlock(), { passive: true });
  document.addEventListener('keydown', () => game.audio.unlock());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      game.audio.pause();
      game.voice.stop();
    }
    else {
      game.audio.resume();
      offline.check();
    }
  });
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) {
      clientErrors.uninstall();
      window.clearInterval(updateTimer);
      stopWaiting?.();
      offline.dispose();
    }
  });
  game.account.subscribe(() => {
    if (game.hasProfile && game.account.status === 'expired') game.go('auth');
    else if (!game.hasProfile && ['expired', 'signed-out', 'revoked'].includes(game.account.status)) game.goHome();
  });
  startRouter(() => {
    const { path, parts } = parseHash();
    void handleRoute(path, parts).catch((e) => { captureClientError('route', e); });
  });
  const { path, parts } = parseHash();
  try {
    await handleRoute(path, parts);
  } catch (e) {
    captureClientError('route', e);
    throw e;
  }
}

void boot();
