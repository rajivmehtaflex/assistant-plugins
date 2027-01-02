"""Recursive demo: fan-out self-calls and visible call depth in the flow viewer.

Usage (args passthrough): run_with_flow(script="fibonacci.py", args=["7"])
"""

import sys


def fib(n):
    if n < 2:
        return n
    return fib(n - 1) + fib(n - 2)


def main():
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 7
    result = fib(n)
    print(f"fib({n}) = {result}")
    return result


if __name__ == "__main__":
    main()
