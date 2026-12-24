"""File browsing helpers ported from reference/EverythingServer.

These utilities use only the Python standard library and are intended to be
used by SelfServer's BaseHTTPRequestHandler based request handlers.
"""
import base64
import email
import email.policy
import math
import mimetypes
import os
import random
import re
import threading
import urllib.parse
from collections import OrderedDict
from datetime import datetime
from typing import Dict, List, Optional, Tuple, Union

import video_stream


# In-memory cache for directory listings. Keyed by (path, dir_mtime, breadcrumbs)
# so that edits inside the directory invalidate the entry automatically.
_MAX_DIR_CACHE = 200
_dir_cache: OrderedDict[tuple, Dict] = OrderedDict()
_dir_cache_lock = threading.Lock()


# Register extra MIME types for files not covered by the standard library.
mimetypes.add_type("video/x-matroska", ".mkv")
mimetypes.add_type("video/mp2t", ".ts")
mimetypes.add_type("video/x-msvideo", ".avi")
mimetypes.add_type("video/x-ms-wmv", ".wmv")
mimetypes.add_type("video/quicktime", ".mov")
mimetypes.add_type("application/pdf", ".pdf")
mimetypes.add_type("application/x-mimearchive", ".mht")
mimetypes.add_type("application/x-mimearchive", ".mhtml")


def _normcase_path(path: str) -> str:
    """Return a normalized path suitable for safe prefix comparisons."""
    return os.path.normcase(os.path.normpath(path))


def is_path_safe(file_path: str, mount_points: Dict[str, str]) -> bool:
    """Return True if file_path is inside one of the configured mount points.

    Path traversal attacks are prevented by normalizing the path before the
    prefix check.
    """
    if not file_path:
        return False
    norm_path = _normcase_path(file_path)
    for base in mount_points.values():
        norm_base = _normcase_path(base)
        if norm_path == norm_base:
            return True
        if not norm_base.endswith(os.sep):
            norm_base += os.sep
        if norm_path.startswith(norm_base):
            return True
    return False


def format_size(size: int) -> str:
    """Convert a byte count to a human-readable string such as '1.00 KB'."""
    if size == 0:
        return "0 Bytes"
    size_name = ("Bytes", "KB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB")
    i = int(math.floor(math.log(size, 1024)))
    i = min(i, len(size_name) - 1)
    p = math.pow(1024, i)
    s = size / p
    return f"{s:.2f} {size_name[i]}"


def _stat_or_none(path: str) -> Optional[os.stat_result]:
    try:
        return os.stat(path)
    except (OSError, FileNotFoundError):
        return None


def natural_sort_key(s: str) -> List:
    """Return a sort key that orders embedded numbers numerically."""
    parts = re.split(r"(\d+)", s.lower())
    key = []
    for part in parts:
        if part.isdigit():
            key.append(int(part))
        else:
            key.append(part)
    return key


def _find_mount_for_path(file_path: str, mount_points: Dict[str, str]) -> Optional[str]:
    """Return the mount point name that contains file_path, if any."""
    norm_path = _normcase_path(file_path)
    for name, base in mount_points.items():
        norm_base = _normcase_path(base)
        if not norm_base.endswith(os.sep):
            norm_base += os.sep
        if norm_path.startswith(norm_base) or norm_path == _normcase_path(base):
            return name
    return None


def _build_breadcrumbs(current_path: str, mount_name: str, mount_points: Dict[str, str]) -> List[Tuple[str, str]]:
    """Build breadcrumb tuples (label, query_string) for the current path."""
    base_path = mount_points[mount_name]
    breadcrumbs = [(mount_name, f"?mount={urllib.parse.quote(mount_name)}")]
    relative_path = os.path.relpath(current_path, base_path)
    temp_path = base_path
    for part in relative_path.replace("\\", "/").split("/"):
        if not part:
            continue
        temp_path = os.path.join(temp_path, part)
        breadcrumbs.append((part, f"?path={urllib.parse.quote(temp_path)}"))
    return breadcrumbs


def list_directory(path: str, mount_points: Dict[str, str]) -> Dict:
    """Return directory listing data for a mount point or real path.

    If *path* is empty, the mount point list is returned. If *path* is a mount
    point name, listing starts at that mount's root.
    """
    if not path:
        items = []
        for name, base in mount_points.items():
            items.append({
                "name": name,
                "is_dir": True,
                "size": "-",
                "modified": "-",
                "path": base,
            })
        items.sort(key=lambda x: x["name"].lower())
        return {
            "success": True,
            "items": items,
            "current_path": "",
            "breadcrumbs": [],
        }

    if path in mount_points:
        current_path = mount_points[path]
        breadcrumbs = [(path, f"?mount={urllib.parse.quote(path)}")]
        return _list_real_directory(current_path, breadcrumbs)

    if not is_path_safe(path, mount_points):
        return {
            "success": False,
            "error": "路径超出挂载点范围",
            "items": [],
            "current_path": path,
            "breadcrumbs": [],
        }

    if not os.path.isdir(path):
        return {
            "success": False,
            "error": "路径不存在或不是目录",
            "items": [],
            "current_path": path,
            "breadcrumbs": [],
        }

    mount_name = _find_mount_for_path(path, mount_points)
    if mount_name is None:
        breadcrumbs = [("根目录", "")]
    else:
        breadcrumbs = _build_breadcrumbs(path, mount_name, mount_points)

    return _list_real_directory(path, breadcrumbs)


def _list_real_directory(current_path: str, breadcrumbs: List[Tuple[str, str]]) -> Dict:
    """Scan *current_path* and return a directory listing payload.

    Uses ``os.scandir()`` to minimise system calls and caches results based on
    the directory's own mtime. The cache is bounded to avoid unbounded memory
    growth.
    """
    try:
        dir_mtime = os.stat(current_path).st_mtime
    except OSError:
        dir_mtime = 0

    cache_key = (current_path, dir_mtime, tuple(breadcrumbs))
    with _dir_cache_lock:
        if cache_key in _dir_cache:
            _dir_cache.move_to_end(cache_key)
            return _dir_cache[cache_key]

    items = []
    if os.path.isdir(current_path):
        try:
            with os.scandir(current_path) as it:
                for entry in it:
                    try:
                        stat_info = entry.stat(follow_symlinks=True)
                        is_dir = entry.is_dir(follow_symlinks=True)
                    except (OSError, FileNotFoundError):
                        continue
                    items.append({
                        "name": entry.name,
                        "is_dir": is_dir,
                        "size": format_size(stat_info.st_size) if not is_dir else "-",
                        "modified": datetime.fromtimestamp(stat_info.st_mtime).strftime("%Y-%m-%d %H:%M:%S"),
                        "path": entry.path,
                    })
        except OSError:
            items = []
        items.sort(key=lambda x: (not x["is_dir"], natural_sort_key(x["name"])))

    result = {
        "success": True,
        "items": items,
        "current_path": current_path,
        "breadcrumbs": breadcrumbs,
    }

    with _dir_cache_lock:
        _dir_cache[cache_key] = result
        _dir_cache.move_to_end(cache_key)
        while len(_dir_cache) > _MAX_DIR_CACHE:
            _dir_cache.popitem(last=False)

    return result


def search_files(query: str, mount_points: Dict[str, str], limit: int = 1000) -> List[Dict]:
    """Search file and directory names containing *query* across all mounts.

    Results are capped to *limit* to keep responses fast even on huge mounts.
    """
    if not query:
        return []

    query_lower = query.lower()
    results: List[Dict] = []

    for mount_name, base_path in mount_points.items():
        if not os.path.isdir(base_path):
            continue
        try:
            for root, dirs, files in os.walk(base_path):
                # 跳过 faststart 缓存目录，避免搜索结果里出现自动生成的副本
                dirs[:] = [d for d in dirs if not video_stream.is_cache_path(os.path.join(root, d))]
                for dirname in dirs:
                    if query_lower not in dirname.lower():
                        continue
                    dir_path = os.path.join(root, dirname)
                    stat_info = _stat_or_none(dir_path)
                    if stat_info is None:
                        continue
                    results.append({
                        "name": dirname,
                        "path": dir_path,
                        "is_dir": True,
                        "size": "-",
                        "mount": mount_name,
                        "modified": datetime.fromtimestamp(stat_info.st_mtime).strftime("%Y-%m-%d %H:%M:%S"),
                    })
                    if len(results) >= limit:
                        break

                if len(results) >= limit:
                    break

                for filename in files:
                    if query_lower not in filename.lower():
                        continue
                    file_path = os.path.join(root, filename)
                    stat_info = _stat_or_none(file_path)
                    if stat_info is None:
                        continue
                    results.append({
                        "name": filename,
                        "path": file_path,
                        "is_dir": False,
                        "size": format_size(stat_info.st_size),
                        "mount": mount_name,
                        "modified": datetime.fromtimestamp(stat_info.st_mtime).strftime("%Y-%m-%d %H:%M:%S"),
                    })
                    if len(results) >= limit:
                        break

                if len(results) >= limit:
                    break
        except Exception:
            continue

    results.sort(key=lambda x: (not x["is_dir"], x["name"].lower()))
    return results


def get_file_info(file_path: str, mount_points: Dict[str, str]) -> Optional[Tuple[str, str, int]]:
    """Return (mime_type, file_path, file_size) for a safe file, or None."""
    if not is_path_safe(file_path, mount_points):
        return None
    if not os.path.isfile(file_path):
        return None

    mime_type, _ = mimetypes.guess_type(file_path)
    mime_type = mime_type or "application/octet-stream"
    file_ext = os.path.splitext(file_path)[1].lower()
    if file_ext in (".mht", ".mhtml"):
        mime_type = "application/x-mimearchive"

    file_size = os.path.getsize(file_path)
    return mime_type, file_path, file_size


def _replace_resources_in_text(text: str, resources: Dict[str, str]) -> str:
    """Replace resource references in HTML/CSS text with data URLs."""
    for resource_id, data_url in resources.items():
        if not resource_id:
            continue
        text = text.replace(f'src="{resource_id}"', f'src="{data_url}"')
        text = text.replace(f"src='{resource_id}'", f'src="{data_url}"')
        text = text.replace(f'href="{resource_id}"', f'href="{data_url}"')
        text = text.replace(f"href='{resource_id}'", f'href="{data_url}"')
        text = text.replace(f"url({resource_id})", f"url({data_url})")
        text = text.replace(f'url("{resource_id}")', f"url({data_url})")
        text = text.replace(f"url('{resource_id}')", f"url({data_url})")
        text = text.replace(f"cid:{resource_id}", data_url)
    return text


def parse_mhtml_file(file_path: str) -> str:
    """Parse an MHTML/MHT file and return a self-contained HTML string."""
    with open(file_path, "rb") as f:
        msg = email.message_from_binary_file(f, policy=email.policy.compat32)

    html_content = None
    css_contents: Dict[str, str] = {}
    resources: Dict[str, str] = {}

    # First pass: collect all embedded resources.
    for part in msg.walk():
        content_type = part.get_content_type()
        content_location = part.get("Content-Location", "")
        content_id = part.get("Content-ID", "")

        resource_id = content_location if content_location else content_id
        if resource_id:
            resource_id = resource_id.strip()
            if resource_id.startswith("<") and resource_id.endswith(">"):
                resource_id = resource_id[1:-1]

        payload = part.get_payload(decode=True)
        if payload is None:
            continue

        if content_type == "text/html":
            if html_content is not None and len(payload) <= len(html_content.encode("utf-8")):
                continue
            charset = part.get_content_charset()
            html_content = _decode_text_payload(payload, charset)
        elif content_type == "text/css":
            css_text = _decode_text_payload(payload, "utf-8")
            if resource_id:
                css_contents[resource_id] = css_text
            b64_data = base64.b64encode(payload).decode("ascii")
            resources[resource_id] = f"data:{content_type};base64,{b64_data}"
        elif resource_id:
            b64_data = base64.b64encode(payload).decode("ascii")
            resources[resource_id] = f"data:{content_type};base64,{b64_data}"

    if not html_content:
        with open(file_path, "rb") as f:
            content = f.read()
        html_content = _decode_text_payload(content, "utf-8")

    # Inline CSS resource references and then the CSS itself.
    for css_id, css_text in css_contents.items():
        css_contents[css_id] = _replace_resources_in_text(css_text, resources)

    html_content = _replace_resources_in_text(html_content, resources)

    # Replace external stylesheet links with inline styles.
    link_pattern = r'<link[^>]*rel=["\']?stylesheet["\']?[^>]*href=["\']([^"\']+)["\'][^>]*>'
    for match in re.finditer(link_pattern, html_content, re.IGNORECASE):
        full_tag = match.group(0)
        href = match.group(1)
        css_text = None
        for css_id, css_content in css_contents.items():
            if href == css_id:
                css_text = css_content
                break
            href_name = href.split("/")[-1].split("?")[0]
            css_id_name = css_id.split("/")[-1].split("?")[0]
            if href_name == css_id_name or href.endswith(css_id_name) or css_id.endswith(href_name):
                css_text = css_content
                break
        if css_text:
            style_tag = f"<style>{css_text}</style>"
            html_content = html_content.replace(full_tag, style_tag)

    # Hide broken external images.
    img_pattern = r'<img[^>]*src="(?!data:)([^"]+)"[^>]*>'
    for match in re.finditer(img_pattern, html_content):
        full_tag = match.group(0)
        src_url = match.group(1)
        has_embedded = False
        for resource_id in resources:
            if src_url.endswith(resource_id.split("/")[-1]) or resource_id.endswith(src_url.split("/")[-1]):
                has_embedded = True
                break
        if not has_embedded and "onerror" not in full_tag:
            new_tag = full_tag.replace(">", ' onerror="this.style.display=\'none\'">')
            html_content = html_content.replace(full_tag, new_tag)

    # Remove layui-layer-move overlay elements.
    html_content = re.sub(r'<[dD][iI][vV]\b[^>]*\blayui-layer-move[^>]*>.*?</[dD][iI][vV]>', '', html_content, flags=re.DOTALL)
    html_content = re.sub(r'<[dD][iI][vV]\b[^>]*\blayui-layer-move[^>]*>', '', html_content)

    return html_content


def _decode_text_payload(payload: bytes, charset: Optional[str]) -> str:
    """Decode a text payload trying the declared charset and common fallbacks."""
    if charset:
        try:
            return payload.decode(charset)
        except (UnicodeDecodeError, LookupError):
            pass
    for enc in ("utf-8", "gbk", "gb2312", "gb18030", "latin-1"):
        try:
            return payload.decode(enc)
        except UnicodeDecodeError:
            continue
    return payload.decode("utf-8", errors="replace")


def get_images_in_directory(file_path: str, mount_points: Dict[str, str]) -> Dict:
    """Return all image files in the directory containing *file_path*."""
    if not file_path:
        return {"success": False, "error": "缺少路径", "images": [], "current_path": ""}

    full_path = _resolve_file_or_dir_path(file_path, mount_points)
    if isinstance(full_path, dict):
        return full_path

    if not is_path_safe(full_path, mount_points):
        return {
            "success": False,
            "error": f"路径超出挂载点范围: {full_path}",
            "images": [],
            "current_path": file_path,
        }
    if not os.path.isdir(full_path):
        return {
            "success": False,
            "error": f"目录不存在: {full_path}",
            "images": [],
            "current_path": file_path,
        }

    image_extensions = {".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp"}
    image_files = []
    for file in os.listdir(full_path):
        file_full_path = os.path.join(full_path, file)
        if os.path.isfile(file_full_path):
            ext = os.path.splitext(file)[1].lower()
            if ext in image_extensions:
                image_files.append({"name": file, "path": file_full_path})

    image_files.sort(key=lambda x: natural_sort_key(x["name"]))
    return {
        "success": True,
        "images": image_files,
        "current_path": full_path,
    }


def _resolve_file_or_dir_path(file_path: str, mount_points: Dict[str, str]) -> Union[str, Dict]:
    """Resolve a path that may be a mount name, a full path, or a relative path."""
    if file_path in mount_points:
        return mount_points[file_path]

    if os.path.isfile(file_path):
        return os.path.dirname(file_path)
    if os.path.isdir(file_path):
        return file_path

    for base in mount_points.values():
        test_path = os.path.normpath(os.path.join(base, file_path))
        if is_path_safe(test_path, mount_points) and os.path.exists(test_path):
            if os.path.isfile(test_path):
                return os.path.dirname(test_path)
            return test_path

    return {"success": False, "error": f"路径不存在: {file_path}", "images": [], "current_path": file_path}


def get_douyin_videos(path: str, mount_points: Dict[str, str]) -> Dict:
    """Return video files under *path* for the Douyin-style player.

    If *path* is empty, the first configured mount point is used.
    """
    video_extensions = {".mp4", ".webm", ".ogg", ".mov", ".mkv", ".avi", ".wmv", ".ts"}

    if not mount_points:
        return {"success": False, "error": "没有配置挂载点", "videos": [], "current_path": ""}

    first_mount = next(iter(mount_points.values()))

    if not path:
        real_path = first_mount
        base_mount_path = first_mount
    elif path in mount_points:
        real_path = mount_points[path]
        base_mount_path = real_path
    elif os.path.isdir(path) and is_path_safe(path, mount_points):
        real_path = path
        base_mount_path = None
        for base in mount_points.values():
            norm_base = _normcase_path(base)
            if not norm_base.endswith(os.sep):
                norm_base += os.sep
            if _normcase_path(real_path).startswith(norm_base):
                base_mount_path = base
                break
        if base_mount_path is None:
            base_mount_path = first_mount
    else:
        real_path = os.path.normpath(os.path.join(first_mount, path))
        base_mount_path = first_mount

    if not os.path.isdir(real_path):
        return {"success": False, "error": "目录不存在", "videos": [], "current_path": real_path}

    video_files = []
    try:
        for root, dirs, files in os.walk(real_path):
            # 跳过 faststart 缓存目录：里面是自动生成的副本，不是用户视频。
            dirs[:] = [d for d in dirs if not video_stream.is_cache_path(os.path.join(root, d))]
            for file in files:
                ext = os.path.splitext(file)[1].lower()
                if ext not in video_extensions:
                    continue
                abs_path = os.path.join(root, file)
                rel_path = os.path.relpath(abs_path, base_mount_path).replace("\\", "/")
                file_size = os.path.getsize(abs_path)
                modified_time = os.path.getmtime(abs_path)
                video_files.append({
                    "name": file,
                    "path": rel_path,
                    "abs_path": abs_path,
                    "size": format_size(file_size),
                    "modified": datetime.fromtimestamp(modified_time).strftime("%Y-%m-%d %H:%M:%S"),
                })
    except Exception as e:
        return {"success": False, "error": str(e), "videos": [], "current_path": real_path}

    video_files.sort(key=lambda x: x["modified"], reverse=True)
    random.shuffle(video_files)
    return {
        "success": True,
        "videos": video_files,
        "current_path": real_path,
    }
