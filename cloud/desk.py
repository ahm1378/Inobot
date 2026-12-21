"""One fixed-purpose X11 desktop. No file pickers, external apps or interpreters."""
import ctypes
import subprocess
import textwrap
import tkinter as tk
import unicodedata
from decimal import Decimal, DecimalException

from core import Documents, MAX_TEXT, Problem, filename, key_event, plain, pointer

INK, MUTED, DARK, TEAL, PAPER = "#182d39", "#657788", "#152834", "#087865", "#f3f6f7"
FONT = "DejaVu Sans"
bidi = ctypes.CDLL("libfribidi.so.0").fribidi_log2vis
char = ctypes.c_uint32
bidi.argtypes = [ctypes.POINTER(char), ctypes.c_int, ctypes.POINTER(char), ctypes.POINTER(char),
                 ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]


def visual(line):
    if not line:
        return line
    array = char * len(line)
    result = array()
    direction = char(64)  # FRIBIDI_PAR_ON, infer base direction
    bidi(array(*map(ord, line)), len(line), ctypes.byref(direction), result, None, None, None)
    return "".join(chr(c) for c in result if c not in (0, 0xFEFF))


def label(parent, text, x, y, size=11, color=INK, bold=False, **kwargs):
    node = tk.Label(parent, text=text, bg=parent["bg"], fg=color, padx=0, pady=0,
                    font=(FONT, size, "bold" if bold else "normal"), **kwargs)
    node.place(x=x, y=y)
    return node


def button(parent, text, x, y, width, command, bg=TEAL, fg="white"):
    node = tk.Button(parent, text=text, bg=bg, fg=fg, bd=0, cursor="hand2", relief="flat",
                     activebackground="#bee8de", activeforeground=INK, highlightthickness=0,
                     font=(FONT, 11, "bold"), command=command, takefocus=False)
    node.place(x=x, y=y, width=width, height=42)
    return node


class Desktop:
    def __init__(self, root):
        self.root, self.docs = root, Documents()
        self.copies = {}
        root.title("Desk")
        root.overrideredirect(True)
        root.geometry("1280x800+0+0")
        root.configure(bg=PAPER)
        side = tk.Frame(root, bg=DARK)
        side.place(x=0, y=0, width=265, height=800)
        label(side, "◈", 24, 21, 28, "#65dec1")
        label(side, "Desk", 74, 26, 22, "white", True)
        button(side, "+   New document", 23, 100, 219, self.new, "#b0f1dc", DARK)
        label(side, "DOCUMENTS", 25, 182, 10, "#9eb2be", True)
        self.files = tk.Listbox(side, bg=DARK, fg="#e1ecf0", selectbackground="#30515c",
                                selectforeground="white", bd=0, highlightthickness=0, activestyle="none",
                                font=(FONT, 12), exportselection=False, takefocus=False)
        self.files.place(x=23, y=219, width=219, height=470)
        self.files.bind("<ButtonRelease-1>", self.pick)
        button(side, "Calculator", 23, 724, 219, self.calculator, "#264453")
        self.name = tk.StringVar()
        self.entry = tk.Entry(root, textvariable=self.name, font=(FONT, 17, "bold"), bd=0, fg=INK,
                              bg=PAPER, selectbackground=TEAL, highlightthickness=0)
        self.entry.place(x=309, y=25, width=548, height=50)
        self.preview_button = button(root, "Preview", 880, 30, 147, self.toggle, "#dfebea", TEAL)
        button(root, "Save copy", 1042, 30, 194, self.save)
        self.editor = tk.Text(root, undo=True, maxundo=40, wrap="word", padx=48, pady=42,
                              font=(FONT, 14), bd=0, highlightthickness=1, highlightbackground="#dfe7ea",
                              highlightcolor="#9bcfc4", insertbackground=TEAL, selectbackground=TEAL,
                              bg="white", fg=INK, spacing1=4, spacing3=4)
        self.editor.place(x=309, y=103, width=927, height=617)
        self.preview = tk.Text(root, wrap="word", font=(FONT, 14), bg="white", fg=INK, bd=0,
                               padx=48, pady=42, spacing1=4, spacing3=4)
        self.preview.tag_configure("rtl", justify="right")
        self.notice = label(root, "", 310, 749, 10, MUTED)
        self.count = label(root, "", 1064, 749, 10, MUTED)
        self.editor.bind("<<Modified>>", self.changed)
        self.calc = tk.Frame(root, bg="#e1ebee", padx=12, pady=12)
        self.build_calculator()
        self.current, self.original = "", ""
        self.new()
        self.editor.focus_force()

    def changed(self, _=None):
        if self.editor.edit_modified():
            self.count.configure(text=f"{len(self.text()):,} characters")
            self.editor.edit_modified(False)

    def text(self):
        return self.editor.get("1.0", "end-1c")

    def pick(self, _):
        selected = self.files.curselection()
        if selected:
            try:
                self.load(self.names[selected[0]])
            except Problem as error:
                self.notice.configure(text=str(error))

    def refresh(self):
        self.names = sorted(set(self.docs.files()) | set(self.copies) | {self.current}, key=str.casefold)
        self.files.delete(0, "end")
        for name in self.names:
            self.files.insert("end", "  " + visual(name))
        index = self.names.index(self.current)
        self.files.selection_set(index)
        self.files.see(index)

    def load(self, name, data=None, saved=False):
        if data is None and name == self.current and self.text() != self.original:
            return
        if data is None:
            data = self.copies[name] if name in self.copies else self.docs.read(name)
        if self.current and (self.current != name or saved):
            before = self.text()
            if before != self.original and not saved:
                if len(self.copies) >= 100 and self.current not in self.copies:
                    raise Problem("Save a document before switching.", 409)
                self.copies[self.current] = before
        if saved:
            self.copies.pop(name, None)
        self.calc.place_forget()
        self.hide_preview()
        self.current = name
        self.original = data if name not in self.copies else None
        self.name.set(name)
        self.editor.delete("1.0", "end")
        self.editor.insert("1.0", data)
        self.editor.edit_reset()
        self.editor.mark_set("insert", "end-1c")
        self.editor.yview_moveto(0)
        self.editor.focus_set()
        self.refresh()
        self.notice.configure(text="Saved" if saved else "Ctrl + S   Save a copy      ·      Ctrl + N   New document")

    def new(self):
        taken = set(self.docs.files()) | set(self.copies) | {self.current}
        i = 1
        while f"Note {i}.txt" in taken:
            i += 1
        self.load(f"Note {i}.txt", "")

    def save(self):
        try:
            name = filename(self.name.get())
            data = self.text()
            stem, ext = name.rsplit(".", 1)
            if name in self.docs.files() and self.docs.read(name) != data:
                i = 2
                while f"{stem}-{i}.{ext}" in self.docs.files():
                    i += 1
                name = filename(f"{stem}-{i}.{ext}")
            self.docs.write(name, data)
            self.copies.pop(self.current, None)
            self.load(name, data, saved=True)
        except (Problem, OSError) as exc:
            self.notice.configure(text=str(exc) if isinstance(exc, Problem) else "Could not save this document.")

    def hide_preview(self):
        self.preview.place_forget()
        self.preview_button.configure(text="Preview")

    def toggle(self):
        if self.preview.winfo_manager():
            self.hide_preview()
            self.editor.focus_set()
            return
        self.preview.configure(state="normal")
        self.preview.delete("1.0", "end")
        for line in self.text().split("\n"):
            rtl = any(unicodedata.bidirectional(c) in ("AL", "R") for c in line)
            for part in textwrap.wrap(line, width=64, replace_whitespace=False) or [""]:
                # Set the base direction on wrapped visual lines only. The
                # editor and exported document keep the original Unicode text.
                shown = visual(("\u200f" if rtl else "") + part).replace("\u200f", "")
                self.preview.insert("end", shown + "\n", "rtl" if rtl else "ltr")
        self.preview.configure(state="disabled")
        self.preview.place(x=309, y=103, width=927, height=617)
        self.preview_button.configure(text="Edit")

    def build_calculator(self):
        self.number = tk.StringVar(value="0")
        self.left, self.op, self.fresh = None, None, True
        tk.Label(self.calc, textvariable=self.number, anchor="e", width=16, bg="white",
                 fg=INK, font=(FONT, 18, "bold"), pady=12).grid(row=0, columnspan=4, sticky="ew")
        for i, key in enumerate("789/456*123-0.C+"):
            tk.Button(self.calc, text=key, width=4, height=2, bg="white", fg=INK, relief="flat",
                      command=lambda k=key: self.calculate(k)).grid(row=i//4+1, column=i%4, padx=2, pady=2)
        tk.Button(self.calc, text="Close", command=self.calc.place_forget).grid(row=5, columnspan=2, sticky="ew")
        tk.Button(self.calc, text="=", bg=TEAL, fg="white",
                  command=lambda: self.calculate("=")).grid(row=5, column=2, columnspan=2, sticky="ew")

    def calculator(self):
        if self.calc.winfo_manager():
            self.calc.place_forget()
        else:
            self.calc.place(x=280, y=365)
            self.calc.lift()

    def calculate(self, key):
        value = self.number.get()
        if key == "C" or value == "Error":
            self.left, self.op, self.fresh = None, None, True
            self.number.set("0")
        elif key in "0123456789.":
            text = "" if self.fresh else value
            if len(text) < 14 and not (key == "." and "." in text):
                self.number.set(("0" if not text and key == "." else text) + key)
                self.fresh = False
        else:
            try:
                n = Decimal(value)
                if self.op and not self.fresh:
                    n = {"+": Decimal.__add__, "-": Decimal.__sub__, "*": Decimal.__mul__,
                         "/": Decimal.__truediv__}[self.op](self.left, n)
                    self.number.set(format(n, ".12g"))
                self.left, self.op, self.fresh = n, None if key == "=" else key, True
            except DecimalException:
                self.number.set("Error")

    def edit(self, action):
        self.hide_preview()
        w = self.entry if self.root.focus_get() == self.entry else self.editor
        w.focus_set()
        if action["kind"] == "key":
            key, ctrl, shift = key_event(action)
            if ctrl and key in ("n", "s"):
                return self.new() if key == "n" else self.save()
            if ctrl and key == "a":
                if w == self.editor:
                    w.tag_add("sel", "1.0", "end-1c")
                else:
                    w.selection_range(0, "end")
                return
            if ctrl and key in ("c", "x", "z", "y"):
                return w.event_generate({"c": "<<Copy>>", "x": "<<Cut>>", "z": "<<Undo>>", "y": "<<Redo>>"}[key])
            if ctrl and key == "v":
                try:
                    text = plain(self.root.clipboard_get(), MAX_TEXT)
                except tk.TclError:
                    return
            elif not ctrl and (len(key) == 1 or key in ("space", "Return", "Tab")):
                text = {"space": " ", "Return": "\n", "Tab": "\t"}.get(key, key.upper() if shift else key)
            elif len(key) > 1:
                return w.event_generate("<KeyPress>", keysym=key, state=int(shift) + 4*int(ctrl))
            else:
                raise Problem()
        else:
            text = plain(action.get("text"), 500)
        try:
            start, end = ("sel.first", "sel.last")
            selected = w.get(start, end) if w == self.editor else w.get()[w.index(start):w.index(end)]
        except tk.TclError:
            selected = ""
        current = self.text() if w == self.editor else w.get()
        if len(current) + len(text) - len(selected) > (MAX_TEXT if w == self.editor else 100):
            raise Problem("Text limit reached")
        if selected:
            w.delete(start, end)
        w.insert("insert", text)
        if w == self.editor:
            w.see("insert")

    def action(self, request):
        kind = request.get("kind")
        if kind == "inspect":
            return {"ok": True, "title": self.current, "files": self.docs.files(), "text": self.text()}
        if kind in ("open", "write"):
            name = filename(request.get("name"))
            if kind == "write":
                text = plain(request.get("text"), MAX_TEXT)
                if name in self.copies or (name == self.current and self.text() != self.original and self.text() != text):
                    raise Problem("Unsaved changes. Choose another name.", 409)
                self.docs.write(name, text)
                self.load(name, text)
            else:
                data = self.docs.read(name)
                if name in self.copies or (name == self.current and self.text() != self.original):
                    raise Problem("Unsaved changes. Save a copy first.", 409)
                self.load(name, data)
            if any(unicodedata.bidirectional(c) in ("AL", "R") for c in self.text()):
                self.toggle()
        elif kind in ("key", "text"):
            self.edit(request)
        else:
            subprocess.run(["/usr/bin/xdotool", *pointer(request)], check=True, timeout=3,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return {"ok": True}
