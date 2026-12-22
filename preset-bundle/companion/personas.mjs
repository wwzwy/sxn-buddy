// 人格卡：扫描插件数据目录 /root/dsh-companion/roles/ 里的 *.md，按会话选中。
// 卡跟着插件数据走，不跟任何 Obsidian 工作区/知识库走——换工作区不影响。
// 选择存放：/root/dsh-companion/persona-selection.json  { "<sessionId>": "<cardId>" }
// 新增卡：把卡内容存成 <名字>.md 放进 roles/，面板点「重载」即出现。
import fs from 'node:fs';
import path from 'node:path';

export const ROLES_DIR = '/root/dsh-companion/roles';
export const NONE_ID = '__none__';
export const SELECTION_FILE = '/root/dsh-companion/persona-selection.json';
export const DEFAULT_ROLE = 'laoshi';

const PROTOCOL = '本机发送要求：最终输出 RESPON 正文 或 SILENT；正文放在 RESPON 后，沉默仅输出 SILENT，不输出内部推理。';

function safeId(value) {
  return typeof value === 'string' && value && value !== '.' && value !== '..' && !/[\\/\0\r\n]/.test(value);
}

function displayName(card, fallback) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(card)?.[1] ?? '';
  const named = /^name\s*:\s*["']?([^\r\n"']+)["']?\s*$/im.exec(frontmatter)?.[1];
  const heading = /^#\s+(.+?)\s*$/m.exec(card)?.[1];
  const raw = named ?? heading ?? fallback;
  return raw.replace(/^(?:人格卡|角色卡|人设)\s*[:：]\s*/, '').trim() || fallback;
}

/** 每次调用都现扫磁盘：新增/改名/删除卡，点面板「重载」就能反映。 */
export function listPersonas() {
  const found = new Map();
  let entries;
  try {
    entries = fs.readdirSync(ROLES_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const id = entry.name.slice(0, -3);
    if (!safeId(id) || found.has(id)) continue;
    const file = path.join(ROLES_DIR, entry.name);
    let card;
    try {
      card = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    } catch {
      continue;
    }
    found.set(id, { id, name: displayName(card, id), file, card });
  }
  const list = [...found.values()].map(({ card, ...meta }) => ({ ...meta, bytes: Buffer.byteLength(card, 'utf8') }));
  list.sort((a, b) => a.id.localeCompare(b.id, 'zh'));
  return list;
}

// 兼容旧字段名；新代码不再依赖静态数组，但外部 import 仍然拿得到快照。
export const PERSONAS = listPersonas();

export function readSelection() {
  try {
    const raw = JSON.parse(fs.readFileSync(SELECTION_FILE, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  } catch { /* 无文件 */ }
  return {};
}

export function writeSelection(selection) {
  fs.mkdirSync(path.dirname(SELECTION_FILE), { recursive: true });
  const tmp = `${SELECTION_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(selection, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, SELECTION_FILE);
}

export function selectForSession(sessionId, personaId) {
  if (!sessionId || typeof sessionId !== 'string') return false;
  if (personaId !== NONE_ID && !listPersonas().some((p) => p.id === personaId)) return false;
  const sel = readSelection();
  sel[sessionId] = personaId;
  writeSelection(sel);
  return true;
}

export function selectedPersona(sessionId) {
  const sel = readSelection();
  const id = sessionId && typeof sel[sessionId] === 'string' ? sel[sessionId] : '';
  if (id === NONE_ID) return { id: NONE_ID, name: '不注入', file: '', bytes: 0 };
  if (!id) return null;
  return listPersonas().find((p) => p.id === id) ?? null;
}

export function readPersonaCard(personaId) {
  if (personaId === NONE_ID) return '';
  const p = listPersonas().find((x) => x.id === personaId);
  if (!p) return '';
  try {
    return fs.readFileSync(p.file, 'utf8').replace(/^\uFEFF/, '').trim();
  } catch {
    return '';
  }
}

/** 写回卡片全文；先备份再原子替换。 */
export function writePersonaCard(personaId, text) {
  if (personaId === NONE_ID) return false;
  const p = listPersonas().find((x) => x.id === personaId);
  if (!p || typeof text !== 'string' || !text.trim()) return false;
  const backup = `${p.file}.bak-${Date.now()}`;
  fs.copyFileSync(p.file, backup);
  const tmp = `${p.file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${text.replace(/\s+$/, '')}\n`, 'utf8');
  fs.renameSync(tmp, p.file);
  return true;
}

export function resolvePersonaText(sessionId) {
  const p = selectedPersona(sessionId);
  if (!p || p.id === NONE_ID) return '';
  return readPersonaCard(p.id);
}

export { PROTOCOL };
