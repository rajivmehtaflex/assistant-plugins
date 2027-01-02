#!/usr/bin/env python3
"""Function-level Python execution tracer for codespace.flow-visualizer.

Usage:
    python3 -u tracer.py <script.py> <out.jsonl> [--run-id <id>] [--root <folder>] [--] [script args...]

Emits generalized FlowEvent JSON Lines so the exact same WebSocket + SVG viewer
can visualize Python, Node.js, Pi Roam agent flows, and Cloudflare Workers.
"""

from __future__ import annotations

import json
import os
import re
import runpy
import sys
import time
import traceback
from typing import Any, IO

MAX_EVENTS = 20_000
MAX_DEPTH = 200
MAX_REPR = 100
SECRET_KEY_RE = re.compile(r"(password|passwd|token|api[_-]?key|secret|auth|hash)", re.IGNORECASE)
TRACER_PATH = os.path.realpath(__file__)


def safe_repr(value: Any) -> str:
    if isinstance(value, dict):
        sanitized = {
            k: ("•••" if isinstance(k, str) and SECRET_KEY_RE.search(k) else v)
            for k, v in value.items()
        }
        value = sanitized
    try:
        text = repr(value)
    except Exception as err:  # pragma: no cover
        text = f"<unreprable:{type(err).__name__}>"
    if len(text) > MAX_REPR:
        return text[: MAX_REPR - 1] + "…"
    return text


def mask_args(frame: Any) -> dict[str, str]:
    out: dict[str, str] = {}
    code = frame.f_code
    arg_count = code.co_argcount + code.co_posonlyargcount + code.co_kwonlyargcount
    names = code.co_varnames[:arg_count]
    for name in names:
        if SECRET_KEY_RE.search(name):
            out[name] = "•••"
        elif name in frame.f_locals:
            out[name] = safe_repr(frame.f_locals[name])
    return out


class FlowTracer:
    def __init__(self, root: str, script: str, run_id: str, out_file: IO[str]) -> None:
        self.root = os.path.realpath(root)
        self.script = os.path.realpath(script)
        self.run_id = run_id
        self.out = out_file
        self.start = time.perf_counter()
        self.event_count = 0
        self.call_stack: list[tuple[str, str, float]] = []
        self.truncated = False

    def relpath(self, path: str) -> str:
        real = os.path.realpath(path)
        try:
            rel = os.path.relpath(real, self.root)
            return rel.replace(os.sep, "/")
        except ValueError:
            return os.path.basename(real)

    def in_project(self, filename: str) -> bool:
        if not filename or filename.startswith("<"):
            return False
        real = os.path.realpath(filename)
        if real == TRACER_PATH:
            return False
        if "site-packages" in real or "dist-packages" in real:
            return False
        return real == self.root or real.startswith(self.root + os.sep)

    def elapsed_ms(self) -> float:
        return round((time.perf_counter() - self.start) * 1000.0, 2)

    def emit(self, event: dict[str, Any]) -> None:
        if self.event_count >= MAX_EVENTS:
            self.truncated = True
            return
        event.setdefault("t", self.elapsed_ms())
        event.setdefault("runId", self.run_id)
        event.setdefault("source", "python")
        self.out.write(json.dumps(event, ensure_ascii=False) + "\n")
        self.out.flush()
        self.event_count += 1

    def trace(self, frame: Any, event: str, arg: Any) -> Any:
        filename = frame.f_code.co_filename
        if not self.in_project(filename):
            return self.trace

        fn_name = frame.f_code.co_name
        if fn_name == "<module>":
            fn_label = "<module>"
        else:
            fn_label = fn_name

        to_lane = self.relpath(filename)
        caller_frame = frame.f_back
        if caller_frame is not None and self.in_project(caller_frame.f_code.co_filename):
            from_lane = self.relpath(caller_frame.f_code.co_filename)
            caller_line = caller_frame.f_lineno
        else:
            from_lane = "runtime"
            caller_line = 0

        if event == "call":
            depth = len(self.call_stack)
            if depth >= MAX_DEPTH:
                self.truncated = True
                return None
            self.call_stack.append((to_lane, fn_label, time.perf_counter()))
            self.emit(
                {
                    "kind": "call",
                    "fromLane": from_lane,
                    "toLane": to_lane,
                    "label": fn_label,
                    "depth": depth,
                    "file": to_lane,
                    "line": frame.f_lineno,
                    "callerLine": caller_line,
                    "args": mask_args(frame),
                }
            )
            return self.trace

        if event == "return":
            duration_ms = 0.0
            depth = max(0, len(self.call_stack) - 1)
            if self.call_stack:
                _, _, started = self.call_stack.pop()
                duration_ms = round((time.perf_counter() - started) * 1000.0, 2)
            self.emit(
                {
                    "kind": "return",
                    "fromLane": to_lane,
                    "toLane": from_lane,
                    "label": fn_label,
                    "depth": depth,
                    "durationMs": duration_ms,
                    "file": to_lane,
                    "line": frame.f_lineno,
                    "callerLine": caller_line,
                    "returned": safe_repr(arg),
                }
            )
            return self.trace

        if event == "exception":
            exc_type, exc_val, _ = arg
            exc_name = getattr(exc_type, "__name__", str(exc_type))
            exc_msg = safe_repr(str(exc_val)) if exc_val is not None else ""
            self.emit(
                {
                    "kind": "exception",
                    "fromLane": to_lane,
                    "toLane": from_lane,
                    "label": fn_label,
                    "depth": max(0, len(self.call_stack) - 1),
                    "file": to_lane,
                    "line": frame.f_lineno,
                    "callerLine": caller_line,
                    "exc": f"{exc_name}: {exc_msg}",
                }
            )
            return self.trace

        return self.trace


def parse_cli(argv: list[str]) -> tuple[str, str, str, str, list[str]]:
    if len(argv) < 2:
        raise SystemExit(
            "Usage: tracer.py <script.py> <out.jsonl> [--run-id <id>] [--root <folder>] [--] [script args...]"
        )
    script = argv[0]
    out_path = argv[1]
    run_id = os.path.splitext(os.path.basename(out_path))[0]
    root = os.path.dirname(os.path.realpath(script))
    rest = argv[2:]
    script_args: list[str] = []

    i = 0
    while i < len(rest):
        tok = rest[i]
        if tok == "--":
            script_args = rest[i + 1 :]
            break
        if tok == "--run-id" and i + 1 < len(rest):
            run_id = rest[i + 1]
            i += 2
            continue
        if tok == "--root" and i + 1 < len(rest):
            root = rest[i + 1]
            i += 2
            continue
        script_args.append(tok)
        i += 1

    return script, out_path, run_id, root, script_args


def main() -> int:
    script, out_path, run_id, root, script_args = parse_cli(sys.argv[1:])
    os.makedirs(os.path.dirname(os.path.realpath(out_path)), exist_ok=True)
    script_real = os.path.realpath(script)
    script_dir = os.path.dirname(script_real)
    exit_code = 0
    error_text = ""

    with open(out_path, "w", encoding="utf-8") as out_file:
        tracer = FlowTracer(root=root, script=script_real, run_id=run_id, out_file=out_file)
        tracer.emit(
            {
                "kind": "run_start",
                "fromLane": "runtime",
                "toLane": tracer.relpath(script_real),
                "label": os.path.basename(script_real),
                "depth": 0,
                "file": tracer.relpath(script_real),
                "attrs": {
                    "folder": os.path.realpath(root),
                    "script": tracer.relpath(script_real),
                    "pythonVersion": sys.version.split()[0],
                },
            }
        )

        old_argv = sys.argv
        old_path = list(sys.path)
        sys.argv = [script_real, *script_args]
        if script_dir not in sys.path:
            sys.path.insert(0, script_dir)

        try:
            sys.settrace(tracer.trace)
            runpy.run_path(script_real, run_name="__main__")
        except SystemExit as exc:
            code = exc.code
            if code is None or code == 0:
                exit_code = 0
            elif isinstance(code, int):
                exit_code = code
            else:
                exit_code = 1
                error_text = str(code)
        except Exception as exc:
            exit_code = 1
            error_text = f"{type(exc).__name__}: {exc}"
            traceback.print_exc()
        finally:
            sys.settrace(None)
            sys.argv = old_argv
            sys.path[:] = old_path
            tracer.emit(
                {
                    "kind": "run_end",
                    "fromLane": tracer.relpath(script_real),
                    "toLane": "runtime",
                    "label": "exit",
                    "depth": 0,
                    "attrs": {
                        "exitCode": exit_code,
                        "eventCount": tracer.event_count,
                        "truncated": tracer.truncated,
                        **({"error": safe_repr(error_text)} if error_text else {}),
                    },
                }
            )

    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
