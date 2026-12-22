#!/usr/bin/python3
"""File work for moving a website between two servers.

rsync copies everything a website's own accounts own, inside a user namespace
(see scripts/site-move/). This helper does the parts rsync cannot do:

  scan      count files and bytes and list what other accounts own ("foreign")
  send      write the foreign files as a tar stream
  receive   recreate them from that stream
  adopt     give foreign leftovers to the site user before another copy
  stale     make recently changed copies compare as different (runs inside the
            namespace)
  rewrite   replace the old home path, runtime folder and app port after the
            Unix user had to change (runs inside the namespace)
  mentions  list files that still name the old home (runs inside the namespace)
  launch    start a program that was started by hand on the old server
  run-service  open the log and environment files of a service as its own
            account, then become the service

scan, send, receive and adopt run as root over a tree that a website user
controls. They therefore never use a path: every step opens one name relative
to an already open folder and never follows a link, so nothing outside the home
can be reached whatever is swapped meanwhile.
"""

import base64
import errno
import grp
import json
import mmap
import os
import pwd
import re
import shlex
import sqlite3
import stat
import sys
import tarfile

DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
REGULAR = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
COPY_BYTES = 1024 * 1024
MAX_LISTED = 100_000
SEND_REQUEST_BYTES = 64 * 1024 * 1024
# Other owners a foreign file may keep on the new server. Everyone else's files
# go to the site user: an account of the same name can be another customer.
KEPT_OWNERS = ("root", "www-data")


class Problem(Exception):
    pass


def open_home(home):
    """Opens /home/<user> one folder at a time, without following links."""
    parts = home.strip("/").split("/")
    if not home.startswith("/") or any(part in ("", ".", "..") for part in parts):
        raise Problem("The home folder path is not valid.")
    current = os.open("/", DIRECTORY)
    for part in parts:
        following = os.open(part, DIRECTORY, dir_fd=current)
        os.close(current)
        current = following
    return current


class Ids:
    """[[inside, host, count], ...]: the website's own ids, as in uid_map."""

    def __init__(self, ranges):
        self.ranges = [tuple(int(number) for number in item) for item in ranges]
        if not self.ranges or any(len(item) != 3 or item[1] < 1 or item[2] < 1 for item in self.ranges):
            raise Problem("The id ranges are not valid.")

    def inside(self, host):
        for inside, start, count in self.ranges:
            if start <= host < start + count:
                return inside + host - start
        return None

    def host(self, inside):
        for first, start, count in self.ranges:
            if first <= inside < first + count:
                return start + inside - first
        return None


class Config:
    def __init__(self, text):
        value = json.loads(text)
        self.uids = Ids(value["uids"])
        self.gids = Ids(value["gids"])
        # Folders below the home that are other disks: walked, or left out.
        self.cross = {os.fsencode(item) for item in value.get("cross", [])}
        self.skip = {os.fsencode(item) for item in value.get("skip", [])}

    def foreign(self, info):
        return self.uids.inside(info.st_uid) is None or self.gids.inside(info.st_gid) is None


def walk(folder, config, devices, prefix=b""):
    """Yields (parent fd, name, relative path, lstat) for everything below."""
    try:
        with os.scandir(folder) as entries:
            names = sorted(os.fsencode(entry.name) for entry in entries)
    except OSError:
        return
    for name in names:
        relative = prefix + name
        try:
            info = os.stat(name, dir_fd=folder, follow_symlinks=False)
        except OSError:
            continue
        if relative in config.skip:
            continue
        if info.st_dev not in devices:
            if relative not in config.cross:
                continue
            devices = devices | {info.st_dev}
        descend = yield folder, name, relative, info
        if stat.S_ISDIR(info.st_mode) and descend is not False:
            try:
                child = os.open(name, DIRECTORY, dir_fd=folder)
            except OSError:
                continue
            try:
                yield from walk(child, config, devices, relative + b"/")
            finally:
                os.close(child)


def everything(home, config):
    root = open_home(home)
    try:
        yield from walk(root, config, {os.fstat(root).st_dev})
    finally:
        os.close(root)


def closed_to_site(info, config):
    """A foreign folder whose content the website's own accounts cannot list."""
    if info.st_mode & 0o005 == 0o005:
        return False
    return not (config.gids.inside(info.st_gid) is not None and info.st_mode & 0o050 == 0o050)


def foreign_entries(home, config, totals=None):
    """Yields (parent fd, name, relative, info, whole) for foreign entries."""
    walker = everything(home, config)
    below = None
    seen = set()
    answer = None
    while True:
        try:
            folder, name, relative, info = walker.send(answer)
        except StopIteration:
            return
        answer = None
        if totals is not None:
            totals["files"] += 1
            # Each name counts: a hard link of another account arrives as a copy.
            totals["size"] += info.st_size if stat.S_ISREG(info.st_mode) else 0
            if info.st_nlink < 2 or stat.S_ISDIR(info.st_mode) or (info.st_dev, info.st_ino) not in seen:
                totals["bytes"] += info.st_blocks * 512
            if info.st_nlink > 1 and not stat.S_ISDIR(info.st_mode):
                seen.add((info.st_dev, info.st_ino))
        if below is not None and relative.startswith(below):
            yield folder, name, relative, info, True
            continue
        below = None
        if not config.foreign(info):
            continue
        whole = stat.S_ISDIR(info.st_mode) and closed_to_site(info, config)
        if whole:
            below = relative + b"/"
        yield folder, name, relative, info, whole or not stat.S_ISDIR(info.st_mode)


def command_scan(home, config):
    root = open_home(home)
    if config.foreign(os.fstat(root)):
        raise Problem("The home folder does not belong to the website's own account.")
    os.close(root)
    totals = {"files": 0, "bytes": 0, "size": 0}
    excluded, count, size, special = [], 0, 0, []
    inside = None
    for _, _, relative, info, whole in foreign_entries(home, config, totals):
        count += 1
        if stat.S_ISREG(info.st_mode):
            size += info.st_size
        elif not stat.S_ISDIR(info.st_mode) and not stat.S_ISLNK(info.st_mode):
            # A socket or pipe of another account is not copied, so not counted.
            totals["files"] -= 1
            special.append(os.fsdecode(relative))
        if whole and not (inside is not None and relative.startswith(inside)):
            if len(excluded) >= MAX_LISTED:
                raise Problem("More than %d files belong to other accounts." % MAX_LISTED)
            excluded.append(base64.b64encode(relative).decode())
            inside = relative + b"/" if stat.S_ISDIR(info.st_mode) else None
    print(json.dumps(totals | {
        "foreign": count, "foreignBytes": size, "exclude": excluded,
        "special": [item.encode("utf-8", "replace").decode() for item in special[:20]],
    }))


def owner_token(host, ids, lookup):
    inside = ids.inside(host)
    if inside is not None:
        return "site:%d" % inside
    try:
        return "name:%s" % lookup(host)[0]
    except KeyError:
        return "number:%d" % host


def command_send(home, config):
    """Standard input: what the receiver already has, as path -> [size, mtime]."""
    request = sys.stdin.buffer.read(SEND_REQUEST_BYTES + 1)
    if len(request) > SEND_REQUEST_BYTES:
        raise Problem("The list of known files is too long.")
    known = json.loads(request or b"{}")
    with tarfile.open(fileobj=sys.stdout.buffer, mode="w|", format=tarfile.PAX_FORMAT) as archive:
        for folder, name, relative, info, whole in foreign_entries(home, config):
            # Hexadecimal, so any byte a file name may hold survives the header.
            member = tarfile.TarInfo("entry")
            member.pax_headers = {
                "PANELAVO.path": relative.hex(),
                "PANELAVO.uid": owner_token(info.st_uid, config.uids, pwd.getpwuid),
                "PANELAVO.gid": owner_token(info.st_gid, config.gids, grp.getgrgid),
                "PANELAVO.mtime": str(info.st_mtime_ns),
            }
            member.mode = info.st_mode & 0o777
            if stat.S_ISDIR(info.st_mode):
                member.type = tarfile.DIRTYPE
                if whole:
                    member.pax_headers["PANELAVO.whole"] = "1"
                archive.addfile(member)
            elif stat.S_ISLNK(info.st_mode):
                member.type = tarfile.SYMTYPE
                member.pax_headers["PANELAVO.link"] = os.readlink(name, dir_fd=folder).hex()
                archive.addfile(member)
            elif stat.S_ISREG(info.st_mode):
                if known.get(relative.hex()) == [info.st_size, info.st_mtime_ns]:
                    member.pax_headers["PANELAVO.same"] = str(info.st_size)
                    archive.addfile(member)
                    continue
                handle = os.open(name, REGULAR, dir_fd=folder)
                with os.fdopen(handle, "rb") as source:
                    now = os.fstat(source.fileno())
                    if not stat.S_ISREG(now.st_mode) or (now.st_dev, now.st_ino) != (info.st_dev, info.st_ino):
                        raise Problem("A file changed while it was being copied.")
                    member.size = now.st_size
                    archive.addfile(member, Padded(source, now.st_size))
            # Sockets, pipes and devices of other accounts are only reported.


class Padded:
    """A file that may shrink while it is read (a live log): zeros fill it up."""

    def __init__(self, source, size):
        self.source, self.left = source, size

    def read(self, size):
        size = min(size, self.left)
        block = self.source.read(size)
        self.left -= size
        return block + bytes(size - len(block))


def owner_id(token, ids, lookup):
    kind, _, value = token.partition(":")
    if kind == "site":
        host = ids.host(int(value))
        if host is None:
            raise Problem("An owner in the stream is outside the website's ids.")
        return host
    if kind == "name" and value in KEPT_OWNERS:
        try:
            return lookup(value)[2]
        except KeyError:
            return ids.host(0)
    if kind in ("name", "number"):
        return ids.host(0)
    raise Problem("An owner in the stream is not valid.")


def open_parent(root, parts):
    current = os.dup(root)
    try:
        for part in parts:
            following = os.open(part, DIRECTORY, dir_fd=current)
            os.close(current)
            current = following
    except BaseException:
        os.close(current)
        raise
    return current


def remove_tree(folder, name):
    """Removes one name below an open folder, whatever it is."""
    info = os.stat(name, dir_fd=folder, follow_symlinks=False)
    if not stat.S_ISDIR(info.st_mode):
        os.unlink(name, dir_fd=folder)
        return
    child = os.open(name, DIRECTORY, dir_fd=folder)
    try:
        for entry in os.listdir(child):
            remove_tree(child, os.fsencode(entry))
    finally:
        os.close(child)
    os.rmdir(name, dir_fd=folder)


def command_receive(home, config, ledger):
    root = open_home(home)
    received, folders, children, kept = 0, [], {}, {}
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
        for member in archive:
            headers = member.pax_headers
            relative = bytes.fromhex(headers["PANELAVO.path"])
            parts = relative.split(b"/")
            if not relative or b"\0" in relative or any(part in (b"", b".", b"..") for part in parts):
                raise Problem("A path in the stream is not valid.")
            uid = owner_id(headers["PANELAVO.uid"], config.uids, pwd.getpwnam)
            gid = owner_id(headers["PANELAVO.gid"], config.gids, grp.getgrnam)
            # Never setuid, setgid or sticky: these files are made by real root.
            mode = member.mode & 0o777
            stamp = int(headers["PANELAVO.mtime"])
            parent = open_parent(root, parts[:-1])
            received += 1
            try:
                name = parts[-1]
                children.setdefault(b"/".join(parts[:-1]), set()).add(name)
                if member.isdir():
                    try:
                        os.mkdir(name, 0o700, dir_fd=parent)
                    except FileExistsError:
                        if not stat.S_ISDIR(os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode):
                            os.unlink(name, dir_fd=parent)
                            os.mkdir(name, 0o700, dir_fd=parent)
                    folders.append((relative, uid, gid, mode, stamp, "PANELAVO.whole" in headers))
                    continue
                if member.isreg() and "PANELAVO.same" in headers:
                    handle = os.open(name, REGULAR, dir_fd=parent)
                    try:
                        info = os.fstat(handle)
                        if not stat.S_ISREG(info.st_mode) or info.st_size != int(headers["PANELAVO.same"]):
                            raise Problem("A file that was copied before is missing.")
                        if info.st_nlink > 1:
                            raise Problem("A file that was copied before has a second name.")
                        os.fchown(handle, uid, gid)
                        os.fchmod(handle, mode)
                        os.utime(handle, ns=(stamp, stamp))
                    finally:
                        os.close(handle)
                    kept[relative.hex()] = [info.st_size, stamp]
                    continue
                temporary = b".panelavo-move-" + os.urandom(8).hex().encode()
                if member.issym():
                    os.symlink(bytes.fromhex(headers["PANELAVO.link"]), temporary, dir_fd=parent)
                    # Always the site user's: Nginx follows a link when its
                    # owner also owns the target, so one of root's opens every file.
                    os.chown(temporary, config.uids.host(0), config.gids.host(0), dir_fd=parent, follow_symlinks=False)
                elif member.isreg():
                    handle = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
                    with os.fdopen(handle, "wb") as target:
                        source = archive.extractfile(member)
                        while True:
                            block = source.read(COPY_BYTES)
                            if not block:
                                break
                            target.write(block)
                        target.flush()
                        os.fchown(target.fileno(), uid, gid)
                        os.fchmod(target.fileno(), mode)
                        os.utime(target.fileno(), ns=(stamp, stamp))
                    kept[relative.hex()] = [member.size, stamp]
                else:
                    raise Problem("An entry in the stream has an unexpected type.")
                try:
                    os.rename(temporary, name, src_dir_fd=parent, dst_dir_fd=parent)
                except IsADirectoryError:
                    remove_tree(parent, name)
                    os.rename(temporary, name, src_dir_fd=parent, dst_dir_fd=parent)
            finally:
                os.close(parent)
    # Deepest first, so a folder's own time is set after its content.
    for relative, uid, gid, mode, stamp, whole in reversed(folders):
        handle = open_parent(root, relative.split(b"/"))
        if whole:
            # The stream holds everything of this folder: the rest was deleted.
            for name in map(os.fsencode, os.listdir(handle)):
                if name not in children.get(relative, ()):
                    remove_tree(handle, name)
        os.fchown(handle, uid, gid)
        os.fchmod(handle, mode)
        os.utime(handle, ns=(stamp, stamp))
        os.close(handle)
    os.close(root)
    temporary = ledger + ".tmp"
    with open(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600), "w") as target:
        json.dump(kept, target)
    os.rename(temporary, ledger)
    print(json.dumps({"received": received}))


def command_adopt(home, config):
    uid, gid = config.uids.host(0), config.gids.host(0)
    changed = 0
    for folder, name, _, info in everything(home, config):
        if not config.foreign(info) or (info.st_nlink > 1 and not stat.S_ISDIR(info.st_mode)):
            continue
        os.chown(name, uid, gid, dir_fd=folder, follow_symlinks=False)
        changed += 1
    root = open_home(home)
    if config.foreign(os.fstat(root)):
        os.fchown(root, uid, gid)
        changed += 1
    os.close(root)
    print(json.dumps({"adopted": changed}))


def command_seal(home, config):
    """No program may run as a system account whose id the copy could use."""
    changed = 0
    for folder, name, _, info in everything(home, config):
        if not stat.S_ISREG(info.st_mode) or not info.st_mode & 0o6000:
            continue
        uid, gid = config.uids.inside(info.st_uid), config.gids.inside(info.st_gid)
        if (uid is None or uid > 65536) or (gid is None or gid > 65536):
            handle = os.open(name, REGULAR, dir_fd=folder)
            try:
                os.fchmod(handle, info.st_mode & 0o777)
            finally:
                os.close(handle)
            changed += 1
    print(json.dumps({"sealed": changed}))


def command_stale(since):
    """Inside the namespace: files changed at or after `since` get an old time."""
    limit = int(float(since) * 1_000_000_000)
    changed = 0

    def visit(folder, device):
        nonlocal changed
        with os.scandir(folder) as entries:
            items = [(os.fsencode(entry.name), entry.stat(follow_symlinks=False)) for entry in entries]
        for name, info in items:
            if stat.S_ISDIR(info.st_mode):
                child = os.open(name, DIRECTORY, dir_fd=folder)
                try:
                    visit(child, device)
                finally:
                    os.close(child)
            elif stat.S_ISREG(info.st_mode) and info.st_mtime_ns >= limit:
                os.utime(name, ns=(1_000_000_000, 1_000_000_000), dir_fd=folder, follow_symlinks=False)
                changed += 1

    root = os.open(".", DIRECTORY)
    visit(root, os.fstat(root).st_dev)
    os.close(root)
    print(json.dumps({"stale": changed}))


# --- Rewriting paths after the Unix user changed ------------------------------

# Container layers and volumes hold no host path that matters, and logs and
# backups are history: changing them would only make them wrong.
NOT_REWRITTEN = re.compile(rb"^(?:logs|backups|tmp)/|^\.local/share/docker/(?!containers/[^/]+/[^/]+\.json$|volumes/[^/]+/opts\.json$)")
# Files whose content is protected by checksums or is replayed into another one.
NEVER_REWRITTEN = re.compile(rb"(?:-wal|-journal|-shm|\.rdb|\.aof)$")
PORT_FILES = re.compile(
    rb"(?:^|/)(?:(?:docker-)?compose[^/]*\.ya?ml|\.env[^/]*|ecosystem\.config\.[^/]+|package\.json)$"
    rb"|^\.pm2/dump\.pm2[^/]*$|^\.profile$|^\.config/systemd/user/.+\.(?:service|socket|conf)$")
PORT_SKIP = re.compile(rb"(?:^|/)(?:node_modules|vendor|\.git|\.next|\.venv|venv|dist|build)/")
CONTAINER_FILE = re.compile(rb"^\.local/share/docker/containers/[^/]+/[^/]+\.json$")
SEPARATOR = rb"(?:\\{0,3}/|%2[Ff])"


def port_pattern(port):
    """The port, but not a number inside a name. movePorts() in manifest.php has the same rule."""
    return re.compile(
        rb"(?:(?<![A-Za-z0-9_])(?<![A-Za-z0-9][-_])|(?<=[\s\"'=,\[]-[A-Za-z])|(?<=^-[A-Za-z])|(?<=[A-Za-z0-9_]-)(?=" + port + rb"\}))"
        rb"(?<!\.)" + port + rb"(?![A-Za-z0-9_.]|-[A-Za-z0-9])")


class Rules:
    def __init__(self, value):
        self.paths = []
        for old, new in value.get("paths", []):
            # "/home/site-21000" may be written with escaped slashes (\/, \\/, %2F).
            old_parts = old.strip("/").encode().split(b"/")
            new_parts = new.strip("/").encode().split(b"/")
            if len(old) != len(new) or old_parts[:-1] != new_parts[:-1]:
                raise Problem("Old and new paths must differ only in their last part and keep the length.")
            head = SEPARATOR + SEPARATOR.join(re.escape(part) for part in old_parts[:-1]) + SEPARATOR
            self.paths.append((
                re.compile(b"(" + head + b")" + re.escape(old_parts[-1]) + rb"(?![A-Za-z0-9._-])"),
                new_parts[-1], old.encode(), new.encode(),
            ))
        self.ports = []
        for old, new in value.get("ports", []):
            old, new = str(int(old)).encode(), str(int(new)).encode()
            if len(old) != len(new):
                raise Problem("Old and new ports must have the same length.")
            self.ports.append((port_pattern(old), new,
                               re.compile(rb'("HostPort"\s*:\s*")' + old + rb'(")')))

    def edits(self, relative, data):
        """(offset, new bytes) for every replacement; lengths never change."""
        for pattern, name, _, _ in self.paths:
            for match in pattern.finditer(data):
                yield match.end(1), name
        for pattern, new, published in self.ports:
            if CONTAINER_FILE.search(relative):
                for match in published.finditer(data):
                    yield match.end(1), new
            elif PORT_FILES.search(relative) and not PORT_SKIP.search(relative):
                for match in pattern.finditer(data):
                    yield match.start(), new

    def text(self, relative, data):
        changed = bytearray(data)
        for offset, new in self.edits(relative, data):
            changed[offset:offset + len(new)] = new
        return bytes(changed)

    def mentions(self, data):
        return any(pattern.search(data) for pattern, _, _, _ in self.paths)


def rewrite_sqlite(path, rules):
    """Replaces the old paths in every text column. Returns the changed rows."""
    connection = sqlite3.connect(path, timeout=5)
    changed = 0
    try:
        if connection.execute("SELECT count(*) FROM sqlite_master WHERE type = 'trigger'").fetchone()[0]:
            raise Problem("has triggers")
        rows = connection.execute("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").fetchall()
        virtual = [name for name, sql in rows if (sql or "").upper().startswith("CREATE VIRTUAL")]
        # The tables behind a search index hold its own binary structure.
        tables = [name for name, _ in rows if name not in virtual and not any(name.startswith(item + "_") for item in virtual)]
        for table in tables:
            quoted = '"' + table.replace('"', '""') + '"'
            for column in [row[1] for row in connection.execute("PRAGMA table_info(%s)" % quoted)]:
                field = '"' + column.replace('"', '""') + '"'
                for _, _, old, new in rules.paths:
                    cursor = connection.execute(
                        "UPDATE %s SET %s = replace(%s, ?, ?) WHERE typeof(%s) = 'text' AND instr(%s, ?)" % (quoted, field, field, field, field),
                        (old.decode() + "/", new.decode() + "/", old.decode() + "/"))
                    changed += max(0, cursor.rowcount)
        if connection.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            connection.rollback()
            raise Problem("is damaged")
        connection.commit()
    finally:
        connection.close()
    return changed


def listed_paths():
    for relative in sys.stdin.buffer.read().split(b"\0"):
        relative = relative.removeprefix(b"./")
        if relative and not relative.endswith(b"/"):
            yield relative


def command_rewrite(rules):
    """Inside the namespace. Standard input: NUL-separated relative paths."""
    result = {"files": 0, "links": 0, "databases": 0, "unchanged": [], "later": [], "portFiles": []}

    def skipped(relative):
        if len(result["unchanged"]) < 50:
            result["unchanged"].append(relative.decode("utf-8", "replace"))

    for relative in listed_paths():
        if NOT_REWRITTEN.search(relative):
            continue
        try:
            info = os.lstat(relative)
        except (FileNotFoundError, NotADirectoryError):
            continue
        stamps = (info.st_atime_ns, info.st_mtime_ns)
        if stat.S_ISLNK(info.st_mode):
            target = os.readlink(relative)
            replaced = rules.text(b"", target)
            if replaced != target:
                temporary = relative + b".panelavo-move"
                os.symlink(replaced, temporary)
                os.chown(temporary, info.st_uid, info.st_gid, follow_symlinks=False)
                os.utime(temporary, ns=stamps, follow_symlinks=False)
                os.rename(temporary, relative)
                result["links"] += 1
            continue
        if not stat.S_ISREG(info.st_mode) or info.st_size < 5:
            continue
        handle = os.open(relative, os.O_RDWR | os.O_NOFOLLOW)
        try:
            with mmap.mmap(handle, 0, access=mmap.ACCESS_READ) as data:
                if data[:16] == b"SQLite format 3\0":
                    # Its write-ahead log may hold the newest rows, so only
                    # SQLite itself may change it, once nothing copies it again.
                    result["later"].append(base64.b64encode(relative).decode())
                    continue
                edits = list(rules.edits(relative, data))
                if not edits:
                    continue
                if NEVER_REWRITTEN.search(relative) or data.find(b"\0") != -1:
                    # Changing bytes inside an unknown binary format could break
                    # its checksums, so such a file is only named in the result.
                    skipped(relative)
                    continue
                port_file = PORT_FILES.search(relative) and any(port[0].search(data) for port in rules.ports)
            # In place: hard links, owner, mode and attributes stay as they are.
            for offset, new in edits:
                os.pwrite(handle, new, offset)
            os.fsync(handle)
            os.utime(handle, ns=stamps)
        finally:
            os.close(handle)
        result["files"] += 1
        if port_file:
            result["portFiles"].append(relative.decode("utf-8", "replace"))
    result["portFiles"] = result["portFiles"][:50]
    print(json.dumps(result))


def command_rewrite_databases(rules):
    """Inside the namespace, after the last copy: SQLite files of the website."""
    result = {"databases": 0, "unchanged": []}
    for relative in listed_paths():
        try:
            info = os.lstat(relative)
            if not stat.S_ISREG(info.st_mode):
                continue
            named = False
            for path in (relative, relative + b"-wal"):
                try:
                    with open(path, "rb") as source, mmap.mmap(source.fileno(), 0, access=mmap.ACCESS_READ) as data:
                        named = named or rules.mentions(data)
                except (FileNotFoundError, ValueError):
                    pass
            if not named:
                continue
            if info.st_uid != 0:
                raise Problem("belongs to a container")
            result["databases"] += 1 if rewrite_sqlite(relative, rules) else 0
        except (OSError, sqlite3.Error, Problem):
            result["unchanged"].append(relative.decode("utf-8", "replace"))
    result["unchanged"] = result["unchanged"][:50]
    print(json.dumps(result))


def command_mentions(rules):
    """Inside the namespace: text files and links that still name the old home."""
    found = []

    def visit(folder, prefix, device):
        with os.scandir(folder) as entries:
            items = [(os.fsencode(entry.name), entry.stat(follow_symlinks=False)) for entry in entries]
        for name, info in items:
            relative = prefix + name
            if len(found) >= 50 or info.st_dev != device:
                return
            if stat.S_ISDIR(info.st_mode):
                child = os.open(name, DIRECTORY, dir_fd=folder)
                try:
                    visit(child, relative + b"/", device)
                finally:
                    os.close(child)
            elif NOT_REWRITTEN.search(relative) or NEVER_REWRITTEN.search(relative):
                continue
            elif stat.S_ISLNK(info.st_mode):
                if rules.mentions(os.readlink(name, dir_fd=folder)):
                    found.append(relative.decode("utf-8", "replace"))
            elif stat.S_ISREG(info.st_mode) and info.st_size >= 5:
                handle = os.open(name, REGULAR, dir_fd=folder)
                try:
                    with mmap.mmap(handle, 0, access=mmap.ACCESS_READ) as data:
                        if rules.mentions(data) and data.find(b"\0") == -1:
                            found.append(relative.decode("utf-8", "replace"))
                finally:
                    os.close(handle)

    root = os.open(".", DIRECTORY)
    visit(root, b"", os.fstat(root).st_dev)
    os.close(root)
    print(json.dumps({"mentions": found}))


# --- Starting a service that logs into the website's own folder ----------------


def environment_file(text):
    """Variables of an EnvironmentFile= as systemd reads it."""
    values = {}
    for line in re.sub(r"\\\n", "", text).split("\n"):
        line = line.strip()
        if not line or line[0] in "#;" or "=" not in line:
            continue
        name, value = line.split("=", 1)
        name, value = name.strip(), value.strip()
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name):
            continue
        if len(value) > 1 and value[0] == value[-1] and value[0] in "\"'":
            quote, value = value[0], value[1:-1]
            if quote == '"':
                value = re.sub(r'\\(["\\$`])', r"\1", value)
        values[name] = value
    return values


def command_launch():
    """As the website's account: starts a program in a session of its own. Its
    arguments and environment come on standard input, because other accounts of
    the server can read command lines."""
    program = json.load(sys.stdin.buffer)
    if os.fork():
        os._exit(0)
    os.setsid()
    if os.fork():
        os._exit(0)
    try:
        os.chdir(program["directory"])
    except OSError:
        os.chdir(os.path.expanduser("~"))
    source = os.open("/dev/null", os.O_RDONLY)
    try:
        target = os.open(program["output"] or "/dev/null", os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o644)
    except OSError:
        target = os.open("/dev/null", os.O_WRONLY)
    for number, handle in ((0, source), (1, target), (2, target)):
        os.dup2(handle, number)
    os.closerange(3, 256)
    environment = program["environment"] or dict(os.environ)
    executable = program["executable"]
    if not os.access(executable, os.X_OK):
        executable = program["argv"][0]
    os.execvpe(executable, program["argv"], environment)


def expanded(words, environment):
    """Fills in variables the way systemd does, which knows only those of the unit itself."""
    result = []
    for word in words:
        whole = re.fullmatch(r"\$([A-Za-z_][A-Za-z0-9_]*)", word)
        if whole:
            value = environment.get(whole[1], "")
            try:
                result += shlex.split(value)
            except ValueError:
                result += value.split()
        else:
            result.append(re.sub(r"\$(?:(\$)|\{([A-Za-z_][A-Za-z0-9_]*)\})", lambda match: match[1] or environment.get(match[2], ""), word))
    return result


def command_run_service(arguments):
    environment = dict(os.environ)
    expand = False
    if "--" not in arguments:
        raise Problem("The service has no program.")
    split = arguments.index("--")
    options, program = arguments[:split], arguments[split + 1:]
    if len(options) % 2 or not program:
        raise Problem("The service has no program.")
    for option, path in zip(options[::2], options[1::2]):
        if option == "--env":
            optional = path.startswith("-")
            try:
                with open(path.removeprefix("-"), encoding="utf-8", errors="surrogateescape") as source:
                    environment |= environment_file(source.read())
            except FileNotFoundError:
                if not optional:
                    raise
        elif option == "--expand":
            expand = True
        elif option in ("--stdout", "--stderr"):
            handle = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
            for target in (1, 2) if option == "--stdout" else (2,):
                os.dup2(handle, target)
            os.close(handle)
        else:
            raise Problem("Unknown option.")
    if expand:
        program[1:] = expanded(program[1:], environment)
    os.execvpe(program[0], program, environment)


def main(arguments):
    sys.setrecursionlimit(20000)
    if arguments[:1] == ["run-service"]:
        command_run_service(arguments[1:])
    elif arguments == ["launch"]:
        command_launch()
    elif len(arguments) == 3 and arguments[0] in ("scan", "send", "adopt", "seal"):
        command = {"scan": command_scan, "send": command_send, "adopt": command_adopt, "seal": command_seal}[arguments[0]]
        command(arguments[1], Config(arguments[2]))
    elif len(arguments) == 4 and arguments[0] == "receive":
        command_receive(arguments[1], Config(arguments[2]), arguments[3])
    elif len(arguments) == 2 and arguments[0] == "stale":
        command_stale(arguments[1])
    elif len(arguments) == 2 and arguments[0] in ("rewrite", "rewrite-databases", "mentions"):
        command = {"rewrite": command_rewrite, "rewrite-databases": command_rewrite_databases, "mentions": command_mentions}[arguments[0]]
        command(Rules(json.loads(arguments[1])))
    else:
        raise Problem("Unknown command.")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Problem as problem:
        sys.stderr.write(str(problem) + "\n")
        raise SystemExit(65)
    except OSError as error:
        sys.stderr.write("%s: %s\n" % (os.fsdecode(error.filename or b"") or "file", os.strerror(error.errno or errno.EIO)))
        raise SystemExit(74)
