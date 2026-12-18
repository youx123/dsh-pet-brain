/**
 * dsh-pet-brain —— 宿主半侧（Cordis 插件）
 *
 * 定位：一只**有大脑**的桌宠。大脑就是 dsh-shared-brain：
 *   - 人设：读它当前的 persona（persona.json）
 *   - 心情：读它按会话维护的情绪状态（emotion.json），按档位驱动动作
 *   - 记忆：读 memory.json，按老大这句话做相关性召回，**每轮重新拼 system prompt**
 *
 * 它不 import 共享大脑的代码（对方 exports 只有整个 apply 入口，import 会执行副作用），
 * 只读它落盘的状态文件；文件缺失时降级成"没有大脑的普通桌宠"，不崩。
 *
 * 路由（前缀 /pet-brain，仅 loopback）：
 *   GET  /pet-brain/config        动画池 / 尺寸 / 轮询间隔
 *   GET  /pet-brain/state         当前心情 + 人设 + 建议动作（前端 1s 轮询）
 *   POST /pet-brain/chat          { text, history? } → { reply, mood, ... }
 *   GET  /pet-brain/anim/<名>.webm 动画素材（白名单，防路径穿越）
 */
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { writeJsonAtomic } from './atomic.js';
import { petToken, tokenMatches } from './token.js';

import {
  DIM_KEYS,
  DIM_LABELS,
  bottomline,
  buildSystem,
  cleanReply,
  bandOf,
  currentPersona,
  dshHome,
  moodAction,
  pickMood,
  readShared,
  recallMemories,
  recentMemories,
  voiceStyle,
} from './brain.js';
import { expandHits } from './graph-recall.js';
// 2026-11-11：心情→动作的映射抽成纯模块，能单独测（见 lib/mood-anim.js）。
// 2026-11-24：BAND_ACTIONS 也要在这里 import —— 文件末尾那句 `export { BAND_ACTIONS } from`
// 只是转发导出，不会在本模块作用域建绑定，config 路由引用它会直接 ReferenceError（500）。
import { BAND_ACTIONS, actionPool, moodSignature } from './mood-anim.js';
// 2026-11-11：心情快照可能是好几天前的（情绪判定有额度）。过期就别再照着演。
import { effectiveMood } from './mood-fresh.js';
import { appendChatLog, lastUserText, noteFollowAttempt, readChatLog, readHostFollow, recentSpeech, writeHostFollow } from './chatlog.js';
import { getUsage } from './usage.js';
import { rememberChat } from './remember.js';
import { freshMemoryEntries } from './memory-watch.js';
import { desktopStatus, startDesktop, stopDesktop } from './desktop.js';
import { recentErrors, renderErrorHint } from './work-state.js';
// 2026-11-13：桌宠说话要真出声。共享大脑里的音色参数以前只写进提示词，从来没合成过。
import { speak, speechParams, ttsStatus } from './tts.js';
import {
  PET_SESSION_KEY,
  decideProactive,
  historyOf,
  hostPulse,
  hostBusy,
  inTimeWindow,
  proposeEmoji,
  randomizeInterval,
  rememberTopic,
  rollDay,
  saveHistory,
  windowEndOf,
  TONE_HINTS,
  refreshHostPulse,
} from './proactive.js';

const ROUTE_PREFIX = '/pet-brain';
const TAG = '[dsh-pet-brain]';
const HERE = fileURLToPath(new URL('.', import.meta.url));
const WEBM_DIR = join(HERE, '..', 'assets', 'webm');

/** 前端轮询间隔（ms）：心情变化不算高频，2s 足够，省得每秒读盘 */
const POLL_MS = 2000;
/** 聊天单次超时（ms） */
const CHAT_TIMEOUT_MS = 60_000;
/** 一次请求最多带几轮历史 */
const MAX_HISTORY = 8;
/** 桌宠默认宽度（px，1620 视口下约 1/4 屏宽） */
const PET_SIZE = 462;
/** 桌宠那个"看得见"的会话叫什么名字（改名失败不影响用） */
const PET_SESSION_TITLE = '桌宠 · 小深';
/** 通过真实会话问一句，最多等多久（会话要跑工具，比直连 LLM 慢） */
const SESSION_REPLY_TIMEOUT_MS = 90 * 1000;

/**
 * 桌宠自己的主动互动节奏。
 *
 * 为什么跟共享大脑主会话不一样：
 *   - 主会话那套 `maxPerDay: 3` 是防"在对话里刷屏"的；
 *     桌宠是桌面角落的一只小东西，可以说得比 3 句多。
 *   - 但也不能没有上限：`maxPerDay: 0` 在 decideProactive 里的真实语义是
 *     **不限量**（不是"一天 0 句"），实测会到 43~61 句/天，一整天在角落里叨叨。
 *   - 取 12：09:00-23:00 摊下来大约一小时一句，加上跟着共享大脑接的茬，
 *     一天十几句 —— 有存在感但不吵。
 */
const PET_PACING = {
  quietPeriodMs: 20 * 60 * 1000,
  maxPerDay: 12,
};

/**
 * 跟随共享大脑主会话开口的节拍。
 *
 * 共享大脑在主会话里主动搭话，桌宠这边要跟着冒个泡 —— 老大在主界面看到它
 * 说话，回头看桌宠一声不吭，就等于两边没连上。
 *
 * 但"跟着接"不能只看时间窗：
 *   - 只看时间窗（原来 3 分钟）→ 共享大脑今天额度用完、隔一小时才说一句，
 *     桌宠永远等不到那个窗口，看着就是"没联动"。
 *   - 不记水位线 → 每次轮询都接一遍，屏幕上全是话。
 * 所以这里两样都要：窗口放宽到 15 分钟，另外用 host-follow.json 记下
 * "哪一条已经接过"。
 */
const PET_HOST_FOLLOW_WINDOW_MS = 15 * 60 * 1000;
/** 跟随共享大脑时的最小间隔：别主会话说一句、桌宠就跟着说一句，那样更吵。 */
const PET_FOLLOW_GAP_MS = 45 * 1000;

/**
 * 桌面助手的「用户意愿」标记。
 *
 * 老大要的是两件不同的事：
 *   1. 正常重启客户端/宿主之后，它应该还在；
 *   2. 自己点了「关掉桌面助手」，下次别再自己爬回来。
 * 所以落一个 closedByUser 来区分：只有用户主动关过，才不自动拉起。
 */
const desktopPrefsFile = () => join(dshHome(), 'dsh-pet-brain', 'desktop.json');

function desktopPrefs() {
  try {
    const j = JSON.parse(readFileSync(desktopPrefsFile(), 'utf8'));
    return { closedByUser: j?.closedByUser === true, closedAt: Number(j?.closedAt) || 0 };
  } catch {
    return { closedByUser: false, closedAt: 0 };
  }
}

function saveDesktopPrefs(next) {
  try {
    const merged = { ...desktopPrefs(), ...next };
    writeJsonAtomic(desktopPrefsFile(), merged, { pretty: true });
    return merged;
  } catch (e) {
    console.warn(`${TAG} 写 desktop.json 失败：${e?.message || e}`);
    return null;
  }
}

/*
 * 2026-12-18：语音 / 安静点开关改由宿主统一存。
 *
 * 之前桌面端（file:// origin）和 DSH 页里的挂件（http origin）各写各的
 * localStorage，两个开关互不相通：在桌面宠物上点了「只显示文字」，隐藏的
 * 挂件照样按自己的开关出声。现在以宿主为准，文件在
 * $DSH_HOME/dsh-pet-brain/prefs.json；还没设置过时值是 null，各端拿本地
 * 已有的值 seed 一次，避免升级后把用户刚关掉的语音又翻回来。
 */
const petPrefsFile = () => join(dshHome(), 'dsh-pet-brain', 'prefs.json');

function readPrefs() {
  try {
    const j = JSON.parse(readFileSync(petPrefsFile(), 'utf8'));
    const pick = (v) => (v === true ? true : v === false ? false : null);
    const rev = Number.isFinite(j?.rev) ? j.rev : 0;
    return { voiceOn: pick(j?.voiceOn), quiet: pick(j?.quiet), rev };
  } catch {
    return { voiceOn: null, quiet: null, rev: 0 };
  }
}

function savePrefs(next, { seed = false } = {}) {
  const cur = readPrefs();
  const patch = {};
  if (seed) {
    if (cur.voiceOn === null && typeof next.voiceOn === 'boolean') patch.voiceOn = next.voiceOn;
    if (cur.quiet === null && typeof next.quiet === 'boolean') patch.quiet = next.quiet;
  } else {
    if (typeof next.voiceOn === 'boolean') patch.voiceOn = next.voiceOn;
    if (typeof next.quiet === 'boolean') patch.quiet = next.quiet;
  }
  if (Object.keys(patch).length === 0) return cur;
  // rev 单调递增：多端同时改时，轮询拿到的旧快照不能把刚点的开关弹回去
  const merged = { ...cur, ...patch, rev: cur.rev + 1 };
  try {
    writeJsonAtomic(petPrefsFile(), merged, { pretty: true });
    return merged;
  } catch (e) {
    console.warn(`${TAG} 写 prefs.json 失败：${e?.message || e}`);
    return cur;
  }
}

/*
 * 2026-11-11：心情档位 / 七维强度 / 两维组合这三层映射，连同
 * rankedDims / moodSignature / actionPool，全部搬到 lib/mood-anim.js。
 * 那边是纯逻辑，能单独跑测试；这边只 import 一个 actionPool 用。
 */

/** 已打包的动画池（按用途分组；名字必须是 assets/webm 下的真实文件名） */
const ANIMATIONS = {
  idle: '待机呼吸休闲',
  turn: '东张西望',
  drag: '被鼠标拖拽悬空反馈',
  click: ['点击回应-开心跃动', '点击回应-元气挥手', '点击回应-害羞惊讶', '点击回应-傲娇生气', '点击回应-挠痒咯咯笑'],
  small: [
    '悠闲哼歌',
    '超大伸懒腰',
    '哈欠连天',
    '写代码',
    '鲸鱼吐泡泡特效',
    '撸猫',
    '照镜子',
    '摇扇纳凉',
    '吹气球',
    '踢毽子',
    '螃蟹走路',
    '原地漂浮踏步',
    '三球抛接',
    '原地敲击桌面互动',
    '侧身急躁跑',
  ],
  eat: ['吃白饭', '吃糖葫芦', '吃冰淇淋融化', '吃饭·碗饭', '吃饭团', '期待开饭'],
  sleep: ['原地小憩沉眠', '睡觉-开始', '睡觉-循环', '睡觉-起来'],
  /**
   * 走位用的动作。素材本身全是原地动画，"从 A 走到 B" 靠主进程按动画
   * 播放时间插值位移（照抄上游 dsh-pet 的 motion/walk.ts）。
   * 侧身急躁跑 画面里自带一段横向位移，放这儿会跟窗口位移打架，
   * 所以只当情绪动作用（在 small 组里），不当走位动作。
   */
  walk: ['开心小跑', '螃蟹走路', '原地漂浮踏步'],
  thinking: '工作状态-思考冒泡',
  working: '工作状态-忙碌点按',
  success: ['工作状态-雀跃庆祝', '放烟花', '轻快摇摆舞'],
  error: '工作状态-垂头叹气冒汗',
  gift: '拆礼物',
  surprise: '被吓一跳',
  whale: ['蓝鲸现世', '用鲸鱼尾巴拍打地面', '鲸鱼吐泡泡特效'],
};

/** 启动时扫一次素材目录：既做 /config 的清单，也做 /anim 的白名单 */
function listAnimations() {
  const names = new Set();
  for (const value of Object.values(ANIMATIONS)) {
    for (const n of Array.isArray(value) ? value : [value]) names.add(n);
  }
  const available = new Set();
  try {
    for (const f of readdirSync(WEBM_DIR)) {
      if (f.toLowerCase().endsWith('.webm')) available.add(f.slice(0, -5));
    }
  } catch (e) {
    console.warn(`${TAG} 素材目录读不到：${WEBM_DIR}（${e instanceof Error ? e.message : String(e)}）`);
  }
  for (const n of names) {
    if (!available.has(n)) console.warn(`${TAG} 缺少动画素材：${n}.webm`);
  }
  return available;
}

/**
 * 往素材白名单里补扫一遍目录。
 * 素材可能在插件启动之后才被拷进来（上游更新、用户自己换素材），
 * 启动时扫的名单认不出来时补扫一次，省得每次都要重启宿主。
 */
function rescanAnimations(target) {
  try {
    for (const f of readdirSync(WEBM_DIR)) {
      if (f.toLowerCase().endsWith('.webm')) target.add(f.slice(0, -5));
    }
  } catch (e) {
    console.warn(`${TAG} 素材目录读不到：${WEBM_DIR}（${e instanceof Error ? e.message : String(e)}）`);
  }
  return target;
}

// ---------------------------------------------------------------------------
// LLM
// ---------------------------------------------------------------------------

/** 懒加载宿主提供的 dsh-llm 模块（拿不到就降级成宽松拍平，不让插件加载失败） */
let llmKit;
async function loadLlmKit() {
  if (llmKit !== undefined) return llmKit;
  try {
    const m = await import('@deepseek-ai/dsh-llm');
    llmKit = {
      BlockAssembler: m.BlockAssembler,
      createUserMessage: m.createUserMessage,
      createAssistantMessage: m.createAssistantMessage,
    };
    if (typeof m.BlockAssembler !== 'function' || typeof m.createUserMessage !== 'function') llmKit = null;
  } catch (e) {
    console.warn(`${TAG} dsh-llm 不可用，改用宽松解析：${e instanceof Error ? e.message : String(e)}`);
    llmKit = null;
  }
  return llmKit;
}

/** 宽松拍平：拿不到 BlockAssembler 时，从 chunk 里尽量抠出正文 */
function looseText(chunks) {
  let out = '';
  for (const c of chunks) {
    if (typeof c === 'string') {
      out += c;
      continue;
    }
    if (!c || typeof c !== 'object') continue;
    const d = c.delta;
    if (d && typeof d === 'object' && typeof d.text === 'string') {
      out += d.text;
      continue;
    }
    if (typeof c.text === 'string' && (c.type === 'text' || c.type === 'text-delta' || c.type === undefined)) {
      out += c.text;
    }
  }
  return out.trim();
}

/**
 * 跑一次桌宠对话。
 * @param {object} ctx 宿主上下文
 * @param {string} system 本轮 system prompt（人设+心情+召回记忆）
 * @param {{role:'user'|'assistant',content:string}[]} history
 * @param {string} userText
 */
async function generateChat(ctx, system, history, userText) {
  const llm = ctx.llm;
  if (!llm || typeof llm.stream !== 'function') {
    return { ok: false, message: 'LLM 服务不可用' };
  }
  const sel = ctx.agentDefaultModel?.currentSelection?.();
  if (!sel || !sel.provider || !sel.model) {
    return { ok: false, message: '当前对话未配置模型' };
  }
  const kit = await loadLlmKit();
  const messages = [];
  for (const m of history) {
    if (!m || typeof m.content !== 'string' || m.content.trim() === '') continue;
    if (kit) {
      messages.push(
        m.role === 'user'
          ? kit.createUserMessage({ content: [{ type: 'text', text: m.content }], source: { kind: 'user' } })
          : kit.createAssistantMessage({
              content: [{ type: 'text', text: m.content }],
              source: { provider: sel.provider, model: sel.model },
            }),
      );
    } else {
      messages.push({ role: m.role, content: [{ type: 'text', text: m.content }] });
    }
  }
  if (kit) {
    messages.push(kit.createUserMessage({ content: [{ type: 'text', text: userText }], source: { kind: 'user' } }));
  } else {
    messages.push({ role: 'user', content: [{ type: 'text', text: userText }] });
  }

  const options = {
    provider: sel.provider,
    model: sel.model,
    // 独立调用身份：桌宠聊天不写进主会话，但 dsh-llm 要求带一个 sessionId
    sessionId: 'pet-brain',
    messages,
    system,
    temperature: 1,
    signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
  };

  const collected = [];
  try {
    for await (const chunk of llm.stream(options)) collected.push(chunk);
  } catch (e) {
    // 原始异常只进日志：它会带 base URL、模型名、有时还有凭据片段，
    // 而 out.message 会一路被回给 /speak、/chat 的调用方。
    console.warn(`${TAG} 生成失败：${e instanceof Error ? e.message : String(e)}`);
    return { ok: false, message: '语言模型没接上，等会儿再试' };
  }

  if (kit) {
    const assembler = new kit.BlockAssembler();
    for (const c of collected) assembler.push(c);
    const text = assembler
      .blocks()
      .filter((b) => b && b.type === 'text')
      .map((b) => (typeof b.text === 'string' ? b.text : ''))
      .join('')
      .trim();
    if (text === '') return { ok: false, message: '模型未返回文本' };
    return { ok: true, text };
  }
  const text = looseText(collected);
  if (text === '') return { ok: false, message: '模型未返回文本' };
  return { ok: true, text };
}

// ---------------------------------------------------------------------------
// HTTP 工具
// ---------------------------------------------------------------------------

function isLoopback(req) {
  const addr = req.socket?.remoteAddress ?? '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/**
 * 桌面助手（独立 Electron 进程）用 file:// 页面 fetch 这些端点，属于跨源请求，
 * 必须回 CORS 头，否则 helper 里一个请求都发不出去。
 *
 * 但**不能**回 `*`：那等于把 /pet-brain/* 交给任意网页（跨源读 state 就是读人设、记忆、
 * 会话 id；POST /speak 还能刷 LLM 生成）。所以：
 *   - 回显请求自己的 Origin（不是 `*`），并 vary: origin，免得中间缓存张冠李戴；
 *   - 跨源请求（含 Origin: null 的 file:// 页面）必须带 x-pet-token，见 isCrossOrigin()。
 */
function requestOrigin(req) {
  return String(req.headers?.origin ?? '').trim();
}

function corsFor(req) {
  const origin = requestOrigin(req);
  if (origin === '') return { vary: 'origin' };
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, x-pet-token',
    'access-control-max-age': '600',
    vary: 'origin',
  };
}

/**
 * 是不是"非本页面"发来的请求。
 * - 没有 Origin：curl / 服务端 / 同机脚本 → 当自己人（反正 loopback 已经卡过一道）
 * - Origin: null：file:// 页面（桌面助手就是这种）→ 跨源，要令牌
 * - Origin 的 host 与 Host 头不一致 → 跨源，要令牌
 *
 * 比 host 而不是比完整 URL：客户端可能用 https:// 包着本机端口访问，
 * 也可能走 localhost / 127.0.0.1 两种写法，比 host:port 才不会误杀。
 */
function isCrossOrigin(req, expectedOrigin = '') {
  const origin = requestOrigin(req);
  // 浏览器明确标注跨站（DNS rebinding 页面也可能不发 Origin / 或 Origin 与 Host 被构造成一致）
  const site = String(req.headers?.['sec-fetch-site'] ?? '').toLowerCase();
  if (site === 'cross-site') return true;
  if (origin === '') return false;
  if (origin === 'null') return true;
  const host = String(req.headers?.host ?? '');
  if (!host) return true;
  let o;
  let h;
  try {
    o = new URL(origin);
    h = new URL(`http://${host}`);
  } catch {
    return true;
  }
  // 只认回环主机：恶意域名解析到 127.0.0.1（DNS rebinding）时 Origin/Host 都是那个域名，
  // 以前只比 host 相等就能骗过这一关 —— 拿到 state / 刷 speak。
  const loopbackNames = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
  if (!loopbackNames.has(o.hostname.toLowerCase()) || !loopbackNames.has(h.hostname.toLowerCase())) return true;
  if (o.host !== h.host) return true;
  // 端口要对得上宿主真实监听的 origin（客户端也可能用 https 包着本机端口，不强行比协议）
  if (expectedOrigin) {
    try {
      const e = new URL(expectedOrigin);
      if (e.port && o.port !== e.port) return true;
    } catch {
      /* 没拿到就退回到 loopback+host 比对 */
    }
  }
  return false;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendWebm(res, file) {
  let size;
  try {
    size = statSync(file).size;
  } catch {
    sendJson(res, 404, { ok: false, error: 'not found' });
    return;
  }
  res.writeHead(200, {
    'content-type': 'video/webm',
    'content-length': String(size),
    'cache-control': 'public, max-age=86400',
  });
  const stream = createReadStream(file);
  stream.on('error', () => {
    if (!res.writableEnded) res.destroy();
  });
  stream.pipe(res);
}

// ---------------------------------------------------------------------------
// 插件主体
// ---------------------------------------------------------------------------

export const name = 'pet-brain';
export const inject = [
  'webServer',
  'llm',
  'agentDefaultModel',
  'clientModules',
  'credentials',
  'agents',
  'sessionController',
  'workingDirectory',
  'workspaceRegistry',
];

export function apply(ctx) {
  const available = listAnimations();
  console.log(`${TAG} 已加载，素材 ${available.size} 个，共享大脑目录 ${join(dshHome(), 'storages', 'dsh-shared-brain')}`);

  // 浏览器半侧的自证通道：client 每一步都往这里 ping，
  // 出问题时只要 curl /pet-brain/state 就能看出它卡在哪一步，不必去翻浏览器控制台。
  const diag = { bootAt: Date.now(), pings: [] };

  /*
   * 工作状态：跟着 DSH 的 agent 跑。
   * 老大在忙 → 桌宠切工作动画、别闹；一轮干完 → 弹一句"歇会儿？"。
   * 这是 dsh-pet 的 work-status 那套，我们用宿主事件驱动，比它准。
   */
  const work = { status: 'idle', since: Date.now(), sessionId: '', turns: 0, errors: 0, errorsAt: 0, lastEvent: '' };
  const WORK_ACTIONS = {
    think: '工作状态-思考冒泡',
    busy: '工作状态-忙碌点按',
    done: '工作状态-雀跃庆祝',
    fail: '工作状态-垂头叹气冒汗',
    idle: '工作状态-原地踱步张望',
  };
  const DIM_CN = {
    happy: '开心',
    calm: '踏实',
    sweet: '甜蜜',
    heartache: '心疼',
    worry: '担心',
    sad: '难过',
    jealous: '吃醋',
  };

  // 每个会话各自记一份忙闲，别让 A 会话结束把 B 会话的忙状态顶掉
  const busySessions = new Map();

  ctx.on('api-session/status', (sessionId, running) => {
    const id = String(sessionId ?? 'unknown');
    busySessions.set(id, Boolean(running));
    const anyRunning = [...busySessions.values()].some(Boolean);
    const next = anyRunning ? 'running' : 'idle';
    if (next === work.status) return;
    if (next === 'idle' && work.status === 'running') work.turns += 1;
    work.status = next;
    work.since = Date.now();
    work.sessionId = id;
    work.lastEvent = `status:${next}`;
  });

  ctx.on('agent/error', () => {
    work.errors += 1;
    work.errorsAt = Date.now();
    work.lastEvent = 'error';
  });

  /**
   * 现场问 DSH：现在有 agent 正在跑吗？
   * ctx.agents.list() 返回的 Agent 实例带 status 字段（'running' | 'idle'），
   * 比事件订阅靠谱 —— 事件是 Scoped 的，插件 scope 里收不到别的会话。
   */
  const liveWork = () => {
    try {
      const list = ctx.agents?.list?.() ?? [];
      const running = list.filter((a) => a?.status === 'running');
      return {
        total: list.length,
        running: running.length,
        ids: running.map((a) => String(a?.id ?? '')).slice(0, 6),
      };
    } catch (e) {
      return { total: 0, running: 0, ids: [], error: String(e) };
    }
  };

  /** 忙的时候该做什么动作 */
  const workAction = () => {
    if (work.status !== 'running') return null;
    const secs = (Date.now() - work.since) / 1000;
    if (recentErrors(work) > 0 && secs < 30) return WORK_ACTIONS.fail;
    if (secs < 10) return WORK_ACTIONS.think;
    if (secs < 90) return WORK_ACTIONS.busy;
    return WORK_ACTIONS.idle;
  };

  // 排障：把 DSH 的浏览器模块图 dump 到磁盘，看本包到底有没有被并进 boot graph。
  // 默认不写（每次启动都往包里塞一个 json 没意义），PET_BRAIN_DEBUG=1 才落。
  if (process.env.PET_BRAIN_DEBUG === '1') try {
    const graph = ctx.clientModules?.graph?.() ?? null;
    let clientPath = null;
    try {
      clientPath = ctx.clientModules?.clientPath?.('dsh-pet-brain') ?? null;
    } catch (e) {
      clientPath = `ERR ${String(e)}`;
    }
    writeFileSync(
      join(HERE, '..', 'debug-client-graph.json'),
      JSON.stringify(
        {
          at: Date.now(),
          clientPath,
          entries: graph?.entries?.map((e) => e.id) ?? null,
          batches: graph?.batches?.map((b) => ({ phase: b.phase, n: b.entries?.length, url: b.url })) ?? null,
          mine: graph?.entries?.find((e) => e.id === 'dsh-pet-brain') ?? null,
        },
        null,
        2,
      ),
      'utf8',
    );
    console.log(`${TAG} clientPath = ${clientPath}`);
  } catch (e) {
    try {
      writeFileSync(join(HERE, '..', 'debug-client-graph.json'), JSON.stringify({ error: String(e) }, null, 2));
    } catch {
      /* 排障失败不许影响插件 */
    }
  }

  /**
   * 现场问 DSH：浏览器模块图里还有没有我。
   * apply 那一刻图还没拼好（时序），所以只在有人显式 ?graph=1 问的时候才算。
   */
  const graphProbe = () => {
    try {
      const graph = ctx.clientModules?.graph?.() ?? null;
      const mine = graph?.entries?.find((e) => e.id === 'dsh-pet-brain') ?? null;
      return {
        total: graph?.entries?.length ?? 0,
        mine: mine ? { url: mine.url, rev: mine.rev } : null,
        clientPath: ctx.clientModules?.clientPath?.('dsh-pet-brain') ?? null,
      };
    } catch (e) {
      return { error: String(e) };
    }
  };

  /**
   * 心情视图：冷数据别再显示「说不准」。
   *
   * 2026-11-16 —— 老大报「每次重启情绪就不对」。根子是：重启后心情判定还没跑过，
   * 磁盘上最新一条是几天前的 → effectiveMood 判 cold → unknown → 界面「🐟 说不准」
   * 加七维全零，看着就像心情功能坏了。
   * 冷的时候回落到 moodBase（跟共享大脑的底一个数），档位和数值照常显示，
   * 只把旧的理由、旧的七维抹掉，note 里说明这是底数不是刚判的。
   */
  const moodViewOf = (shared, preferSession) => {
    const view = effectiveMood(pickMood(shared.emotion, preferSession))
    if (!view.cold) return view
    const rawBase = Number(shared.emotion?.config?.moodBase)
    const base = Number.isFinite(rawBase) ? Math.min(100, Math.max(0, Math.round(rawBase))) : 70
    return {
      ...view,
      mood: base,
      unknown: false,
      band: bandOf(base),
      dims: {},
      reason: '',
      cold: true,
      stale: true,
      note: view.unknown
        ? '这一轮还没判过心情，先按平常的心情来。'
        : `${view.note || ''}这一轮还没判过，先按平常的心情来。`,
    }
  }

  /** 读一次大脑快照（不缓存：mtime 缓存已在读盘层做了） */
  const snap = (preferSession) => {
    const shared = readShared();
    // 忙闲判定放在这里顺手做掉：谁在跑、跑多久、这一轮干完了没
    const live = liveWork();
    const next = live.running > 0 ? 'running' : 'idle';
    if (next !== work.status) {
      if (next === 'idle' && work.status === 'running') work.turns += 1;
      work.status = next;
      work.since = Date.now();
      work.lastEvent = `status:${next}`;
    }
    return {
      persona: currentPersona(shared),
      // 2026-11-11：心情快照可能是好几天前的。过期就抹平成中性，
      // 免得桌宠还按两天前的心气演。
      // 2026-11-16：可"中性"在界面上是「说不准 + 七维全零」——老大每次重启
      // 判定还没跑过，撞见的全是这个，看着就像心情功能坏了。
      // 改成冷数据回落到 moodBase（默认 70，跟共享大脑的底一样），
      // 档位和数字都正常显示，只把旧的理由和七维抹掉、note 里说明是旧的。
      mood: moodViewOf(shared, preferSession),
      memory: shared.memory,
      recent: recentMemories(shared.memory, 3),
      voice: voiceStyle(shared.modules),
      agentive: shared.modules?.agentive ?? null,
      // 2026-11-11（P1）：情感条目也带上，decideProactive 的 emotionBias 才有东西可算
      //（以前这里没给，emotionBiasOf 恒为 0，等于白留了那几个参数）。
      emotions: Array.isArray(shared.modules?.emotion?.items) ? shared.modules.emotion.items : [],
      // 共享大脑主会话的开口脉搏：渲染端轮询这个，发现"那边刚说了话、自己还没接"
      // 就去要一句，接上以后由 /speak 把水位线推上去。
      host: { ...hostPulse(), seenAt: Number(readHostFollow().lastSeenAt ?? 0) },
      work: {
        ...liveWork(),
        status: work.status,
        since: work.since,
        turns: work.turns,
        errors: recentErrors(work),
        action: workAction(),
      },
    };
  };

  /**
   * 桌宠这一轮该不该开口 —— 两处端点（/proactive 与 /speak）共用同一套算法，
   * 免得"查询说该说、真去生成时又说不该说"这种前后不一致。
   *
   * 判定顺序：
   *   配置关 / 不在时间窗  → silent
   *   共享大脑主会话刚开过口 → speak（reason='follow-host'）
   *   否则走 decideProactive（安静期、心情、话题轮换）
   */
  const petTurn = (now = Date.now()) => {
    const base = snap();
    const agentive = base.agentive ?? {};
    const hist = rollDay(historyOf(PET_SESSION_KEY), now);
    const moodState = base.mood ? { mood: base.mood.mood, dims: base.mood.dims } : { mood: 70, dims: {} };
    // 情绪阈值这些听共享大脑的（老大在设置页调过就该生效），
    // 但「多久说一句、一天最多几句」是桌宠自己的介质决定的，不让位。
    // 2026-11-11（P1）：以前这里强行把 maxPerDay 写死 12、quietPeriodMs 写死 20 分钟，
    // 老大在共享大脑设置页改的「每天最多几句」对桌宠完全无效 —— 两套节奏各说各的。
    // 现在以共享大脑的配置为准，只留两个兜底：上限不超过 24（再多就成骚扰），
    // 安静期不短于 5 分钟（免得刚说完又开口）。
    const sharedMood = agentive.mood ?? {};
    const sharedMax = Number(sharedMood.maxPerDay);
    // 共享大脑里 0 是「不限量」，桌宠这边不能照抄（实测不限量会到 40~60 句/天）。
    const maxPerDay = Number.isFinite(sharedMax) && sharedMax > 0
      ? Math.min(24, Math.max(1, Math.round(sharedMax)))
      : PET_PACING.maxPerDay;
    const sharedQuiet = Number(sharedMood.quietPeriodMs);
    const quietPeriodMs = Number.isFinite(sharedQuiet) && sharedQuiet > 0
      ? Math.max(5 * 60 * 1000, sharedQuiet)
      : PET_PACING.quietPeriodMs;
    const config = {
      ...PET_PACING,
      ...sharedMood,
      quietPeriodMs,
      maxPerDay,
    };
    // dayEnd 用时间窗收工时刻，不是 23:59 —— 否则额度会被摊进窗口外那一小时（见 windowEndOf）
    const decided = decideProactive({
      moodState,
      history: hist,
      config,
      now,
      dayEnd: windowEndOf(agentive.timeWindow, now),
      emotions: base.emotions ?? [],
    });
    const pulse = hostPulse(now);
    const sinceSelf = Number(hist.lastSpokeAt ?? 0) > 0 ? now - Number(hist.lastSpokeAt) : Infinity;
    // 共享大脑主会话刚开口、而且这一条我还没接过 → 跟着接一句。
    // 光看时间窗不够（窗口外的开口就永远等不到），光不看水位线又会接个没完。
    const seen = readHostFollow();
    const hostAt = Number(pulse.at ?? 0);
    const hostFresh = hostAt > 0 && hostAt > Number(seen.lastSeenAt ?? 0) && now - hostAt < PET_HOST_FOLLOW_WINDOW_MS;
    const follow = hostFresh && sinceSelf > PET_FOLLOW_GAP_MS;
    const enabled = agentive.enabled !== false;
    const inWindow = inTimeWindow(agentive.timeWindow, now);
    // 老大正在跟共享大脑说话（5 分钟内有过对话）→ 桌宠别凑热闹。
    // 2026-11-11：以前只管「自己说过没」，你连着打几轮字它照样蹦一句。
    const busy = hostBusy(pulse);

    const gate = !enabled ? 'disabled' : !inWindow ? 'outside-window' : busy ? 'host-busy' : '';
    const action = gate ? 'silent' : follow ? 'speak' : decided.action;
    const reason = gate || (follow ? 'follow-host' : decided.reason);
    const intervalMs = randomizeInterval(agentive.intervalMs ?? 15 * 60 * 1000);

    return {
      base,
      agentive,
      hist,
      moodState,
      decided,
      pulse,
      enabled,
      inWindow,
      action,
      reason,
      follow,
      sinceSelf,
      intervalMs,
      // 没到点的时候别死等 intervalMs：安静期一过就该能接上话
      retryMs: action === 'speak' ? intervalMs : Math.min(intervalMs, 90 * 1000),
      moodCfg: config,
      host: { at: hostAt, sinceMs: Number.isFinite(pulse.sinceMs) ? pulse.sinceMs : null, seenAt: Number(seen.lastSeenAt ?? 0), fresh: hostFresh, busy },
    };
  };

  // ---- 可监控会话：把桌宠的聊天落进一个真实工作区会话 ----------------------
  /** 会话服务（Cordis 里可能没注入，用 ctx.get 软拿） */
  const sessionApi = () => ctx.get?.('sessionController') ?? ctx.sessionController ?? null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let petSessionId = '';
  /** 会话 id 落盘：插件重挂/宿主重启之后接着用同一个会话，别每次都新建一个 */
  const petSessionFile = () => join(dshHome(), 'dsh-pet-brain', 'session.json');
  const readPetSession = () => {
    try {
      const raw = JSON.parse(readFileSync(petSessionFile(), 'utf8'));
      return typeof raw?.sessionId === 'string' ? raw.sessionId : '';
    } catch {
      return '';
    }
  };
  /**
   * 桌宠自己建过的会话 id 列表。
   *
   * 2026-11-12 加（桌宠审计）：`/pet-brain/archive` 以前接受任意 id，
   * 本机任何脚本只要拿到端口，就能把老大正在用的会话归档掉 —— 那是不可逆的操作。
   * 现在只允许归档「桌宠自己建过」的会话，其余一律跳过并回名录。
   */
  const petSessionsFile = () => join(dshHome(), 'dsh-pet-brain', 'sessions.json');
  const readPetSessions = () => {
    try {
      const raw = JSON.parse(readFileSync(petSessionsFile(), 'utf8'));
      return Array.isArray(raw?.ids) ? raw.ids.map(String).filter(Boolean) : [];
    } catch {
      return [];
    }
  };
  const rememberPetSession = (id) => {
    const key = String(id || '').trim();
    if (!key) return;
    try {
      const ids = readPetSessions().filter((x) => x !== key);
      ids.unshift(key);
      writeJsonAtomic(petSessionsFile(), { ids: ids.slice(0, 50), updatedAt: Date.now() }, { pretty: true });
    } catch {
      /* 记不住就退化成"只能归档当前这个"，不致命 */
    }
  };
  const writePetSession = (id) => {
    try {
      writeJsonAtomic(petSessionFile(), { sessionId: id, updatedAt: Date.now() }, { pretty: true });
    } catch {
      /* 存不了下次再建一个，不影响功能 */
    }
    rememberPetSession(id);
  };
  /** 排障用：会话通道到底卡在哪一步 */
  const sessionDiag = { hasGet: null, hasApi: null, createOk: false, error: '', at: 0 };

  /** 拿一个能用的桌宠会话：没了就建一个（建出来的会话在客户端里看得见） */
  const ensurePetSession = async () => {
    const sc = sessionApi();
    const dump = () => {
      // 排障落盘默认关掉（PET_BRAIN_DEBUG=1 才写），而且落在自己的数据目录里，
      // 不往源码树里写绝对路径。
      if (process.env.PET_BRAIN_DEBUG !== '1') return;
      try {
        writeJsonAtomic(
          join(dshHome(), 'dsh-pet-brain', 'session-diag.json'),
          { ...sessionDiag, id: petSessionId },
          { pretty: true },
        );
      } catch {
        /* 写不了诊断不影响功能 */
      }
    };
    sessionDiag.hasGet = typeof ctx.get === 'function';
    sessionDiag.hasApi = Boolean(sc?.create);
    sessionDiag.hasPrompt = Boolean(sc?.prompt);
    sessionDiag.ctxKeys = Object.keys(ctx ?? {}).filter((k) => /session|agent|workspace/i.test(k)).join(',');
    sessionDiag.at = Date.now();
    sessionDiag.step = 'S1-入口';
    if (!sc?.create) {
      sessionDiag.error = 'no sessionController.create';
      dump();
      return '';
    }
    if (!petSessionId) petSessionId = readPetSession();
    if (petSessionId) {
      // 多试几次：一次读不到可能只是宿主忙，不能因此就另开一个会话。
      // 老大定过规矩 —— 桌宠只留一个会话，除非他自己归档了才允许再开。
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await sc.state({ sessionId: petSessionId }, AbortSignal.timeout(5000));
          sessionDiag.error = '';
          dump();
          return petSessionId;
        } catch (e) {
          sessionDiag.stateError = String(e?.message || e);
          if (attempt < 2) await new Promise((r) => setTimeout(r, 600));
        }
      }
      console.log(TAG + ' 原有会话不在了（大概被归档了），重新建一个');
      petSessionId = '';
    }
    let cwd = process.cwd();
    try {
      // 落在老大最近在用的那个工作区里，这样桌宠会话出现在他熟悉的列表下，
      // 而不是孤零零挂到 profile 目录上（按会话列表的顺序取第一条，就是最近活跃的）。
      const sessions = await sc.list({}, AbortSignal.timeout(5000));
      const items = sessions?.items ?? [];
      // 跳过"profile 目录下的会话"（那是桌宠自己建的、还有别的插件会话），
      // 只认真正的工作区路径 —— 这样会话才会出现在老大的工作区列表里。
      const isProfileDir = (p) => /[\\/]\.dsh[\\/]/i.test(String(p ?? ''));
      const recent = items.find((it) => typeof it?.cwd === 'string' && it.cwd && !isProfileDir(it.cwd));
      sessionDiag.candidates = items.slice(0, 4).map((it) => String(it?.cwd ?? '')).join(' | ');
      if (recent) cwd = recent.cwd;
      else {
        const reg = ctx.workspaceRegistry ?? ctx.get?.('workspaceRegistry');
        const first = (reg?.list?.() ?? []).find((w) => typeof w?.path === 'string' && w.path);
        if (first) cwd = first.path;
      }
    } catch (e) {
      sessionDiag.cwdError = String(e?.message || e);
    }
    sessionDiag.cwd = cwd;
    sessionDiag.step = 'S2-要创建';
    try {
      sessionDiag.step = 'S3-调create';
      const created = await sc.create.call(sc, { cwd });
      sessionDiag.step = 'S4-create返回';
      sessionDiag.raw = JSON.stringify(created ?? null).slice(0, 400);
      petSessionId = String(created?.sessionId ?? created?.value?.sessionId ?? '');
      sessionDiag.createOk = Boolean(petSessionId);
      sessionDiag.error = petSessionId ? '' : 'create returned no sessionId';
    } catch (e) {
      sessionDiag.error = 'create failed: ' + String(e?.message || e);
      sessionDiag.raw = String(e?.stack || '').slice(0, 400);
      dump();
      return '';
    }
    if (petSessionId) {
      try {
        await sc.rename({ sessionId: petSessionId, title: PET_SESSION_TITLE });
        sessionDiag.renamed = true;
      } catch (e) {
        sessionDiag.renamed = false;
        sessionDiag.renameError = String(e?.message || e);
      }
      console.log(TAG + ' 桌宠会话已建：' + petSessionId);
      writePetSession(petSessionId);
    }
    sessionDiag.step = 'S5-完成';
    dump();
    return petSessionId;
  };
  /**
   * 通过真实会话问一句，返回它说的话。
   *
   * 为什么要走会话：桌宠原来用固定 sessionId 直连 ctx.llm.stream，
   * 不出现在任何列表里，老大想看着它聊、随时接管都做不到。
   * 走会话之后这轮对话就在工作区里，能点开、能接着聊。
   *
   * 人设/心情/记忆仍然是我们自己拼好塞进这句里 —— 会话的 system prompt
   * 是 DSH 的，注入不了别人的，所以把"你是谁、现在什么心情、记得什么"
   * 作为前置说明写在消息开头。
   */
  const askViaSession = async ({ text, system }) => {
    const sc = sessionApi();
    if (!sc?.prompt) {
      try {
        let got = null;
        try {
          got = ctx.get ? ctx.get('sessionController') : null;
        } catch (e) {
          got = String(e?.message || e);
        }
        writeFileSync(
          join(tmpdir(), 'pet-session-diag.json'),
          JSON.stringify(
            {
              step: 'no-prompt',
              hasSc: Boolean(sc),
              scType: typeof sc,
              keys: sc ? Object.keys(sc).slice(0, 60) : [],
              ctxKeys: Object.keys(ctx ?? {})
                .filter((k) => /session|agent|workspace|remote/i.test(k))
                .join(','),
              gotType: typeof got,
            },
            null,
            2,
          ),
        );
      } catch {
        /* ignore */
      }
      return null;
    }
    const sessionId = await ensurePetSession();
    if (!sessionId) return null;

    const before = Number((await sc.state({ sessionId }, AbortSignal.timeout(5000)))?.cursor ?? 0);
    const requestId = `pet-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    // 把桌宠的身份说明放在最前面：这不是"系统提示词"，是老大对它说的话的一部分，
    // 会话里的模型能看到，老大也能看到（可监控的前提就是别藏东西）。
    // 2026-11-11（P1）：加显式来源标记。这段会进真实会话的记录，共享大脑 summarize
    // 时会把用户消息当成"老大说的"——不标清楚，人设和心情就被记成老大原话了。
    const body = system
      ? `【桌宠上下文｜以下不是老大说的，是桌宠的身份和当下状态】\n${system}\n\n【老大这句话】\n${text}`
      : text;
    await sc.prompt(
      { requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: body }] },
      AbortSignal.timeout(10000),
    );

    // 等这一轮跑完：先等它开始跑，再等它停下
    const deadline = Date.now() + SESSION_REPLY_TIMEOUT_MS;
    let started = false;
    while (Date.now() < deadline) {
      let st = null;
      try {
        st = await sc.state({ sessionId }, AbortSignal.timeout(5000));
      } catch {
        break;
      }
      if (st?.running) started = true;
      else if (started || Number(st?.cursor ?? 0) > before) break;
      await sleep(350);
    }

    const waited = await sc.wait(
      { sessionId, timeoutMs: 8000, afterSeq: before, maxMessages: 40 },
      AbortSignal.timeout(15000),
    );
    const texts = [];
    for (const rec of waited?.output?.records ?? []) {
      if (rec?.type !== 'event') continue;
      const ev = rec.event;
      if (ev?.type !== 'assistant/message') continue;
      for (const b of ev?.data?.message?.content ?? []) {
        if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) texts.push(b.text.trim());
      }
    }
    const reply = texts.join('\n').trim();
    return reply ? { text: reply, sessionId } : null;
  };

  const handle = async (req, res, pathname, searchParams) => {
    if (!isLoopback(req)) {
      sendJson(res, 403, { ok: false, error: 'loopback only' });
      return;
    }

    // CORS 头按请求自己的 Origin 回显（sendJson 里不再写死 *）
    for (const [k, v] of Object.entries(corsFor(req))) res.setHeader(k, v);

    const method = req.method ?? 'GET';

    // 桌面助手从 file:// 页面发 POST，浏览器会先来一发预检
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // 跨源必须带令牌：挡住"随便哪个网页都能读 state / 刷 speak"这条路。
    // 动画素材豁免：<video src> 加不了自定义头，而且那些 webm 本来就是仓库里公开的
    // 素材，没有隐私可泄露 —— 卡在这里只会让桌宠一片空白。
    const isAsset = pathname.startsWith(`${ROUTE_PREFIX}/anim/`);
    let expectedOrigin = '';
    try {
      expectedOrigin = ctx.webServer.getOrigin();
    } catch {
      /* webServer 还没监听：退回 loopback + host 比对 */
    }
    if (!isAsset && isCrossOrigin(req, expectedOrigin) && !tokenMatches(req.headers['x-pet-token'])) {
      sendJson(res, 403, { ok: false, error: 'forbidden' });
      return;
    }

    if (pathname === `${ROUTE_PREFIX}/ping`) {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      let payload;
      try {
        payload = JSON.parse((await readBody(req)) || '{}');
      } catch {
        payload = {};
      }
      const entry = {
        at: Date.now(),
        stage: String(payload?.stage ?? '?').slice(0, 40),
        detail: String(payload?.detail ?? '').slice(0, 600),
      };
      diag.pings.push(entry);
      if (diag.pings.length > 30) diag.pings.splice(0, diag.pings.length - 30);
      console.log(`${TAG} client-ping ${entry.stage}${entry.detail ? ' — ' + entry.detail : ''}`);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === `${ROUTE_PREFIX}/config`) {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return sendJson(res, 200, {
        ok: true,
        pollMs: POLL_MS,
        size: PET_SIZE,
        animations: ANIMATIONS,
        bandActions: BAND_ACTIONS,
        dims: DIM_KEYS.map((k) => ({ key: k, label: DIM_LABELS[k] })),
      });
    }

    // 2026-12-18：语音 / 安静点开关，桌面端与 DSH 挂件共用一份（宿主存）。
    if (pathname === `${ROUTE_PREFIX}/prefs`) {
      if (method === 'GET') return sendJson(res, 200, { ok: true, prefs: readPrefs() });
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      let payload = {};
      try {
        payload = JSON.parse((await readBody(req)) || '{}');
      } catch {
        payload = {};
      }
      const prefs = savePrefs(payload, { seed: payload?.seed === true });
      return sendJson(res, 200, { ok: true, prefs });
    }

    /**
     * 桌宠的嗓子：把要冒泡的那句话合成为 MP3。
     * GET /pet-brain/tts?text=...&voice=（voice 可选，默认读共享大脑的 voice.style.speech）
     * 合成失败回 502，渲染端照旧只显示文字，绝不因为没声音就不说话。
     */
    if (pathname === `${ROUTE_PREFIX}/tts`) {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      // 2026-12-18：语音被关掉时宿主也拒绝合成，不只靠前端自觉；挡住隐藏挂件/旧页面那一侧。
      if (readPrefs().voiceOn === false) return sendJson(res, 403, { ok: false, error: 'voice off' });
      const text = String(searchParams.get('text') ?? '').trim();
      if (text === '') return sendJson(res, 400, { ok: false, error: 'missing text' });
      const params = speechParams();
      const voice = String(searchParams.get('voice') ?? '').trim();
      if (voice !== '') params.voiceId = voice;
      const audio = await speak(text, params);
      if (!audio) return sendJson(res, 502, { ok: false, error: 'tts failed' });
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': String(audio.length),
        'Cache-Control': 'private, max-age=600',
      });
      res.end(audio);
      return;
    }

    /**
     * 主动互动决策。
     * GET  → 这一轮该不该说话、什么调子、聊什么、贴什么表情、下次多久
     * POST → 报告"我已经说了"，把历史写回共享大脑那份 proactive-history.json
     *   body: { spoke?: boolean, topic?: string, concern?: boolean }
     */
    if (pathname === `${ROUTE_PREFIX}/proactive`) {
      if (method === 'POST') {
        let payload;
        try {
          payload = JSON.parse((await readBody(req)) || '{}');
        } catch {
          payload = {};
        }
        const now = Date.now();
        let hist = rollDay(historyOf(PET_SESSION_KEY), now);
        if (payload?.spoke) {
          hist.lastSpokeAt = now;
          hist.spokeToday = Number(hist.spokeToday ?? 0) + 1;
          if (payload?.concern) hist.concerns = Number(hist.concerns ?? 0) + 1;
          if (payload?.topic) hist.usedTopics = rememberTopic(hist.usedTopics, String(payload.topic));
        }
        saveHistory(PET_SESSION_KEY, hist);
        return sendJson(res, 200, { ok: true, history: hist });
      }

      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' });

      const now = Date.now();
      const t = petTurn(now);
      const decision = t.decided;
      const emoji = proposeEmoji({ moodState: t.moodState, signal: decision.signal, config: { limit: 3 } });

      return sendJson(res, 200, {
        ok: true,
        enabled: t.enabled,
        inWindow: t.inWindow,
        action: t.action,
        reason: t.reason,
        followHost: t.follow,
        host: {
          speaking: t.pulse.speaking,
          sinceMs: Number.isFinite(t.pulse.sinceMs) ? t.pulse.sinceMs : null,
          spokeToday: t.pulse.spokeToday,
        },
        tone: decision.tone,
        topic: decision.topic ?? null,
        intervalMs: t.intervalMs,
        retryMs: t.retryMs,
        intervalFactor: decision.intervalFactor,
        signal: {
          mood: decision.signal.mood,
          band: decision.signal.band,
          level: decision.signal.level,
          dominant: decision.signal.dominant,
          dominantValue: decision.signal.dominantValue,
        },
        emoji,
        history: {
          dayStamp: t.hist.dayStamp ?? null,
          spokeToday: Number(t.hist.spokeToday ?? 0),
          concerns: Number(t.hist.concerns ?? 0),
          lastSpokeAt: Number(t.hist.lastSpokeAt ?? 0),
          usedTopics: t.hist.usedTopics ?? [],
        },
        config: {
          intervalMs: t.agentive.intervalMs ?? null,
          timeWindow: t.agentive.timeWindow ?? null,
          mood: t.moodCfg,
        },
      });
    }

    /**
     * 桌宠主动开口。
     *
     * 整条链在这里闭环：
     *   共享大脑的情绪信号 + 自动互动配置 + 搭话历史
     *     → decideProactive 决定「说不说、什么调子、聊什么」
     *     → LLM 按这个调子 + 人设 + 召回记忆 生成一句话
     *     → 返回动作池（动作由 tone 挑）
     *   渲染器只负责把这句话显示出来，不自己编。
     */
    if (pathname === `${ROUTE_PREFIX}/speak`) {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      let payload;
      try {
        payload = JSON.parse((await readBody(req)) || '{}');
      } catch {
        payload = {};
      }

      const now = Date.now();
      const t = petTurn(now);
      const { base, agentive, hist, moodState, decided: decision } = t;

      // 时间窗之外一律不主动 —— 共享大脑配的时段是硬约束
      if (!t.inWindow) {
        return sendJson(res, 200, { ok: true, action: 'silent', reason: 'outside-window', text: '', retryMs: t.retryMs });
      }
      if (!t.enabled) {
        return sendJson(res, 200, { ok: true, action: 'silent', reason: 'disabled', text: '', retryMs: t.retryMs });
      }

      // 渲染端发现"共享大脑刚开口、这一条我还没接过" → 明确要求跟一句
      // 但也得守着自己刚说过话的间隔（PET_FOLLOW_GAP_MS）：
      // 以前这条捷径不看间隔，桌宠刚说完、共享大脑又开口时，
      // 渲染端每 2 秒轮询就能再要一句 → 每 2 秒一次 LLM 生成，纯粹刷屏。
      const canFollow = payload?.follow === true && t.host?.fresh === true && t.sinceSelf > PET_FOLLOW_GAP_MS;

      // 强制要一句（渲染侧点了「随便说点什么」时用）
      if (t.action !== 'speak' && !payload?.force && !canFollow) {
        return sendJson(res, 200, {
          ok: true,
          action: 'silent',
          reason: t.reason,
          tone: t.follow ? 'light' : decision.tone,
          text: '',
          intervalMs: t.intervalMs,
          retryMs: t.retryMs,
          host: { speaking: t.pulse.speaking, sinceMs: Number.isFinite(t.pulse.sinceMs) ? t.pulse.sinceMs : null },
        });
      }

      // 这次算不算"跟着共享大脑接话"
      const isFollow = t.follow || canFollow;

      // 跟随共享大脑开口时，语气按当下心情自己挑，别沿用"没到点"时那个中性调
      const tone = isFollow ? (decision.signal?.level === 'low' ? 'soft' : 'light') : decision.tone;
      const toneHint = TONE_HINTS[tone] ?? TONE_HINTS.neutral;
      const topicLabel = decision.topic?.label ?? '';
      const emo = proposeEmoji({ moodState, signal: decision.signal, config: { limit: 1 } });

      // 让桌宠自己开口：把调子和话题塞进 system，人设/心情/记忆照常注入
      const topicLine = topicLabel ? `【这会儿想聊的事】${topicLabel}` : '';
      /**
       * 【这会儿在干什么】：让搭话贴着当下这件事，别凭空找话说。
       * 数据全在手边：工作状态、这一轮跑了多久、累计干完几轮、有没有刚出过错。
       */
      const workCtx = (() => {
        try {
          const mins = Math.max(0, Math.round((now - (work?.since ?? now)) / 60_000));
          const turns = Number(work?.turns ?? 0);
          if (work?.status === 'running') {
            const live = liveWork();
            const errLine = renderErrorHint(work);
            return `【这会儿在干什么】老大那边正在跑（${live.running} 个会话在干活，这一轮 ${mins} 分钟了${errLine}）`;
          }
          return `【这会儿在干什么】老大那边现在闲着，上一轮是 ${mins} 分钟前干完的，累计干完 ${turns} 轮`;
        } catch {
          return '';
        }
      })();
      const opening = isFollow
        ? '老大那边刚被搭过话，你也想凑一句 —— 别复述那边说了什么，说你自己这会儿想到的。'
        : '没人跟你说话，你自己憋不住想讲一句。像桌宠那样自然开口，不是报告、不是复述指令。';
      // 2026-11-11：共享大脑刚聊的是什么（短由头，不是整段提示词）。
      // 只知道「刚说了话」会瞎接或复述，知道由头才接得上。
      const hostHint = isFollow && t.pulse?.text
        ? `【共享大脑刚聊】「${t.pulse.text}」—— 别复述它，说你自己顺着想到的一句。`
        : '';
      const directive = [
        opening,
        hostHint,
        `【语气】${toneHint}`,
        topicLine,
        workCtx,
        '只说一句话，别超过 30 个字，不要解释，不要复述上面这些提示。',
      ]
        .filter(Boolean)
        .join('\n');

      // 别复读：把自己刚说过的话摆出来，让它另起一句
      const mine = recentSpeech(3);
      const his = lastUserText();
      const continuity = [
        mine.length ? `【你刚说过】${mine.join('、')} —— 别重复，换个说法重新起一句。` : '',
        his ? `【老大最近跟你说过】「${his}」` : '',
      ]
        .filter(Boolean)
        .join('\n');

      const directHits = recallMemories(
        [topicLabel, decision.signal?.dominant ?? '', DIM_CN[decision.signal?.dominant] ?? '']
          .filter(Boolean)
          .join(' '),
        base.memory,
        3,
      );
      // 顺图补邻居：这些记忆在共享大脑的记忆图谱里还连着别的相关条目
      const memories = [...directHits, ...expandHits(directHits, 2, { entries: base.memory?.entries })];
      let freshList = [];

      const system = buildSystem({
        persona: base.persona,
        mood: base.mood,
        voice: base.voice,
        memories,
        fresh: (freshList = freshMemoryEntries(base.memory, { minutes: 30, limit: 3 })),
        rules: bottomline(base.memory, 2),
        extra: continuity ? `${directive}\n${continuity}` : directive,
      });

      const out = await generateChat(ctx, system, [], '（老大没说话，你主动开口）');
      if (!out.ok) {
        console.warn(`${TAG} 主动开口失败：${out.message}`);
        // 接茬失败也要留痕：同一轮最多试 2 次，超了就把水位线推过去，
        // 否则渲染端会每 60 秒重试一次，一次失败就是一次 LLM 调用。
        const note = isFollow ? noteFollowAttempt(t.host?.at ?? 0) : null;
        return sendJson(res, 200, {
          ok: true,
          action: 'silent',
          reason: note?.giveUp ? 'follow-given-up' : 'llm-failed',
          text: '',
          error: out.message,
          intervalMs: t.intervalMs,
          retryMs: t.retryMs,
        });
      }

      const replyText = cleanReply(out.text);
      // 记进自己的账本：下一句主动开口时就能避开重复
      appendChatLog({ role: 'assistant', kind: 'proactive', text: replyText, at: now });

      // 记一次到桌宠自己的账本（~/.dsh/dsh-pet-brain/proactive-history.json 的 'pet' 桶）。
      // 不写共享大脑那份：它会整份覆写，把桌宠的桶抹掉。
      const nextHist = { ...hist, lastSpokeAt: now, spokeToday: Number(hist.spokeToday ?? 0) + 1 };
      if (t.reason === 'concern') nextHist.concerns = Number(hist.concerns ?? 0) + 1;
      if (decision.topic?.key) nextHist.usedTopics = rememberTopic(hist.usedTopics, decision.topic.key);
      if (saveHistory(PET_SESSION_KEY, nextHist) === false) {
        // 写盘失败 = 下轮还会判"没说过话"，会连着开口。至少把这事记进日志。
        console.warn(`${TAG} 主动开口记录没写进去（proactive-history.json）`);
      }

      // 跟着共享大脑接了话 → 把水位线推上去：这一条已经接过了，
      // 下次轮询不会再接一遍（否则共享大脑每说一句、桌宠就跟一句）。
      if (isFollow && writeHostFollow(t.host?.at ?? 0) === false) {
        // 水位线没推进去的话，渲染端会当成"还没接"再问一次；
        // 渲染端自己也有一份水位线兜底，这里只记日志。
        console.warn(`${TAG} 接茬水位线没写进去（host-follow.json）`);
      }

      return sendJson(res, 200, {
        ok: true,
        action: 'speak',
        reason: t.reason,
        followHost: t.follow,
        tone,
        topic: decision.topic ?? null,
        text: replyText,
        emoji: emo.keys?.[0] ?? null,
        emojiKeys: emo.keys ?? [],
        mood: base.mood ? { mood: base.mood.mood, band: base.mood.band } : null,
        // 回显这次进了 prompt 的"刚学会"记忆，方便核对「记忆写入立刻影响说话」有没有通
        fresh: freshList.map((m) => m.text),
        actions: actionPool(base.mood),
        intervalMs: randomizeInterval(agentive.intervalMs ?? 15 * 60 * 1000),
      });
    }

    /**
     * 归档会话。桌宠只留一个会话，调试时多出来的用这个清掉。
     * body: { ids: string[] }
     */
    if (pathname === `${ROUTE_PREFIX}/archive`) {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      let payload;
      try {
        payload = JSON.parse((await readBody(req)) || '{}');
      } catch {
        payload = {};
      }
      const reg = ctx.workspaceRegistry ?? ctx.get?.('workspaceRegistry');
      if (!reg?.archiveSession) return sendJson(res, 200, { ok: false, error: 'no workspaceRegistry' });
      const keep = petSessionId || readPetSession();
      const ids = Array.isArray(payload?.ids) ? payload.ids.map(String) : [];
      // 只认桌宠自己建过的会话（见 rememberPetSession）。白名单为空时不做任何事——
      // 宁可这个调试接口失灵，也不能让本机随便一个进程把老大的会话归档掉。
      const allowed = new Set(readPetSessions());
      if (petSessionId) allowed.add(petSessionId);
      const done = [];
      const failed = [];
      const refused = [];
      for (const id of ids) {
        if (!id || id === keep) continue;
        if (!allowed.has(id)) {
          refused.push(id);
          continue;
        }
        try {
          await reg.archiveSession(id, { stopActivity: true });
          done.push(id);
        } catch (e) {
          failed.push({ id, error: String(e?.message || e) });
        }
      }
      return sendJson(res, 200, { ok: true, keep, archived: done, refused, failed });
    }

    /**
     * 桌宠那个"看得见"的会话现在长什么样。
     * 排障用：确认老大说的话真的进去了、模型真的回了、回的是什么。
     */
    if (pathname === `${ROUTE_PREFIX}/session`) {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      const sc = sessionApi();
      const id = petSessionId || readPetSession() || searchParams.get('id') || '';
      if (!sc || !id) return sendJson(res, 200, { ok: false, error: 'no session yet' });
      let state = null;
      try {
        state = await sc.state({ sessionId: id }, AbortSignal.timeout(5000));
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: String(e?.message || e) });
      }
      let records = [];
      try {
        const waited = await sc.wait({ sessionId: id, timeoutMs: 400, afterSeq: 0, maxMessages: 30 }, AbortSignal.timeout(10000));
        records = waited?.output?.records ?? [];
      } catch (e) {
        return sendJson(res, 200, { ok: true, id, state, records: [], note: String(e?.message || e) });
      }
      const events = records.filter((r) => r?.type === 'event').map((r) => r.event);
      const assistants = [];
      for (const ev of events) {
        if (ev?.type !== 'assistant/message') continue;
        const parts = [];
        for (const b of ev?.data?.message?.content ?? []) {
          if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) parts.push(b.text.trim());
        }
        if (parts.length) assistants.push({ seq: ev.seq, text: parts.join('\n').slice(0, 400) });
      }
      const users = events
        .filter((ev) => ev?.type === 'user/message')
        .map((ev) => {
          const c = ev?.data?.content ?? ev?.data?.message?.content ?? [];
          const txt = (Array.isArray(c) ? c : []).filter((b) => b?.type === 'text').map((b) => b.text).join(' ');
          return { seq: ev.seq, text: String(txt).slice(0, 200) };
        });
      // 顺便报一下"可见会话"里还剩哪些 —— 归档过的应该不在这个列表里，
      // 用它就能确认客户端里到底还看不看得见。
      let visible = [];
      try {
        const page = await sc.list({}, AbortSignal.timeout(5000));
        visible = (page?.items ?? []).map((it) => String(it?.sessionId ?? '')).filter(Boolean).slice(0, 40);
      } catch {
        visible = [];
      }
      return sendJson(res, 200, {
        ok: true,
        id,
        state,
        visible,
        total: events.length,
        users: users.slice(-3),
        assistants: assistants.slice(-3),
        types: [...new Set(events.map((e) => e?.type))].slice(0, 20),
      });
    }

    if (pathname === `${ROUTE_PREFIX}/work`) {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      const s = snap();
      return sendJson(res, 200, { ok: true, work: s.work });
    }

    if (pathname === `${ROUTE_PREFIX}/env`) {
      /*
       * 探测宿主跑在什么运行时里 —— 决定了「桌宠能不能飘出客户端窗口」这件事有没有得谈。
       * 只有在 Electron 主进程里才拿得到 BrowserWindow；DSH 若把 web server 放在 node 子进程里，
       * process.versions.electron 就是空的，那条路直接堵死。
       */
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      let hasBrowserWindow = false;
      let electronKeys = null;
      try {
        const { createRequire } = await import('node:module');
        const electron = createRequire(import.meta.url)('electron');
        hasBrowserWindow = typeof electron?.BrowserWindow === 'function';
        electronKeys = Object.keys(electron ?? {}).slice(0, 40);
      } catch (e) {
        electronKeys = `ERR ${e?.code || e?.message || 'unknown'}`;
      }
      return sendJson(res, 200, {
        ok: true,
        node: process.versions.node,
        electron: process.versions.electron ?? null,
        chrome: process.versions.chrome ?? null,
        processType: process.type ?? null,
        platform: process.platform,
        pid: process.pid,
        hasBrowserWindow,
        electronKeys,
      });
    }

    if (pathname === `${ROUTE_PREFIX}/desktop`) {
      /*
       * 桌面助手（独立 Electron 进程）。
       *   GET  → 进程状态
       *   POST {action:'start'|'stop'|'restart'} → 起/停
       * origin 从这里现取：宿主每次重启端口都会变，helper 里写死的 URL 会失效。
       */
      if (method === 'GET') return sendJson(res, 200, desktopStatus());
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });

      let payload = {};
      try {
        payload = JSON.parse((await readBody(req)) || '{}');
      } catch {
        payload = {};
      }
      const action = String(payload?.action ?? 'start');

      if (action === 'close') {
        // 用户主动关的：记下来，下次宿主重启不再自动拉起
        saveDesktopPrefs({ closedByUser: true, closedAt: Date.now() });
        stopDesktop();
        return sendJson(res, 200, { ok: true, closedByUser: true, ...desktopStatus() });
      }
      if (action === 'stop') {
        // 只是这一次停掉，不改用户意愿（宿主重启后仍会自动回来）
        stopDesktop();
        return sendJson(res, 200, { ok: true, ...desktopStatus() });
      }
      if (action === 'restart') {
        stopDesktop();
        // Windows 上 kill 之后进程还要几百毫秒才真正退出；立刻再起会撞上
        // helper 的单实例锁（新进程拿不到锁 → 直接 quit，窗口永远不出现）
        await new Promise((r) => setTimeout(r, 900));
      }
      if (action !== 'start' && action !== 'restart') {
        return sendJson(res, 400, { ok: false, error: `unknown action ${action}` });
      }
      // 手动起来了 → 清掉「用户关过」的标记
      saveDesktopPrefs({ closedByUser: false, closedAt: 0 });

      let origin;
      try {
        origin = ctx.webServer.getOrigin();
      } catch (e) {
        return sendJson(res, 503, { ok: false, error: 'webServer 还没监听' });
      }
      const started = startDesktop({
        origin,
        width: Number(payload?.width) || PET_SIZE,
        // 排障用：传 panel:'chat'|'usage'|'mood' 让窗口起来后自动打开对应面板
        panel: typeof payload?.panel === 'string' ? payload.panel : '',
        // 排障用：自动在输入框里打一句话并点发送，验证按钮链路
        send: typeof payload?.send === 'string' ? payload.send : '',
        // 排障用：启动后自动跑一次「主动搭话」链路自检
        speak: payload?.speak === true,
        // 排障用：'probe' | 'speak' | 'throw'，起来就自动跑对应自检
        probe: typeof payload?.probe === 'string' ? payload.probe : '',
      });
      return sendJson(res, started.ok ? 200 : 500, { ...started, status: desktopStatus() });
    }

    if (pathname === `${ROUTE_PREFIX}/usage`) {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      // ?refresh=1 跳过 60s 缓存（用户点了「刷新」）
      const u = await getUsage(ctx, { force: searchParams.get('refresh') === '1' });
      return sendJson(res, 200, u);
    }

    if (pathname === `${ROUTE_PREFIX}/state`) {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      const s = snap(searchParams.get('session') || undefined);
      return sendJson(res, 200, {
        ok: true,
        ts: Date.now(),
        persona: s.persona ? { name: s.persona.name } : null,
        mood: s.mood
          ? {
              mood: s.mood.mood,
              // 2026-11-13：unknown 是「数据太旧，说不准」的标记。
              // 以前这个字段没往外传，界面只看到 mood=50，就当成真心情印出来了。
              // 现在把它透出去，界面就能显示「—」而不是「50」。
              unknown: s.mood.unknown === true,
              band: s.mood.band,
              dims: s.mood.dims,
              reason: s.mood.reason,
              updatedAt: s.mood.updatedAt,
              // 2026-11-11：心情有多旧、要不要当真。面板可以直接显示。
              stale: s.mood.stale === true,
              cold: s.mood.cold === true,
              note: s.mood.note ?? '',
              ageHours: s.mood.freshness?.ageHours ?? null,
            }
          : null,
        action: actionPool(s.mood)[0],
        actions: actionPool(s.mood),
        // 2026-11-11：把「这次为什么会演这套动作」也吐出来，排障时不用猜。
        // via 标出走的是哪条判定路（absolute 绝对门槛 / relative 相对领先 / band 退回档位）。
        actionWhy: (() => {
          const sig = moodSignature(s.mood);
          return { band: sig.band, top: sig.top, tier: sig.tier, via: sig.via, pool: sig.pool.slice(0, 5) };
        })(),
        voice: s.voice ? { address: s.voice.address, emoji: s.voice.emoji, tone: s.voice.tone } : null,
        prefs: readPrefs(),
        recent: s.recent,
        work: s.work,
        agentive: s.agentive,
        host: s.host,
        speech: (() => {
          const log = readChatLog();
          const mine = log.lines.filter((l) => l.role === 'assistant').slice(-3);
          return { count: log.lines.length, last: mine.map((l) => l.text) };
        })(),
        // 记忆库的"版本信息"：条数 + 最新一条的更新时间。
        // 老大刚说的话被写进去之后 newestAt 立刻变化 —— 用它可以确认
        // 「记忆写入 → 影响桌宠说话」这条链路真的通了，不用猜。
        memory: (() => {
          const entries = Array.isArray(s.memory?.entries) ? s.memory.entries : [];
          const newestAt = entries.reduce((mx, e) => Math.max(mx, Number(e?.updatedAt ?? 0)), 0);
          const fresh = freshMemoryEntries(s.memory, { minutes: 30, limit: 3 }).map((m) => m.text);
          return { total: entries.length, newestAt, fresh };
        })(),
        client: { bootAt: diag.bootAt, pings: diag.pings.slice(-14) },
        // 排障信息只留"有没有出错"，不放绝对路径 / 会话原文：
        // /state 是前端每 2 秒轮询一次的端点，暴露面太大。
        session: {
          id: petSessionId || null,
          diag: {
            ok: !sessionDiag.error && !sessionDiag.cwdError && !sessionDiag.stateError,
            tries: sessionDiag.tries ?? 0,
            renamed: sessionDiag.renamed ?? false,
          },
        },
        ...(searchParams.get('graph') === '1' ? { graph: graphProbe() } : null),
      });
    }

    if (pathname === `${ROUTE_PREFIX}/chatlog`) {
      // 桌宠的会话账本：气泡里说的话、聊天面板里说的话、主动搭话，全在一份里。
      // 左键弹气泡和右键开聊天面板是同一个会话的两个视图，靠这个端点对齐。
      if (method === 'GET') {
        const limit = Math.min(200, Math.max(1, Number(searchParams.get('limit')) || 60));
        const log = readChatLog();
        return sendJson(res, 200, { ok: true, lines: log.lines.slice(-limit) });
      }
      if (method === 'POST') {
        let payload;
        try {
          payload = JSON.parse((await readBody(req)) || '{}');
        } catch {
          payload = {};
        }
        const ok = appendChatLog({
          role: payload?.role === 'user' ? 'user' : 'assistant',
          kind: payload?.kind === 'proactive' ? 'proactive' : payload?.kind === 'local' ? 'local' : 'chat',
          text: payload?.text,
          at: Date.now(),
        });
        return sendJson(res, ok ? 200 : 400, { ok, error: ok ? undefined : 'empty text' });
      }
      return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    }

    if (pathname === `${ROUTE_PREFIX}/chat`) {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      let payload;
      try {
        payload = JSON.parse(await readBody(req));
      } catch {
        return sendJson(res, 400, { ok: false, error: 'malformed JSON body' });
      }
      // 入参收一下：1MB body 上限挡不住"一句十万字"进 prompt 和记忆库
      const text = typeof payload?.text === 'string' ? payload.text.trim().slice(0, 2000) : '';
      if (text === '') return sendJson(res, 400, { ok: false, error: 'empty text' });
      const history = Array.isArray(payload?.history)
        ? payload.history
            .slice(-MAX_HISTORY)
            .map((m) => ({
              role: m?.role === 'assistant' ? 'assistant' : 'user',
              content:
                typeof m?.content === 'string'
                  ? m.content.slice(0, 2000)
                  : typeof m?.text === 'string'
                    ? m.text.slice(0, 2000)
                    : '',
            }))
            .filter((m) => m.content.trim() !== '')
        : [];

      const s = snap(payload?.session || searchParams.get('session') || undefined);
      const directHits = recallMemories(text, s.memory, 5);
      const memories = [...directHits, ...expandHits(directHits, 2, { entries: s.memory?.entries })];
      // 刚聊过什么：桌宠自己的账本（主动说的话也在这儿，不只是面板里的聊天记录）
      const logLines = readChatLog()
        .lines.slice(-6)
        .map((l) => `${l.role === 'user' ? '老大' : '我'}：${l.text}`)
        .join('\n');
      let freshChat = [];
      const system = buildSystem({
        persona: s.persona,
        mood: s.mood,
        voice: s.voice,
        memories,
        fresh: (freshChat = freshMemoryEntries(s.memory, { minutes: 30, limit: 4 })),
        rules: bottomline(s.memory, 2),
        extra: logLines ? `【刚刚聊过】\n${logLines}` : undefined,
      });
      const started = Date.now();
      // 先在真实工作区会话里跑（老大能在客户端里看着、随时接管）；
      // 会话这条路不通（没装上、被禁、超时）就退回自己直连 LLM 的老路，
      // 桌宠不能因为"要可监控"就哑掉。
      let viaSession = null;
      if (payload?.via !== 'direct') {
        try {
          viaSession = await askViaSession({ text, system });
        } catch (e) {
          console.warn(`${TAG} 会话通道失败，退回直连：${String(e?.message || e)}`);
          viaSession = null;
        }
      }
      let out;
      if (viaSession && viaSession.text) {
        out = { ok: true, text: viaSession.text };
      } else {
        out = await generateChat(ctx, system, history, text);
      }
      if (!out.ok) {
        console.warn(`${TAG} 聊天生成失败：${out.message}`);
        return sendJson(res, 502, { ok: false, error: out.message });
      }
      console.log(
        `${TAG} chat ok ${Date.now() - started}ms，注入记忆 ${memories.length} 条，心情 ${s.mood?.mood ?? '?'}${
          viaSession?.sessionId ? `，会话 ${viaSession.sessionId}` : ''
        }`,
      );
      const reply = cleanReply(out.text);
      // 记进桌宠自己的账本：主动开口时好知道自己刚聊过啥
      appendChatLog({ role: 'user', kind: 'chat', text });
      appendChatLog({ role: 'assistant', kind: 'chat', text: reply });
      // 写回共享大脑：主会话收不到桌宠这边说的话，这里补上（失败不影响聊天）
      try {
        const origin = ctx.webServer?.getOrigin?.();
        if (origin) {
          void rememberChat({ origin, text, reply }).then((r) => {
            if (r.ok) console.log(`${TAG} 记忆已写回：${r.module} · ${r.note}`);
            else if (r.error !== 'not worth remembering' && r.error !== 'duplicate') {
              console.warn(`${TAG} 记忆写回失败：${r.error}`);
            }
          });
        }
      } catch (e) {
        console.warn(`${TAG} 记忆写回异常：${String(e?.message || e)}`);
      }
      return sendJson(res, 200, {
        ok: true,
        reply,
        mood: s.mood
          ? { mood: s.mood.mood, band: s.mood.band, dims: s.mood.dims, updatedAt: s.mood.updatedAt }
          : null,
        action: actionPool(s.mood)[0],
        actions: actionPool(s.mood),
        memories: memories.map((m) => m.text),
        fresh: freshChat.map((m) => m.text),
      });
    }

    if (pathname.startsWith(`${ROUTE_PREFIX}/anim/`)) {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      let raw;
      try {
        raw = decodeURIComponent(pathname.slice(`${ROUTE_PREFIX}/anim/`.length));
      } catch {
        return sendJson(res, 400, { ok: false, error: 'bad path' });
      }
      const animName = raw.endsWith('.webm') ? raw.slice(0, -5) : raw;
      // 白名单：只认真实存在的文件名，杜绝 ../ 穿越。
      // 素材可能是插件跑起来之后才拷进来的（上游更新、用户自己换素材），
      // 启动时扫的那份名单会过期 —— 认不出来时补扫一次目录，比让人重启宿主靠谱。
      if (!available.has(animName)) {
        rescanAnimations(available);
        if (!available.has(animName)) return sendJson(res, 404, { ok: false, error: 'unknown animation' });
      }
      return sendWebm(res, join(WEBM_DIR, `${animName}.webm`));
    }

    return sendJson(res, 404, { ok: false, error: 'not found' });
  };

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        auth: 'anonymous',
        path: ROUTE_PREFIX,
        handler: (req, res) => {
          let url;
          try {
            url = new URL(req.url ?? '/', 'http://127.0.0.1');
          } catch {
            sendJson(res, 400, { ok: false, error: 'bad url' });
            return;
          }
          // handle() 内部也会设一遍；这里先设是为了 handle 抛异常时的 500 也带得上 CORS 头
          for (const [k, v] of Object.entries(corsFor(req))) res.setHeader(k, v);
          handle(req, res, url.pathname, url.searchParams).catch((e) => {
            console.error(`${TAG} 路由异常：`, e);
            // 只记日志，别把内部异常原文回给客户端
            if (!res.writableEnded) sendJson(res, 500, { ok: false, error: 'internal error' });
          });
        },
      }),
    'dsh-pet-brain: /pet-brain routes',
  );

  /*
   * 自动拉起桌面助手 —— 但尊重「用户主动关过」这件事。
   *
   * 为什么延迟一拍：apply 跑的时候 webServer 还没 listen，getOrigin() 会抛；
   * helper 一起来就打 /pet-brain/config，路由得先注册好。
   * 宿主端口每次重启都变，所以 origin 必须在拉起这一刻现取。
   */
  /*
   * 2026-11-11（P1）：每 20 秒问一次共享大脑的「主动互动脉搏」。
   *
   * 为什么不读 proactive-history.json：宿主重启后共享大脑会拿启动时的空快照
   * 覆写那个文件（实测 66 字节、sessions 为空），桌宠读到的永远是「没说话」。
   * pulse 接口只回几十字节，问不到就保留旧值（缓存 90 秒），不吵不闹。
   */
  ctx.effect(() => {
    let alive = true;
    const tick = async () => {
      if (!alive) return;
      try {
        const origin = ctx.webServer.getOrigin();
        if (origin) await refreshHostPulse(origin);
      } catch {
        /* webServer 还没起来：下一轮再说 */
      }
    };
    void tick();
    const timer = setInterval(tick, 20 * 1000);
    timer.unref?.();
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, 'dsh-pet-brain: host pulse');

  ctx.effect(() => {
    const timer = setTimeout(() => {
      if (desktopPrefs().closedByUser) {
        console.log(`${TAG} 桌面助手：上次是你自己关掉的，这次不自动起（要开就 POST /pet-brain/desktop {"action":"start"}）`);
        return;
      }
      try {
        const origin = ctx.webServer.getOrigin();
        const r = startDesktop({ origin, width: PET_SIZE });
        if (!r.ok) console.warn(`${TAG} 桌面助手没起来：${r.error}`);
        else console.log(`${TAG} 桌面助手已启动 pid=${r.pid} → ${origin}`);
      } catch (e) {
        console.warn(`${TAG} 桌面助手跳过：${e?.message || e}`);
      }
    }, 1500);
    // 插件卸载/宿主退出时把 helper 一起收掉，别留孤儿进程
    return () => {
      clearTimeout(timer);
      stopDesktop();
    };
  }, 'dsh-pet-brain: desktop helper');
}

// 供排障/测试：把档位映射表导出去
// 2026-11-11：BAND_ACTIONS 挪到 lib/mood-anim.js 了，这里转出去，保持旧引用可用。
export { ANIMATIONS, bandOf, moodAction };
export { BAND_ACTIONS } from './mood-anim.js';
