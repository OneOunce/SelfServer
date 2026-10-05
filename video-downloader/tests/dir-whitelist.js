'use strict';

// SelfServer 内嵌版新增的下载目录白名单（allowedDirs）行为验证。
// 风格与模块内其他测试一致：直接断言，可 `node tests/dir-whitelist.js` 运行。

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const CONF_PATH = path.join(root, 'config.json');

// isDirAllowed 在模块加载时从 config.json 读取白名单，所以先备好配置再 require。
const backup = fs.existsSync(CONF_PATH) ? fs.readFileSync(CONF_PATH, 'utf8') : null;
function loadWith(allowedDirs) {
  fs.writeFileSync(CONF_PATH, JSON.stringify({ dir: path.join(root, '.test-tmp'), allowedDirs }, null, 2), 'utf8');
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(root) && !key.includes(path.sep + 'scripts' + path.sep) && !key.includes(path.sep + 'tests' + path.sep)) {
      delete require.cache[key];
    }
  }
  return require(path.join(root, 'server.js'));
}

try {
  // 1. 未配置白名单：不限制，与上游行为一致
  let mod = loadWith([]);
  assert.equal(mod.isDirAllowed(path.join(root, 'anything')), true);
  assert.equal(mod.isDirAllowed('C:\\Users\\Someone\\Downloads'), true);
  assert.equal(mod.APP_ID, 'shinewood-video-downloader');

  // 2. 配置白名单：只允许列表内及其子目录
  const base = process.platform === 'win32' ? 'D:\\Media' : '/media';
  const other = process.platform === 'win32' ? 'D:\\Other' : '/other';
  mod = loadWith([base]);

  assert.equal(mod.isDirAllowed(base), true, '白名单根本身应允许');
  assert.equal(mod.isDirAllowed(path.join(base, '视频素材')), true, '子目录应允许');
  assert.equal(mod.isDirAllowed(other), false, '白名单外的同级目录应拒绝');
  assert.equal(mod.isDirAllowed(base + '-evil'), false, '前缀相似但不是子目录的路径应拒绝');
  assert.equal(mod.isDirAllowed(path.dirname(base)), false, '父目录应拒绝');
  assert.equal(mod.isDirAllowed(''), false, '空路径应拒绝');
  assert.equal(mod.isDirAllowed(null), false, '空值应拒绝');
  assert.equal(mod.isDirAllowed(path.join(base, '..', '..', 'Windows')), false, '带 .. 的穿越路径应拒绝');

  if (process.platform === 'win32') {
    assert.equal(mod.isDirAllowed(base.toLowerCase()), true, 'Windows 下应大小写不敏感');
    assert.equal(mod.isDirAllowed('D:/Media/视频'), true, '正斜杠应被归一化');
    assert.equal(mod.isDirAllowed('D:\\Media\\a\\..\\b'), true, '相对片段应先归一化再比较');
  }

  // 3. 多个白名单项
  mod = loadWith([base, other]);
  assert.equal(mod.isDirAllowed(path.join(other, 'x')), true);
  assert.equal(mod.isDirAllowed('E:\\Nope'), false);

  // 4. 非绝对路径的 allowedDirs 条目被忽略
  mod = loadWith(['relative/path', base]);
  assert.equal(mod.isDirAllowed(base), true);
  assert.equal(mod.isDirAllowed('relative/path'), false);

  console.log('dir-whitelist: 全部断言通过');
} finally {
  if (backup === null) { try { fs.unlinkSync(CONF_PATH); } catch { } }
  else fs.writeFileSync(CONF_PATH, backup, 'utf8');
}
