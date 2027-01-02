"""Sample multi-module login flow for verifying codespace.flow-visualizer."""

import time
from auth import authenticate


def run_demo() -> None:
    print("Starting login demo...")
    time.sleep(0.05)
    result = authenticate("rajiv@example.com", password="super-secret-password", api_key="sk-live-12345")
    print("Login result:", result)
    time.sleep(0.05)
    try:
        authenticate("nobody@example.com", password="wrong-password", api_key="sk-test-99999")
    except PermissionError as err:
        print("Handled expected error:", err)


if __name__ == "__main__":
    run_demo()
