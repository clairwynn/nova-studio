"""Bounded failure summaries without source lines, local paths or runtime credentials."""
from __future__ import annotations

import re
import traceback


def safe_failure(exc):
    kind = type(exc).__name__
    text = " ".join(str(exc).split())
    if re.search(r"(?i)token|password|secret|api[_-]?key|cookie|authorization|bearer|hf_|sk-|gh[pousr]_|"
                 r"(?i:oauth|ya29\.|https?://)|[a-zA-Z0-9_+\-]{36,}", text):
        text = "[redacted]"
    else:
        text = re.sub(r"(?:[A-Za-z]:)?[/\\][^ ,;]+", "[path]", text)
    return (kind + (": " + text if text else ""))[:126]


def failure_tail(exc):
    frames = traceback.extract_tb(exc.__traceback__)[-6:]
    return [f"[trace] {frame.name}:{frame.lineno}" for frame in frames] + ["[failure] " + safe_failure(exc)]
