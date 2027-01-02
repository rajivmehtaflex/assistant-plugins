"""Authentication helpers for login_demo."""

from db import find_user, write_audit_log


def verify_secret(expected_hash: str, password: str) -> bool:
    return f"hash:{password}" == expected_hash


def authenticate(email: str, password: str, api_key: str) -> dict[str, str]:
    user = find_user(email)
    if user is None:
        write_audit_log("login_failed", email, token=api_key)
        raise PermissionError(f"Unknown user: {email}")
    if not verify_secret(user["hash"], password):
        write_audit_log("bad_password", email, token=api_key)
        raise PermissionError("Invalid credentials")
    write_audit_log("login_ok", email, token=api_key)
    return {"userId": user["id"], "role": user["role"]}
