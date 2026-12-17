/**
 * scout 面板（纯设置 + 统计）
 *
 * - 头顶：本会话一行状态（直查拦截 / 派单 / 豁免 · 沙箱状态 + 时间），
 *   下面「直查拦截」「scout 拦截」两个日志框（各最近 3 条）
 * - 小节：直查余额（读/网/命令剩余 · 豁免剩余）、scout 沙箱（总开关）、
 *   直查额度设置（plan 计读/网/命令，build 只计网；豁免词 / 每轮直查额度 /
 *   会话总额（读·网·命令）/ 豁免轮次上限 + 本会话「整场放行」），数据来自插件写的
 *   `~/.local/share/opencode/plugin-data/scout/scout-counts.json`（v2：按会话分片 + sandbox 状态）
 *   ——全部直接读写 `~/.local/share/opencode/plugin-data/scout/scout.json`
 * - 无后台服务、无联动、无子代理列表：面板只用宿主的文件能力（filesystem）
 *
 * 面板折叠后仍挂载（宿主行为），所以统计会继续刷新（5s 一次，文件很小）。
 */
import { connectHost, HostRequestError } from '@openchamber/sdk';
import {
  applyHostReady,
  mountBanner,
  mountButton,
  mountSelect,
  mountSwitch,
  mountTextField,
  type BannerHandle,
  type ButtonHandle,
  type SelectHandle,
  type SwitchHandle,
  type TextFieldHandle,
} from '@openchamber/sdk/ui';

const host = connectHost();
const root = document.querySelector('#root') as HTMLElement;

const CONFIG_PATH = '~/.local/share/opencode/plugin-data/scout/scout.json';
const COUNTS_PATH = '~/.local/share/opencode/plugin-data/scout/scout-counts.json';
/** 增强提示卡插件每日刷新的模型目录，只读复用，避免 scout 自己再生成一份。 */
const MODELS_PATH = '~/.local/share/opencode/plugin-data/enhanced-prompt-card/models.json';
/** agent 定义来源：`agents/` 目录下的 `.md`，以及 opencode.json 里 `agents`（或 `agent`）的对象键。 */
const AGENTS_DIR = '~/.config/opencode/agents';
const OPENCODE_CONFIG = '~/.config/opencode/opencode.json';
const AGENT_SUGGESTIONS = ['plan', 'build', 'general', 'stock', 'explore', 'chat', 'scout', 'explore*'];
const POLL_MS = 5000;

type Totals = { read: number; web: number; command: number };
type Config = {
  enabled: boolean;
  exemptionWord: string;
  poolPerRound: number;
  sessionTotals: Totals;
  exemptionRoundCap: number;
  exemptSessions: Record<string, boolean>;
  cheapModels: string[];
  passAgents: string[];
};
type RejectRec = { tool?: string; reason?: string; at?: number };
type SessionStats = {
  rejected: number;
  dispatched: number;
  exempted: number;
  sandboxRejects: number;
  used: Totals;
  model?: string;
  cheap?: boolean;
  updatedAt: number;
  lastReject: RejectRec | null;
  lastSandboxReject: RejectRec | null;
  recentRejects: RejectRec[];
  recentSandboxRejects: RejectRec[];
};
type SandboxState = { ok?: boolean; at?: number };
type CountsFile = {
  v?: number;
  updatedAt?: number;
  sessions?: Record<string, unknown>;
  sandbox?: SandboxState;
};

/** 与插件的默认值一致；配置文件缺失/字段缺失时兜底。 */
const DEFAULT_CONFIG: Config = {
  enabled: true,
  exemptionWord: '#nocap',
  poolPerRound: 3,
  sessionTotals: { read: 30, web: 10, command: 12 },
  exemptionRoundCap: 5,
  exemptSessions: {},
  cheapModels: [],
  passAgents: ['general', 'stock'],
};

const REASON_LABEL: Record<string, string> = {
  direct: '直接拒',
  build: '施工类',
  pool: '额度用尽',
  total: '总额用尽',
  unknown: '未列工具',
  'sandbox-side-effect': '外部副作用',
  'tail-follow': 'tail -f',
  'sandbox-off': '沙箱不可用',
};

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

let built = false;
let sessionId: string | null = null;
let sessionTitle: string | null = null;
let config: Config = clone(DEFAULT_CONFIG);
/** 设置区可编辑的字段（exemptSessions 不在草稿里，避免与「整场放行」互相覆盖）。 */
let draft: {
  enabled: boolean;
  exemptionWord: string;
  poolPerRound: number;
  read: number;
  web: number;
  command: number;
  exemptionRoundCap: number;
  cheapModels: string[];
  passAgents: string[];
} | null = null;
let dirty = false;
let saving = false;
let polling = false;

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function fmtTime(ts: number): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function intOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : fallback;
}

/** 名单清洗：去空、去重、限长（与插件 sanitizeModels 同口径）。 */
function cleanList(raw: unknown, fallback: string[] = []): string[] {
  if (!Array.isArray(raw)) return [...fallback];
  const out: string[] = [];
  for (const item of raw) {
    const text = typeof item === 'string' ? item.trim() : '';
    if (!text || text.length > 80 || out.includes(text)) continue;
    out.push(text);
    if (out.length >= 100) break;
  }
  return out;
}

/** 把文件里读到的内容规整成完整 Config（未知键丢弃，缺失键取默认）。 */
function normalizeConfig(raw: unknown): Config {
  const d = DEFAULT_CONFIG;
  if (!raw || typeof raw !== 'object') return clone(d);
  const r = raw as Record<string, unknown>;
  const totals = (r.sessionTotals ?? {}) as Record<string, unknown>;
  const exemptIn = (r.exemptSessions ?? {}) as Record<string, unknown>;
  const exempt: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(exemptIn)) {
    if (v === true && /^[A-Za-z0-9_-]{1,80}$/.test(k)) exempt[k] = true;
  }
  const cheapModels = cleanList(r.cheapModels);
  const passAgents = cleanList(r.passAgents, d.passAgents);
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : d.enabled,
    exemptionWord: typeof r.exemptionWord === 'string' && r.exemptionWord.trim() ? r.exemptionWord : d.exemptionWord,
    poolPerRound: intOr(r.poolPerRound, d.poolPerRound),
    sessionTotals: {
      read: intOr(totals.read, d.sessionTotals.read),
      web: intOr(totals.web, d.sessionTotals.web),
      command: intOr(totals.command, d.sessionTotals.command),
    },
    exemptionRoundCap: intOr(r.exemptionRoundCap, d.exemptionRoundCap),
    exemptSessions: exempt,
    cheapModels,
    passAgents,
  };
}

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

let statsEl!: HTMLElement;
let rejectBoxEl!: HTMLElement;
let sandboxBoxEl!: HTMLElement;
let balanceEl!: HTMLElement;
let saveStateEl!: HTMLElement;
let exemptNoteEl: HTMLElement | null = null;
let bannerWrap!: HTMLElement;
let bannerHandle: BannerHandle | null = null;
let bannerText = '';

let saveBtn: ButtonHandle | null = null;
let exemptBtn: ButtonHandle | null = null;
let swEnabled: SwitchHandle | null = null;
let tfWord: TextFieldHandle | null = null;
let tfPool: TextFieldHandle | null = null;
let tfRead: TextFieldHandle | null = null;
let tfWeb: TextFieldHandle | null = null;
let tfCmd: TextFieldHandle | null = null;
let tfCap: TextFieldHandle | null = null;
let tfModels: TextFieldHandle | null = null;
let selModel: SelectHandle | null = null;
let tfAgents: TextFieldHandle | null = null;
let selAgent: SelectHandle | null = null;
let agentRefreshBtn: ButtonHandle | null = null;
let agentChipsEl: HTMLElement | null = null;
let modelRefreshBtn: ButtonHandle | null = null;
let modelChipsEl: HTMLElement | null = null;

/** 模型目录（来自增强提示卡的 models.json），供「添加模型」下拉检索。 */
type ModelEntry = { id: string; name?: string; providerName?: string };
let modelCatalog: ModelEntry[] = [];
let catalogLoaded = false;
let agentCatalog: string[] = [...AGENT_SUGGESTIONS];
let agentCatalogLoaded = false;

function setBanner(tone: 'info' | 'warning' | 'error', title: string, body: string): void {
  const key = `${tone}|${title}|${body}`;
  if (bannerHandle && bannerText === key) return;
  bannerText = key;
  if (bannerHandle) bannerHandle.update({ tone, title, body });
  else bannerHandle = mountBanner(bannerWrap, { tone, title, body });
}

function clearBanner(): void {
  if (!bannerHandle) return;
  bannerHandle.dispose();
  bannerHandle = null;
  bannerText = '';
}

function buildDom(): void {
  if (built) return;
  built = true;
  root.innerHTML = '';

  const hd = el('div', 'hd');
  hd.append(el('h1', '', 'scout 守卫'));
  statsEl = el('div', 'stats muted', '本会话：统计加载中…');
  hd.append(statsEl);
  root.append(hd);

  bannerWrap = el('div');
  root.append(bannerWrap);

  const logs = el('div', 'logs');
  logs.append(el('div', 'log-label', '直查拦截'));
  rejectBoxEl = el('div', 'log-box muted', '暂无');
  logs.append(rejectBoxEl);
  logs.append(el('div', 'log-label', 'scout 拦截'));
  sandboxBoxEl = el('div', 'log-box muted', '暂无');
  logs.append(sandboxBoxEl);
  root.append(logs);

  const balanceSec = el('div', 'section');
  balanceSec.append(el('div', 'section-title', '直查余额'));
  balanceEl = el('div', 'stats muted', '');
  balanceSec.append(balanceEl);
  root.append(balanceSec);

  const sandboxSec = el('div', 'section');
  sandboxSec.append(
    el('div', 'section-title', 'scout 沙箱'),
    el('div', 'muted', '总开关；关掉后插件全部停止：plan / build 直查不拦，scout 沙箱与拦截记录也停。'),
  );
  const sbWrap = el('div', 'settings');
  buildSandboxSettings(sbWrap);
  sandboxSec.append(sbWrap);
  root.append(sandboxSec);

  const quotaSec = el('div', 'section');
  quotaSec.append(
    el('div', 'section-title', '直查额度设置'),
    el('div', 'muted', 'plan 计读 / 网 / 命令；build 只计网，read / glob / shell 放行不计数。'),
    el('div', 'muted', `改完点保存，写入 ${CONFIG_PATH}；插件每轮重读。`),
  );
  const wrap = el('div', 'settings');
  buildQuotaSettings(wrap);
  quotaSec.append(wrap);
  root.append(quotaSec);
}

function markDirty(): void {
  dirty = true;
  saveBtn?.update({ disabled: false });
  if (saveStateEl) saveStateEl.textContent = '有未保存更改';
}

/** 逗号/换行分隔 → 去空、去重、限长（与插件 sanitizeModels 同口径）。 */
function parseModelList(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(/[,，\n]/)) {
    const text = part.trim();
    if (!text || text.length > 80 || out.includes(text)) continue;
    out.push(text);
    if (out.length >= 100) break;
  }
  return out;
}

/** 名单显成标签，让用户看到实际会写进配置的内容。 */
function renderChips(host: HTMLElement | null, list: string[], empty: string, onRemove: (v: string) => void): void {
  if (!host) return;
  host.textContent = '';
  if (!list.length) {
    host.append(el('span', 'muted', empty));
    return;
  }
  for (const m of list) {
    const chip = el('span', 'model-chip', m);
    const x = document.createElement('button');
    x.className = 'model-chip-x';
    x.textContent = '×';
    x.type = 'button';
    x.title = '移除';
    x.addEventListener('click', () => onRemove(m));
    chip.append(x);
    host.append(chip);
  }
}

function renderModelChips(list: string[]): void {
  renderChips(modelChipsEl, list, '未设置：所有模型都按现有规则拦截', (m) => {
    if (!draft) return;
    draft.cheapModels = draft.cheapModels.filter((v) => v !== m);
    renderModelChips(draft.cheapModels);
    tfModels?.update({ value: draft.cheapModels.join('\n') });
    markDirty();
  });
}

function renderAgentChips(list: string[]): void {
  renderChips(agentChipsEl, list, '未设置：所有 agent 都按现有规则拦截', (m) => {
    if (!draft) return;
    draft.passAgents = draft.passAgents.filter((v) => v !== m);
    renderAgentChips(draft.passAgents);
    tfAgents?.update({ value: draft.passAgents.join('\n') });
    markDirty();
  });
}

/** 读增强提示卡生成的模型目录；读不到就只留文本输入，不影响保存。 */
async function loadModelCatalog(force = false): Promise<void> {
  if (catalogLoaded && !force) return;
  catalogLoaded = true;
  try {
    const res = await host.readFile(MODELS_PATH);
    const j = JSON.parse(res.content) as { models?: unknown };
    const list = Array.isArray(j?.models) ? j.models : [];
    const out: ModelEntry[] = [];
    for (const item of list) {
      const m = (item ?? {}) as Record<string, unknown>;
      const id = typeof m.id === 'string' ? m.id.trim() : '';
      if (!id || out.some((x) => x.id === id)) continue;
      out.push({
        id,
        name: typeof m.name === 'string' ? m.name : undefined,
        providerName: typeof m.providerName === 'string' ? m.providerName : undefined,
      });
    }
    out.sort((a, b) => a.id.localeCompare(b.id));
    modelCatalog = out;
  } catch {
    modelCatalog = [];
  }
  applyModelOptions();
}

function applyModelOptions(): void {
  const n = modelCatalog.length;
  const label = n ? `选择模型（${n}）` : '模型目录未加载';
  selModel?.update({
    options: modelCatalog.map((m) => ({ id: m.id, label: m.name && m.name !== m.id ? m.name : m.id, hint: m.providerName })),
    disabled: n === 0,
    placeholder: label,
  });
  modelRefreshBtn?.update({ label: '刷新' });
}

/** 手动重读模型目录：增强提示卡刷新了 models.json 后，不用重载扩展。 */
async function refreshModelCatalog(): Promise<void> {
  modelRefreshBtn?.update({ loading: true });
  try {
    await loadModelCatalog(true);
  } finally {
    modelRefreshBtn?.update({ loading: false });
  }
}

/** 读 ~/.config/opencode/agents 下的 .md 文件名作为 agent 选项，并与常用名合并去重。 */
async function loadAgentCatalog(force = false): Promise<void> {
  if (agentCatalogLoaded && !force) return;
  agentCatalogLoaded = true;
  const out: string[] = [];
  const add = (n: string): void => {
    const name = n.trim();
    if (name && !out.includes(name)) out.push(name);
  };
  try {
    const res = await host.readFile(OPENCODE_CONFIG);
    const j = JSON.parse(res.content) as Record<string, unknown>;
    for (const key of ['agents', 'agent']) {
      const map = j?.[key];
      if (map && typeof map === 'object' && !Array.isArray(map)) {
        for (const name of Object.keys(map as Record<string, unknown>)) add(name);
      }
    }
  } catch {
    // 配置读不到就跳过
  }
  const dirs: string[] = [AGENTS_DIR, '.opencode/agents', '.opencode/agent'];
  // 项目级 agent：/data/opencode 下各项目的 .opencode/agents（或 agent）目录，不依赖面板当前打开的是哪个项目。
  try {
    const roots = await host.listDir('/data/opencode');
    for (const e of roots.entries ?? []) {
      if (e.kind !== 'directory' || e.name.startsWith('.')) continue;
      dirs.push(`/data/opencode/${e.name}/.opencode/agents`, `/data/opencode/${e.name}/.opencode/agent`);
    }
  } catch {
    // 根目录读不到就只扫描全局与当前项目
  }
  for (const dir of dirs) {
    try {
      const res = await host.listDir(dir);
      const names = (res.entries ?? [])
        .filter((e) => e.kind === 'file' && e.name.toLowerCase().endsWith('.md'))
        .map((e) => e.name.slice(0, -3))
        .sort((a, b) => a.localeCompare(b));
      for (const n of names) add(n);
    } catch {
      // 目录不存在或无权限就跳过
    }
  }
  for (const n of AGENT_SUGGESTIONS) add(n);
  agentCatalog = out;
  applyAgentOptions();
}

function applyAgentOptions(): void {
  selAgent?.update({
    options: agentCatalog.map((a) => ({ id: a, label: a })),
    placeholder: `选择 agent（${agentCatalog.length}）`,
  });
  agentRefreshBtn?.update({ label: '刷新' });
}

async function refreshAgentCatalog(): Promise<void> {
  agentRefreshBtn?.update({ loading: true });
  try {
    await loadAgentCatalog(true);
  } finally {
    agentRefreshBtn?.update({ loading: false });
  }
}

function buildSandboxSettings(wrap: HTMLElement): void {
  swEnabled = mountSwitch(wrap, {
    label: '总开关',
    checked: true,
    onChange: (v) => {
      if (draft) draft.enabled = v;
      swEnabled?.update({ checked: v });
      markDirty();
    },
  });
}

function buildQuotaSettings(wrap: HTMLElement): void {
  tfWord = mountTextField(wrap, {
    label: '豁免词',
    placeholder: '#nocap',
    value: '',
    onChange: (v) => {
      if (draft) draft.exemptionWord = v;
      markDirty();
    },
  });

  tfPool = mountTextField(wrap, {
    label: '每轮直查额度（次）',
    helper: '默认 3',
    value: '',
    onChange: (v) => {
      if (draft) draft.poolPerRound = v.trim() === '' ? NaN : Number(v);
      markDirty();
    },
  });

  const row = el('div', 'row3');
  wrap.append(row);
  tfRead = mountTextField(row, {
    label: '总额·读',
    value: '',
    onChange: (v) => {
      if (draft) draft.read = v.trim() === '' ? NaN : Number(v);
      markDirty();
    },
  });
  tfWeb = mountTextField(row, {
    label: '总额·网',
    value: '',
    onChange: (v) => {
      if (draft) draft.web = v.trim() === '' ? NaN : Number(v);
      markDirty();
    },
  });
  tfCmd = mountTextField(row, {
    label: '总额·命令',
    value: '',
    onChange: (v) => {
      if (draft) draft.command = v.trim() === '' ? NaN : Number(v);
      markDirty();
    },
  });

  tfCap = mountTextField(wrap, {
    label: '豁免轮次上限（轮）',
    helper: '默认 5',
    value: '',
    onChange: (v) => {
      if (draft) draft.exemptionRoundCap = v.trim() === '' ? NaN : Number(v);
      markDirty();
    },
  });

  wrap.append(el('div', 'field-caption', '放行的模型（不拦截）'));
  const pickRow = el('div', 'model-picker');
  wrap.append(pickRow);
  selModel = mountSelect(pickRow, {
    label: '',
    value: null,
    options: [],
    placeholder: '选择模型',
    searchable: true,
    searchPlaceholder: '搜索 provider/model',
    disabled: true,
    onChange: (id) => {
      if (!id || !draft) return;
      if (!draft.cheapModels.includes(id)) draft.cheapModels.push(id);
      renderModelChips(draft.cheapModels);
      tfModels?.update({ value: draft.cheapModels.join('\n') });
      selModel?.update({ value: null });
      markDirty();
    },
  });
  modelRefreshBtn = mountButton(pickRow, {
    label: '刷新',
    variant: 'outline',
    onClick: () => void refreshModelCatalog(),
  });
  modelChipsEl = el('div', 'model-chips');
  wrap.append(modelChipsEl);

  tfModels = mountTextField(wrap, {
    label: '手动编辑',
    helper: '逗号或换行分隔；支持 provider/model 全量、仅模型名尾段匹配、* 通配。留空 = 全部受控',
    placeholder: 'deepseek-flash, *free*',
    value: '',
    multiline: true,
    rows: 3,
    mono: true,
    onChange: (v) => {
      if (draft) draft.cheapModels = parseModelList(v);
      renderModelChips(draft?.cheapModels ?? []);
      markDirty();
    },
  });

  wrap.append(el('div', 'field-caption', '放行的 agent（不拦截）'));
  const agentRow = el('div', 'model-picker');
  wrap.append(agentRow);
  selAgent = mountSelect(agentRow, {
    label: '',
    value: null,
    options: agentCatalog.map((a) => ({ id: a, label: a })),
    placeholder: `选择 agent（${agentCatalog.length}）`,
    searchable: true,
    searchPlaceholder: '搜索 agent 名称',
    disabled: false,
    onChange: (id) => {
      if (!id || !draft) return;
      if (!draft.passAgents.includes(id)) draft.passAgents.push(id);
      renderAgentChips(draft.passAgents);
      tfAgents?.update({ value: draft.passAgents.join('\n') });
      selAgent?.update({ value: null });
      markDirty();
    },
  });
  agentRefreshBtn = mountButton(agentRow, {
    label: '刷新',
    variant: 'outline',
    onClick: () => void refreshAgentCatalog(),
  });
  agentChipsEl = el('div', 'model-chips');
  wrap.append(agentChipsEl);

  tfAgents = mountTextField(wrap, {
    label: '手动编辑',
    helper: '逗号或换行分隔；`*` 结尾按前缀匹配（explore* 命中 explore 系列），其余精确匹配。留空 = 全部受控',
    placeholder: 'general, stock, explore*',
    value: '',
    multiline: true,
    rows: 3,
    mono: true,
    onChange: (v) => {
      if (draft) draft.passAgents = parseModelList(v);
      renderAgentChips(draft?.passAgents ?? []);
      markDirty();
    },
  });

  const saveRow = el('div', 'save-row');
  saveBtn = mountButton(saveRow, { label: '保存', variant: 'default', disabled: true, onClick: () => void save() });
  saveStateEl = el('span', 'save-state', '');
  saveRow.append(saveStateEl);
  wrap.append(saveRow);

  const exemptRow = el('div', 'save-row');
  exemptBtn = mountButton(exemptRow, {
    label: '整场放行：关',
    variant: 'secondary',
    disabled: true,
    onClick: () => void toggleExempt(),
  });
  exemptRow.append(el('span', 'save-state', '本会话全部直查不计数（插件侧即刻生效）'));
  wrap.append(exemptRow);

  // 「整场放行」作用于哪个会话——面板跟随宿主当前打开的会话，foo/bar 容易混，显式标出来。
  exemptNoteEl = el('div', 'muted', '');
  wrap.append(exemptNoteEl);
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

function logRow(lr: RejectRec): string {
  const raw = (lr.tool ?? '').trim();
  const label = lr.reason ? REASON_LABEL[lr.reason] ?? lr.reason : '';
  // 只显示短工具名；旧记录里可能是整段提示词，宁可不显示。
  const tool = raw.length <= 24 && raw !== (lr.reason ?? '') ? raw : '';
  return [fmtTime(lr.at ?? 0), tool, label].filter(Boolean).join(' · ');
}

function renderLogBox(box: HTMLElement | undefined, items: RejectRec[], fallback: RejectRec | null): void {
  if (!box) return;
  const list = items.length ? items : fallback ? [fallback] : [];
  box.textContent = '';
  box.classList.toggle('muted', !list.length);
  if (!list.length) {
    box.textContent = '暂无';
    return;
  }
  for (const it of list.slice(0, 3)) box.append(el('div', 'log-row', logRow(it)));
}

/** 头部一行本会话状态；两个日志框各取最近 3 条；余额单独一节。 */
function renderStats(
  sessions: Record<string, SessionStats> | null,
  sandbox: SandboxState | null,
  cfg: Config,
): void {
  if (!statsEl) return;
  const s = sessionId ? sessions?.[sessionId] : undefined;
  const rejected = s?.rejected ?? 0;
  const dispatched = s?.dispatched ?? 0;
  const exempted = s?.exempted ?? 0;

  const state = sandbox ? (sandbox.ok ? '正常' : '不可用') : '未知';
  const at = sandbox?.at ? ` ${fmtTime(sandbox.at)}` : '';
  const model = (s?.model ?? '').trim();
  const modelNote = model ? ` · 模型 ${model}${s?.cheap ? '（已放行）' : ''}` : '';
  statsEl.textContent = sessionId
    ? `本会话：直查拦截 ${rejected} · 派单 ${dispatched} · 豁免 ${exempted} · 沙箱：${state}${at}${modelNote}`
    : '本会话：未绑定会话';

  renderLogBox(rejectBoxEl, s?.recentRejects ?? [], s?.lastReject ?? null);
  renderLogBox(sandboxBoxEl, s?.recentSandboxRejects ?? [], s?.lastSandboxReject ?? null);

  if (!balanceEl) return;
  const used = s?.used ?? { read: 0, web: 0, command: 0 };
  const rem = (total: number, u: number): string => `${Math.max(0, total - u)}/${total}`;
  balanceEl.textContent =
    `读 ${rem(cfg.sessionTotals.read, used.read)}` +
    ` · 网 ${rem(cfg.sessionTotals.web, used.web)}` +
    ` · 命令 ${rem(cfg.sessionTotals.command, used.command)}` +
    ` · 豁免 ${rem(cfg.exemptionRoundCap, exempted)}`;
}

function applyConfig(cfg: Config, force: boolean): void {
  config = cfg;
  if (!draft) {
    draft = draftFrom(cfg);
    dirty = false;
  } else if (!force && dirty) {
    renderExempt(cfg.exemptSessions[sessionId ?? ''] === true);
    return; // 用户正在编辑，别覆盖
  } else {
    draft = draftFrom(cfg);
  }
  const d = draft;
  swEnabled?.update({ checked: d.enabled });
  tfWord?.update({ value: d.exemptionWord });
  tfPool?.update({ value: String(d.poolPerRound) });
  tfRead?.update({ value: String(d.read) });
  tfWeb?.update({ value: String(d.web) });
  tfCmd?.update({ value: String(d.command) });
  tfCap?.update({ value: String(d.exemptionRoundCap) });
  tfModels?.update({ value: d.cheapModels.join('\n') });
  renderModelChips(d.cheapModels);
  tfAgents?.update({ value: d.passAgents.join('\n') });
  renderAgentChips(d.passAgents);
  if (force) dirty = false;
  saveBtn?.update({ disabled: !dirty });
  if (!dirty && saveStateEl) saveStateEl.textContent = '';
  renderExempt(cfg.exemptSessions[sessionId ?? ''] === true);
}

function draftFrom(cfg: Config): NonNullable<typeof draft> {
  return {
    enabled: cfg.enabled,
    exemptionWord: cfg.exemptionWord,
    poolPerRound: cfg.poolPerRound,
    read: cfg.sessionTotals.read,
    web: cfg.sessionTotals.web,
    command: cfg.sessionTotals.command,
    exemptionRoundCap: cfg.exemptionRoundCap,
    cheapModels: [...cfg.cheapModels],
    passAgents: [...cfg.passAgents],
  };
}

function sessionLabel(): string {
  if (!sessionId) return '未绑定会话';
  const tail = sessionId.length > 10 ? `…${sessionId.slice(-8)}` : sessionId;
  const title = (sessionTitle ?? '').trim();
  return title ? `${title}（${tail}）` : tail;
}

function renderExempt(on: boolean): void {
  exemptBtn?.update({
    label: on ? '整场放行：开' : '整场放行：关',
    variant: on ? 'outline' : 'secondary',
    disabled: !sessionId,
  });
  if (exemptNoteEl) {
    exemptNoteEl.textContent = sessionId
      ? `绑定会话：${sessionLabel()}`
      : '绑定会话：（面板尚未拿到当前会话 id）';
  }
}

// ---------------------------------------------------------------------------
// 文件读写
// ---------------------------------------------------------------------------

function errText(err: unknown): string {
  if (err instanceof HostRequestError) return err.code;
  return err instanceof Error ? err.message : String(err);
}

function isNotFound(err: unknown): boolean {
  return err instanceof HostRequestError && (err.code === 'NOT_FOUND' || err.code === 'NO_FILE');
}

async function readConfigFile(): Promise<{ cfg: Config; missing: boolean }> {
  try {
    const res = await host.readFile(CONFIG_PATH);
    return { cfg: normalizeConfig(JSON.parse(res.content)), missing: false };
  } catch (err) {
    if (isNotFound(err)) return { cfg: clone(DEFAULT_CONFIG), missing: true };
    throw err;
  }
}

function normReject(raw: unknown): RejectRec | null {
  const lr = (raw ?? null) as Record<string, unknown> | null;
  if (!lr) return null;
  return {
    tool: typeof lr.tool === 'string' ? lr.tool : undefined,
    reason: typeof lr.reason === 'string' ? lr.reason : undefined,
    at: intOr(lr.at, 0),
  };
}

function normRecent(raw: unknown): RejectRec[] {
  if (!Array.isArray(raw)) return [];
  const out: RejectRec[] = [];
  for (const it of raw) {
    const r = normReject(it);
    if (r) out.push(r);
  }
  return out.slice(0, 5);
}

function normalizeSessionStats(raw: unknown): SessionStats {
  const r = (raw ?? {}) as Record<string, unknown>;
  const used = (r.used ?? {}) as Record<string, unknown>;
  return {
    rejected: intOr(r.rejected, 0),
    dispatched: intOr(r.dispatched, 0),
    exempted: intOr(r.exempted, 0),
    sandboxRejects: intOr(r.sandboxRejects, 0),
    used: {
      read: intOr(used.read, 0),
      web: intOr(used.web, 0),
      command: intOr(used.command, 0),
    },
    model: typeof r.model === 'string' ? r.model : '',
    cheap: r.cheap === true,
    updatedAt: intOr(r.updatedAt, 0),
    lastReject: normReject(r.lastReject),
    lastSandboxReject: normReject(r.lastSandboxReject),
    recentRejects: normRecent(r.recentRejects),
    recentSandboxRejects: normRecent(r.recentSandboxRejects),
  };
}

/** 读统计文件（v2：按会话分片）。缺失/旧版/损坏都返回空表（显示零）。 */
async function readCountsFile(): Promise<{ sessions: Record<string, SessionStats>; sandbox: SandboxState | null }> {
  try {
    const res = await host.readFile(COUNTS_PATH);
    const raw = JSON.parse(res.content) as CountsFile;
    const out: Record<string, SessionStats> = {};
    const sessions = raw?.sessions;
    if (sessions && typeof sessions === 'object') {
      for (const [sid, rec] of Object.entries(sessions)) out[sid] = normalizeSessionStats(rec);
    }
    const sb = raw?.sandbox;
    return { sessions: out, sandbox: sb && typeof sb === 'object' ? sb : null };
  } catch {
    return { sessions: {}, sandbox: null };
  }
}

async function writeConfigFile(cfg: Config): Promise<void> {
  await host.writeFile(CONFIG_PATH, `${JSON.stringify(cfg, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// 动作
// ---------------------------------------------------------------------------

async function poll(): Promise<void> {
  if (!built || polling) return;
  polling = true;
  try {
    const [cfgRes, counts] = await Promise.all([readConfigFile(), readCountsFile()]);
    if (cfgRes.missing) {
      setBanner('info', '还没有配置文件', `保存一次即可创建 ${CONFIG_PATH}（当前显示默认值）`);
    } else {
      clearBanner();
    }
    applyConfig(cfgRes.cfg, false);
    renderStats(counts.sessions, counts.sandbox, config);
  } catch (err) {
    setBanner('warning', '读配置失败', `${errText(err)} · ${CONFIG_PATH}`);
  } finally {
    polling = false;
  }
}

async function save(): Promise<void> {
  if (!draft || saving) return;
  const d = draft;
  const bad: string[] = [];
  const okInt = (v: number, min: number, max: number): boolean => Number.isInteger(v) && v >= min && v <= max;
  if (!okInt(d.poolPerRound, 0, 50)) bad.push('每轮池');
  if (!okInt(d.read, 0, 10000)) bad.push('总额·读');
  if (!okInt(d.web, 0, 10000)) bad.push('总额·网');
  if (!okInt(d.command, 0, 10000)) bad.push('总额·命令');
  if (!okInt(d.exemptionRoundCap, 0, 100)) bad.push('豁免轮次上限');
  if (!d.exemptionWord.trim()) bad.push('豁免词');
  if (bad.length) {
    if (saveStateEl) saveStateEl.textContent = `检查：${bad.join('、')}`;
    return;
  }
  saving = true;
  saveBtn?.update({ loading: true });
  try {
    const next: Config = {
      enabled: d.enabled,
      exemptionWord: d.exemptionWord.trim(),
      poolPerRound: d.poolPerRound,
      sessionTotals: { read: d.read, web: d.web, command: d.command },
      exemptionRoundCap: d.exemptionRoundCap,
      exemptSessions: config.exemptSessions,
      cheapModels: [...d.cheapModels],
      passAgents: [...d.passAgents],
    };
    await writeConfigFile(next);
    applyConfig(next, true);
    if (saveStateEl) saveStateEl.textContent = '已保存';
    void host.toast({ kind: 'success', message: 'scout 设置已保存' }).catch(() => {});
  } catch (err) {
    if (saveStateEl) saveStateEl.textContent = `保存失败：${errText(err)}`;
  } finally {
    saving = false;
    saveBtn?.update({ loading: false, disabled: !dirty });
  }
}

async function toggleExempt(): Promise<void> {
  if (!sessionId) return;
  const on = config.exemptSessions[sessionId] === true;
  const nextMap = { ...config.exemptSessions };
  if (on) delete nextMap[sessionId];
  else nextMap[sessionId] = true;
  const next: Config = { ...config, exemptSessions: nextMap };
  exemptBtn?.update({ loading: true });
  try {
    await writeConfigFile(next);
    applyConfig(next, true);
  } catch (err) {
    if (saveStateEl) saveStateEl.textContent = `整场放行失败：${errText(err)}`;
  } finally {
    exemptBtn?.update({ loading: false });
  }
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

function attachSession(id: string | null, title: string | null): void {
  const changed = id !== sessionId;
  sessionId = id;
  sessionTitle = title ?? null;
  if (!built) return;
  renderExempt(config.exemptSessions[id ?? ''] === true);
  if (changed) void poll();
}

host.onReady((ctx) => {
  applyHostReady(ctx, document.documentElement);
  buildDom();
  attachSession(ctx.session?.id ?? null, ctx.session?.title ?? null);
  void loadModelCatalog();
  void loadAgentCatalog();
  void poll();
});

host.onSession((snapshot) => {
  if (!built) return;
  attachSession(snapshot?.id ?? null, snapshot?.title ?? null);
});

setInterval(() => {
  void poll();
}, POLL_MS);

setTimeout(() => {
  if (!built) buildDom();
}, 1500);
