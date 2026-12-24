"""Cryptographic helpers using only Python standard library.

Password hashing: PBKDF2-HMAC-SHA256, 600k iterations, random 16-byte salt.
Field encryption: PBKDF2 key derivation + HMAC-CTR stream cipher + HMAC tag.
Cookie signing: HMAC-SHA256.
"""
import hashlib
import hmac
import os
import secrets
import struct
from typing import Optional


PASSWORD_ITERATIONS = 600_000
KEY_ITERATIONS = 100_000
SALT_LEN = 16
NONCE_LEN = 16
TAG_LEN = 32
COOKIE_SECRET_LEN = 32


def hash_password(password: str) -> str:
    salt = os.urandom(SALT_LEN)
    key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PASSWORD_ITERATIONS)
    return f"pbkdf2_sha256${PASSWORD_ITERATIONS}${salt.hex()}${key.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        _, iterations, salt_hex, key_hex = stored.split("$")
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(key_hex)
        got = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, int(iterations))
        return hmac.compare_digest(expected, got)
    except Exception:
        return False


def derive_key(password: str, salt: bytes, iterations: int = KEY_ITERATIONS) -> bytes:
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations, dklen=32)


def _keystream(key: bytes, nonce: bytes, length: int) -> bytes:
    out = bytearray()
    counter = 0
    while len(out) < length:
        block = hmac.new(key, nonce + struct.pack(">Q", counter), hashlib.sha256).digest()
        out.extend(block)
        counter += 1
    return bytes(out[:length])


def encrypt_field(kek: bytes, plaintext: str) -> bytes:
    data = plaintext.encode("utf-8")
    nonce = os.urandom(NONCE_LEN)
    ks = _keystream(kek, nonce, len(data))
    ciphertext = bytes(a ^ b for a, b in zip(data, ks))
    tag = hmac.new(kek, nonce + ciphertext, hashlib.sha256).digest()
    return nonce + ciphertext + tag


def decrypt_field(kek: bytes, blob: bytes) -> str:
    if len(blob) < NONCE_LEN + TAG_LEN:
        raise ValueError("ciphertext too short")
    nonce = blob[:NONCE_LEN]
    ciphertext = blob[NONCE_LEN:-TAG_LEN]
    tag = blob[-TAG_LEN:]
    expected = hmac.new(kek, nonce + ciphertext, hashlib.sha256).digest()
    if not hmac.compare_digest(expected, tag):
        raise ValueError("authentication failed")
    ks = _keystream(kek, nonce, len(ciphertext))
    plaintext = bytes(a ^ b for a, b in zip(ciphertext, ks))
    return plaintext.decode("utf-8")


def generate_cookie_secret() -> bytes:
    return secrets.token_bytes(COOKIE_SECRET_LEN)


def sign_cookie(value: str, secret: bytes) -> str:
    sig = hmac.new(secret, value.encode("utf-8"), hashlib.sha256).hexdigest()[:16]
    return f"{value}|{sig}"


def verify_cookie(signed: str, secret: bytes) -> Optional[str]:
    if "|" not in signed:
        return None
    value, sig = signed.rsplit("|", 1)
    expected = hmac.new(secret, value.encode("utf-8"), hashlib.sha256).hexdigest()[:16]
    if hmac.compare_digest(expected, sig):
        return value
    return None


def generate_session_id() -> str:
    return secrets.token_urlsafe(32)


def generate_remember_token() -> str:
    return secrets.token_urlsafe(32)
