"""Authentication and session management."""
from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional, Tuple

from crypto import (
    generate_remember_token,
    generate_session_id,
    hash_password,
    sign_cookie,
    verify_cookie,
    verify_password,
)
from db import Database, GUEST_UID
from utils import sanitize_uid


SESSION_COOKIE = "session"
REMEMBER_COOKIE = "remember"
SESSION_DAYS = 7
REMEMBER_DAYS = 30


def _parse_cookies(cookie_header: Optional[str]) -> Dict[str, str]:
    if not cookie_header:
        return {}
    cookies = {}
    for part in cookie_header.split(";"):
        if "=" in part:
            k, v = part.strip().split("=", 1)
            cookies[k] = v
    return cookies


def register(db: Database, uid: str, username: str, password: str) -> Tuple[bool, str]:
    try:
        uid = sanitize_uid(uid)
    except ValueError as e:
        return False, str(e)
    if len(username) < 1 or len(username) > 32:
        return False, "用户名长度应为 1-32 位"
    if len(password) < 6:
        return False, "密码长度至少 6 位"
    if db.get_user_by_uid(uid) or db.get_user_by_username(username):
        return False, "用户 ID 或用户名已存在"
    pw_hash = hash_password(password)
    if db.create_user(uid, username, pw_hash):
        return True, "注册成功"
    return False, "注册失败"


def login(db: Database, uid_or_username: str, password: str, remember: bool = False) -> Tuple[Optional[str], Optional[str], str]:
    user = db.get_user_by_uid(uid_or_username.lower().strip())
    if not user:
        user = db.get_user_by_username(uid_or_username.strip())
    if not user:
        return None, None, "用户不存在"
    if not verify_password(password, user["password_hash"]):
        return None, None, "密码错误"

    uid = user["uid"]
    sid = generate_session_id()
    expires = datetime.now(timezone.utc) + timedelta(days=REMEMBER_DAYS if remember else SESSION_DAYS)
    db.create_session(sid, uid, int(expires.timestamp() * 1000), remember)

    remember_token = None
    if remember:
        remember_token = generate_remember_token()
        db.create_remember_token(remember_token, uid, int(expires.timestamp() * 1000))

    return sid, remember_token, "登录成功"


def logout(db: Database, sid: Optional[str], remember_token: Optional[str]):
    if sid:
        db.delete_session(sid)
    if remember_token:
        db.delete_remember_token(remember_token)


def login_guest(db: Database) -> str:
    """为保留的游客账号创建一次性会话，返回 sid（无密码，不签发 remember）。"""
    sid = generate_session_id()
    expires = datetime.now(timezone.utc) + timedelta(days=SESSION_DAYS)
    db.create_session(sid, GUEST_UID, int(expires.timestamp() * 1000), remember=False)
    return sid


def get_current_user(db: Database, cookie_header: Optional[str]) -> Optional[dict]:
    cookies = _parse_cookies(cookie_header)
    sid = cookies.get(SESSION_COOKIE)
    if sid:
        sess = db.get_session(sid)
        if sess:
            user = db.get_user_by_uid(sess["uid"])
            if user:
                user["is_admin"] = bool(user.get("is_admin", 0)) or db.is_admin(user["uid"])
            return user

    remember = cookies.get(REMEMBER_COOKIE)
    if remember:
        token = db.get_remember_token(remember)
        if token:
            user = db.get_user_by_uid(token["uid"])
            if user:
                # Create a new session for auto-login
                sid = generate_session_id()
                expires = datetime.now(timezone.utc) + timedelta(days=SESSION_DAYS)
                db.create_session(sid, user["uid"], int(expires.timestamp() * 1000), remember=True)
                # Return both user and new sid so handler can update cookie
                user["_new_sid"] = sid
                user["is_admin"] = bool(user.get("is_admin", 0)) or db.is_admin(user["uid"])
                return user
    return None


def require_admin(db: Database, cookie_header: Optional[str]) -> Optional[dict]:
    user = get_current_user(db, cookie_header)
    if user and (user.get("is_admin") or db.is_admin(user["uid"])):
        return user
    return None


def set_auth_cookies(headers: List, sid: str, remember_token: Optional[str] = None):
    max_age_session = SESSION_DAYS * 24 * 3600
    headers.append(("Set-Cookie", f"{SESSION_COOKIE}={sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age_session}"))
    if remember_token:
        max_age_remember = REMEMBER_DAYS * 24 * 3600
        headers.append(("Set-Cookie", f"{REMEMBER_COOKIE}={remember_token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age_remember}"))


def clear_auth_cookies(headers: list):
    headers.append(("Set-Cookie", f"{SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"))
    headers.append(("Set-Cookie", f"{REMEMBER_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"))
