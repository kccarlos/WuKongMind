"""The facts of the /developers/ page, read from the repository and checked against it.

build.py calls apply() once for the page "developers". It reads

    site/pages/developers/facts.json      what the page states, without its sentences
    site/pages/developers/sample.user.js  the saved script the page shows
    site/lang/<code>/developers.json      the sentences (given to apply() by build.py)

and looks every entry up in the file it names: each tool in the tool registry (in both directions), each
step label, each default in the settings model, each command in its document, each quoted sentence in its
file, each line of the sample script in the serializer and in the screenshot fixture. Line numbers in the
links are found here, never written down. One entry that is not where facts.json says stops the build.

    python3 -I scripts/site/dev_checks.py --ledger    every statement with its file, line, words and confidence

Standard library only.
"""
import html
import json
import os
import re
import sys
import textwrap

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
SITE = os.path.join(ROOT, "site")
PAGE = os.path.join(SITE, "pages", "developers")
NO_ASK = ("no", "no_js", "none")  # the answers of the "does it ask first" column that are a no


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def label(path):
    """How a file is named in a link: its name, with its folder when the name alone could be another file."""
    return path if path.count("/") == 1 and not path.startswith(("WukongMind/", "docs/")) else path.split("/")[-1]


def plain(text):
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", "", text))).strip()


class Check:
    def __init__(self, strings, blob, repo, app=None):
        self.strings, self.blob, self.repo = strings, blob, repo
        # app: the app's own string for an English one, in the language of the page (build.py reads the string
        # catalogue). The checks below stay on the English label in the Swift source; only what is shown changes.
        self.app = app or (lambda english: english)
        self.facts = json.loads(read(os.path.join(PAGE, "facts.json")))
        self.problems, self.cache, self.where = [], {}, {}
        self.values, self.lists, self.used, self.rows = {}, {}, set(), []

    def fail(self, message):
        self.problems.append(message)

    def text(self, path):
        if path not in self.cache:
            full = os.path.join(ROOT, path)
            if not os.path.exists(full):
                self.fail("%s is not in the repository" % path)
            self.cache[path] = read(full) if os.path.isfile(full) else ""
        return self.cache[path]

    def line(self, path, needle):
        """The line of path where needle starts, 0 when it is not there. Runs of white space match each other,
        so a sentence that a document wraps over two lines is still found."""
        text = self.text(path)
        m = re.search(r"\s+".join(re.escape(w) for w in needle.split()), text) if needle.strip() else None
        return text.count("\n", 0, m.start()) + 1 if m else 0

    def string(self, *keys):
        node = self.strings
        for key in keys:
            node = node.get(key) if isinstance(node, dict) else None
        if not isinstance(node, (str, dict)):
            self.fail("developers.json has no %s" % ".".join(keys))
            return ""
        return node

    # --- Sources: a file, the words that must be in it, and the link the page shows ---

    def sources(self):
        for sid, entry in self.facts["sources"].items():
            path, conf, needle = entry[:3]
            anchor = entry[3] if len(entry) > 3 else ""
            n = self.line(path, needle)
            if needle and not n and os.path.exists(os.path.join(ROOT, path)):
                self.fail("source %s: %s does not contain %r" % (sid, path, needle))
            # GitHub shows a Markdown file rendered, where a line anchor does nothing: link its heading instead.
            fragment = ("#" + anchor if anchor else "") if path.endswith(".md") else ("#L%d" % n if n else "")
            self.where[sid] = {"path": path, "conf": conf, "line": n, "needle": needle,
                               "href": self.blob + path + fragment, "at": label(path) + (":%d" % n if n else "")}

    def cite(self, ids, conf=None, says=""):
        """The links after a statement, and the mark when no document backs it."""
        known = [i for i in ids if i in self.where]
        for i in set(ids) - set(known):
            self.fail("facts.json names the source %r, which it does not define" % i)
        if not known:
            return ""
        self.used.update(known)
        confs = conf or "".join(sorted({self.where[i]["conf"] for i in known}))
        if conf is None and "D" in confs:
            confs = "D"
        self.rows += [(says, i, confs) for i in known]
        parts = []
        for w in (self.where[i] for i in known):  # two sources on one line of one file are one link
            link = '<a class="dv-s" href="%s">%s</a>' % (w["href"], html.escape(w["at"]))
            parts += [link] if link not in parts else []
        parts += ['<span class="seal">%s</span>' % self.string("marks", c.lower()) for c in confs if c in "LS"]
        return " ".join(parts)

    def quote(self, sid):
        """The words of a source as the page shows them: the Markdown marks go, the words stay."""
        return html.escape(re.sub(r"\*\*|`", "", self.where[sid]["needle"]))

    # --- The lists of statements: sentences from developers.json, sources from facts.json ---

    def statements(self):
        for name, items in self.facts["lists"].items():
            group = self.string(name)
            have = {k for k, v in group.items() if isinstance(v, dict)} if isinstance(group, dict) else set()
            want = {item["key"] for item in items}
            for key in sorted(have ^ want):
                self.fail("%s.%s is in only one of developers.json and facts.json: a statement needs its sources, and a source its statement" % (name, key))
            rows = []
            for item in items:
                if item["key"] not in have:
                    continue
                row = dict(group[item["key"]])
                row["cite"] = self.cite(item.get("src", []), item.get("conf"), " ".join(v for k, v in row.items() if k != "limit"))
                if "lim" in item:
                    row["lim_cite"] = self.cite(item["lim"], None, row.get("limit", ""))
                row["key"] = item["key"]  # for a mark the template draws from the name, like the ring's state
                rows.append(row)
            self.lists["d_" + name] = rows

    # --- Tools: the table and the registry must list the same names ---

    def registry(self):
        reg = self.facts["registry"]
        every, skipped = {}, set(reg["voice_only"])
        for dirpath, _, files in os.walk(os.path.join(ROOT, reg["files"])):
            for name in sorted(files):
                if name.endswith(".swift"):
                    path = os.path.relpath(os.path.join(dirpath, name), ROOT).replace(os.sep, "/")
                    every[path] = self.text(path)
        for path in skipped:
            if "AgentToolDefinition(" not in self.text(path):
                self.fail("%s is named as declaring voice-only tools but declares none" % path)
        # Tools behind a switch that is off: no user has them, so the page does not show them. Turning it on fails here.
        for path, (switch, line) in reg["off"].items():
            if "AgentToolDefinition(" not in every.get(path, ""):
                self.fail("%s is named as declaring tools that are off but declares none" % path)
            if line not in self.text(switch):
                self.fail("%s no longer says `%s`: list the tools of %s on the page and take it out of registry.off" % (switch, line, path))
            skipped.add(path)
        declared = {}
        for path, text in sorted(every.items()):
            if path in skipped:
                continue
            for m in re.finditer(r"AgentToolDefinition\(\s*name:\s*([^,\n]+),", text):
                ref, n = m.group(1).strip(), text.count("\n", 0, m.start(1)) + 1
                if ref.startswith('"'):
                    names = {ref.strip('"')}
                else:  # a constant: Type.member, or a member of the type the definition is in
                    owner, _, member = ref.rpartition(".")
                    homes = [t for t in every.values() if re.search(r"\b(enum|struct|class)\s+%s\b" % re.escape(owner), t)] if owner else [text]
                    names = {v for t in homes for v in re.findall(r"static let %s = \"([a-z_]+)\"" % re.escape(member), t)}
                if len(names) != 1:
                    self.fail("%s:%d: cannot tell which tool `%s` names" % (path, n, ref))
                for tool in names:
                    declared.setdefault(tool, []).append((path, n))
        return declared

    def tools(self):
        declared, listed = self.registry(), [t["name"] for t in self.facts["tools"]]
        labels = self.text(self.facts["registry"]["labels"])
        for name in sorted(set(declared) - set(listed)):
            self.fail("tool %s is declared in %s:%d but the page does not list it: add it to facts.json and developers.json" % ((name,) + declared[name][0]))
        for name in sorted(n for n in set(listed) if listed.count(n) > 1):
            self.fail("tool %s is listed twice" % name)
        what, asks = self.string("tools", "what"), self.string("tools", "ask")
        for name in sorted(set(what) - set(listed)):
            self.fail("developers.json describes the tool %s, which facts.json does not list" % name)
        self.lists.update({"d_tools_" + g: [] for g in self.facts["groups"]})
        for tool in self.facts["tools"]:
            name, at = tool["name"], [d for d in declared.get(tool["name"], []) if d[0] == tool["src"]]
            if not at:
                self.fail("tool %s: no AgentToolDefinition in %s declares it" % (name, tool["src"]))
                continue
            case = re.search(r'case [^\n]*"%s"[^\n]*' % re.escape(name), labels)
            if tool["label"] and not (case and '"%s"' % tool["label"] in case.group(0)):
                self.fail("tool %s: %s has no label %r for it" % (name, self.facts["registry"]["labels"], tool["label"]))
            if not tool["label"] and case:
                self.fail("tool %s: the app now has a step label for it in %s; show it" % (name, self.facts["registry"]["labels"]))
            if name not in what or tool["ask"] not in asks or "d_tools_" + tool["group"] not in self.lists:
                self.fail("tool %s: no description, no answer %r or no group %r in developers.json and facts.json" % (name, tool["ask"], tool["group"]))
                continue
            self.rows.append(("tool %s is declared" % name, (tool["src"], at[0][1], 'name: "%s"' % name if '"%s"' % name in self.text(tool["src"]).split("\n")[at[0][1] - 1] else "name: (a constant)"), "S"))
            self.lists["d_tools_" + tool["group"]].append({
                "name": name, "href": "%s%s#L%d" % (self.blob, tool["src"], at[0][1]), "label": html.escape(self.app(tool["label"]) if tool["label"] else ""),
                "what": what[name], "ask": asks[tool["ask"]], "asks": "" if tool["ask"] in NO_ASK else "1",
                "cite": self.cite(tool.get("why", []), None, "%s: %s" % (name, asks[tool["ask"]]))})
        voice = self.facts["registry"]["voice_only"][0]
        self.values.update({"voice_href": self.blob + voice, "voice_at": label(voice)})

    # --- Switches, providers, commands, the extension ---

    def switches(self):
        files, rows = self.facts["switch_files"], []
        for sw in self.facts["switches"]:
            m = re.search(r"\bvar %s = (true|false)\b" % re.escape(sw["var"]), self.text(files["defaults"]))
            if not m:
                self.fail("switch %s: %s has no `var %s = true|false`" % (sw["key"], files["defaults"], sw["var"]))
            elif (m.group(1) == "true") != sw["default"]:
                self.fail("switch %s: the default in %s is now %s; the page and its sentences say %s" % (sw["key"], files["defaults"], m.group(1), str(sw["default"]).lower()))
            if '"%s"' % sw["title"] not in self.text(files["titles"]):
                self.fail("switch %s: %s has no title %r" % (sw["key"], files["titles"], sw["title"]))
            state, title = self.string("sw", "on" if sw["default"] else "off"), self.app(sw["title"])
            rows.append({"title": html.escape(title), "what": self.string("sw", "what", sw["key"]), "state": state,
                         "cite": self.cite(sw["src"], None, "%s: %s" % (title, state))})
        self.lists["d_switches"] = rows

    def providers(self):
        p = self.facts["providers"]
        text = self.text(p["src"])
        for kind in ("cloud", "local", "device"):
            m = re.search(re.escape(p["lead"][kind]) + r"(.*?)\.?\s*$", text, re.M)
            found = [n.strip() for n in m.group(1).split(",")] if m else []
            if found != p[kind]:
                self.fail("providers (%s): %s lists %s; the page lists %s" % (kind, p["src"], found or "nothing", p[kind]))
            self.values["prov_" + kind] = html.escape(", ".join(p[kind]))
        cases = re.search(r"enum \w+[^{]*\{(.*?)\n\s*(?:var|static|func|\})", self.text(p["enum"]), re.S)
        count = len(re.findall(r"^\s*case \w+", cases.group(1), re.M)) if cases else 0
        if count != sum(len(p[k]) for k in ("cloud", "local", "device")):
            self.fail("providers: %s has %d cases; the page lists %d providers" % (p["enum"], count, sum(len(p[k]) for k in ("cloud", "local", "device"))))

    def commands(self):
        for key, block in self.facts["commands"].items():
            doc = re.sub(r"\\\n\s*", "", self.text(block["src"]))  # a command a document breaks with a backslash is one line
            lines = [c.replace("{{repo_url}}", self.repo) for c in block["lines"]]
            for command in lines:
                if command not in doc:
                    self.fail("command %r is not in %s" % (command, block["src"]))
            self.rows.append(("commands, block %r: %d lines" % (key, len(lines)), (block["src"], self.line(block["src"], lines[0]), lines[0]), "D"))
            self.values["cmd_" + key] = html.escape("\n".join(lines))
            self.values["cmdc_" + key] = html.escape("\n".join(lines), quote=True)

    def extension(self):
        e = self.facts["extension"]
        try:
            manifest = json.loads(self.text(e["manifest"]) or "{}")
        except ValueError:
            manifest = {}
        got = {"mv": str(manifest.get("manifest_version", "")), "chrome": str(manifest.get("minimum_chrome_version", "")), "version": str(manifest.get("version", ""))}
        if not all(got.values()):
            self.fail("%s has no manifest_version, minimum_chrome_version or version" % e["manifest"])
        elif e["says"].format(**got) not in self.text(e["readme"]):
            self.fail("%s says %r; %s does not" % (e["manifest"], e["says"].format(**got), e["readme"]))
        self.values.update({"ext_" + k: html.escape(v) for k, v in got.items()})

    # --- The example: the screenshot fixture, and the file it saves ---

    def example(self):
        ex = self.facts["example"]
        text, content = self.text(ex["fixture"]), self.text(ex["content"])
        start = text.find(ex["case"])
        end = text.find(ex["end"], start)
        if start < 0 or end < 0:
            self.fail("example: %s no longer has the run between %r and %r" % (ex["fixture"], ex["case"], ex["end"]))
            return None
        run = text[start:end]
        blocks = [textwrap.dedent(b) for b in re.findall(r'\.string\("""\n(.*?)\n[ \t]*"""\)', run, re.S)]
        # The fixture's words, in English: the block of the content file that the screenshots in English use.
        at = content.find(ex["content_block"])
        english = content[at:content.find("\n    static let ", at + 1)] if at >= 0 else ""
        said = {k: v for k, v in re.findall(r'^\s*(\w+): "((?:[^"\\]|\\.)*)",?\s*$', english, re.M)}
        if len(blocks) != 3:
            self.fail("example: the run in %s has %d multi-line arguments, not the 3 the page shows" % (ex["fixture"], len(blocks)))
            return None
        order = [run.find('id: "%s"' % call["id"]) for call in ex["calls"]]
        if -1 in order or order != sorted(order) or len(re.findall(r"AgentModelToolCall\(", run)) != len(ex["calls"]):
            self.fail("example: the run in %s is no longer these %d calls in this order" % (ex["fixture"], len(ex["calls"])))
        shown = {}
        for n, call in enumerate(ex["calls"], 1):
            if not re.search(r'id: "%s",\s*name: "%s"' % (re.escape(call["id"]), re.escape(call["tool"])), run):
                self.fail("example: call %s is not a call to %s in %s" % (call["id"], call["tool"], ex["fixture"]))
            for needle in call["needles"]:
                if needle not in run:
                    self.fail("example: call %s: %s does not contain %r" % (call["id"], ex["fixture"], needle))
            args = {}
            for key, value in call["args"].items():
                args[key] = blocks[value] if isinstance(value, int) else said.get(value, value) if isinstance(value, str) else value
            shown[call["tool"]] = args
            self.values["ex_call%d" % n] = html.escape("%s\n%s" % (call["tool"], json.dumps(args, indent=2, ensure_ascii=False)))
        for key, name in (("ex_prompt", "saveScriptPrompt"), ("ex_reply", "saveScriptReply")):
            if name not in said:
                self.fail("example: %s has no %s" % (ex["content"], name))
            self.values[key] = html.escape(re.sub(r"\*\*|`", "", said.get(name, "")))
        return {"save": shown.get("script_save", {}), "said": said}

    def script(self, example):
        s = self.facts["script"]
        raw, ser = self.text(s["file"]), self.text(s["serializer"])
        lines = raw.rstrip("\n").split("\n")
        try:
            head_end, css_from, css_to = (lines.index(m) for m in ("// ==/UserScript==", "// ==WukongCSS==", "// ==/WukongCSS=="))
        except ValueError:
            self.fail("%s has no header end or no CSS block" % s["file"])
            return
        if lines[0] != "// ==UserScript==":
            self.fail("%s does not start with the header marker" % s["file"])
        for marker in (lines[0], lines[head_end], lines[css_from], lines[css_to]):
            if '"%s"' % marker not in ser:
                self.fail("script: %s does not write the marker %r" % (s["serializer"], marker))
        head, last = {}, -1
        body = ser[ser.find("private func serialize("):]
        for line in lines[1:head_end]:
            m = re.fullmatch(r"// (@[\w-]+) (.*)", line)
            at = body.find('"// %s ' % m.group(1)) if m else -1
            if at < 0:
                self.fail("script: the serializer in %s writes no header line like %r" % (s["serializer"], line))
            elif at < last:
                self.fail("script: %r is not where the serializer in %s writes it (the order of the header changed)" % (line, s["serializer"]))
            else:
                head[m.group(1)], last = m.group(2), at
        for line in lines[css_from + 1:css_to]:
            if not line.startswith("  const css = ") and line.strip() not in ser:
                self.fail("script: %s does not write the line %r" % (s["serializer"], line.strip()))
        css_line = next((l for l in lines[css_from + 1:css_to] if l.startswith("  const css = ")), "")
        try:
            css = json.loads(css_line[len("  const css = "):].rstrip(";"))
        except ValueError:
            css = None
        if '"  const css = "' not in ser or css is None:
            self.fail("script: the CSS line of %s is not `  const css = <JSON string>;` as %s writes it" % (s["file"], s["serializer"]))
        if example:
            save, said = example["save"], example["said"]
            pairs = (("@name", save.get("name")), ("@match", (save.get("match_rules") or [""])[0]), ("@run-at", save.get("injection_time")),
                     ("@wukong-environment", save.get("environment")), ("@wukong-prompt", said.get("saveScriptPrompt")))
            for key, want in pairs:
                if head.get(key) != want:
                    self.fail("script: %s is %r in %s; the fixture's script_save call says %r" % (key, head.get(key), s["file"], want))
            if css != save.get("css"):
                self.fail("script: the CSS in %s is not the css argument of the fixture's script_save call" % s["file"])
            if "\n".join(lines[css_to + 1:]) != save.get("js"):
                self.fail("script: the JavaScript in %s is not the js argument of the fixture's script_save call" % s["file"])
        for key in s["other_keys"]:
            if '"// %s' % key not in body:
                self.fail("script: the serializer in %s writes no %s" % (s["serializer"], key))
        covered, rows, notes = [], [], self.string("script", "notes")
        for note in s["notes"]:
            a, b = note["from"], note["to"]
            covered += list(range(a, b + 1))
            words = self.string("script", "line" if a == b else "lines").replace("{a}", str(a)).replace("{b}", str(b))
            text = notes.get(note["key"], "") if isinstance(notes, dict) else ""
            if not text:
                self.fail("developers.json has no script.notes.%s" % note["key"])
            rows.append({"lines": words, "code": html.escape("\n".join(lines[a - 1:b])), "p": text,
                         "cite": self.cite(note["src"], None, "%s %s" % (words, text))})
        if covered != list(range(1, len(lines) + 1)):
            self.fail("script: the notes cover lines %s; %s has lines 1 to %d, and each needs exactly one note" % (covered, s["file"], len(lines)))
        self.lists["d_script"], self.lists["d_script_keys"] = rows, s["other_keys"]
        # &#10;, not a line break: build.py drops the indentation of the page's lines, and would drop the script's too.
        self.values.update({"script_copy": html.escape(raw, quote=True).replace("\n", "&#10;"), "script_n": str(len(lines))})

    # --- The page template ---

    def template(self):
        page = read(os.path.join(PAGE, "page.html"))
        flat = {}

        def walk(node, prefix):
            for key, value in node.items():
                if isinstance(value, dict):
                    walk(value, prefix + key + "_")
                elif isinstance(value, str):
                    flat[prefix + key] = value

        walk(self.strings, "t_")
        for line in page.split("\n"):
            said = ""
            for kind, name in re.findall(r"\{\{(t|cite|q|src|at)_(\w+)\}\}", line):
                if kind == "t":
                    said = flat.get("t_" + name, said)
                elif kind == "cite" and name in self.facts["cites"]:
                    self.values["cite_" + name] = self.cite(self.facts["cites"][name], None, said)
                elif name not in self.where:
                    self.fail("page.html uses {{%s_%s}}; facts.json has no source %r" % (kind, name, name))
                elif kind == "cite":
                    self.values["cite_" + name] = self.cite([name], None, said)
                else:
                    self.used.add(name)
                    self.values[kind + "_" + name] = self.quote(name) if kind == "q" else self.where[name]["href" if kind == "src" else "at"]
                    if kind == "q":
                        self.rows.append(("(quoted on the page word for word)", name, self.where[name]["conf"]))
        for sid in sorted(set(self.where) - self.used):
            self.fail("source %s is in facts.json but nothing on the page uses it" % sid)

    def run(self):
        self.sources()
        self.statements()
        self.tools()
        self.switches()
        self.providers()
        self.commands()
        self.extension()
        self.script(self.example())
        self.template()
        return self


def apply(page, strings, values, lists, blob, repo, app=None):
    """Called by build.py for every page it builds from site/pages/: fills in what /developers/ shows, or stops the build.
    app: for a language other than English, the app's own string for an English step label or switch title."""
    if page != "developers":
        return
    check = Check(strings, blob, repo, app).run()
    if check.problems:
        raise SystemExit("\n".join("developers page: " + p for p in check.problems))
    values.update(check.values)
    lists.update(check.lists)
    print("developers: %d sources, %d tools and %d commands found where facts.json says; the sample script matches the serializer and the fixture" % (
        len(check.where), len(check.facts["tools"]), sum(len(b["lines"]) for b in check.facts["commands"].values())))


def ledger():
    """Every statement of the page with the file, line and words that back it, as a Markdown table."""
    repo = json.loads(read(os.path.join(SITE, "config.json")))["repo_url"]
    check = Check(json.loads(read(os.path.join(SITE, "lang", "en", "developers.json"))), repo + "/blob/main/", repo).run()
    for p in check.problems:
        print("PROBLEM", p)
    print("| Statement on the page | File:line | Words found there | Conf. |\n| --- | --- | --- | --- |")
    cell = lambda s: plain(s).replace("|", "\\|")
    for says, source, conf in check.rows:
        if isinstance(source, str):
            w = check.where[source]
            source, conf = (w["path"], w["line"], w["needle"]), conf if len(conf) > 1 else w["conf"]
        path, n, words = source
        print("| %s | `%s%s` | %s | %s |" % (cell(says)[:150], path, ":%d" % n if n else "", "`%s`" % words.replace("|", "\\|").replace("`", "'")[:140] if words else "(the folder exists)", conf))


if __name__ == "__main__":
    if sys.argv[1:] == ["--ledger"]:
        ledger()
    else:
        sys.exit(__doc__)
