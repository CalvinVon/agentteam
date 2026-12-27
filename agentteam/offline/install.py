"""Darwin only. Verify a fixed RUN and publish it without replacing any entry."""
import ctypes
import errno
import hashlib
import os
from pathlib import Path
import secrets
import stat
import sys

RUN = "d4665465be0bee5b9bb5df39383f379e7dce187472d9a5b4c642c2ba638e2def"
NOFOLLOW_ANY = 0x20000000  # Darwin sys/fcntl.h
RENAME_EXCL = 0x00000004   # Darwin sys/stdio.h
libc = ctypes.CDLL(None, use_errno=True)


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "unsafe file")
    with os.fdopen(os.open(path, NOFOLLOW_ANY | os.O_NONBLOCK), "rb") as f:
        require(os.path.samestat(info, os.fstat(f.fileno())), "file changed")
        return f.read()


def inventory(root, names, private=False):
    expected = set(map(Path, names))
    dirs = {p for file in expected for p in file.parents}
    for d in dirs:
        fd = os.open(root / d, os.O_DIRECTORY | NOFOLLOW_ANY)
        try:
            actual = set(os.listdir(fd))
            require(actual == {p.name for p in expected | dirs if p != Path(".") and p.parent == d},
                    "unexpected or missing entry")
        finally:
            os.close(fd)
    if private:
        for p in expected | dirs:
            info = (root / p).lstat()
            require(info.st_uid == os.getuid() and
                    stat.S_IMODE(info.st_mode) == (0o700 if p in dirs else 0o600), "permissions")


def payload(root):
    manifest = read(root / "RUN.sha256")
    require(digest(manifest) == RUN, "wrong RUN")
    # Only the pinned bytes above can supply names, including runtime.sha256 and version.mjs.
    hashes = {name: sha for sha, name in
              (line.split("  ") for line in manifest.decode("ascii").splitlines())}
    files = {"RUN.sha256": manifest}
    for name in ("README.md", "install.py"):
        files[name] = read(root / name)
    inventory(root, [*files, *hashes, "SHA256SUMS"])
    for name, sha in hashes.items():
        files[name] = read(root / name)
        require(digest(files[name]) == sha, "RUN file mismatch")
    sums = "".join(f"{digest(files[n])}  {n}\n" for n in sorted(files))
    require(read(root / "SHA256SUMS") == sums.encode(), "kit mismatch")
    return {n: files[n] for n in hashes}


def select_parent(target):
    require(target.startswith("/") and all(c.isprintable() for c in target)
            and not set(target.split("/")[1:]) & {"", ".", ".."}, "use a clean absolute path")
    parent = Path(target).parent
    fd = os.open(parent, os.O_DIRECTORY | NOFOLLOW_ANY)
    try:
        info = os.fstat(fd)
        require(info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o700,
                "need own 0700 parent")
        libc.acl_get_fd_np.restype = ctypes.c_void_p
        acl = libc.acl_get_fd_np(fd, 0x100)  # ACL_TYPE_EXTENDED
        if acl:
            libc.acl_free(ctypes.c_void_p(acl))
            raise ValueError("use a parent without ACL")
        require(ctypes.get_errno() == errno.ENOENT, "cannot verify parent ACL")
        os.fchdir(fd)
    finally:
        os.close(fd)
    parent = Path.cwd()
    for p in (parent, *parent.parents):
        require(not os.path.lexists(p / ".controller") and not os.path.lexists(p / "product/runtime.sha256"),
                "inside an installation")
    name = Path(target).name
    # Relative staging must not bypass the absolute path limit for the original CLI.
    material = parent / name / "product" / (".private-" + "0" * 64) / ("0" * 36 + ".txt")
    require(len(os.fsencode(material)) < os.pathconf(".", "PC_PATH_MAX"), "path too long")
    try:
        os.lstat(name)
    except FileNotFoundError:
        return name
    raise ValueError("destination exists")


def install(files, name):
    stage = Path(".install-" + secrets.token_hex(16))
    created = {}
    try:
        for d in sorted({p for n in files for p in (stage / n).parents if p != Path(".")}):
            d.mkdir(0o700)
            created[d] = d.lstat()
        for n, data in files.items():
            path = stage / n
            with path.open("xb") as out:
                created[path] = os.fstat(out.fileno())
                out.write(data)
        inventory(stage, files, private=True)
        for n, data in files.items():
            require(read(stage / n) == data, "copy mismatch")
        # A plain rename can replace an empty directory, even after an existence check.
        if libc.renamex_np(os.fsencode(stage), os.fsencode(name), RENAME_EXCL):
            raise OSError(ctypes.get_errno(), "exclusive rename failed")
    except BaseException:
        # Never recursively delete a tree or sweep another invocation's staging area.
        for path, original in reversed(created.items()):
            current = path.lstat()
            if os.path.samestat(original, current) and original.st_birthtime == current.st_birthtime:
                if stat.S_ISDIR(original.st_mode):
                    path.rmdir()
                elif current.st_nlink == 1:
                    path.unlink()
        raise


if __name__ == "__main__":
    os.umask(0o077)
    try:
        require(sys.platform == "darwin" and len(sys.argv) == 2, "usage: install.py /private/parent/new")
        install(payload(Path(__file__).absolute().parent), select_parent(sys.argv[1]))
    except (ValueError, OSError) as error:
        sys.exit("install refused: " + (str(error) if isinstance(error, ValueError) else os.strerror(error.errno)))
    print("installed 30 files, RUN SHA-256", RUN)
