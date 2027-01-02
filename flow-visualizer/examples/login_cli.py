"""Sample stdin-driven script for exercising run_with_flow's stdin passthrough.

Reads two lines from stdin (email, then password). Feed them via run_with_flow's
stdin param, e.g. "alice@example.com\nwonderland\n".
"""

USERS = {
    "alice@example.com": {"password": "wonderland", "userId": "usr_001"},
}


def read_credentials():
    email = input("email: ")
    password = input("password: ")
    return email, password


def authenticate(email, password):
    user = USERS.get(email)
    if user is None or user["password"] != password:
        raise PermissionError(f"Invalid credentials for {email}")
    return {"userId": user["userId"]}


def main():
    email, password = read_credentials()
    session = authenticate(email, password)
    print(f"login ok: {session}")
    return session


if __name__ == "__main__":
    main()
