#!/usr/bin/env python3
"""DejaML workshop inspector: what an online workshop left behind, as one JSON line.

Runs with `python -I -S` from the pinned image (never from the workshop's own
environment) in a container with no network, after the agent's last command:

    workshop_inspect.py <original repo> <repaired repo> <data> <venv> <diff cap>

It compares the repaired checkout with the original, hashes the checkout, the
data and the environment, and checks every installed file against its package's
RECORD, so code edited or dropped into site-packages is reported.
"""

import base64
import csv
import difflib
import hashlib
import json
import os
import re
import stat
import sys

TEXT_LIMIT = 2 * 1024 * 1024
MAX_LISTED = 400


def sha256_file(path, algorithm="sha256"):
    digest = hashlib.new(algorithm)
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest


def tree(root, skip=()):
    """Relative path -> (kind, detail) for files and links; nothing is followed."""
    out = {}
    for current, dirs, names in os.walk(root):
        for name in list(dirs):
            path = os.path.join(current, name)
            if os.path.islink(path):
                dirs.remove(name)
                names.append(name)
        dirs[:] = sorted(d for d in dirs if d not in ("__pycache__", ".git") and d not in skip)
        for name in names:
            path = os.path.join(current, name)
            rel = os.path.relpath(path, root).replace(os.sep, "/")
            mode = os.lstat(path).st_mode
            if stat.S_ISLNK(mode):
                out[rel] = ("link", os.readlink(path))
            elif stat.S_ISREG(mode):
                if not name.endswith(".pyc"):
                    out[rel] = ("file", sha256_file(path).hexdigest())
            else:
                out[rel] = ("special", "")
    return out


def tree_digest(entries):
    lines = sorted("%s\0%s\0%s" % (path, kind, detail) for path, (kind, detail) in entries.items())
    return hashlib.sha256(("\n".join(lines) + "\n").encode("utf-8", "surrogateescape")).hexdigest()


def read_text(root, rel, entries):
    kind = entries.get(rel, (None,))[0]
    if kind is None:
        return []
    path = os.path.join(root, rel)
    if kind != "file" or os.lstat(path).st_size > TEXT_LIMIT:
        return None
    with open(path, "rb") as handle:
        data = handle.read()
    if b"\0" in data[:8192]:
        return None
    try:
        return data.decode("utf-8").splitlines(keepends=True)
    except UnicodeDecodeError:
        return None


def compare(before_root, after_root, cap):
    before, after = tree(before_root), tree(after_root)
    changes, parts, size = [], [], 0
    for rel in sorted(set(before) | set(after)):
        if before.get(rel) == after.get(rel):
            continue
        change = "added" if rel not in before else "removed" if rel not in after else "changed"
        old, new = read_text(before_root, rel, before), read_text(after_root, rel, after)
        text = old is not None and new is not None
        kind, detail = after.get(rel, before.get(rel))
        path = os.path.join(after_root if rel in after else before_root, rel)
        changes.append(
            {
                "path": rel,
                "change": change,
                "text": text,
                "kind": kind,
                "bytes": os.lstat(path).st_size,
                "sha256": detail if kind == "file" else None,
            }
        )
        if text and size <= cap:
            for line in difflib.unified_diff(old, new, "a/" + rel, "b/" + rel, n=2):
                line = line if line.endswith("\n") else line + "\n\\ No newline at end of file\n"
                size += len(line)
                if size <= cap:
                    parts.append(line)
    return {
        "changes": changes[:MAX_LISTED],
        "changeCount": len(changes),
        "diff": "".join(parts),
        "diffTruncated": size > cap,
        "sha256": tree_digest(after),
    }


def data_listing(root):
    entries = tree(root)
    files = []
    total = 0
    for rel in sorted(entries):
        size = os.lstat(os.path.join(root, rel)).st_size
        total += size
        if len(files) < MAX_LISTED:
            files.append({"path": rel, "kind": entries[rel][0], "bytes": size, "sha256": entries[rel][1] if entries[rel][0] == "file" else None})
    return {"files": files, "fileCount": len(entries), "bytes": total, "sha256": tree_digest(entries)}


def record_hash_ok(path, value):
    algorithm, _, expected = value.partition("=")
    if algorithm not in ("sha256", "sha384", "sha512"):
        return False
    actual = base64.urlsafe_b64encode(sha256_file(path, algorithm).digest()).rstrip(b"=").decode("ascii")
    return actual == expected.rstrip("=")


def environment(venv):
    site = None
    lib = os.path.join(venv, "lib")
    for name in sorted(os.listdir(lib)) if os.path.isdir(lib) else []:
        candidate = os.path.join(lib, name, "site-packages")
        if re.fullmatch(r"python3\.\d+", name) and os.path.isdir(candidate):
            site = candidate
    if site is None:
        return {"packages": [], "problems": ["the environment has no site-packages"], "sha256": None, "python": None}
    packages, problems, recorded = [], [], set()
    for name in sorted(os.listdir(site)):
        info = os.path.join(site, name)
        if not name.endswith(".dist-info") or not os.path.isdir(info):
            continue
        meta = {}
        try:
            with open(os.path.join(info, "METADATA"), encoding="utf-8", errors="replace") as handle:
                for line in handle:
                    if line.strip() == "":
                        break
                    key, sep, value = line.partition(":")
                    if sep and key in ("Name", "Version"):
                        meta[key] = value.strip()
            with open(os.path.join(info, "RECORD"), encoding="utf-8", newline="") as handle:
                rows = [row for row in csv.reader(handle) if row]
        except OSError:
            problems.append("%s has no readable METADATA and RECORD" % name)
            continue
        editable = False
        try:
            with open(os.path.join(info, "direct_url.json"), encoding="utf-8") as handle:
                direct = json.load(handle)
            local = str(direct.get("url", "")).startswith("file:")
            editable = bool((direct.get("dir_info") or {}).get("editable"))
            if local and not editable:
                problems.append("%s was installed from local files; install the repository with `pip install -e`" % meta.get("Name", name))
        except (OSError, ValueError):
            pass
        for row in rows:
            path = os.path.normpath(os.path.join(site, row[0]))
            recorded.add(path)
            # Bytecode is rewritten by pip and removed before the freeze.
            if len(row) > 1 and row[1] and not path.endswith(".pyc"):
                if not os.path.isfile(path):
                    problems.append("%s: installed file is missing: %s" % (meta.get("Name", name), row[0]))
                elif not record_hash_ok(path, row[1]):
                    problems.append("%s: installed file was changed: %s" % (meta.get("Name", name), row[0]))
        with open(os.path.join(info, "RECORD"), "rb") as handle:
            digest = hashlib.sha256(handle.read()).hexdigest()
        packages.append({"name": meta.get("Name", name), "version": meta.get("Version", ""), "editable": editable, "recordSha256": digest})
    for current, dirs, names in os.walk(site):
        dirs[:] = [d for d in dirs if d != "__pycache__"]
        for name in names:
            path = os.path.normpath(os.path.join(current, name))
            if path not in recorded and not name.endswith(".pyc"):
                problems.append("a file in site-packages belongs to no installed package: %s" % os.path.relpath(path, site))
    entries = tree(venv)
    version = os.path.basename(os.path.dirname(site)).replace("python", "")
    return {"packages": packages, "problems": problems[:50], "sha256": tree_digest(entries), "python": version}


def main():
    before, after, data, venv, cap = sys.argv[1:6]
    result = {"repository": compare(before, after, int(cap)), "data": data_listing(data), "environment": environment(venv)}
    sys.stdout.write(json.dumps(result, separators=(",", ":")).encode("ascii", "replace").decode("ascii") + "\n")


if __name__ == "__main__":
    main()
