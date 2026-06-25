from crypto import hash_password, verify_password, derive_key, encrypt_field, decrypt_field, sign_cookie, verify_cookie


def test_password_hash():
    h = hash_password("secret")
    assert verify_password("secret", h)
    assert not verify_password("wrong", h)


def test_field_encryption():
    kek = derive_key("db_password", b"salt_salt_salt_12")
    ct = encrypt_field(kek, "hello world 中文")
    pt = decrypt_field(kek, ct)
    assert pt == "hello world 中文"


def test_cookie_signing():
    secret = b"x" * 32
    signed = sign_cookie("session123", secret)
    assert verify_cookie(signed, secret) == "session123"
    assert verify_cookie("tampered|abc", secret) is None
