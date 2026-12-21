"""Small input vocabulary, immutable UTF-8 documents, no path or command API."""
import math
import os
import re
import secrets
import stat
import unicodedata

MAX_TEXT = 32768
MAX_DOCS = 100
WIDTH, HEIGHT = 1280, 800


class Problem(Exception):
    def __init__(self, message="Invalid action", status=400):
        super().__init__(message)
        self.status = status


def filename(name):
    if not isinstance(name, str) or not 1 <= len(name) <= 100:
        raise Problem("Invalid file name")
    name = unicodedata.normalize("NFC", name)
    stem, _, ext = name.rpartition(".")
    if (not stem or not stem[0].isalnum() or ".." in name or
            ext.lower() not in ("txt", "md", "csv", "json", "log") or
            not all(c.isalnum() or c in " _-.\u200c" or unicodedata.category(c) == "Mn" for c in stem)
            or len(name.encode()) > 240):
        raise Problem("Use a plain document name such as report.txt")
    return name


def plain(value, limit):
    if (not isinstance(value, str) or len(value) > limit or
            re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\u202a-\u202e\u2066-\u2069]", value)):
        raise Problem("Invalid or oversized text")
    return value


class Documents:
    def __init__(self, root="/work"):
        self.fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)

    def close(self):
        os.close(self.fd)

    def files(self):
        result = []
        for name in os.listdir(self.fd):
            try:
                if filename(name) != name:
                    continue
                entry = os.stat(name, dir_fd=self.fd, follow_symlinks=False)
                if stat.S_ISREG(entry.st_mode) and entry.st_nlink == 1:
                    result.append(name)
            except (Problem, OSError):
                continue
        return sorted(result, key=str.casefold)

    def read(self, name):
        try:
            fd = os.open(filename(name), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=self.fd)
            with os.fdopen(fd, "rb") as src:
                entry = os.fstat(fd)
                if not stat.S_ISREG(entry.st_mode) or entry.st_nlink != 1 or entry.st_size > 4 * MAX_TEXT:
                    raise Problem("Not a plain document")
                return plain(src.read(MAX_TEXT * 4 + 1).decode("utf-8"), MAX_TEXT)
        except (OSError, UnicodeError):
            raise Problem("Document unavailable", 404) from None

    def write(self, name, text):
        name = filename(name)
        data = plain(text, MAX_TEXT).encode()
        files = self.files()
        if name in files:
            if self.read(name) == text:
                return
            raise Problem("That name is already in use. Choose another name.", 409)
        if len(files) >= MAX_DOCS:
            raise Problem("Document limit reached", 409)
        tmp = "." + secrets.token_hex(16)
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=self.fd)
        try:
            with os.fdopen(fd, "wb") as out:
                out.write(data)
                out.flush()
                os.fsync(out.fileno())
            # Publish atomically. link fails if a file or symlink already exists.
            os.link(tmp, name, src_dir_fd=self.fd, dst_dir_fd=self.fd, follow_symlinks=False)
        except FileExistsError:
            raise Problem("That name is already in use", 409) from None
        finally:
            os.unlink(tmp, dir_fd=self.fd)


KEYS = {k.lower(): k for k in ("Return", "Escape", "Tab", "BackSpace", "Delete", "Home", "End",
                                 "Up", "Down", "Right", "Left", "Prior", "Next", "space")}
KEYS.update({"enter": "Return", "pageup": "Prior", "pagedown": "Next", " ": "space",
             "forwarddelete": "Delete"})
KEYS.update({"arrow" + k.lower(): k for k in ("Up", "Down", "Left", "Right")})
KEYS.update({c: c for c in "abcdefghijklmnopqrstuvwxyz0123456789"})


def key_event(action):
    key, mods = action.get("key"), action.get("modifiers", [])
    if not isinstance(key, str) or key.lower() not in KEYS or not isinstance(mods, list) or len(mods) > 4:
        raise Problem()
    if any(not isinstance(m, str) or m.lower() not in ("ctrl", "control", "command", "shift", "option") for m in mods):
        raise Problem()
    names = {m.lower() for m in mods}
    symbol = KEYS[key.lower()]
    command = bool(names & {"ctrl", "control", "command"})
    word_move = "option" in names and symbol in ("Left", "Right", "BackSpace", "Delete")
    return symbol, command or word_move, "shift" in names


def pointer(action):
    def point(a, b):
        xy = [action.get(a), action.get(b)]
        if any(type(n) not in (int, float) or not 0 <= n <= 1 for n in xy):
            raise Problem()
        return ["mousemove", str(round(xy[0] * (WIDTH - 1))), str(round(xy[1] * (HEIGHT - 1)))]

    kind = action.get("kind")
    if kind == "scroll":
        delta = action.get("delta")
        if type(delta) is not int or not 1 <= abs(delta) <= 1200:
            raise Problem()
        args = point("x", "y") if "x" in action or "y" in action else []
        return args + ["click", "--repeat", str(math.ceil(abs(delta) / 100)), "--delay", "18",
                       "5" if delta > 0 else "4"]
    args = point("x", "y")
    if kind == "drag":
        return args + ["mousedown", "1"] + point("endX", "endY") + ["mouseup", "1"]
    if kind == "click":
        return args + ["click", "1"]
    if kind == "doubleClick":
        return args + ["click", "--repeat", "2", "--delay", "90", "1"]
    if kind == "move":
        return args
    raise Problem()
