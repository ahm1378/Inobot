"""Offline checks. No GUI session, listener or outside requests."""
from email.message import Message
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest

from core import Documents, Problem, filename, key_event, plain, pointer
from worker import Handler


class DesktopTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.docs = Documents(self.dir)
        self.addCleanup(self.docs.close)

    def test_persistent_unicode_and_no_overwrite(self):
        name = "گزارش روز.md"
        text = "سلام\nخلاصه ۱\n"
        self.docs.write(name, text)
        self.docs.write(name, text)
        with self.assertRaises(Problem) as failure:
            self.docs.write(name, "different")
        self.assertEqual(failure.exception.status, 409)
        other = Documents(self.dir)
        self.addCleanup(other.close)
        self.assertEqual(other.read(name), text)
        self.assertEqual(other.files(), [name])

    def test_no_paths_links_or_scripts(self):
        for name in ["../other.txt", ".hidden.txt", "a..b.txt", "/root.txt", "run.sh",
                     "a.md/hello.txt", "test\\file.txt", "--bash.txt", "a\x00.txt", "b\n.txt", 1]:
            with self.assertRaises(Problem):
                filename(name)
        self.docs.write("safe.txt", "unchanged")
        (self.dir / "link.txt").symlink_to("safe.txt")
        self.assertEqual(self.docs.files(), ["safe.txt"])
        with self.assertRaises(Problem):
            self.docs.read("link.txt")
        with self.assertRaises(Problem):
            self.docs.write("link.txt", "new")
        self.assertEqual(self.docs.read("safe.txt"), "unchanged")

    def test_input_limits(self):
        self.assertEqual(plain("س"*500, 500), "س"*500)
        for text in ["a"*501, "\x00", "\ud800", None]:
            with self.assertRaises(Problem):
                plain(text, 500)
        with self.assertRaises(Problem):
            self.docs.write("large.txt", "x"*32769)

    def test_mouse_arguments_are_generated_only_from_checked_numbers(self):
        self.assertEqual(pointer(dict(kind="click", x=1, y=1)), ["mousemove", "1279", "799", "click", "1"])
        self.assertEqual(pointer(dict(kind="drag", x=0, y=0, endX=1, endY=1)),
                         ["mousemove", "0", "0", "mousedown", "1", "mousemove", "1279", "799", "mouseup", "1"])
        for delta in [0, 1201, -1201, 0.1, True]:
            with self.assertRaises(Problem):
                pointer(dict(kind="scroll", delta=delta))
        for x in ["0", False, float("nan"), -1, 1.01]:
            with self.assertRaises(Problem):
                pointer(dict(kind="move", x=x, y=0.5))
        with self.assertRaises(Problem):
            pointer(dict(kind="exec", x=1, y=1))

    def test_modifiers_and_key_whitelist(self):
        self.assertEqual(key_event(dict(key="a", modifiers=["command"])), ("a", True, False))
        self.assertEqual(key_event(dict(key="forwardDelete")), ("Delete", False, False))
        for item in [dict(key="Super_L"), dict(key="F4"), dict(key="x", modifiers=["exec"])]:
            with self.assertRaises(Problem):
                key_event(item)

    def test_authentication_before_actions_and_frames(self):
        h = Handler.__new__(Handler)
        h.server = SimpleNamespace(auth=b"Bearer example")
        h.headers = Message()
        h.command, h.path = "GET", "/frame"
        with self.assertRaises(Problem) as missing:
            h.request_data()
        self.assertEqual(missing.exception.status, 401)
        h.command, h.path = "POST", "/action"
        h.headers["Authorization"] = "Bearer nope"
        with self.assertRaises(Problem) as wrong:
            h.request_data()
        self.assertEqual(wrong.exception.status, 401)
        h.headers.replace_header("Authorization", "Bearer example")
        raw = b'{"kind":"inspect"}'
        h.rfile = BytesIO(raw)
        h.headers["Content-Type"] = "application/json"
        h.headers["Content-Length"] = str(len(raw))
        self.assertEqual(h.request_data(), {"kind": "inspect"})
        h.command, h.path = "GET", "/frame"
        self.assertIsNone(h.request_data())
        h.headers["Authorization"] = "Bearer example"
        with self.assertRaises(Problem):
            h.request_data()
