"""
站点图标（favicon）抓取与缓存。

单独成模块的原因：抓取是纯网络 IO，不应绑在 HTTP 请求处理器上。
请求处理器实例绑定着 socket，放到后台线程里调用其方法并不安全；
抽出后既能被请求处理器同步调用，也能被后台线程安全调用。

抓取策略（针对「添加书签要等十几秒」这一实际体验问题）：
- 抓首页 HTML 只为找 <link rel="icon">，限制体积并给短超时；
- 所有候选图标并发尝试，而不是逐个串行等超时；
- 整体有总时间预算，超预算即放弃，不让调用方无限等待；
- 失败的地址进入短期冷却，避免每次渲染列表都重新发起抓取。

仅使用标准库。
"""

from __future__ import annotations

import hashlib
import re
import threading
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Dict, List, Optional, Tuple

# 单次请求超时。站点图标是点缀功能，不值得为它等很久。
FETCH_TIMEOUT = 3
# 抓首页只为定位 <link rel="icon">，正文再大也不必。
PAGE_MAX_SIZE = 256 * 1024
ICON_MAX_SIZE = 512 * 1024
# 一次完整抓取的时间预算：首页解析 + 候选图标 + 兜底。
TOTAL_BUDGET = 6.0
# 抓取失败后的冷却时间，期间直接判定为「无图标」。
FAIL_COOLDOWN = 300.0
# 同一地址的并发抓取去重键存活时间。
INFLIGHT_TTL = 30.0

FILE_TYPE_EXTENSIONS = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/bmp": "bmp",
    "image/x-icon": "ico",
    "image/svg+xml": "svg",
    "image/avif": "avif",
}

_LOCK = threading.Lock()
# url -> 失败时刻（冷却中不再重试）
_FAILURES: Dict[str, float] = {}
# url -> 正在抓取的截止时刻（避免多个请求同时抓同一个站）
_INFLIGHT: Dict[str, float] = {}


def cache_key(url: str) -> str:
    return hashlib.sha256(url.encode("utf-8")).hexdigest()[:16]


def _prune(now: float) -> None:
    for mapping, ttl in ((_FAILURES, FAIL_COOLDOWN), (_INFLIGHT, INFLIGHT_TTL)):
        stale = [k for k, t in mapping.items() if now - t > ttl]
        for k in stale:
            mapping.pop(k, None)


def is_cooling_down(url: str) -> bool:
    """最近抓取失败的地址不再重复抓取。"""
    now = time.monotonic()
    with _LOCK:
        _prune(now)
        failed_at = _FAILURES.get(url)
    return failed_at is not None and now - failed_at < FAIL_COOLDOWN


def claim(url: str) -> bool:
    """抢占抓取权。返回 False 表示已有人在抓或刚失败过。"""
    now = time.monotonic()
    with _LOCK:
        _prune(now)
        failed_at = _FAILURES.get(url)
        if failed_at is not None and now - failed_at < FAIL_COOLDOWN:
            return False
        busy_until = _INFLIGHT.get(url)
        if busy_until is not None and busy_until > now:
            return False
        _INFLIGHT[url] = now + TOTAL_BUDGET
        return True


def force_claim(url: str) -> bool:
    """
    抢占抓取权并忽略此前的失败记录。

    仅供用户主动点击「刷新图标」使用：那是一次明确的、针对单个站点的重试，
    不该被冷却挡住。
    """
    now = time.monotonic()
    with _LOCK:
        _prune(now)
        _INFLIGHT[url] = now + TOTAL_BUDGET
        return True


def _release(url: str, ok: bool) -> None:
    now = time.monotonic()
    with _LOCK:
        _INFLIGHT.pop(url, None)
        if ok:
            _FAILURES.pop(url, None)
        else:
            _FAILURES[url] = now


def download(url: str, timeout: int = FETCH_TIMEOUT, max_size: int = ICON_MAX_SIZE) -> Optional[bytes]:
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status != 200:
                return None
            data = resp.read(max_size + 1)
            if len(data) > max_size:
                return None
            return data
    except Exception:
        return None


def image_mime_from_bytes(data: bytes) -> Optional[str]:
    if not data:
        return None
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"GIF87a") or data.startswith(b"GIF89a"):
        return "image/gif"
    if data.startswith(b"RIFF") and len(data) >= 12 and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith(b"\x00\x00\x01\x00") or data.startswith(b"\x00\x00\x02\x00"):
        return "image/x-icon"
    text = data.lstrip()[:256].lower()
    if text.startswith(b"<?xml") or text.startswith(b"<svg") or text.startswith(b"<!doctype svg"):
        return "image/svg+xml"
    return None


def is_valid_image(data: bytes) -> bool:
    return bool(data) and image_mime_from_bytes(data) is not None


def candidate_urls(url: str) -> List[str]:
    """站点根 favicon.ico，加上首页里声明的 icon。"""
    parsed = urllib.parse.urlparse(url)
    if not parsed.scheme or not parsed.netloc:
        return []
    base = f"{parsed.scheme}://{parsed.netloc}"
    candidates = [f"{base}/favicon.ico"]

    html = download(url, timeout=FETCH_TIMEOUT, max_size=PAGE_MAX_SIZE)
    if html:
        text = html.decode("utf-8", errors="ignore")
        matches = re.findall(
            r'<link[^>]*(?:rel=["\'](?:icon|shortcut icon|apple-touch-icon)["\'][^>]*href=["\']([^"\'>\s]+)'
            r'|href=["\']([^"\'>\s]+)["\'][^>]*rel=["\'](?:icon|shortcut icon|apple-touch-icon)["\'])[^>]*>',
            text,
            re.IGNORECASE,
        )
        for m in matches:
            href = m[0] or m[1]
            if href:
                candidates.append(urllib.parse.urljoin(url, href))
    return candidates


def _google_favicon_url(url: str) -> Optional[str]:
    parsed = urllib.parse.urlparse(url)
    if not parsed.netloc:
        return None
    return f"https://www.google.com/s2/favicons?domain={parsed.netloc}&sz=64"


def _try_one(favicon_url: str, deadline: float) -> Optional[bytes]:
    remaining = deadline - time.monotonic()
    if remaining <= 0.3:
        return None
    # Give every candidate the same per-request timeout rather than letting the
    # first one consume the whole remaining budget: candidates are fetched
    # concurrently, so a uniform timeout keeps the total bounded by FETCH_TIMEOUT
    # (plus DNS resolution, which socket timeouts do not cover).
    return download(favicon_url, timeout=FETCH_TIMEOUT, max_size=ICON_MAX_SIZE)


def cache_favicon(url: str, images_dir: Path, uid: str, force: bool = False) -> Optional[Path]:
    """
    抓取并缓存站点图标，返回缓存文件路径；失败返回 None。

    对同一个地址并发调用时只有一次真正发起抓取，其余直接返回 None，
    避免大量书签同时渲染时对同一站点重复请求。
    force=True 时忽略失败冷却，供用户主动刷新使用。
    """
    if not url or not uid:
        return None
    if not (force_claim(url) if force else claim(url)):
        return None

    ok = False
    try:
        user_favicon_dir = Path(images_dir) / uid / "favicons"
        user_favicon_dir.mkdir(parents=True, exist_ok=True)
        key = cache_key(url)
        deadline = time.monotonic() + TOTAL_BUDGET

        targets = candidate_urls(url)
        google_url = _google_favicon_url(url)
        if google_url:
            targets.append(google_url)

        if targets:
            # 并发尝试：原来逐个串行等超时是卡顿的主因
            with ThreadPoolExecutor(max_workers=min(6, len(targets))) as pool:
                for data in pool.map(lambda t: _try_one(t, deadline), targets):
                    if data and is_valid_image(data):
                        mime = image_mime_from_bytes(data) or "image/png"
                        ext = FILE_TYPE_EXTENSIONS.get(mime, "png")
                        path = user_favicon_dir / f"{key}.{ext}"
                        path.write_bytes(data)
                        ok = True
                        return path
        return None
    except Exception:
        return None
    finally:
        _release(url, ok)


def cached_path(images_dir: Path, uid: str, url: str) -> Optional[Path]:
    """已有的缓存文件（可能来自当前用户目录或旧版全局目录）。"""
    key = cache_key(url)
    roots = [Path(images_dir) / uid / "favicons", Path(images_dir).parent / "favicons"]
    for root in roots:
        try:
            if not root.is_dir():
                continue
            for path in root.glob(f"{key}.*"):
                if path.is_file():
                    return path
        except Exception:
            continue
    return None
