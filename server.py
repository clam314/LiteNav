#!/usr/bin/env python3
"""轻航 LiteNav：零依赖的本地导航、SQLite 配置存储和服务可用性检测。"""

from __future__ import annotations

import argparse
import base64
import copy
import gzip
import hmac
import ipaddress
import json
import logging
import mimetypes
import os
import re
import socket
import sqlite3
import ssl
import threading
import time
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from email.utils import formatdate, parsedate_to_datetime
from functools import lru_cache
from html.parser import HTMLParser
from http import HTTPStatus
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, unquote, urljoin, urlsplit, urlunsplit
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parent
# The whole configuration is sent at once: 5000 sites take about 1.5 MB, inlined
# icons more. As large as the backup file the page imports.
MAX_BODY = 8 * 1024 * 1024
AUTH_PAGE = (
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    '<title>轻航 LiteNav</title><body style="font:16px system-ui;background:#0f1115;color:#e6e8eb;display:grid;place-items:center;min-height:90vh">'
    '<p>需要访问口令。刷新页面后在浏览器弹出的窗口中输入口令（用户名可任意填写）。</p></body></html>'
)
# Text files at least this large are sent gzip-compressed when the browser accepts it.
GZIP_MIN_SIZE = 1024
DEFAULT_SETTINGS = {"checkInterval": 60, "failureThreshold": 3, "timeout": 5, "openInNewTab": True, "showCompanionButton": True,
                    "showRecent": True, "sortFavoritesByUse": False, "readLaterCleanup": True, "readLaterDays": 30, "theme": "dark"}
# 回收站: deleted sites and services, kept this long and no more than this many.
TRASH_DAYS = 30
TRASH_LIMIT = 200
# An entry holds the site as it was, an inlined icon (DATA_ICON_LIMIT) included.
TRASH_ENTRY_LIMIT = 24 * 1024
THEMES = ("dark", "light", "system")
# 稍后读: pages kept to read later, no more than this many.
READ_LATER_LIMIT = 300
# Deletion marks (see with_marks): kept this long, the newest so many of each kind.
MARK_DAYS = 180
MARK_LIMITS = {"categories": 200, "links": 500, "trash": 200, "readLater": 200}
# Arranging is not editing: dragging one site renumbers all its neighbours.
ARRANGEMENT = {"categories": ("order", "column"), "links": ("order", "pinnedOrder", "pinned")}
LOG = logging.getLogger("litenav")


class APIError(ValueError):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def local_hostname(hostname: str) -> bool:
    hostname = hostname.lower().rstrip(".")
    if hostname == "localhost" or hostname.endswith((".home", ".lan", ".local")):
        return True
    try:
        address = ipaddress.ip_address(hostname)
        return address.is_private or address.is_loopback or address.is_link_local
    except ValueError:
        return False


def normalize_url(value: object) -> str:
    if not isinstance(value, str) or not value.strip():
        raise APIError("请填写网址")
    value = value.strip()
    if len(value) > 4096 or re.search(r"[\x00-\x20\x7f]", value):
        raise APIError("网址格式不正确")
    if "://" not in value:
        if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", value) and not re.match(
            r"^[^/]+:\d+(?:/|$)", value
        ):
            raise APIError("仅支持 http 和 https 网址")
        candidate_host = value.split("/", 1)[0].split(":", 1)[0]
        value = ("http://" if local_hostname(candidate_host) else "https://") + value.lstrip("/")
    try:
        parts = urlsplit(value)
        hostname = parts.hostname
        _ = parts.port
        if parts.scheme.lower() not in ("http", "https") or not hostname:
            raise ValueError
        if parts.username is not None or parts.password is not None:
            raise APIError("请使用不含用户名和密码的网址")
        host = hostname.encode("idna").decode("ascii").lower()
        if ":" in host:
            host = "[" + host + "]"
        port = ":" + str(parts.port) if parts.port else ""
        return urlunsplit((parts.scheme.lower(), host + port, parts.path, parts.query, parts.fragment))
    except (ValueError, UnicodeError):
        raise APIError("网址格式不正确") from None


# A picture inlined in the page, <link rel="icon" href="data:image/svg+xml,…">,
# as single-page consoles often declare their icon. Kept as it is when small.
DATA_ICON_LIMIT = 16 * 1024
DATA_ICON = re.compile(r"data:image/(?:png|jpeg|gif|webp|avif|bmp|svg\+xml|x-icon|vnd\.microsoft\.icon)(?:;[\w=.+-]+)*,", re.I)


def data_icon(value: object) -> str:
    """The inlined picture, or "" when it is not one or too large."""
    # Browsers drop tabs and line breaks inside addresses.
    icon = re.sub(r"[\t\n\r]", "", value if isinstance(value, str) else "").strip()
    if len(icon) > DATA_ICON_LIMIT or re.search(r"[\x00-\x1f\x7f]", icon) or not DATA_ICON.match(icon):
        return ""
    return icon


def text_field(value: object, label: str, maximum: int, default: str = "") -> str:
    if value is None:
        return default
    if not isinstance(value, str) or len(value) > maximum:
        raise APIError(label + "格式不正确")
    return value.strip()


def switch(value: object, label: str) -> bool:
    if not isinstance(value, bool):
        raise APIError(label + "必须是开或关")
    return value


def integer(value: object, label: str, minimum: int, maximum: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not minimum <= value <= maximum:
        raise APIError(label + "超出范围")
    return value


def validate_state(value: object) -> dict:
    if not isinstance(value, dict):
        raise APIError("配置必须是 JSON 对象")
    categories = value.get("categories", [])
    links = value.get("links", [])
    if not isinstance(categories, list) or not isinstance(links, list):
        raise APIError("分类和网址必须是列表")
    if len(categories) > 200 or len(links) > 5000:
        raise APIError("分类或网址数量过多")
    cleaned_categories, category_ids = [], set()
    for index, item in enumerate(categories):
        if not isinstance(item, dict):
            raise APIError("分类格式不正确")
        category_id = text_field(item.get("id"), "分类 ID", 100)
        name = text_field(item.get("name"), "分类名称", 80)
        if not category_id or not name or category_id in category_ids:
            raise APIError("分类名称和 ID 不能为空，ID 不能重复")
        category_ids.add(category_id)
        cleaned_category = {
            "id": category_id, "name": name,
            "icon": text_field(item.get("icon"), "分类图标", 100, "folder"),
            "column": integer(item.get("column", index % 3), "分类所在列", 0, 2),
            "order": integer(item.get("order", index), "分类顺序", 0, 100000),
        }
        # Categories in 杂物库 hold rarely used sites away from the home page; the rest stay in the directory.
        area = item.get("area", "directory")
        if area not in ("directory", "archive"):
            raise APIError("分类位置不正确")
        if area == "archive":
            cleaned_category["area"] = "archive"
        edited_at = edit_stamp(item.get("editedAt"))
        if edited_at:
            cleaned_category["editedAt"] = edited_at
        cleaned_categories.append(cleaned_category)
    cleaned_links, link_ids, urls = [], set(), set()
    for index, item in enumerate(links):
        if not isinstance(item, dict):
            raise APIError("网址格式不正确")
        link_id = text_field(item.get("id"), "网址 ID", 100)
        name = text_field(item.get("name"), "网址名称", 120)
        url = normalize_url(item.get("url"))
        if not link_id or not name or link_id in link_ids:
            raise APIError("网址名称和 ID 不能为空，ID 不能重复")
        canonical = url.rstrip("/")
        if canonical in urls:
            raise APIError("该网址已存在，请编辑已有入口")
        link_ids.add(link_id)
        urls.add(canonical)
        kind = item.get("kind", "website")
        if kind not in ("website", "service"):
            raise APIError("入口类型不正确")
        category_id = item.get("categoryId") or None
        if category_id is not None and category_id not in category_ids:
            raise APIError("网址所属分类不存在")
        if kind == "website" and category_id is None:
            raise APIError("请为网址选择分类")
        icon = text_field(item.get("icon"), "图标", DATA_ICON_LIMIT)
        if icon.startswith(("http:", "https:")):
            icon = normalize_url(icon)
        elif icon.lower().startswith("data:"):
            icon = data_icon(icon)
            if not icon:
                raise APIError("图标格式不正确")
        elif icon and not re.fullmatch(r"[a-zA-Z0-9_/-]+(?:\.svg|\.png|\.ico|\.webp)?", icon):
            raise APIError("图标格式不正确")
        cleaned = {
            "id": link_id, "name": name, "url": url, "icon": icon,
            "kind": kind, "categoryId": category_id,
            "pinned": bool(item.get("pinned", False)),
            "order": integer(item.get("order", index), "网址顺序", 0, 100000),
            "pinnedOrder": integer(item.get("pinnedOrder", item.get("order", index)), "常用顺序", 0, 100000),
            "monitorEnabled": kind == "service" and bool(item.get("monitorEnabled", False)),
        }
        if item.get("iconManual") is True:
            cleaned["iconManual"] = True
        if item.get("checkUrl"):
            cleaned["checkUrl"] = normalize_url(item["checkUrl"])
        for field, label, maximum in (
            ("description", "入口说明", 500),
            ("server", "服务器名称", 100),
            ("container", "容器名称", 100),
            ("serviceGroup", "服务分组", 80),
        ):
            if field in item:
                cleaned[field] = text_field(item[field], label, maximum)
        edited_at = edit_stamp(item.get("editedAt"))
        if edited_at:
            cleaned["editedAt"] = edited_at
        cleaned_links.append(cleaned)
    supplied_settings = value.get("settings", {})
    if not isinstance(supplied_settings, dict):
        raise APIError("检测设置格式不正确")
    settings = {
        "checkInterval": integer(supplied_settings.get("checkInterval", 60), "检测间隔", 10, 86400),
        "failureThreshold": integer(supplied_settings.get("failureThreshold", 3), "连续失败次数", 1, 10),
        "timeout": integer(supplied_settings.get("timeout", 5), "检测超时", 1, 30),
        # Display switches; configurations and backups from before them keep the old behaviour.
        "openInNewTab": switch(supplied_settings.get("openInNewTab", True), "在新标签页打开网站"),
        "showCompanionButton": switch(supplied_settings.get("showCompanionButton", True), "显示角色按钮"),
        # 最近使用 on the home page, and 常用 ordered by how often each is opened.
        "showRecent": switch(supplied_settings.get("showRecent", True), "显示最近使用"),
        "sortFavoritesByUse": switch(supplied_settings.get("sortFavoritesByUse", False), "常用按使用频率排序"),
        # 稍后读: pages added more than readLaterDays ago go, when cleanup is on.
        "readLaterCleanup": switch(supplied_settings.get("readLaterCleanup", True), "稍后读自动清理"),
        "readLaterDays": integer(supplied_settings.get("readLaterDays", 30), "稍后读保留天数", 1, 365),
        # 外观 and 显示角色按钮 are each computer's own now (theme-boot.js, app.js);
        # kept for pages and devices of older builds, which still share them.
        "theme": supplied_settings.get("theme", "dark"),
    }
    if settings["theme"] not in THEMES:
        raise APIError("外观设置不正确")
    read_later = value.get("readLater")
    # Always present, empty included, so sync can tell a server that keeps
    # 稍后读 from an older one that does not.
    cleaned = {"categories": cleaned_categories, "links": cleaned_links, "settings": settings,
               "readLater": clean_read_later(read_later) if read_later is not None else []}
    # Companion preferences, which older builds of the Chrome extension shared
    # through 云同步; now every browser keeps its own.
    prefs = value.get("prefs")
    if prefs is not None:
        if not isinstance(prefs, dict) or len(json.dumps(prefs, ensure_ascii=False, separators=(",", ":"))) > 65536:
            raise APIError("角色偏好格式不正确")
        cleaned["prefs"] = prefs
    # 外观 and 角色陪伴 for the extensions' 云同步 sections that include them
    # (sync-scope.js): kept as they are, for the extensions to read back.
    personal = value.get("personal")
    if personal is not None:
        if not isinstance(personal, dict) or len(json.dumps(personal, ensure_ascii=False, separators=(",", ":"))) > 65536:
            raise APIError("外观与角色设置格式不正确")
        cleaned["personal"] = personal
    trash = value.get("trash")
    if trash is not None:
        entries = clean_trash(trash, {link["id"] for link in cleaned_links})
        if entries:
            cleaned["trash"] = entries
    if value.get("deleted") is not None:
        cleaned["deleted"] = clean_marks(value["deleted"])
    return cleaned


def clean_trash(trash: object, link_ids: set) -> list:
    """回收站 entries, newest first. Each keeps a deleted site as it was, and its
    category for restoring; it is checked again when restored."""
    if not isinstance(trash, list):
        raise APIError("回收站格式不正确")
    entries, seen = [], set()
    for entry in trash:
        if not isinstance(entry, dict):
            raise APIError("回收站格式不正确")
        entry_id = text_field(entry.get("id"), "回收站条目", 100)
        deleted_at = text_field(entry.get("deletedAt"), "删除时间", 40)
        link, category = entry.get("link"), entry.get("category")
        if (not entry_id or not deleted_at or not isinstance(link, dict) or link.get("id") != entry_id
                or not isinstance(link.get("name"), str) or not isinstance(link.get("url"), str)
                or (category is not None and not isinstance(category, dict))
                or len(json.dumps(entry, ensure_ascii=False, separators=(",", ":"))) > TRASH_ENTRY_LIMIT):
            raise APIError("回收站格式不正确")
        # A site back in the list (restored, or kept by a sync merge) is no longer deleted.
        if entry_id in link_ids or entry_id in seen:
            continue
        seen.add(entry_id)
        entries.append({"id": entry_id, "deletedAt": deleted_at, "link": link, **({"category": category} if category is not None else {})})
    entries.sort(key=lambda item: item["deletedAt"], reverse=True)
    return entries[:TRASH_LIMIT]


def iso_stamp(value: object, label: str) -> str:
    """An ISO 8601 time as utc_stamp writes it, so stamps from anywhere sort alike."""
    text = text_field(value, label, 40)
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})", text):
        raise APIError(label + "格式不正确")
    try:
        return utc_stamp(datetime.fromisoformat(text.replace("Z", "+00:00")))
    except ValueError:
        raise APIError(label + "格式不正确") from None


def edit_stamp(value: object) -> str | None:
    """When an item was last edited; anything else is as good as no stamp."""
    try:
        return iso_stamp(value, "修改时间") if value else None
    except APIError:
        return None


def clean_marks(value: object) -> dict:
    if not isinstance(value, dict):
        raise APIError("删除记录格式不正确")
    result = {}
    for kind in MARK_LIMITS:
        marks = value.get(kind, {})
        if not isinstance(marks, dict):
            raise APIError("删除记录格式不正确")
        result[kind] = {text_field(item_id, "删除记录", 100): iso_stamp(at, "删除时间") for item_id, at in marks.items()}
    return result


def prune_marks(marks: dict | None, now: datetime | None = None) -> dict:
    now = now or datetime.now(timezone.utc)
    result = {}
    for kind, limit in MARK_LIMITS.items():
        # A 回收站 entry is gone everywhere after TRASH_DAYS, and needs no mark then.
        cutoff = utc_stamp(now - timedelta(days=TRASH_DAYS if kind == "trash" else MARK_DAYS))
        kept = sorted((item for item in ((marks or {}).get(kind) or {}).items() if item[1] >= cutoff), key=lambda item: item[0])
        result[kind] = dict(sorted(kept, key=lambda item: item[1], reverse=True)[:limit])
    return result


def stamp_after(now: datetime, *stamps: str | None) -> str:
    """Now, or just after the given times when another device's clock is ahead."""
    moments = [now]
    for stamp in stamps:
        try:
            if stamp:
                moments.append(datetime.fromisoformat(stamp.replace("Z", "+00:00")) + timedelta(milliseconds=1))
        except (ValueError, OverflowError):
            pass
    return utc_stamp(max(moments))


def with_marks(previous: dict, cleaned: dict, now: datetime | None = None) -> dict:
    """Stamps what a save edited or added, and marks what it deleted, for 云同步:
    a copy that has not heard of a deletion must not bring the item back. What
    the page sent of either is ignored: only the previous copy tells what
    changed. state-model.js does the same in the extension."""
    now = now or datetime.now(timezone.utc)
    marks = prune_marks(previous.get("deleted"), now)
    cutoff = utc_stamp(now - timedelta(days=TRASH_DAYS))
    before = {"categories": previous["categories"], "links": previous["links"],
              "trash": [entry for entry in previous.get("trash") or [] if entry["deletedAt"] >= cutoff],
              "readLater": prune_read_later(previous.get("readLater") or [], previous["settings"], now)}
    for kind, arrangement in ARRANGEMENT.items():
        content = lambda item: {key: value for key, value in item.items() if key not in arrangement and key != "editedAt"}
        old = {item["id"]: item for item in previous[kind]}
        for item in cleaned[kind]:
            item.pop("editedAt", None)
            was = old.get(item["id"])
            if was and content(was) == content(item):
                edited_at = was.get("editedAt")
            else:
                edited_at = stamp_after(now, (was or {}).get("editedAt"), marks[kind].get(item["id"]))
            if edited_at:
                item["editedAt"] = edited_at
    restored = {link["id"] for link in cleaned["links"]}
    for kind in marks:
        present = {item["id"] for item in cleaned.get(kind) or []}
        marks[kind] = {item_id: at for item_id, at in marks[kind].items() if item_id not in present}
        for item in before[kind]:
            if item["id"] in present or (kind == "trash" and item["id"] in restored):
                continue
            marks[kind][item["id"]] = stamp_after(now, item.get("editedAt"), item.get("addedAt"), item.get("deletedAt"))
    cleaned["deleted"] = prune_marks(marks, now)
    return cleaned


def clean_read_later(items: object) -> list:
    """稍后读 entries, newest first, each address once."""
    if not isinstance(items, list):
        raise APIError("稍后读格式不正确")
    entries = []
    for item in items:
        if not isinstance(item, dict):
            raise APIError("稍后读格式不正确")
        entry_id = text_field(item.get("id"), "稍后读条目", 100)
        if not entry_id:
            raise APIError("稍后读格式不正确")
        entry = {"id": entry_id, "url": normalize_url(item.get("url")), "title": text_field(item.get("title"), "稍后读标题", 300),
                 "addedAt": iso_stamp(item.get("addedAt"), "加入时间")}
        # The page's own icon is only a picture: one that is not a web address
        # or an inlined picture is dropped.
        icon = text_field(item.get("icon"), "图标", DATA_ICON_LIMIT)
        if icon.startswith(("http:", "https:")):
            try:
                entry["icon"] = normalize_url(icon)
            except APIError:
                pass
        elif data_icon(icon):
            entry["icon"] = data_icon(icon)
        entries.append(entry)
    entries.sort(key=lambda item: item["addedAt"], reverse=True)
    kept, ids, urls = [], set(), set()
    for entry in entries:
        canonical = entry["url"].rstrip("/")
        if entry["id"] in ids or canonical in urls:
            continue
        ids.add(entry["id"])
        urls.add(canonical)
        kept.append(entry)
    return kept[:READ_LATER_LIMIT]


def prune_read_later(entries: list, settings: dict, now: datetime | None = None) -> list:
    """The 稍后读 entries still kept: with cleanup on, those added in the last readLaterDays."""
    if not settings.get("readLaterCleanup", True):
        return list(entries)
    days = settings.get("readLaterDays", 30)
    cutoff = utc_stamp((now or datetime.now(timezone.utc)) - timedelta(days=days))
    return [entry for entry in entries if entry["addedAt"] >= cutoff]


def utc_stamp(moment: datetime | None = None) -> str:
    """UTC time as JavaScript's toISOString writes it, so both sort alike."""
    return (moment or datetime.now(timezone.utc)).astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def with_trash(previous: dict, cleaned: dict, keep_previous: bool, record_removed: bool, now: datetime | None = None) -> dict:
    """Puts the sites a save removes into 回收站 (whatever removed them: a page,
    a sync, a restore) and lets entries older than TRASH_DAYS go. Saves that
    leave trash out keep the one there is; undoing an import records nothing."""
    now = now or datetime.now(timezone.utc)
    trash = list(cleaned.get("trash") or (previous.get("trash") or [] if keep_previous else []))
    known = {entry["id"] for entry in trash}
    link_ids = {link["id"] for link in cleaned["links"]}
    if record_removed:
        categories = {item["id"]: item for item in previous["categories"]}
        stamp = utc_stamp(now)
        for link in previous["links"]:
            if link["id"] in link_ids or link["id"] in known:
                continue
            entry = {"id": link["id"], "deletedAt": stamp, "link": link}
            category = categories.get(link.get("categoryId"))
            if category:
                entry["category"] = {key: category[key] for key in ("id", "name", "icon", "column", "area") if key in category}
            trash.append(entry)
    cutoff = utc_stamp(now - timedelta(days=TRASH_DAYS))
    trash = [entry for entry in trash if entry["id"] not in link_ids and entry["deletedAt"] >= cutoff]
    trash.sort(key=lambda item: item["deletedAt"], reverse=True)
    if trash:
        cleaned["trash"] = trash[:TRASH_LIMIT]
    else:
        cleaned.pop("trash", None)
    return cleaned


# Automatic backups: copies of the configuration in the export format, in
# <data dir>/backups, named by local time and the reason they were made.
BACKUP_KEEP = 30
BACKUP_ID = re.compile(r"(?P<day>\d{8})-\d{6}-\d{6}-(?P<reason>daily|bulk|before-restore|manual)")
# A save removing this many links, or any category, is backed up first whatever the day.
BULK_REMOVAL = 5


class Store:
    """Keep user data authoritative; shipped seeds initialize empty stores only."""

    def __init__(self, data_dir: Path | str, seed_path: Path | str | None = None):
        # Keep the existing filename so renaming the app does not reset user data.
        self.path = Path(data_dir) / "guihang.sqlite3"
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.backup_dir = Path(data_dir) / "backups"
        self.lock = threading.RLock()
        with self.connect() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, document TEXT NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS health (id TEXT PRIMARY KEY, document TEXT NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS link_check (id TEXT PRIMARY KEY, document TEXT NOT NULL)")
            if not db.execute("SELECT 1 FROM config WHERE id=1").fetchone():
                path = Path(seed_path) if seed_path else ROOT / "seed.json"
                initial = json.loads(path.read_text("utf-8")) if path.exists() else {
                    "categories": [], "links": [], "settings": DEFAULT_SETTINGS,
                }
                clean = validate_state(initial)
                db.execute("INSERT INTO config VALUES (1, 1, ?)", (json.dumps(clean, ensure_ascii=False),))

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=10)
        try:
            with db:
                yield db
        finally:
            db.close()

    def state(self) -> dict:
        with self.connect() as db:
            revision, document = db.execute("SELECT revision, document FROM config WHERE id=1").fetchone()
        state = {"revision": revision, **json.loads(document)}
        # Pages added too long ago are gone as soon as their time is up, not at the next save.
        state["readLater"] = prune_read_later(state.get("readLater") or [], state["settings"])
        # Always there, so sync can tell this server from one without deletion marks.
        state["deleted"] = prune_marks(state.get("deleted"))
        # Likewise from one that would drop 外观 and 角色陪伴 (sync-scope.js).
        state["personal"] = state.get("personal") or {}
        return state

    def save(self, value: dict, backup: bool = True) -> dict:
        cleaned = validate_state(value)
        revision = value.get("revision")
        with self.lock, self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            current_revision, document = db.execute("SELECT revision,document FROM config WHERE id=1").fetchone()
            if isinstance(revision, bool) or revision != current_revision:
                raise APIError("配置已在其他页面更新，请刷新后重试", 409)
            previous = json.loads(document)
            # Keep the configuration as it was before the day's first change and
            # before any large removal (an import that replaces everything too).
            reason = self.backup_reason(previous, cleaned) if backup else None
            if reason:
                self.write_backup(previous, current_revision, reason)
            # Pages that do not know about prefs (an older page, a restored
            # backup) leave the synced ones as they are.
            if "prefs" not in value and "prefs" in previous:
                cleaned["prefs"] = previous["prefs"]
            if "personal" not in value and "personal" in previous:
                cleaned["personal"] = previous["personal"]
            with_trash(previous, cleaned, keep_previous="trash" not in value, record_removed=value.get("trashRemoved") is not False)
            # Pages that do not know 稍后读 (an older page, a restored backup) keep it.
            if "readLater" not in value:
                cleaned["readLater"] = previous.get("readLater") or []
            cleaned["readLater"] = prune_read_later(cleaned["readLater"], cleaned["settings"])
            # The extension's sync brings the times of edits and deletions with it; any other save makes them.
            if value.get("synced") is True and "deleted" in cleaned:
                cleaned["deleted"] = prune_marks(cleaned["deleted"])
            else:
                with_marks(previous, cleaned)
            # When it last changed, for sync to order edits made elsewhere.
            cleaned["updatedAt"] = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
            old_links = {link["id"]: link for link in previous["links"]}
            db.execute("UPDATE config SET revision=?,document=? WHERE id=1",
                       (current_revision + 1, json.dumps(cleaned, ensure_ascii=False)))
            live_ids = set()
            for link in cleaned["links"]:
                if link["kind"] != "service":
                    continue
                live_ids.add(link["id"])
                old = old_links.get(link["id"], {})
                signature = lambda item: (item.get("url"), item.get("checkUrl"), item.get("monitorEnabled"), item.get("kind"))
                if signature(old) != signature(link):
                    db.execute("DELETE FROM health WHERE id=?", (link["id"],))
            for (health_id,) in db.execute("SELECT id FROM health").fetchall():
                if health_id not in live_ids:
                    db.execute("DELETE FROM health WHERE id=?", (health_id,))
            # A link check describes one address: drop it when the address changes. Results of deleted
            # links stay until the next check so that undoing a deletion brings its result back.
            link_urls = {link["id"]: link["url"] for link in cleaned["links"]}
            for check_id, check_document in db.execute("SELECT id,document FROM link_check").fetchall():
                if check_id in link_urls and link_urls[check_id] != json.loads(check_document).get("url"):
                    db.execute("DELETE FROM link_check WHERE id=?", (check_id,))
        return {"revision": current_revision + 1, **cleaned}

    def backup_reason(self, previous: dict, cleaned: dict) -> str | None:
        removed_links = {link["id"] for link in previous["links"]} - {link["id"] for link in cleaned["links"]}
        removed_categories = {item["id"] for item in previous["categories"]} - {item["id"] for item in cleaned["categories"]}
        if len(removed_links) >= BULK_REMOVAL or removed_categories:
            return "bulk"
        today = datetime.now().astimezone().strftime("%Y%m%d")
        if not any(match["day"] == today for match in map(BACKUP_ID.fullmatch, self.backup_ids()) if match):
            return "daily"
        return None

    def backup_ids(self) -> list[str]:
        """Oldest first; the names start with the time they were made."""
        try:
            return sorted(path.stem for path in self.backup_dir.glob("*.json") if BACKUP_ID.fullmatch(path.stem))
        except OSError:
            return []

    def write_backup(self, document: dict, revision: int, reason: str) -> str | None:
        now = datetime.now().astimezone()
        backup_id = now.strftime("%Y%m%d-%H%M%S-%f") + "-" + reason
        content = {"version": 1, "exportedAt": now.isoformat(timespec="seconds"), "reason": reason, "revision": revision,
                   "categories": document["categories"], "links": document["links"], "settings": document["settings"]}
        try:
            self.backup_dir.mkdir(parents=True, exist_ok=True)
            partial = self.backup_dir / (backup_id + ".tmp")
            partial.write_text(json.dumps(content, ensure_ascii=False, indent=2), "utf-8")
            partial.replace(self.backup_dir / (backup_id + ".json"))
            for old in self.backup_ids()[:-BACKUP_KEEP]:
                (self.backup_dir / (old + ".json")).unlink(missing_ok=True)
        except OSError:
            # A full or read-only disk must not stop the change itself.
            LOG.warning("Automatic backup could not be written", exc_info=True)
            return None
        return backup_id

    def backups(self) -> list[dict]:
        """Newest first, with what each one holds."""
        listed = []
        for backup_id in reversed(self.backup_ids()):
            try:
                content = json.loads((self.backup_dir / (backup_id + ".json")).read_text("utf-8"))
            except (OSError, ValueError):
                continue
            listed.append({"id": backup_id, "createdAt": content.get("exportedAt"), "reason": BACKUP_ID.fullmatch(backup_id)["reason"],
                           "links": len(content.get("links") or []), "categories": len(content.get("categories") or [])})
        return listed

    def read_backup(self, backup_id: object) -> dict:
        if not isinstance(backup_id, str) or not BACKUP_ID.fullmatch(backup_id):
            raise APIError("备份不存在", 404)
        try:
            return json.loads((self.backup_dir / (backup_id + ".json")).read_text("utf-8"))
        except FileNotFoundError:
            raise APIError("备份不存在", 404) from None
        except (OSError, ValueError):
            raise APIError("备份文件无法读取", 500) from None

    def backup_now(self) -> str:
        with self.lock:
            current = self.state()
            backup_id = self.write_backup(current, current["revision"], "manual")
        if not backup_id:
            raise APIError("备份写入失败，请检查数据目录", 500)
        return backup_id

    def restore_backup(self, backup_id: object) -> dict:
        """Replaces the configuration with a backup, keeping the current one first."""
        content = self.read_backup(backup_id)
        with self.lock:
            current = self.state()
            if not self.write_backup(current, current["revision"], "before-restore"):
                raise APIError("无法先备份当前配置，已取消恢复", 500)
            return self.save({**content, "revision": current["revision"]}, backup=False)

    def health(self) -> dict:
        with self.lock, self.connect() as db:
            records = {key: json.loads(value) for key, value in db.execute("SELECT id,document FROM health")}
            links = json.loads(db.execute("SELECT document FROM config WHERE id=1").fetchone()[0])["links"]
        services = {}
        for link in links:
            if link["kind"] != "service":
                continue
            record = records.get(link["id"], {
                "status": "unknown", "latencyMs": None, "lastChecked": None,
                "consecutiveFailures": 0, "message": "尚未检测",
            })
            if not link["monitorEnabled"]:
                record = {"status": "disabled", "latencyMs": None, "lastChecked": None,
                          "consecutiveFailures": 0, "message": "未启用监控"}
            services[link["id"]] = record
        return {"services": services}

    def record_check(self, link: dict, result: dict, threshold: int):
        with self.lock, self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            current = json.loads(db.execute("SELECT document FROM config WHERE id=1").fetchone()[0])
            live = next((entry for entry in current["links"] if entry["id"] == link["id"]), None)
            if not live or live["kind"] != "service" or not live["monitorEnabled"]:
                return
            if (live["url"], live.get("checkUrl")) != (link["url"], link.get("checkUrl")):
                return
            row = db.execute("SELECT document FROM health WHERE id=?", (link["id"],)).fetchone()
            previous = json.loads(row[0]) if row else {}
            failures = 0 if result["ok"] else previous.get("consecutiveFailures", 0) + 1
            document = {
                "status": "online" if result["ok"] else ("offline" if failures >= threshold else "degraded"),
                "latencyMs": result.get("latencyMs"),
                "lastChecked": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "consecutiveFailures": failures,
                "message": result.get("message", ""),
                "httpStatus": result.get("httpStatus"),
            }
            db.execute("INSERT INTO health(id,document) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document",
                       (link["id"], json.dumps(document, ensure_ascii=False)))


    def link_checks(self) -> dict:
        with self.lock, self.connect() as db:
            records = {key: json.loads(value) for key, value in db.execute("SELECT id,document FROM link_check")}
            links = json.loads(db.execute("SELECT document FROM config WHERE id=1").fetchone()[0])["links"]
        urls = {link["id"]: link["url"] for link in links if link["kind"] == "website"}
        return {key: value for key, value in records.items() if urls.get(key) == value.get("url")}

    def prune_link_checks(self):
        with self.lock, self.connect() as db:
            links = json.loads(db.execute("SELECT document FROM config WHERE id=1").fetchone()[0])["links"]
            urls = {link["id"]: link["url"] for link in links if link["kind"] == "website"}
            for check_id, check_document in db.execute("SELECT id,document FROM link_check").fetchall():
                if urls.get(check_id) != json.loads(check_document).get("url"):
                    db.execute("DELETE FROM link_check WHERE id=?", (check_id,))

    def record_link_check(self, link: dict, result: dict):
        with self.lock, self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            current = json.loads(db.execute("SELECT document FROM config WHERE id=1").fetchone()[0])
            live = next((entry for entry in current["links"] if entry["id"] == link["id"]), None)
            if not live or live["kind"] != "website" or live["url"] != link["url"]:
                return
            document = {**result, "url": link["url"], "checkedAt": datetime.now(timezone.utc).isoformat(timespec="seconds")}
            db.execute("INSERT INTO link_check(id,document) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document",
                       (link["id"], json.dumps(document, ensure_ascii=False)))


def probe(url: str, timeout: int = 5) -> dict:
    started = time.monotonic()
    request = Request(url, headers={"User-Agent": "LiteNav/1.0", "Accept": "*/*"}, method="GET")
    try:
        with urlopen(request, timeout=timeout) as response:
            status = response.status
            # Read no response body: monitor availability, not application content.
    except HTTPError as error:
        status = error.code
        error.close()
    except (OSError, URLError, HTTPException, ValueError):
        return {"ok": False, "latencyMs": None, "message": "连接失败或请求超时", "httpStatus": None}
    reachable = 200 <= status < 400 or status in (401, 403)
    return {
        "ok": reachable,
        "latencyMs": round((time.monotonic() - started) * 1000) if reachable else None,
        "message": ("服务可达，需登录" if status in (401, 403) else "服务可达") if reachable else "HTTP " + str(status),
        "httpStatus": status,
    }


class Monitor:
    def __init__(self, store: Store):
        self.store = store
        self.pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="service-check")
        self.inflight: set[str] = set()
        self.lock = threading.Lock()
        self.stop_event = threading.Event()
        self.thread = threading.Thread(target=self._schedule, name="service-scheduler", daemon=True)

    def start(self):
        self.thread.start()

    def close(self):
        self.stop_event.set()
        if self.thread.is_alive():
            self.thread.join(timeout=2)
        self.pool.shutdown(wait=True, cancel_futures=True)

    def check(self, service_id: str | None = None) -> int:
        state = self.store.state()
        services = [link for link in state["links"] if link["kind"] == "service"]
        if service_id is not None and not any(link["id"] == service_id for link in services):
            raise APIError("服务不存在", 404)
        selected = [link for link in services if link["monitorEnabled"] and (service_id is None or link["id"] == service_id)]
        queued = 0
        with self.lock:
            for link in selected:
                if link["id"] in self.inflight:
                    continue
                self.inflight.add(link["id"])
                self.pool.submit(self._run, copy.deepcopy(link), state["settings"])
                queued += 1
        return queued

    def _run(self, link: dict, settings: dict):
        try:
            result = probe(link.get("checkUrl") or link["url"], settings["timeout"])
            self.store.record_check(link, result, settings["failureThreshold"])
        except Exception:
            LOG.exception("Service check failed")
        finally:
            with self.lock:
                self.inflight.discard(link["id"])

    def _schedule(self):
        # Wake frequently enough to honor updated intervals and newly enabled services.
        while not self.stop_event.is_set():
            try:
                self._check_due()
            except Exception:
                # A busy database or a full disk passes; monitoring must not end with it.
                LOG.exception("Scheduling service checks failed")
            self.stop_event.wait(2)

    def _check_due(self):
        state = self.store.state()
        services = self.store.health()["services"]
        now = datetime.now(timezone.utc)
        for link in state["links"]:
            if link["kind"] != "service" or not link["monitorEnabled"]:
                continue
            checked = services.get(link["id"], {}).get("lastChecked")
            if not checked or (now - datetime.fromisoformat(checked)).total_seconds() >= state["settings"]["checkInterval"]:
                try:
                    self.check(link["id"])
                except APIError:
                    # A service may be deleted between snapshot and scheduling.
                    continue


BROWSER_HEADERS = {
    # Many sites turn away unknown clients, so present an ordinary browser to keep live sites from looking broken.
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
}


def site_host(url: str) -> str:
    return (urlsplit(url).hostname or "").lower().removeprefix("www.")


SHARED_SUFFIXES = {"com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn", "com.hk", "com.tw", "co.jp", "co.uk", "org.uk", "com.au", "co.kr"}
LOGIN_PATH = re.compile(r"(^|[/._-])(login|signin|sign-in|sso|oauth|auth|passport|account)s?([/._?-]|$)", re.I)


def base_domain(host: str) -> str:
    """Rough registrable domain: mail.google.com → google.com, www.bbc.co.uk → bbc.co.uk."""
    try:
        ipaddress.ip_address(host.strip("[]"))
        return host
    except ValueError:
        pass
    labels = host.split(".")
    size = 3 if len(labels) >= 3 and ".".join(labels[-2:]) in SHARED_SUFFIXES else 2
    return ".".join(labels[-size:])


def moved_elsewhere(url: str, final_url: str | None) -> bool:
    """A redirect counts only when it leaves the site, and not when it merely asks you to sign in."""
    if not final_url or base_domain(site_host(final_url)) == base_domain(site_host(url)):
        return False
    final = urlsplit(final_url)
    return not LOGIN_PATH.search(final.hostname or "") and not LOGIN_PATH.search(final.path)


def link_status(url: str, timeout: int = 8) -> dict:
    """Classify one website address as ok, redirected, broken, unreachable or restricted (one attempt)."""
    def fetch(method: str):
        request = Request(url, headers=BROWSER_HEADERS, method=method)
        try:
            with urlopen(request, timeout=timeout) as response:
                return response.status, response.geturl(), response.headers
        except HTTPError as error:
            try:
                return error.code, error.geturl() or url, error.headers
            finally:
                error.close()

    try:
        status, final_url, headers = fetch("HEAD")
        # Plenty of servers mishandle HEAD; only trust a non-success answer after a real GET.
        if not 200 <= status < 300:
            status, final_url, headers = fetch("GET")
    except URLError as error:
        reason = error.reason
        if isinstance(reason, socket.gaierror):
            return {"status": "broken", "httpStatus": None, "finalUrl": None, "message": "域名无法解析"}
        if isinstance(reason, ssl.SSLError):
            return {"status": "unreachable", "httpStatus": None, "finalUrl": None, "message": "证书无效或加密连接失败"}
        if isinstance(reason, (TimeoutError, socket.timeout)):
            return {"status": "unreachable", "httpStatus": None, "finalUrl": None, "message": "请求超时"}
        if isinstance(reason, ConnectionRefusedError):
            return {"status": "unreachable", "httpStatus": None, "finalUrl": None, "message": "连接被拒绝"}
        return {"status": "unreachable", "httpStatus": None, "finalUrl": None, "message": "连接失败"}
    except ssl.SSLError:
        return {"status": "unreachable", "httpStatus": None, "finalUrl": None, "message": "证书无效或加密连接失败"}
    except (TimeoutError, socket.timeout):
        return {"status": "unreachable", "httpStatus": None, "finalUrl": None, "message": "请求超时"}
    except (OSError, HTTPException, ValueError):
        return {"status": "unreachable", "httpStatus": None, "finalUrl": None, "message": "连接失败"}

    moved = final_url if moved_elsewhere(url, final_url) else None
    if 200 <= status < 400:
        if moved:
            return {"status": "redirected", "httpStatus": status, "finalUrl": moved, "message": "已跳转到 " + site_host(moved)}
        return {"status": "ok", "httpStatus": status, "finalUrl": None, "message": "可以访问"}
    if status in (404, 410):
        return {"status": "broken", "httpStatus": status, "finalUrl": moved, "message": "页面不存在（HTTP " + str(status) + "）"}
    challenged = headers is not None and (headers.get("cf-mitigated") or "cloudflare" in (headers.get("Server") or "").lower())
    if status in (401, 403, 429) or (status == 503 and challenged):
        return {"status": "restricted", "httpStatus": status, "finalUrl": None, "message": "网站可达，但拒绝了自动访问（HTTP " + str(status) + "）"}
    return {"status": "unreachable", "httpStatus": status, "finalUrl": None, "message": "网站返回错误（HTTP " + str(status) + "）"}


def check_link(url: str, timeout: int = 8, retry_delay: float = 1.5) -> dict:
    result = link_status(url, timeout)
    if result["status"] in ("broken", "unreachable"):
        # One retry keeps a brief hiccup from labelling a site dead.
        time.sleep(retry_delay)
        result = link_status(url, timeout)
    return result


class LinkChecker:
    """Runs one manual check of website links at a time, in the background."""

    def __init__(self, store: Store, workers: int = 8):
        self.store = store
        self.workers = workers
        self.lock = threading.Lock()
        self.job = {"running": False, "total": 0, "done": 0, "startedAt": None, "finishedAt": None}
        self.thread: threading.Thread | None = None
        self.stop_event = threading.Event()

    def status(self) -> dict:
        with self.lock:
            return dict(self.job)

    def start(self, ids: list | None = None) -> dict:
        if ids is not None and (not isinstance(ids, list) or not all(isinstance(item, str) for item in ids)):
            raise APIError("网址 ID 格式不正确")
        state = self.store.state()
        links = [link for link in state["links"] if link["kind"] == "website" and (ids is None or link["id"] in ids)]
        if not links:
            raise APIError("没有可检测的网址")
        with self.lock:
            if self.job["running"]:
                raise APIError("正在检测中，请等待本次检测完成", 409)
            self.job = {"running": True, "total": len(links), "done": 0,
                        "startedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"), "finishedAt": None}
            timeout = max(8, int(state["settings"]["timeout"]))
            self.store.prune_link_checks()
            self.thread = threading.Thread(target=self._run, args=(copy.deepcopy(links), timeout), name="link-check", daemon=True)
            self.thread.start()
            return dict(self.job)

    def _run(self, links: list, timeout: int):
        def one(link):
            if self.stop_event.is_set():
                return
            try:
                self.store.record_link_check(link, check_link(link["url"], timeout))
            except Exception:
                LOG.exception("Link check failed")
            finally:
                with self.lock:
                    self.job["done"] += 1

        try:
            with ThreadPoolExecutor(max_workers=self.workers, thread_name_prefix="link-check") as pool:
                list(pool.map(one, links))
        finally:
            with self.lock:
                self.job["running"] = False
                self.job["finishedAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")

    def close(self):
        self.stop_event.set()
        if self.thread and self.thread.is_alive():
            self.thread.join(timeout=2)


# Shared with the Chrome extension, which recognizes the same sites offline.
_KNOWN = json.loads((ROOT / "public" / "known-sites.json").read_text("utf-8"))
KNOWN_SITES = {host: tuple(entry) for host, entry in _KNOWN["sites"].items()}
CATEGORY_ALIASES = {name: tuple(names) for name, names in _KNOWN["categoryAliases"].items()}


class MetadataParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.in_title = False
        self.title_parts = []
        self.base_href = ""
        self.icons = []
        self.touch_icons = []
        self.site_name = ""

    def handle_starttag(self, tag, attrs):
        attrs = {key: value or "" for key, value in attrs}
        if tag == "title":
            self.in_title = True
        href = attrs.get("href", "").strip()
        if tag == "base" and href and not self.base_href:
            self.base_href = href
        if tag == "link" and href and not href.startswith("#"):
            rel = attrs.get("rel", "").lower().split()
            if "icon" in rel:
                self.icons.append(href)
            elif "apple-touch-icon" in rel or "apple-touch-icon-precomposed" in rel:
                self.touch_icons.append(href)
        if tag == "meta" and attrs.get("property", "").lower() == "og:site_name":
            self.site_name = attrs.get("content", "")

    def handle_endtag(self, tag):
        if tag == "title":
            self.in_title = False

    def handle_data(self, data):
        if self.in_title and sum(map(len, self.title_parts)) < 512:
            self.title_parts.append(data)

    def icon_url(self, page_url):
        def resolve(base, href):
            if href.strip().lower().startswith("data:"):
                return data_icon(href)
            try:
                target = urljoin(base, href)
                if urlsplit(target).scheme in ("http", "https"):
                    return normalize_url(target)
            except ValueError:
                pass
            return ""

        base = resolve(page_url, self.base_href) or page_url
        for href in self.icons + self.touch_icons:
            icon = resolve(base, href)
            if icon:
                return icon
        return resolve(page_url, "/favicon.ico")


def decode_page(raw: bytes, header_charset: str | None) -> str:
    """A page's text by the charset it declares: the Content-Type header, else a
    <meta> in its first bytes, as older Chinese sites do."""
    declared = re.search(rb"<meta[^>]+charset\s*=\s*[\"']?([\w-]+)", raw[:2048], re.I)
    charset = (header_charset or (declared[1].decode("ascii", "replace") if declared else "utf-8")).lower()
    # Browsers read both as their superset.
    if charset in ("gb2312", "gbk"):
        charset = "gb18030"
    try:
        return raw.decode(charset, errors="replace")
    except LookupError:
        return raw.decode("utf-8", errors="replace")


def metadata(url: str, categories: list[dict], remote: bool = True, page: bool = False) -> dict:
    """What a site is called, its icon and category. page: also read the page's
    own title (稍后读), from familiar sites too."""
    url = normalize_url(url)
    hostname = urlsplit(url).hostname or ""
    match_host = hostname.removeprefix("www.")
    known = KNOWN_SITES.get(match_host)
    kind = "service" if local_hostname(hostname) else "website"
    category_name = known[2] if known else ""
    category_names = CATEGORY_ALIASES.get(category_name, (category_name,)) if known else ()
    directory = [item for item in categories if item.get("area", "directory") != "archive"]
    category_id = next((item["id"] for name in category_names for item in directory if item["name"] == name), None)
    result = {
        "url": url, "name": known[0] if known else match_host,
        "icon": known[1] if known else "", "categoryId": category_id,
        "kind": kind,
    }
    # Familiar sites can be recognized immediately, without waiting for a network request.
    if (known and not page) or not remote:
        return result
    # The browser may still reach the site's favicon when the server cannot read the page.
    if not known:
        result["icon"] = urljoin(url, "/favicon.ico")
    try:
        request = Request(url, headers={"User-Agent": "Mozilla/5.0 (compatible; LiteNav/1.0)", "Accept": "text/html"})
        with urlopen(request, timeout=4) as response:
            content_type = response.headers.get_content_type()
            if content_type not in ("text/html", "application/xhtml+xml"):
                return result
            raw = response.read(256 * 1024)
            parser = MetadataParser()
            parser.feed(decode_page(raw, response.headers.get_content_charset()))
            title = " ".join("".join(parser.title_parts).split())
            if page and title:
                result["title"] = title[:300]
            name = parser.site_name or title
            if known:
                return result
            if name:
                result["name"] = name[:120]
            result["icon"] = parser.icon_url(response.url) or result["icon"]
    except HTTPError as error:
        error.close()
    except (OSError, URLError, HTTPException, ValueError, TimeoutError):
        pass
    return result


ICON_LIMIT = 512 * 1024


def icon_hosts(state: dict) -> set[str]:
    """Hosts the page may fetch icons from through the server: those of saved
    sites (回收站 and 稍后读 too) and of their icons. Anything else is refused."""
    items = list(state.get("links") or []) + list(state.get("readLater") or [])
    items += [entry.get("link") or {} for entry in state.get("trash") or [] if isinstance(entry, dict)]
    hosts = set()
    for item in items:
        for value in (item.get("url"), item.get("icon")):
            if isinstance(value, str) and value.lower().startswith(("http://", "https://")):
                host = urlsplit(value).hostname
                if host:
                    hosts.add(host.lower())
    return hosts


def picture_type(data: bytes) -> str:
    """A raster picture's type from its first bytes, "svg", or "" when it is no picture."""
    if data.startswith(b"\x89PNG"):
        return "image/png"
    if data.startswith(b"\x00\x00\x01\x00"):
        return "image/x-icon"
    if data.startswith(b"GIF8"):
        return "image/gif"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    head = data[:512].decode("utf-8", "replace").lower()
    return "svg" if "<svg" in head and "<html" not in head else ""


def fetch_icon(url: str, timeout: float = 6) -> tuple[str, str, bytes]:
    """A site icon's picture for the page to keep: ("ok", type, bytes); "gone"
    when the site has no such picture; "skip" to leave it to the browser: SVG,
    oversized pictures, kinds not known here, and sites that turn this server
    away but may well answer the browser; "unreachable" to ask again later."""
    request = Request(url, headers={"User-Agent": "Mozilla/5.0 (compatible; LiteNav/1.0)", "Accept": "image/*"})
    try:
        with urlopen(request, timeout=timeout) as response:
            data = response.read(ICON_LIMIT + 1)
            declared = response.headers.get_content_maintype() == "image"
    except HTTPError as error:
        error.close()
        if error.code in (404, 410):
            return "gone", "", b""
        return ("unreachable" if error.code in (408, 429) or error.code >= 500 else "skip"), "", b""
    except (OSError, URLError, HTTPException, ValueError, TimeoutError):
        return "unreachable", "", b""
    if len(data) > ICON_LIMIT:
        return "skip", "", b""
    mime = picture_type(data)
    if mime == "svg":
        return "skip", "", b""
    if not mime:
        # AVIF, BMP, an SVG behind a long comment; but not a page sent as a picture.
        page = re.search(rb"<html|<!doctype html", data[:512], re.I)
        return ("skip" if data and declared and not page else "gone"), "", b""
    return "ok", mime, data


def compressible(mime: str) -> bool:
    return mime.startswith(("text/", "application/json", "image/svg+xml"))


def accepts_gzip(header: str | None) -> bool:
    for item in (header or "").split(","):
        coding, _, params = item.strip().partition(";")
        if coding.strip().lower() in ("gzip", "*"):
            quality = params.strip().lower().removeprefix("q=")
            try:
                return not params.strip() or float(quality) > 0
            except ValueError:
                return False
    return False


@lru_cache(maxsize=128)
def gzipped(path: str, size: int, mtime_ns: int) -> bytes:
    """One file version compressed once; size and mtime_ns key the version."""
    return gzip.compress(Path(path).read_bytes(), compresslevel=6, mtime=0)


def not_modified(headers, etag: str, mtime: float) -> bool:
    """If-None-Match decides when present (RFC 9110 §13.1.3), else If-Modified-Since."""
    tags = headers.get("If-None-Match")
    if tags is not None:
        bare = etag.removeprefix("W/")
        return any(tag.strip() == "*" or tag.strip().removeprefix("W/") == bare for tag in tags.split(","))
    since = headers.get("If-Modified-Since")
    if not since:
        return False
    try:
        return int(mtime) <= parsedate_to_datetime(since).timestamp()
    except (TypeError, ValueError, OverflowError):
        return False


class AppServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    # The page loads about forty modules at once; the default backlog of 5 made
    # the system refuse connections when two tabs opened together, leaving one
    # blank.
    request_queue_size = 128

    # Wrong passwords are answered one at a time after this pause, so guessing
    # runs at about one attempt a second however many connections try.
    auth_failure_delay = 1.0

    def __init__(self, address, store: Store, public_dir: Path | str = ROOT / "public", password: str | None = None):
        self.store = store
        self.monitor = Monitor(store)
        self.link_checker = LinkChecker(store)
        self.public_dir = Path(public_dir).resolve()
        # Without a password every request is served, as before.
        self.password = password or None
        self.auth_lock = threading.Lock()
        super().__init__(address, Handler)


class Handler(BaseHTTPRequestHandler):
    server: AppServer
    server_version = "LiteNav/1.0"
    # HEAD answers like GET without the body (uptime monitors probe with it).
    head_only = False

    def write_body(self, payload: bytes):
        if not self.head_only:
            self.wfile.write(payload)

    def log_message(self, fmt, *args):
        LOG.info("%s %s", self.address_string(), fmt % args)

    def authorized(self) -> bool:
        """HTTP Basic credentials; the user name is not checked, only the password."""
        password = self.server.password
        if not password:
            return True
        header = self.headers.get("Authorization", "")
        scheme, _, value = header.partition(" ")
        if scheme.lower() == "basic":
            try:
                given = base64.b64decode(value.strip(), validate=True).decode("utf-8").partition(":")[2]
            except (ValueError, UnicodeError):
                given = ""
            if hmac.compare_digest(given.encode("utf-8"), password.encode("utf-8")):
                return True
        if header:
            # A wrong attempt, not a first visit without credentials.
            with self.server.auth_lock:
                time.sleep(self.server.auth_failure_delay)
        return False

    def challenge(self, api: bool):
        headers = {"WWW-Authenticate": 'Basic realm="LiteNav", charset="UTF-8"'}
        if api:
            self.json_response({"error": "需要输入访问口令"}, 401, headers)
            return
        # Shown when the browser's sign-in prompt is cancelled.
        payload = AUTH_PAGE.encode("utf-8")
        self.send_response(401)
        for name, header in headers.items():
            self.send_header(name, header)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.write_body(payload)

    def json_response(self, value: dict, status: int = 200, headers: dict | None = None):
        payload = json.dumps(value, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        for name, header in (headers or {}).items():
            self.send_header(name, header)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.write_body(payload)

    def json_body(self) -> dict:
        if self.headers.get_content_type() != "application/json":
            raise APIError("请求必须使用 application/json", 415)
        if self.headers.get("Transfer-Encoding"):
            raise APIError("不支持分块请求", 400)
        origin = self.headers.get("Origin")
        # Web pages may not write here; the 轻航 Chrome extension (云同步) may,
        # still with the access password. No web page can send that origin.
        if origin and urlsplit(origin).scheme != "chrome-extension" and urlsplit(origin).netloc != self.headers.get("Host"):
            raise APIError("不允许跨站修改", 403)
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise APIError("请求长度不正确") from None
        if not 0 <= size <= MAX_BODY:
            raise APIError("请求内容过大", 413)
        try:
            value = json.loads(self.rfile.read(size))
        except (UnicodeError, json.JSONDecodeError):
            raise APIError("JSON 格式不正确") from None
        if not isinstance(value, dict):
            raise APIError("请求内容必须是 JSON 对象")
        return value

    def do_GET(self):
        try:
            path = urlsplit(self.path).path
            if not self.authorized():
                # Health checks (Docker, uptime monitors) still learn that the
                # server is up, but not which services it watches.
                if path == "/api/health":
                    self.json_response({"status": "ok"})
                else:
                    self.challenge(path.startswith("/api/"))
            elif path == "/api/state":
                self.json_response(self.server.store.state())
            elif path == "/api/health":
                self.json_response(self.server.store.health())
            elif path == "/api/link-check":
                self.json_response({"job": self.server.link_checker.status(), "results": self.server.store.link_checks()})
            elif path == "/api/backups":
                self.json_response({"backups": self.server.store.backups()})
            elif path == "/api/icon":
                self.icon_response(parse_qs(urlsplit(self.path).query).get("url", [""])[0])
            elif path.startswith("/api/backups/"):
                backup_id = path.removeprefix("/api/backups/")
                content = self.server.store.read_backup(backup_id)
                self.json_response(content, headers={"Content-Disposition": f'attachment; filename="litenav-backup-{backup_id}.json"'})
            elif path.startswith("/api/"):
                raise APIError("接口不存在", 404)
            else:
                self.serve_static(path)
        except APIError as error:
            self.json_response({"error": str(error)}, error.status)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception:
            LOG.exception("Request failed")
            self.json_response({"error": "请求处理失败，请稍后重试"}, 500)

    def do_HEAD(self):
        self.head_only = True
        self.do_GET()

    def do_PUT(self):
        self.mutate("PUT")

    def do_POST(self):
        self.mutate("POST")

    def mutate(self, method: str):
        try:
            if not self.authorized():
                self.challenge(True)
                return
            path = urlsplit(self.path).path
            body = self.json_body()
            if method == "PUT" and path == "/api/state":
                self.json_response(self.server.store.save(body))
            elif method == "POST" and path == "/api/metadata" and "urls" in body:
                urls = body.get("urls")
                if not isinstance(urls, list) or len(urls) > 5000:
                    raise APIError("网址列表格式不正确")
                state = self.server.store.state()
                # Batches (bookmark imports) only use the built-in site table and never fetch pages.
                items = []
                for url in urls:
                    try:
                        items.append(metadata(url, state["categories"], remote=False))
                    except APIError:
                        items.append(None)
                self.json_response({"items": items})
            elif method == "POST" and path == "/api/metadata":
                state = self.server.store.state()
                self.json_response(metadata(body.get("url"), state["categories"], page=body.get("page") is True))
            elif method == "POST" and path == "/api/backups":
                self.server.store.backup_now()
                self.json_response({"backups": self.server.store.backups()}, 201)
            elif method == "POST" and path == "/api/backups/restore":
                self.json_response(self.server.store.restore_backup(body.get("id")))
            elif method == "POST" and path == "/api/link-check":
                job = self.server.link_checker.start(body.get("ids"))
                self.json_response({"job": job, "results": self.server.store.link_checks()}, 202)
            elif method == "POST" and path == "/api/check":
                service_id = body.get("id")
                if service_id is not None and not isinstance(service_id, str):
                    raise APIError("服务 ID 格式不正确")
                queued = self.server.monitor.check(service_id)
                self.json_response({"queued": queued}, 202)
            else:
                raise APIError("接口不存在", 404)
        except APIError as error:
            self.json_response({"error": str(error)}, error.status)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception:
            LOG.exception("Request failed")
            self.json_response({"error": "请求处理失败，请稍后重试"}, 500)

    def icon_response(self, url: str):
        parts = urlsplit(url)
        if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password:
            raise APIError("图标地址不正确")
        if parts.hostname.lower() not in icon_hosts(self.server.store.state()):
            raise APIError("只能读取已保存网址的图标", 403)
        status, mime, data = fetch_icon(url)
        if status == "gone":
            self.json_response({"error": "网站没有这个图标", "icon": "gone"}, 404)
        elif status == "skip":
            self.json_response({"error": "这个图标留给浏览器缓存", "icon": "skip"}, 415)
        elif status != "ok":
            self.json_response({"error": "暂时无法读取图标"}, 502)
        else:
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "private, max-age=86400")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Security-Policy", "default-src 'none'; sandbox")
            self.end_headers()
            self.write_body(data)

    def serve_static(self, path: str):
        relative = unquote(path).lstrip("/") or "index.html"
        target = (self.server.public_dir / relative).resolve()
        if not target.is_relative_to(self.server.public_dir) or not target.is_file():
            raise APIError("页面不存在", 404)
        stat = target.stat()
        mime = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        if target.suffix == ".js":
            mime = "text/javascript"
        text = compressible(mime)
        compress = text and stat.st_size >= GZIP_MIN_SIZE and accepts_gzip(self.headers.get("Accept-Encoding"))
        # The validator names one version of the file; the compressed body is a
        # different representation, so it gets its own tag.
        etag = '"%x-%x%s"' % (stat.st_size, stat.st_mtime_ns, "-gzip" if compress else "")
        fresh = not_modified(self.headers, etag, stat.st_mtime)
        if fresh:
            content = b""
        elif compress:
            content = gzipped(str(target), stat.st_size, stat.st_mtime_ns)
        else:
            content = target.read_bytes()
        self.send_response(304 if fresh else 200)
        self.send_header("ETag", etag)
        self.send_header("Last-Modified", formatdate(stat.st_mtime, usegmt=True))
        self.send_header("Cache-Control", "no-cache" if target.suffix in (".html", ".js", ".css") else "public, max-age=86400")
        if text and stat.st_size >= GZIP_MIN_SIZE:
            self.send_header("Vary", "Accept-Encoding")
        if not fresh:
            self.send_header("Content-Type", mime + ("; charset=utf-8" if text else ""))
            self.send_header("Content-Length", str(len(content)))
            if compress:
                self.send_header("Content-Encoding", "gzip")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
            self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.end_headers()
        self.write_body(content)


def main():
    parser = argparse.ArgumentParser(description="轻航 LiteNav · 个人网址与服务导航")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", default=8765, type=int)
    parser.add_argument("--data-dir", default=str(ROOT / "data"))
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    password = os.environ.get("LITENAV_PASSWORD", "")
    app = AppServer((args.host, args.port), Store(args.data_dir), password=password)
    app.monitor.start()
    print("轻航 LiteNav 已启动：http://" + args.host + ":" + str(app.server_port), flush=True)
    if password:
        LOG.info("已开启访问口令（LITENAV_PASSWORD）")
    elif args.host not in ("127.0.0.1", "localhost", "::1"):
        LOG.warning("未设置访问口令：能访问此端口的人都可以查看和修改配置。设置环境变量 LITENAV_PASSWORD 即可开启")
    try:
        app.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        app.server_close()
        app.monitor.close()
        app.link_checker.close()


if __name__ == "__main__":
    main()
