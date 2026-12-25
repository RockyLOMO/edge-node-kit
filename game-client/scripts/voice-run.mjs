/**
 * 生成语音的流程（scripts/voice-run.mjs）：参数、范围、每段状态的判定、入库、清理。
 * gen-voice.mjs 接上真正的合成器（微软 Azure 官方语音接口 / Piper）来调用它；
 * tests/unit/voiceRun.test.ts 换成假的合成器和临时目录，演练预演、增量、强制重做、清理、中断恢复这些情况，不碰真实的声包。
 *
 * 合成器的约定（engine.makeVoice）：
 *   async makeVoice({ voice, entries, workDir, jobs, out }) → 做成功的段数
 *     - 每做好一段调一次 out({ entry, file, duration })：file 是整理成游戏里格式的成品，放在 workDir 下（和目标是同一块磁盘）；
 *     - 单段做不了调 out({ entry, error })，继续做后面的；整体做不了（工具不在、模型没下载好）直接抛错。
 *   校验（时长、大小、SHA-256）、替换目标、记账本都由这里做，合成器不用管。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createCatalog } from '../src/core/voice/voice-catalog.mjs';
import { assessVoice, expectedOf, fileState, LedgerError, loadLedger, RECORD, STATUS_LABEL } from './voice-ledger.mjs';
import { createVoiceStore } from './voice-store.mjs';
import { voiceParams, voiceSignature } from './voices.mjs';

/** 一次要生成的段数超过这个数、又没加 --yes 时不往下做（防的是改错了一个参数就整套重做） */
export const CONFIRM_AFTER = 50;
/** 每做完这么多段把账本写一次盘 */
export const FLUSH_EVERY = 100;
/** 成品至少要有这么多字节、这么长，否则算做坏了 */
export const MIN_BYTES = 1500;
export const MIN_SECONDS = 0.25;

const USAGE = `用法（在 game-client/ 下）：
  npm run voice                                     安全增量（默认主声音 maisie）：只补缺的、重做过期的；没有变化就什么都不做
  npm run voice -- cori-bright --only-missing       兼容旧入口，和上面一样（指定另一套声音）
  npm run voice -- cori-bright --dry-run            只读预演：列出要生成、过期、未验证、孤儿，不联网、不合成、不写任何文件
  npm run voice -- cori-bright --scene home --feature wall-clock          只处理这一处功能的片段（被共用的只生成一次）
  npm run voice -- cori-bright --scene home --feature wall-clock --force  这一处全部重做
  npm run voice -- cori-bright --tier 1             只看第一批发行的片段
  npm run voice -- --ids <清单> --dry-run            只处理清单里的片段（每行一个片段 id，空行和 # 开头的注释不算）
  npm run voice -- --ids <清单> --force              把清单里的片段全部重做（比如把上游悄悄换过声音的那一批换回来）
  npm run voice -- --prune --dry-run                只列出无引用的废弃文件；--prune --yes 才删除（单独的清理，不跟着生成走）
  选项：--jobs <n> 并行数（默认 4）；--yes 确认一次生成很多段或整包重做；--limit <n> 最多生成这么多段（试跑用）；
        --new-ledger 旧的生成账本作废（只在账本丢了、又恢复不了的时候用）；--help 看完整说明`;

class UsageError extends Error {}

/** 解析命令行参数。参数用错了返回 { error }，否则返回各项设置 */
export function parseArgs(argv, voices) {
  const has = (name) => argv.includes(name);
  const valueAfter = (name) => {
    const at = argv.indexOf(name);
    return at < 0 ? undefined : argv[at + 1];
  };
  const needValue = (name) => {
    const value = valueAfter(name);
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${name} 后面要跟一个值。`);
    return value;
  };
  try {
    if (has('--help') || has('-h')) return { help: true };
    const force = has('--force');
    const prune = has('--prune');
    const yes = has('--yes');
    const tier = has('--tier') ? Number(needValue('--tier')) : 0;
    const limit = has('--limit') ? Number(needValue('--limit')) : Infinity;
    const scene = has('--scene') ? needValue('--scene') : undefined;
    const feature = has('--feature') ? needValue('--feature') : undefined;
    const idsFile = has('--ids') ? needValue('--ids') : undefined;
    if (tier !== 0 && tier !== 1 && tier !== 2) throw new UsageError('--tier 只能是 1 或 2。');
    if (has('--limit') && (!Number.isInteger(limit) || limit < 1)) throw new UsageError('--limit 要是正整数。');
    // --ids 自己就是范围：不和按场景 / 功能 / 批次的筛选、清理一起用
    if (idsFile !== undefined && (scene || feature || tier || prune)) throw new UsageError('--ids 是一份片段清单，不和 --scene / --feature / --tier / --prune 一起用。');
    if (feature && !scene) throw new UsageError('按功能筛选时要同时给场景：--scene <场景> --feature <功能>。');
    if (prune && (force || scene || tier || has('--new-ledger') || limit !== Infinity)) {
      throw new UsageError('--prune 是单独的清理操作，不和 --force / --scene / --feature / --tier / --limit / --new-ledger 一起用。');
    }
    if (force && !yes && !scene && !tier && idsFile === undefined) throw new UsageError('--force 重做整套声音要先给范围（--scene / --feature / --tier / --ids），或者加 --yes 确认。');
    // --only-missing 是兼容旧入口的开关：现在默认就是增量，带着它和不带一样
    const optionValues = new Set(['--tier', '--jobs', '--scene', '--feature', '--limit', '--ids']);
    const wanted = argv.filter((arg, index) => !arg.startsWith('--') && !optionValues.has(argv[index - 1]));
    const selected = wanted.length ? voices.filter((voice) => wanted.includes(voice.id)) : voices.filter((voice) => voice.role === 'main');
    if (!selected.length) throw new UsageError(`没有这样的声音：${wanted.join(' ')}（可选：${voices.map((voice) => voice.id).join(' / ')}）`);
    const dryRun = has('--dry-run');
    const locked = selected.find((voice) => !voice.generate && !force);
    // 预演不生成任何东西，所以旧声音也可以预演
    if (locked && !dryRun) throw new UsageError(`${locked.id} 是旧声音，已经不再补新片段；确实要生成的话加 --force`);
    const jobs = Math.max(1, Math.min(8, has('--jobs') ? Number(needValue('--jobs')) || 4 : 4));
    return { dryRun, force, prune, yes, newLedger: has('--new-ledger'), tier, limit, scene, feature, idsFile, jobs, voices: selected };
  } catch (error) {
    if (error instanceof UsageError) return { error: error.message };
    throw error;
  }
}

const firstLine = (text) => String(text).split('\n')[0];

/**
 * 跑一次。paths：{ cacheDir, ledgerDir, voiceRoot, contentDir, gameDir }（见 gen-voice.mjs）；
 * rebuildManifest()：重建素材清单，返回退出码；tracked(voiceId, clipId)：这个文件在 git 里有没有记录（清理时只删有的）。
 * 返回退出码：0 = 正常；1 = 有片段没生成成功、有需要先确认的规模、或被别的进程占着；2 = 参数不对。
 */
export async function runVoice({ argv, paths, engine, voices, rebuildManifest, tracked, log = console.log, error = console.error, store: injectedStore, pid = process.pid, isAlive }) {
  const args = parseArgs(argv, voices);
  if (args.error) {
    error(args.error);
    error(USAGE);
    return 2;
  }
  if (args.help) {
    log(USAGE);
    return 0;
  }
  const { cacheDir, ledgerDir, voiceRoot, contentDir, gameDir } = paths;
  const readContent = (name) => JSON.parse(readFileSync(join(contentDir, `${name}.json`), 'utf8'));
  const raw = {
    items: readContent('items'), skills: readContent('skills'), recipes: readContent('recipes'), npcs: readContent('npcs'),
    economy: readContent('economy'), scenes: readContent('scenes'), quests: readContent('quests'),
  };
  let catalog;
  try {
    catalog = createCatalog(raw);
  } catch (failure) {
    // 两个不同的内容抢同一个片段 id、同一段英文有两种写法……在生成任何东西之前就停下来
    error(`语音目录建不起来，什么都没有生成：\n${failure.message}`);
    return 2;
  }
  let scope;
  try {
    scope = catalog.scope(args.scene || args.feature ? { scene: args.scene, feature: args.feature } : {});
  } catch (failure) {
    error(failure.message);
    return 2;
  }
  const entryOf = new Map(catalog.entries.map((entry) => [entry.id, entry]));
  const allIds = new Set(entryOf.keys());
  let ids = scope.clips.filter((id) => !args.tier || entryOf.get(id).tier === args.tier);
  if (!ids.length) {
    error(`这个范围里没有片段：${args.scene ?? '*'}/${args.feature ?? '*'}${args.tier ? `，第 ${args.tier} 批` : ''}。`);
    return 2;
  }
  /** 每个片段被几处功能用到：共用的物理资源只有一份 */
  const usersOf = new Map();
  for (const speech of catalog.speeches) {
    for (const clipId of speech.clips) usersOf.set(clipId, (usersOf.get(clipId) ?? new Set()).add(`${speech.scene}/${speech.feature}`));
  }
  const sharedCount = (list) => list.filter((id) => (usersOf.get(id)?.size ?? 0) > 1).length;
  // --ids：范围改成清单里的片段，上面按场景 / 批次筛出来的不算了
  if (args.idsFile) {
    let listed;
    try {
      listed = readFileSync(args.idsFile, 'utf8');
    } catch (failure) {
      error(`读不了片段清单 ${args.idsFile}：${firstLine(failure.message)}`);
      return 2;
    }
    // 每行一个片段 id；空行和 # 开头的注释不算，重复的只算一次
    const wanted = [...new Set(listed.replace(/^\uFEFF/, '').split(/\r?\n/).map((line) => line.replace(/#.*$/, '').trim()).filter(Boolean))];
    if (!wanted.length) {
      error(`片段清单 ${args.idsFile} 里没有片段 id（每行一个）。`);
      return 2;
    }
    const unknown = wanted.filter((id) => !allIds.has(id));
    if (unknown.length) {
      error(`片段清单 ${args.idsFile} 里有 ${unknown.length} 个片段不在语音目录里：${unknown.slice(0, 10).join('、')}${unknown.length > 10 ? ' …' : ''}`);
      return 2;
    }
    ids = wanted;
  }
  const store = injectedStore ?? createVoiceStore({ cacheDir, ledgerDir, voiceRoot, pid, isAlive });
  /** 只读地拿一套声音的账本（预演、清理计划用）；真做的时候走 store.open()，它会加锁 */
  const peekLedger = (voice) => {
    try {
      return { ledger: loadLedger(join(ledgerDir, `${voice.id}.json`), `生成账本 voice-ledger/${voice.id}.json`), problem: '' };
    } catch (failure) {
      if (!(failure instanceof LedgerError)) throw failure;
      return { ledger: null, problem: failure.message };
    }
  };
  log(`语音目录：${catalog.entries.length} 段（第一批发行的 ${catalog.entries.filter((entry) => entry.tier === 1).length} 段），本次范围：${ids.length} 段${args.idsFile ? `（清单 ${args.idsFile}）` : args.scene ? `（${args.scene}${args.feature ? ` / ${args.feature}` : ''}）` : ''}${args.tier ? `，第 ${args.tier} 批` : ''}。`);

  // ── 清理：只动「git 里有记录、语音目录里已经没有」的文件 ──
  if (args.prune) {
    const isTracked = tracked ?? ((voiceId, clipId) => {
      try {
        const listed = execFileSync('git', ['ls-files', '--', `public/assets/audio/voice/${voiceId}/${clipId}.mp3`], { cwd: gameDir, encoding: 'utf8' });
        return listed.trim() !== '';
      } catch {
        // 不在 git 仓库里：按「没入库的本地文件」处理，不删
        return false;
      }
    });
    let planned = 0;
    let kept = 0;
    let removed = 0;
    let blocked = 0;
    for (const voice of args.voices) {
      const orphans = store.orphans(voice.id, allIds);
      if (!orphans.length) {
        log(`${voice.id}：没有废弃文件。`);
        continue;
      }
      const { ledger, problem } = peekLedger(voice);
      const removable = orphans.filter((clipId) => isTracked(voice.id, clipId));
      planned += removable.length;
      kept += orphans.length - removable.length;
      for (const clipId of orphans) {
        const record = ledger?.clips[clipId];
        log(`  ${voice.id}/${clipId}.mp3：${record ? `语音目录里已经没有这个片段（账本来源 ${record[RECORD.provenance]}）` : '不在语音目录里，也没有生成记录'}；${isTracked(voice.id, clipId) ? 'git 里有记录' : '没入库的本地文件，不清理'}`);
      }
      if (removable.length && problem) {
        blocked += removable.length;
        log(`  ${voice.id}：账本读不出来，不清理（${problem}）`);
      } else if (removable.length && !args.dryRun) {
        if (!args.yes) {
          log(`  ${voice.id}：没有加 --yes，只列出、不删除。`);
          continue;
        }
        const session = store.open(voice.id, voice);
        try {
          session.remove(removable);
        } finally {
          session.close();
        }
        removed += removable.length;
      }
    }
    log(`清理：可删 ${planned} 个${blocked ? `（其中 ${blocked} 个因为账本读不出来没删）` : ''}，没入库的本地文件 ${kept} 个不动；${args.dryRun ? '预演，没有删除任何文件。' : removed ? `已删除 ${removed} 个。` : '没有删除任何文件。'}`);
    if (removed && !args.dryRun && rebuildManifest() !== 0) blocked += 1;
    return blocked ? 1 : 0;
  }

  // ── 生成 ──
  let staged = 0;
  let failures = 0;
  /** 打不开账本、整套都没处理的声音数：全都打不开时账本有问题，不去重建清单（它也读不出来） */
  let blocked = 0;
  for (const voice of args.voices) {
    const started = Date.now();
    const signature = voiceSignature(voice);
    const params = voiceParams(voice);
    // 预演不加锁、不建会话；真做的时候 store.open() 会加锁、核对上次替换到一半的片段
    let session = { ...peekLedger(voice), close() {} };
    if (!args.dryRun) {
      try {
        session = store.open(voice.id, voice, { freshLedger: args.newLedger, log: (line) => log(line) });
      } catch (failure) {
        failures += 1;
        blocked += 1;
        log(`${voice.id}：不处理。${failure.message}`);
        continue;
      }
    }
    try {
      const { ledger, problem } = session;
      const { states, orphans, renamed } = assessVoice({ voice, catalog: catalog.entries, ledger, voiceRoot, manifestAssets: [] });
      const of = (state) => ids.filter((id) => states.get(id) === state);
      const count = Object.fromEntries(['ready', 'missing', 'stale', 'corrupt', 'unverified'].map((state) => [state, of(state).length]));
      // 要生成的：缺的、过期的、损坏的；--force 时连未验证的和保留的一起重做
      let todo = [...of('missing'), ...of('stale'), ...of('corrupt'), ...(args.force ? [...of('unverified'), ...of('ready')] : [])];
      // 第一批发行的片段排在第二批（双色花束、两份甜品这类）前面：中途断了，先做完的是各处都会读到的
      todo.sort((a, b) => entryOf.get(a).tier - entryOf.get(b).tier || (a < b ? -1 : 1));
      log(
        `${voice.id}（${voice.label}）：范围 ${ids.length} 段 —— ${STATUS_LABEL.ready} ${count.ready}、复用 ${sharedCount(ids)}、${STATUS_LABEL.missing} ${count.missing}、` +
        `${STATUS_LABEL.stale} ${count.stale}、${STATUS_LABEL.corrupt} ${count.corrupt}、${STATUS_LABEL.unverified} ${count.unverified}、孤儿 ${orphans.length}、重命名 ${renamed.length}、删除 0。`,
      );
      const preview = (list, show) => `${list.slice(0, 10).map(show).join('、')}${list.length > 10 ? ' …' : ''}`;
      // 预演不建会话，账本读不出来时这里只报告；真做的时候 store.open() 已经带着原因拒绝了
      if (problem) log(`  账本读不出来，这套声音的全部按「未验证」算：${problem}`);
      if (renamed.length) log(`  疑似改名（合成文本相同、片段 id 变了；已有的音频没有被改名，缺的那一段要重新生成）：${preview(renamed, (r) => `${r.from} → ${r.to}`)}`);
      if (orphans.length) log(`  孤儿 ${orphans.length} 个（语音目录里已经没有的旧文件，原样保留；要删用 --prune）：${preview(orphans, (id) => id)}`);
      if (!args.force && count.unverified) log(`  未验证 ${count.unverified} 段：有文件、账本里没有可信的记录，原样保留、不认领（确实要重做就加 --force）。`);
      if (todo.length > args.limit) {
        log(`  --limit ${args.limit}：这次只做前 ${args.limit} 段。`);
        todo = todo.slice(0, args.limit);
      }
      if (args.dryRun) {
        log(`  预演：要生成 ${todo.length} 段${todo.length ? `：${preview(todo, (id) => id)}` : ''}。没有写任何文件。`);
        continue;
      }
      if (!todo.length) {
        log('  没有要生成的。');
        continue;
      }
      if (todo.length > CONFIRM_AFTER && !args.yes && !args.force) {
        failures += 1;
        log(`  这次要生成 ${todo.length} 段，超过 ${CONFIRM_AFTER} 段，先不做。用 --dry-run 看清楚是哪些段，确认范围和声音的参数（音调、语速、工具版本）都没弄错，再加 --yes。`);
        continue;
      }
      const entries = todo.map((id) => entryOf.get(id));
      let made = 0;
      let bytes = 0;
      let sinceFlush = 0;
      const workDir = join(cacheDir, `voice-work/run-${pid}`);
      /** 合成器交回一段成品：核对后入库。做坏的只清这一个临时文件，目标位置原来的音频不动 */
      const accept = (result) => {
        const { entry } = result;
        if (result.error) {
          log(`  失败 ${entry.id}（${entry.text}）：${firstLine(result.error.message)}`);
          return;
        }
        try {
          const file = fileState(result.file);
          if (!file || file.bytes < MIN_BYTES || !(result.duration >= MIN_SECONDS)) throw new Error(`生成出来的音频太短（${Number(result.duration).toFixed(2)} 秒）`);
          const expected = expectedOf(entry);
          // 账本记的是事实：这段文件实际是用哪段文本、哪套参数生成的，成品的字节数和 SHA-256 是多少
          session.stage({
            clipId: entry.id,
            staged: result.file,
            record: ['generated', expected.textSha, file.sha256, file.bytes, result.duration, expected.textFnv, signature],
            generation: signature,
            params,
          });
          made += 1;
          staged += 1;
          bytes += file.bytes;
        } catch (failure) {
          log(`  失败 ${entry.id}（${entry.text}）：${firstLine(failure.message)}`);
        } finally {
          rmSync(result.file, { force: true });
        }
        if (++sinceFlush >= FLUSH_EVERY) {
          session.flush();
          sinceFlush = 0;
        }
      };
      try {
        await engine.makeVoice({ voice, entries, workDir, jobs: args.jobs, out: accept, log });
      } catch (failure) {
        // 合成器整体失败（工具不在 PATH、模型没下载好）：已有的文件不动，直接报告
        log(`  合成失败：${firstLine(failure.message)}`);
      } finally {
        // 这次运行的临时产物（合成出来的原始音频、没交回去的半成品）只清自己的；已经入库的文件早就不在这里了
        rmSync(workDir, { recursive: true, force: true });
      }
      session.flush();
      const failed = entries.length - made;
      failures += failed;
      log(`${voice.id}：新做 ${made} 段共 ${(bytes / 1024).toFixed(0)} KB，用时 ${((Date.now() - started) / 1000).toFixed(0)} 秒${failed ? `，没有做成功 ${failed} 段` : ''}。`);
    } finally {
      session.close();
    }
  }
  // 素材清单跟着账本走：只有账本核对过的片段才进清单。预演什么都不写；选中的声音全都因为账本打不开时也不重建（清单脚本同样读不出账本）
  const manifestFailed = !args.dryRun && blocked < args.voices.length && rebuildManifest() !== 0;
  if (manifestFailed) failures += 1;
  log(
    args.dryRun ? '预演结束：没有写任何文件。'
      : manifestFailed ? '素材清单没有重建成功（做好的音频已经记在生成账本里，不用重做），请手动运行 npm run manifest。'
        : blocked && failures === blocked ? '没有处理任何声音，见上面的原因。'
          : failures ? `有 ${failures} 段没有成功，见上面的说明。`
            : staged ? `完成：新做 ${staged} 段，素材清单已重建。` : '完成：没有需要生成的，素材清单已核对。',
  );
  return failures ? 1 : 0;
}
