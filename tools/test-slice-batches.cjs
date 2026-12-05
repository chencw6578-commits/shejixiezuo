/**
 * 验证插件切图上传的「按字节分批」逻辑（v1.9.2）：
 *   从 figma-plugin/ui.html 的 #region slice-batch-pure 段直接提取源码执行，
 *   阈值也从 ui.html 原文读取，测的是真实部署的代码，不是复制品。
 * 覆盖：空列表 / 小图合并 / 字节超限拆批 / 张数上限 / 单张超限跳过 / 中文名 UTF-8 计数。
 */
const fs = require('fs');
const path = require('path');

const UI = fs.readFileSync(path.join(__dirname, '..', 'figma-plugin', 'ui.html'), 'utf8');
const m = UI.match(/\/\/ #region slice-batch-pure[^\r\n]*\r?\n([\s\S]*?)\r?\n[ \t]*\/\/ #endregion slice-batch-pure/);
if (!m) {
  console.error('FAIL | 未找到 slice-batch-pure 提取段');
  process.exit(1);
}
function constFromUi(name) {
  const hit = UI.match(new RegExp('var ' + name + ' = ([^;]+);'));
  if (!hit) throw new Error('ui.html 缺少常量 ' + name);
  return Function('return (' + hit[1] + ')')();
}
const MAX_BYTES = constFromUi('SLICE_BATCH_MAX_BYTES');
const SINGLE_MAX = constFromUi('SLICE_SINGLE_MAX_BYTES');
const MAX_COUNT = constFromUi('SLICE_BATCH_MAX_COUNT');
const header =
  'var SLICE_BATCH_MAX_BYTES = ' + MAX_BYTES + ';' +
  'var SLICE_SINGLE_MAX_BYTES = ' + SINGLE_MAX + ';' +
  'var SLICE_BATCH_MAX_COUNT = ' + MAX_COUNT + ';';
const factory = new Function(header + m[1] +
  '\nreturn { jsonUtf8Bytes: jsonUtf8Bytes, buildSliceBatches: buildSliceBatches };');
const { jsonUtf8Bytes, buildSliceBatches } = factory();

let fail = 0;
let pass = 0;
function check(name, got, expect) {
  const ok = JSON.stringify(got) === JSON.stringify(expect);
  if (!ok) {
    fail++;
    console.log('FAIL | ' + name + ' | got=' + JSON.stringify(got) + ' expect=' + JSON.stringify(expect));
  } else {
    pass++;
    console.log('PASS | ' + name);
  }
}
const slice = (id, mb, name) => ({
  nodeId: id,
  name: name || id,
  format: 'PNG',
  scale: 4,
  dataUrl: 'data:image/png;base64,' + 'A'.repeat(Math.round(mb * 1024 * 1024)),
});
const counts = (batches) => batches.map((b) => b.length);
const bodyBytes = (projectId, batch) => jsonUtf8Bytes({ projectId: projectId, slices: batch });
const PROJECT = 'p1';

check('空列表返回空批次', buildSliceBatches(PROJECT, [], []), []);
check('3 张小图合并为 1 批', counts(buildSliceBatches(PROJECT, [slice('a', 0.01), slice('b', 0.01), slice('c', 0.01)], [])), [3]);

const big = [slice('a', 1.4), slice('b', 1.4), slice('c', 1.4), slice('d', 1.4), slice('e', 1.4)];
const bigBatches = buildSliceBatches(PROJECT, big, []);
check('1.4MB×5 按字节拆批', counts(bigBatches), [2, 2, 1]);
check('每批请求体 ≤ 3.5MB', bigBatches.every((b) => bodyBytes(PROJECT, b) <= MAX_BYTES), true);
check('拆批不丢切图', bigBatches.reduce((n, b) => n + b.length, 0), 5);

const many = Array.from({ length: 150 }, (_, i) => slice('s' + i, 0.001));
check('张数上限 100 拆批', counts(buildSliceBatches(PROJECT, many, [])), [100, 50]);

const warns = [];
const mixed = buildSliceBatches(PROJECT, [slice('oversize', 4.5), slice('ok', 0.01)], warns);
check('单张 4.5MB 被跳过', counts(mixed), [1]);
check('单张超限写入 warning', warns.length === 1 && /4\.5MB 超过单请求上限/.test(warns[0]), true);

check('中文名按 UTF-8 三字节计数',
  jsonUtf8Bytes({ text: '广' }) > jsonUtf8Bytes({ text: 'a' }), true);

console.log(fail ? fail + ' FAIL' : '全部 ' + pass + ' PASS');
process.exit(fail ? 1 : 0);
