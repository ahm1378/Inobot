"""Authenticated internal HTTP adapter; all GUI activity stays on the Tk thread."""
import concurrent.futures
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import queue
import signal
import subprocess
import threading
import time

from core import Problem


class Handler(BaseHTTPRequestHandler):
    server_version = "Desk"
    sys_version = ""

    def log_message(self, *_):
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(8)

    def reply(self, status, value):
        image = isinstance(value, bytes)
        body = value if image else json.dumps(value, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "image/jpeg" if image else "application/json; charset=utf-8")
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def request_data(self):
        auth = self.headers.get_all("Authorization", [])
        if len(auth) != 1 or not hmac.compare_digest(auth[0].encode("latin-1"), self.server.auth):
            raise Problem("Authentication required", 401)
        if self.command == "GET" and self.path == "/frame":
            return None
        if self.command != "POST" or self.path != "/action":
            raise Problem("Not found", 404)
        sizes = self.headers.get_all("Content-Length", [])
        if "Transfer-Encoding" in self.headers or len(sizes) != 1 or not sizes[0].isdigit():
            raise Problem()
        if self.headers.get_content_type() != "application/json":
            raise Problem("Expected JSON", 415)
        size = int(sizes[0])
        if size > 400000:
            raise Problem("Request too large", 413)
        raw = self.rfile.read(size)
        if len(raw) != size:
            raise Problem()
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict) or not isinstance(data.get("kind"), str):
            raise Problem()
        return data

    def dispatch(self):
        try:
            request = self.request_data()
            future = concurrent.futures.Future()
            self.server.jobs.put_nowait((request, future))
            try:
                result = future.result(10)
            except concurrent.futures.TimeoutError:
                future.cancel()
                raise Problem("Desktop busy", 503) from None
        except Problem as exc:
            self.reply(exc.status, {"error": str(exc)})
        except (ValueError, RecursionError):
            self.reply(400, {"error": "Invalid JSON"})
        except queue.Full:
            self.reply(503, {"error": "Desktop busy"})
        except Exception:
            self.reply(500, {"error": "Desktop request failed"})
        else:
            self.reply(200, result)

    do_GET = do_POST = do_HEAD = do_OPTIONS = do_PUT = do_DELETE = do_PATCH = dispatch


def frame():
    data = subprocess.run(
        ["/usr/bin/import", "-window", "root", "-quality", "84", "jpeg:-"],
        check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5,
    ).stdout
    if not data.startswith(b"\xff\xd8") or not data.endswith(b"\xff\xd9"):
        raise Problem("No frame available", 503)
    return data


def run():
    token = os.environ.pop("DESK_TOKEN", "")
    if not 24 <= len(token) <= 512 or not token.isascii() or not token.isprintable() or token.strip() != token:
        raise SystemExit("Set a random DESK_TOKEN of at least 24 ASCII characters.")
    if os.getuid() != 1000:
        raise SystemExit("Run as uid 1000.")
    os.umask(0o077)
    for name in ("/tmp/home", "/tmp/runtime", "/tmp/cache"):
        os.makedirs(name, mode=0o700, exist_ok=True)
    import tkinter as tk
    from desk import Desktop
    x = subprocess.Popen(["/usr/bin/Xvfb", ":99", "-screen", "0", "1280x800x24",
                          "-dpi", "96", "-nolisten", "tcp", "-noreset"])
    try:
        for _ in range(100):
            if x.poll() is not None:
                raise RuntimeError("Display failed")
            try:
                root = tk.Tk()
                break
            except tk.TclError:
                time.sleep(0.05)
        else:
            raise RuntimeError("Display timeout")
        desktop = Desktop(root)
        root.update()
        frame()  # fail startup if the image has no usable X11 screenshot codec
        with ThreadingHTTPServer(("0.0.0.0", 7890), Handler) as server:
            server.auth = ("Bearer " + token).encode("ascii")
            server.jobs = queue.Queue(maxsize=24)

            def pump():
                try:
                    action, reply = server.jobs.get_nowait()
                except queue.Empty:
                    pass
                else:
                    if reply.set_running_or_notify_cancel():
                        try:
                            root.update_idletasks()
                            reply.set_result(frame() if action is None else desktop.action(action))
                        except Exception as exc:
                            reply.set_exception(exc)
                root.after(16, pump)

            signal.signal(signal.SIGTERM, lambda *_: root.quit())
            threading.Thread(target=server.serve_forever, daemon=True).start()
            pump()
            try:
                root.mainloop()
            finally:
                server.shutdown()
                desktop.docs.close()
                root.destroy()
    finally:
        if x.poll() is None:
            x.terminate()
            x.wait(timeout=3)


if __name__ == "__main__":
    run()
