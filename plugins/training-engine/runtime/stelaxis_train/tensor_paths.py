"""Translate validated file paths for native tensor libraries on Windows."""
import os


def native(path):
    name = os.fspath(path)
    if os.name != "nt":
        return name
    name = os.path.abspath(name)
    if name.startswith("\\\\?\\") or len(name.encode("utf-16-le")) < 480:
        return name
    if name.startswith("\\\\"):
        return "\\\\?\\UNC\\" + name[2:]
    return "\\\\?\\" + name
