"""Mock database layer for login_demo."""

import time

USERS = {
    "rajiv@example.com": {
        "id": "usr_001",
        "role": "admin",
        "hash": "hash:super-secret-password",
    }
}


def find_user(email: str) -> dict[str, str] | None:
    time.sleep(0.03)
    return USERS.get(email)


def write_audit_log(action: str, email: str, token: str) -> str:
    time.sleep(0.02)
    return f"logged:{action}:{email}"
