'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// 校验任意绝对路径上的运行时文件：哈希对得上才返回该路径，否则返回 null。
function verifiedRuntimePath(file, sha256) {
  try {
    if (!file || !/^[a-f0-9]{64}$/i.test(sha256) || !fs.statSync(file).isFile()) return null;
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') === sha256.toLowerCase() ? file : null;
  } catch { return null; }
}

function verifiedRuntime(root, filename, sha256) {
  return verifiedRuntimePath(path.join(root, 'bin', filename), sha256);
}

// Some security software or folder policies make the user profile temp folder
// unusable for PyInstaller-style single-file tools: they cannot create the
// extraction directory there, so yt-dlp.exe dies with "Could not create temporary
// directory!". Keep every temporary file inside the tool folder instead, which
// is already writable and stays within the removable module.
function useModuleTemp(root) {
  if (process.env.VIDEO_DOWNLOADER_NO_TEMP_OVERRIDE === '1') return '';
  // 必须绝对路径：PyInstaller 会把 TEMP 直接拼进 DLL 路径，相对路径会加载失败
  const dir = path.resolve(root, 'bin', '.tmp');
  try {
    fs.mkdirSync(dir, { recursive: true });
    process.env.TEMP = dir;
    process.env.TMP = dir;
    os.tmpdir = () => dir;
    return dir;
  } catch { return ''; }
}

module.exports = { verifiedRuntime, verifiedRuntimePath, useModuleTemp };
