import hashlib
import os
import re
import subprocess
from pathlib import Path
from urllib.parse import urlparse

SCP_REMOTE_RE = re.compile(r"^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):(.+)$")
UNSAFE_SEGMENT_RE = re.compile(r"[^a-z0-9._-]+")
REMOTE_SCHEMES = {"http", "https", "ssh", "git", "ftps", "ftp"}


def data_root():
    override = (os.environ.get("RBUILD_DATA_DIR") or "").strip()
    if override:
        return Path(override).expanduser().resolve()
    xdg = (os.environ.get("XDG_DATA_HOME") or "").strip()
    if xdg:
        return (Path(xdg).expanduser() / "rbuild").resolve()
    return (Path.home() / ".local" / "share" / "rbuild").resolve()


def normalize_remote_url(raw_url):
    if not raw_url or not isinstance(raw_url, str):
        return None
    url = raw_url.strip()
    if not url:
        return None

    host = None
    path_part = None

    if "://" in url:
        parsed = urlparse(url)
        scheme = (parsed.scheme or "").lower()
        if scheme not in REMOTE_SCHEMES:
            return None
        host = parsed.hostname
        path_part = parsed.path
    else:
        if url.startswith(("/", "./", "../", "~")):
            return None
        m = SCP_REMOTE_RE.match(url)
        if not m:
            return None
        host, path_part = m.group(1), m.group(2)

    if not host or not path_part:
        return None

    clean_host = UNSAFE_SEGMENT_RE.sub("-", host.lower()).strip(".-")
    if not clean_host or clean_host in (".", ".."):
        return None

    raw_segments = [seg for seg in path_part.strip("/").split("/") if seg]
    if not raw_segments:
        return None

    segments = []
    for idx, seg in enumerate(raw_segments):
        if seg in (".", ".."):
            return None
        if idx == len(raw_segments) - 1 and seg.lower().endswith(".git"):
            seg = seg[:-4]
        clean = UNSAFE_SEGMENT_RE.sub("-", seg.lower()).strip("-")
        if not clean or clean in (".", ".."):
            return None
        segments.append(clean)

    return "/".join([clean_host, *segments])


def _run_git_dir(gc, args):
    res = subprocess.run(["git", "--git-dir", str(gc), *args], text=True, capture_output=True)
    return res.returncode, res.stdout.strip()


def git_remote_key(gc):
    gc_path = Path(gc)
    if not ((gc_path / "HEAD").exists() or (gc_path / "config").exists()):
        return None
    rc, origin_url = _run_git_dir(gc_path, ["remote", "get-url", "origin"])
    if rc == 0 and origin_url:
        norm = normalize_remote_url(origin_url)
        if norm:
            return norm
    rc, remotes_out = _run_git_dir(gc_path, ["remote"])
    if rc != 0 or not remotes_out:
        return None
    for remote in sorted(r.strip() for r in remotes_out.splitlines() if r.strip()):
        if remote == "origin":
            continue
        rrc, rurl = _run_git_dir(gc_path, ["remote", "get-url", remote])
        if rrc == 0 and rurl:
            norm = normalize_remote_url(rurl)
            if norm:
                return norm
    return None


def local_repo_key(gc):
    resolved = Path(gc).resolve()
    anchor = resolved.parent if resolved.name == ".git" else resolved
    slug = re.sub(r"[^a-z0-9]+", "-", anchor.name.lower()).strip("-") or "repo"
    digest = hashlib.sha256(str(anchor).encode("utf-8")).hexdigest()[:8]
    return f"_local/{slug}-{digest}"


def repo_key(gc):
    return git_remote_key(gc) or local_repo_key(gc)


def repo_data_dir(gc):
    return data_root() / repo_key(gc)


def feature_vault_dir(gc, slug):
    return repo_data_dir(gc) / "features" / slug / "vault"


def legacy_feature_vault_dir(gc, slug):
    return Path(gc).resolve() / "rbuild" / slug / "vault"


def resolve_feature_vault(gc, slug):
    xdg_vault = feature_vault_dir(gc, slug)
    if xdg_vault.exists():
        return xdg_vault
    legacy = legacy_feature_vault_dir(gc, slug)
    if legacy.exists():
        return legacy
    return xdg_vault


def feature_wt_dir(gc, slug):
    return Path(gc).resolve() / "rbuild" / slug


def fleet_vault_dir(gc, batch):
    return repo_data_dir(gc) / "fleets" / batch / "vault"


def legacy_fleet_vault_dir(gc, batch):
    return Path(gc).resolve() / "rbuild" / "_fleet" / batch / "vault"


def resolve_fleet_vault(gc, batch):
    xdg_vault = fleet_vault_dir(gc, batch)
    if xdg_vault.exists():
        return xdg_vault
    legacy = legacy_fleet_vault_dir(gc, batch)
    if legacy.exists():
        return legacy
    return xdg_vault


def fleet_wt_dir(gc, batch):
    return Path(gc).resolve() / "rbuild" / "_fleet" / batch


def shared_dir(gc):
    return repo_data_dir(gc) / "_shared"


def resolve_shared_dir_for_read(gc):
    xdg_shared = shared_dir(gc)
    if xdg_shared.exists():
        return xdg_shared
    legacy = Path(gc).resolve() / "rbuild" / "_shared"
    if legacy.exists():
        return legacy
    return xdg_shared


def list_feature_vaults(gc):
    by_slug = {}
    legacy_base = Path(gc).resolve() / "rbuild"
    if legacy_base.exists():
        for entry in sorted(legacy_base.iterdir()):
            if not entry.is_dir() or entry.name.startswith("_"):
                continue
            vault = entry / "vault"
            if vault.exists():
                by_slug[entry.name] = vault
    xdg_base = repo_data_dir(gc) / "features"
    if xdg_base.exists():
        for entry in sorted(xdg_base.iterdir()):
            if not entry.is_dir() or entry.name.startswith("_"):
                continue
            vault = entry / "vault"
            if vault.exists():
                by_slug[entry.name] = vault
    return sorted(by_slug.items())


def list_fleet_vaults(gc):
    by_batch = {}
    legacy_base = Path(gc).resolve() / "rbuild" / "_fleet"
    if legacy_base.exists():
        for entry in sorted(legacy_base.iterdir()):
            if not entry.is_dir():
                continue
            vault = entry / "vault"
            if vault.exists():
                by_batch[entry.name] = vault
    xdg_base = repo_data_dir(gc) / "fleets"
    if xdg_base.exists():
        for entry in sorted(xdg_base.iterdir()):
            if not entry.is_dir():
                continue
            vault = entry / "vault"
            if vault.exists():
                by_batch[entry.name] = vault
    return sorted(by_batch.items())


def resolve_git_common_dir(gc_arg=None, cwd=None):
    if gc_arg:
        return Path(gc_arg).resolve()
    res = subprocess.run(["git", "rev-parse", "--git-common-dir"], cwd=cwd, text=True, capture_output=True)
    if res.returncode != 0:
        raise RuntimeError(f"not a git repo: {res.stderr.strip()}")
    raw = Path(res.stdout.strip())
    if not raw.is_absolute():
        raw = Path(cwd or os.getcwd()) / raw
    return raw.resolve()
