// 线4 · 聊天记录存档：每轮 jsonl 落盘 + 会话归档 + 检索。
// 落盘点由线2 的 filterResponse 调用 appendTurn。
// 目录约定：<root>/archive/<roleId>/<YYYY-MM-DD>.jsonl；旧会话归档到 <root>/archive/_sessions/。
// 参照 social 的 history-store.mjs / history-runtime.mjs（external-bounded-v1 / archive-rotation-v1）。
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function createArchive(state) {
  // 兼容两种调用习惯：createArchive 的闭包写法（推荐）与契约文档的 (state, …) 写法。
  // 两种写法在库里并存（interceptor / panel 用后者），这里统一兜住。
  return {
    appendTurn: (arg1, arg2) => appendTurn(arg2 === undefined ? state : arg1, arg2 ?? arg1),
    query: (arg1, arg2) => query(arg2 === undefined ? state : arg1, arg2 ?? arg1 ?? {}),
    archiveSession: (arg1, arg2) => archiveSession(arg2 === undefined ? state : arg1, arg2 ?? arg1),
    close: (arg) => close(arg ?? state),
  };
}

function archiveRoot(state) {
  if (!state || typeof state.root !== 'string' || !state.root.trim()) {
    throw new Error('ARCHIVE_STATE_INVALID');
  }
  return path.resolve(state.root, 'archive');
}

function assertRoleId(roleId) {
  if (typeof roleId !== 'string' || !roleId || roleId === '_sessions' ||
      roleId === '.' || roleId === '..' || /[\\/\0]/.test(roleId)) {
    throw new Error('ARCHIVE_ROLE_INVALID');
  }
  return roleId;
}

function assertDate(date) {
  if (typeof date !== 'string' || !DATE_PATTERN.test(date)) throw new Error('ARCHIVE_DATE_INVALID');
  const value = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(value.getTime()) || value.toISOString().slice(0, 10) !== date) {
    throw new Error('ARCHIVE_DATE_INVALID');
  }
  return date;
}

function dateOf(ts) {
  return new Date(ts).toISOString().slice(0, 10);
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const records = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    try {
      const record = JSON.parse(line);
      if (record && typeof record === 'object' && !Array.isArray(record)) records.push(record);
    } catch (error) {
      // 进程异常退出可能留下半行；完整行损坏则不能静默忽略。
      if (index === lines.length - 1 && !text.endsWith('\n')) continue;
      throw new Error(`ARCHIVE_CORRUPT: ${file}:${index + 1}`, { cause: error });
    }
  }
  return records;
}

function archiveFiles(root, roleId, date) {
  const roles = roleId === undefined
    ? fs.existsSync(root)
      ? fs.readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && entry.name !== '_sessions')
        .map(entry => entry.name).sort()
      : []
    : [assertRoleId(roleId)];
  const files = [];
  for (const role of roles) {
    const directory = path.join(root, role);
    if (date !== undefined) {
      files.push(path.join(directory, `${date}.jsonl`));
      continue;
    }
    if (!fs.existsSync(directory)) continue;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isFile() && DATE_PATTERN.test(entry.name.slice(0, -6)) && entry.name.endsWith('.jsonl')) {
        files.push(path.join(directory, entry.name));
      }
    }
  }
  return files.sort();
}

/**
 * 追加一轮记录。
 * @param {{ts:number, sessionKey:string, roleId:string, mode:string, input:string, output:string}} record
 */
export function appendTurn(state, record) {
  if (!record || typeof record !== 'object' || !Number.isFinite(record.ts) ||
      Number.isNaN(new Date(record.ts).getTime()) || typeof record.sessionKey !== 'string' ||
      !record.sessionKey || !['social', 'assistant'].includes(record.mode) ||
      typeof record.input !== 'string' || typeof record.output !== 'string') {
    throw new Error('ARCHIVE_RECORD_INVALID');
  }
  const roleId = assertRoleId(record.roleId);
  const value = {
    ts: record.ts,
    sessionKey: record.sessionKey,
    roleId,
    mode: record.mode,
    input: record.input,
    output: record.output,
  };
  const file = path.join(archiveRoot(state), roleId, `${dateOf(value.ts)}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`, 'utf8');
}

/**
 * 检索存档。结果按时间升序排列；limit 存在时取最新 N 条。
 * @param {{roleId?:string, mode?:string, date?:string, keyword?:string, limit?:number}} filter
 * @returns {Array}
 */
export function query(state, filter = {}) {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) {
    throw new Error('ARCHIVE_QUERY_INVALID');
  }
  const { roleId, mode, keyword, limit } = filter;
  const date = filter.date === undefined ? undefined : assertDate(filter.date);
  if (roleId !== undefined) assertRoleId(roleId);
  if (keyword !== undefined && typeof keyword !== 'string') throw new Error('ARCHIVE_QUERY_INVALID');
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
    throw new Error('ARCHIVE_QUERY_INVALID');
  }
  if (limit === 0) return [];

  const needle = keyword?.normalize('NFKC').toLowerCase() ?? '';
  const records = [];
  for (const file of archiveFiles(archiveRoot(state), roleId, date)) {
    for (const record of readJsonl(file)) {
      if (roleId !== undefined && record.roleId !== roleId) continue;
      if (mode !== undefined && record.mode !== mode) continue;
      if (date !== undefined && (!Number.isFinite(record.ts) || dateOf(record.ts) !== date)) continue;
      if (needle && !`${record.input ?? ''}\n${record.output ?? ''}`
        .normalize('NFKC').toLowerCase().includes(needle)) continue;
      records.push(record);
    }
  }
  records.sort((left, right) => left.ts - right.ts);
  return limit === undefined ? records : records.slice(-limit);
}

/** 归档/轮转旧会话，保留历史事实供续聊（对应 social 的 archiveSession）。 */
export function archiveSession(state, sessionKey) {
  if (typeof sessionKey !== 'string' || !sessionKey) throw new Error('ARCHIVE_SESSION_INVALID');
  const turns = query(state).filter(record => record.sessionKey === sessionKey);
  const snapshot = {
    version: 'archive-rotation-v1',
    sessionKey,
    archivedAt: Date.now(),
    binding: state.sessions?.get(sessionKey) ?? null,
    turns,
  };
  const digest = createHash('sha256').update(sessionKey).digest('hex');
  const file = path.join(archiveRoot(state), '_sessions', `${digest}.json`);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

export function close(state) {
  // 所有写入均同步完成并关闭文件句柄，没有遗留缓冲区需要 flush。
  archiveRoot(state);
}
