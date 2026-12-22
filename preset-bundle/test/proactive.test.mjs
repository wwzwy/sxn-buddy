// 主动发言模块 · 纯逻辑单元测试（不需要引擎）
// 运行：cd preset-bundle && node test/proactive.test.mjs
import assert from 'node:assert/strict';
import {
  clampNumber, isWithinWindow, shouldSpeak,
  analyzeReply, PROACTIVE_PURPOSE,
} from '../companion/proactive.mjs';
import { analyzeReply as analyzeFromFilter } from '../companion/index.js';

let passed = 0;
function check(label, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ok -', label);
  } catch (error) {
    console.error('  FAIL -', label);
    throw error;
  }
}

console.log('clampNumber');
check('正常数字', () => assert.equal(clampNumber('30', 5, 1440, 240), 30));
check('低于下限', () => assert.equal(clampNumber(1, 5, 1440, 240), 5));
check('高于上限', () => assert.equal(clampNumber(9999, 5, 1440, 240), 1440));
check('非数字取默认值', () => assert.equal(clampNumber('abc', 5, 1440, 240), 240));

console.log('isWithinWindow');
check('普通窗口内', () => assert.equal(isWithinWindow(new Date(2026, 0, 1, 10, 0).getTime(), 9, 22), true));
check('普通窗口外（早上）', () => assert.equal(isWithinWindow(new Date(2026, 0, 1, 7, 0).getTime(), 9, 22), false));
check('普通窗口外（深夜）', () => assert.equal(isWithinWindow(new Date(2026, 0, 1, 23, 0).getTime(), 9, 22), false));
check('跨午夜窗口内（凌晨）', () => assert.equal(isWithinWindow(new Date(2026, 0, 1, 2, 0).getTime(), 22, 9), true));
check('跨午夜窗口内（夜里）', () => assert.equal(isWithinWindow(new Date(2026, 0, 1, 23, 0).getTime(), 22, 9), true));
check('跨午夜窗口外（白天）', () => assert.equal(isWithinWindow(new Date(2026, 0, 1, 12, 0).getTime(), 22, 9), false));

console.log('shouldSpeak');
const NOW = 1_000_000_000;
const base = { now: NOW, idleMinutes: 120, intervalMinutes: 240 };
check('没记录真人输入 → 不说', () => {
  assert.equal(shouldSpeak({ ...base, lastUserAt: NaN }), false);
});
check('idle 不够 → 不说', () => {
  // 刚 30 分钟前说过话
  assert.equal(shouldSpeak({ ...base, lastUserAt: NOW - 30 * 60_000 }), false);
});
check('idle 够 + 从没发言 → 说', () => {
  assert.equal(shouldSpeak({ ...base, lastUserAt: NOW - 130 * 60_000, lastSpeakAt: 0 }), true);
});
check('发言间隔不够 → 不说', () => {
  assert.equal(shouldSpeak({
    ...base,
    lastUserAt: NOW - 300 * 60_000,
    lastSpeakAt: NOW - 30 * 60_000,
  }), false);
});
check('间隔够但还没到 nextAt → 不说', () => {
  assert.equal(shouldSpeak({
    ...base,
    lastUserAt: NOW - 300 * 60_000,
    lastSpeakAt: NOW - 300 * 60_000,
    nextAt: NOW + 60_000,
  }), false);
});
check('全部满足 → 说', () => {
  assert.equal(shouldSpeak({
    ...base,
    lastUserAt: NOW - 300 * 60_000,
    lastSpeakAt: NOW - 300 * 60_000,
    nextAt: NOW - 1000,
  }), true);
});

console.log('协议 / 导出');
check('purpose 标记正确', () => assert.equal(PROACTIVE_PURPOSE, 'sxn-buddy-proactive'));
check('主动发言复用同一个 RESPON 解析器', () => {
  assert.equal(analyzeReply, analyzeFromFilter, '应直接复用 companion/index.js 的解析器，避免两套逻辑漂移');
  assert.deepEqual(analyzeReply('RESPON: 今天想跟你说句话', 'RESPON'), { status: 'ok', text: '今天想跟你说句话', reason: 'ok' });
  assert.deepEqual(analyzeReply('SILENT', 'RESPON'), { status: 'silent', text: '', reason: 'silent' });
});

console.log(`\nproactive.test: ${passed} passed`);
