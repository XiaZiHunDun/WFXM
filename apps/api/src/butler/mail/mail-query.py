#!/usr/bin/env python3
"""WFXM 邮件只读 + 草稿 + 附件下载 + 确认发送适配（163 邮箱 / IMAP / SMTP，Python 3 标准库，无第三方依赖）。

协议：从 stdin 读一个 JSON，向 stdout 写一个 JSON。密码只在 stdin 里，
不会出现在 argv / 进程列表中；IMAP 始终以只读方式打开收件箱，不发送、不删除、
不标记已读、不移动；草稿只 APPEND 到草稿夹；附件下载只通过 BODY.PEEK 读取并
把内容（base64）交回 Node 写盘，脚本自身不写文件；`send` 只在 Node 侧确定性
确认（用户回复「确认发送」）之后才被调用，经 SMTP 发出。

输入：
  {"action":"search","account":{host,port,secure,user,password,draftFolder?},"request":{query?,from?,subject?,since?,before?,unread?,limit?}}
  {"action":"read","account":{...},"request":{"uid":123,"maxChars":4000}}
  {"action":"download","account":{...},"request":{"uid":123,"index?":1,"name?":"invoice.pdf"}}
  {"action":"draft","account":{...},"request":{"to":"a@example.com","cc?":"b@example.com","subject":"...","body":"..."}}
  {"action":"send","account":{...},"request":{"to":"a@example.com","cc?":"b@example.com","subject":"...","body":"..."}}
  {"action":"self-test"}

输出：
  成功 {"ok":true,...}；失败 {"ok":false,"code":"config|auth|network|timeout|protocol","message":"..."}
"""

from __future__ import annotations

import base64
import email
import email.policy
import imaplib
import json
import re
import smtplib
import socket
import ssl
import sys
import time
from datetime import datetime
from email.header import decode_header
from email.message import EmailMessage
from email.parser import BytesParser
from email.utils import formatdate, make_msgid
from html.parser import HTMLParser

MAX_LIMIT = 50
DEFAULT_LIMIT = 20
MAX_SCAN = 200
MAX_BODY_CAP = 20000
DEFAULT_BODY = 4000
DEFAULT_DRAFT_FOLDER = "Drafts"
MAX_SUBJECT = 200
MAX_OUTGOING_BODY = 4000
MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
SMTP_TIMEOUT_SECONDS = 15
DEFAULT_SMTP_SSL_PORT = 465
DEFAULT_SMTP_STARTTLS_PORT = 587
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
ADDRESS_RE = re.compile(r"^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$")
CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
DRAFT_FOLDER_CANDIDATES = ("Drafts", "草稿", "草稿箱")


class MailError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class _TextExtractor(HTMLParser):
    """把 HTML 邮件正文压成纯文本；跳过 script/style。"""

    def __init__(self) -> None:
        super().__init__()
        self.parts: list[str] = []
        self._skip = False

    def handle_starttag(self, tag, attrs):  # noqa: D102 - HTMLParser 回调
        if tag in ("script", "style"):
            self._skip = True
        elif tag in ("br", "p", "div", "li", "tr"):
            self.parts.append("\n")

    def handle_endtag(self, tag):  # noqa: D102
        if tag in ("script", "style"):
            self._skip = False
        elif tag in ("p", "div", "li", "tr"):
            self.parts.append("\n")

    def handle_data(self, data):  # noqa: D102
        if not self._skip:
            self.parts.append(data)


def html_to_text(html: str) -> str:
    parser = _TextExtractor()
    try:
        parser.feed(html)
    except Exception:  # 非标准 HTML 时不猜结构，原样返回
        return html.strip()
    text = "".join(parser.parts)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def decode_header_value(value) -> str:
    if value is None:
        return ""
    raw = str(value)
    try:
        parts = decode_header(raw)
    except Exception:
        return raw.strip()
    out: list[str] = []
    for chunk, charset in parts:
        if isinstance(chunk, bytes):
            try:
                out.append(chunk.decode(charset or "utf-8", errors="replace"))
            except LookupError:
                out.append(chunk.decode("latin-1", errors="replace"))
        else:
            out.append(chunk)
    return "".join(out).strip()


def imap_date(value: str) -> str:
    """`YYYY-MM-DD` → IMAP 的 `18-Nov-2026`。"""
    if not isinstance(value, str) or not DATE_RE.match(value):
        raise MailError("protocol", f"invalid date {value!r}, expected YYYY-MM-DD")
    try:
        parsed = datetime.strptime(value, "%Y-%m-%d")
    except ValueError as error:
        raise MailError("protocol", f"invalid date {value!r}, expected YYYY-MM-DD") from error
    return parsed.strftime("%d-%b-%Y")


def part_text(part) -> str:
    payload = part.get_payload(decode=True) or b""
    charset = part.get_content_charset() or "utf-8"
    try:
        return payload.decode(charset, errors="replace")
    except LookupError:
        return payload.decode("latin-1", errors="replace")


def is_attachment(part) -> bool:
    """有文件名或声明 `Content-Disposition: attachment` 的叶子分片算附件。"""
    return (
        part.get_filename() is not None
        or "attachment" in (part.get("Content-Disposition") or "").lower()
    )


def attachment_name(part) -> str:
    return decode_header_value(part.get_filename()) or "attachment"


def attachment_parts(msg) -> list:
    """按出现顺序返回叶子附件分片（与 `extract_body` 的清单序号一致）。"""
    return [part for part in msg.walk() if not part.is_multipart() and is_attachment(part)]


def extract_body(msg, max_chars: int):
    """返回 (正文, 是否截断, 附件清单)；优先 text/plain，回退 HTML。"""
    plains: list[str] = []
    htmls: list[str] = []
    attachments: list[dict] = []
    for part in msg.walk():
        if part.is_multipart():
            continue
        if is_attachment(part):
            payload = part.get_payload(decode=True) or b""
            attachments.append(
                {
                    "index": len(attachments) + 1,
                    "name": attachment_name(part),
                    "sizeBytes": len(payload),
                }
            )
            continue
        ctype = part.get_content_type()
        if ctype == "text/plain":
            plains.append(part_text(part))
        elif ctype == "text/html":
            htmls.append(part_text(part))

    body = "\n".join(chunk for chunk in plains if chunk.strip())
    if body.strip() == "" and htmls:
        body = html_to_text("\n".join(htmls))
    body = body.strip()
    truncated = len(body) > max_chars
    return body[:max_chars], truncated, attachments


def has_non_ascii(*values) -> bool:
    return any(
        value is not None and str(value) != "" and not str(value).isascii()
        for value in values
    )


def quote(value: str) -> str:
    return '"' + str(value).replace('"', '\\"') + '"'


def encode_mailbox(name: str) -> bytes:
    """IMAP modified UTF-7（RFC 3501 §5.1.3）：非 ASCII 夹名不能直接交给 imaplib。"""
    out: list[str] = []
    buf: list[str] = []

    def flush() -> None:
        if not buf:
            return
        raw = "".join(buf).encode("utf-16-be")
        encoded = base64.b64encode(raw).decode("ascii").rstrip("=").replace("/", ",")
        out.append("&" + encoded + "-")
        buf.clear()

    for char in name:
        code = ord(char)
        if 0x20 <= code <= 0x7E:
            flush()
            out.append("&-" if char == "&" else char)
        else:
            buf.append(char)
    flush()
    return "".join(out).encode("ascii")


def quote_mailbox(encoded: bytes) -> bytes:
    return b'"' + encoded.replace(b"\\", b"\\\\").replace(b'"', b'\\"') + b'"'


def text_field(request: dict, field: str) -> str:
    value = request.get(field)
    if value is None:
        return ""
    if not isinstance(value, str):
        raise MailError("protocol", f"{field} must be a string")
    return value.strip()


def fetch_headers(imap, uids: list[int]) -> list[dict]:
    if not uids:
        return []
    typ, data = imap.uid(
        "FETCH",
        ",".join(str(uid) for uid in uids),
        "(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (DATE FROM TO SUBJECT)])",
    )
    if typ != "OK":
        raise MailError("protocol", f"FETCH failed: {data!r}")

    parsed: dict[int, dict] = {}
    for item in data:
        if not isinstance(item, tuple):
            continue
        meta = item[0].decode("ascii", "replace") if isinstance(item[0], bytes) else str(item[0])
        match = re.search(r"UID (\d+)", meta)
        if match is None:
            continue
        uid = int(match.group(1))
        flags = re.search(r"FLAGS \(([^)]*)\)", meta)
        size = re.search(r"RFC822\.SIZE (\d+)", meta)
        internal = re.search(r'INTERNALDATE "([^"]+)"', meta)
        message = BytesParser(policy=email.policy.default).parsebytes(item[1])
        parsed[uid] = {
            "uid": uid,
            "date": decode_header_value(message.get("Date"))
            or (internal.group(1) if internal else ""),
            "from": decode_header_value(message.get("From")),
            "to": decode_header_value(message.get("To")),
            "subject": decode_header_value(message.get("Subject")),
            "sizeBytes": int(size.group(1)) if size else 0,
            "seen": "\\Seen" in (flags.group(1) if flags else ""),
        }
    return [parsed[uid] for uid in uids if uid in parsed]


def matches_local(message: dict, request: dict) -> bool:
    if request.get("unread") is True and message["seen"]:
        return False
    for field in ("from", "subject"):
        needle = request.get(field)
        if needle and str(needle).lower() not in message[field].lower():
            return False
    query = request.get("query")
    if query:
        haystack = f"{message['from']}\n{message['subject']}\n{message['to']}".lower()
        if str(query).lower() not in haystack:
            return False
    return True


def search_mail(imap, request: dict) -> dict:
    raw_limit = request.get("limit", DEFAULT_LIMIT)
    if isinstance(raw_limit, bool) or not isinstance(raw_limit, int) or raw_limit < 1 or raw_limit > MAX_LIMIT:
        raise MailError("protocol", f"limit must be an integer between 1 and {MAX_LIMIT}")
    limit = raw_limit
    unread = request.get("unread", False)
    if not isinstance(unread, bool):
        raise MailError("protocol", "unread must be a boolean")

    query = text_field(request, "query")
    sender = text_field(request, "from")
    subject = text_field(request, "subject")
    since = text_field(request, "since")
    before = text_field(request, "before")
    local_filter = has_non_ascii(query, sender, subject)

    criteria: list[str] = []
    if since:
        criteria += ["SINCE", imap_date(since)]
    if before:
        criteria += ["BEFORE", imap_date(before)]
    if unread:
        criteria += ["UNSEEN"]
    if not local_filter:
        if sender:
            criteria += ["FROM", quote(sender)]
        if subject:
            criteria += ["SUBJECT", quote(subject)]
        if query:
            criteria += ["TEXT", quote(query)]
    if not criteria:
        criteria = ["ALL"]

    typ, data = imap.uid("SEARCH", None, *criteria)
    if typ != "OK":
        raise MailError("protocol", f"SEARCH failed: {data!r}")
    uids = [int(value) for value in (data[0] or b"").split() if value.isdigit()]
    uids.reverse()

    if local_filter:
        # 中文等非 ASCII 条件不走服务器 SEARCH（各家 IMAP 支持不一），
        # 改为扫描最近 MAX_SCAN 封的头部并本地过滤，结果里标注 scanned。
        scanned_uids = uids[:MAX_SCAN]
        local_request = {"query": query, "from": sender, "subject": subject, "unread": unread}
        messages = [
            item
            for item in fetch_headers(imap, scanned_uids)
            if matches_local(item, local_request)
        ]
        return {
            "mailbox": "INBOX",
            "total": len(messages),
            "scanned": len(scanned_uids),
            "localFilter": True,
            "messages": messages[:limit],
        }

    selected = uids[:limit]
    messages = fetch_headers(imap, selected)
    return {
        "mailbox": "INBOX",
        "total": len(uids),
        "scanned": len(selected),
        "localFilter": False,
        "messages": messages,
    }


def positive_uid(request: dict) -> int:
    raw_uid = request.get("uid")
    if isinstance(raw_uid, bool) or not isinstance(raw_uid, int) or raw_uid <= 0:
        raise MailError("protocol", "uid must be a positive integer")
    return raw_uid


def read_mail(imap, request: dict) -> dict:
    uid = positive_uid(request)
    raw_max = request.get("maxChars", DEFAULT_BODY)
    if isinstance(raw_max, bool) or not isinstance(raw_max, int) or raw_max < 1 or raw_max > MAX_BODY_CAP:
        raise MailError("protocol", f"maxChars must be an integer between 1 and {MAX_BODY_CAP}")
    max_chars = raw_max
    typ, data = imap.uid("FETCH", str(uid), "(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[])")
    if typ != "OK":
        raise MailError("protocol", f"FETCH failed: {data!r}")
    for item in data:
        if not isinstance(item, tuple):
            continue
        message = BytesParser(policy=email.policy.default).parsebytes(item[1])
        body, truncated, attachments = extract_body(message, max_chars)
        return {
            "uid": uid,
            "date": decode_header_value(message.get("Date")),
            "from": decode_header_value(message.get("From")),
            "to": decode_header_value(message.get("To")),
            "subject": decode_header_value(message.get("Subject")),
            "text": body,
            "truncated": truncated,
            "attachments": attachments,
        }
    raise MailError("protocol", f"uid {uid} not found in INBOX")


def pick_attachment(parts: list, request: dict):
    """按 index（1 起）或名称选一个附件；名称命中多个时要求用 index。"""
    raw_index = request.get("index")
    name = text_field(request, "name")
    if raw_index is None and name == "":
        raise MailError("protocol", "index or name is required")
    if raw_index is not None:
        if isinstance(raw_index, bool) or not isinstance(raw_index, int) or raw_index <= 0:
            raise MailError("protocol", "index must be a positive integer")
    if not parts:
        raise MailError("protocol", "message has no attachments")
    if raw_index is not None:
        if raw_index > len(parts):
            raise MailError(
                "protocol", f"index {raw_index} out of range (message has {len(parts)} attachments)"
            )
        part = parts[raw_index - 1]
        actual = attachment_name(part)
        if name != "" and actual.lower() != name.lower():
            raise MailError(
                "protocol", f"attachment {raw_index} is {actual!r}, not {name!r}"
            )
        return raw_index, part, actual
    matches = [
        (position, part, attachment_name(part))
        for position, part in enumerate(parts, start=1)
        if attachment_name(part).lower() == name.lower()
    ]
    if not matches:
        available = ", ".join(repr(attachment_name(part)) for part in parts)
        raise MailError("protocol", f"attachment {name!r} not found; available: {available}")
    if len(matches) > 1:
        raise MailError(
            "protocol", f"multiple attachments named {name!r}; use index to choose"
        )
    return matches[0]


def download_mail(imap, request: dict) -> dict:
    """读取一个附件；只返回 base64 内容与元数据，写盘由 Node 侧安全完成。"""
    uid = positive_uid(request)
    typ, data = imap.uid("FETCH", str(uid), "(UID BODY.PEEK[])")
    if typ != "OK":
        raise MailError("protocol", f"FETCH failed: {data!r}")
    message = None
    for item in data:
        if not isinstance(item, tuple):
            continue
        message = BytesParser(policy=email.policy.default).parsebytes(item[1])
        break
    if message is None:
        raise MailError("protocol", f"uid {uid} not found in INBOX")
    index, part, name = pick_attachment(attachment_parts(message), request)
    payload = part.get_payload(decode=True) or b""
    if len(payload) > MAX_ATTACHMENT_BYTES:
        raise MailError(
            "protocol",
            f"attachment too large: {len(payload)} bytes (max {MAX_ATTACHMENT_BYTES})",
        )
    return {
        "uid": uid,
        "index": index,
        "name": name,
        "sizeBytes": len(payload),
        "contentType": part.get_content_type(),
        "dataB64": base64.b64encode(payload).decode("ascii"),
    }


def folder_available(imap, folder: str) -> bool:
    try:
        typ, _ = imap.select(quote_mailbox(encode_mailbox(folder)), readonly=True)
    except imaplib.IMAP4.error:
        return False
    return typ == "OK"


def discover_folder(imap, candidates) -> str | None:
    for name in candidates:
        if folder_available(imap, name):
            return name
    return None


def ensure_writable_folder(imap, folder: str) -> str:
    if folder_available(imap, folder):
        return folder
    encoded = encode_mailbox(folder)
    quoted = quote_mailbox(encoded)
    try:
        imap.create(quoted)
    except imaplib.IMAP4.error:
        pass
    if not folder_available(imap, folder):
        raise MailError("protocol", f"folder {folder!r} is not available")
    return folder


def validate_outgoing(request: dict) -> dict:
    to = str(request.get("to") or "").strip()
    raw_cc = request.get("cc")
    cc = ""
    if raw_cc is not None:
        if not isinstance(raw_cc, str):
            raise MailError("protocol", "cc must be a string")
        cc = raw_cc.strip()
    subject = str(request.get("subject") or "").strip()
    body = request.get("body")
    if CONTROL_RE.search(to) or CONTROL_RE.search(cc):
        raise MailError("protocol", "to/cc must not contain control characters")
    if not ADDRESS_RE.match(to):
        raise MailError("protocol", "to must be a single email address")
    if cc != "" and not ADDRESS_RE.match(cc):
        raise MailError("protocol", "cc must be a single email address")
    if CONTROL_RE.search(subject):
        raise MailError("protocol", "subject must not contain control characters")
    if subject == "" or len(subject) > MAX_SUBJECT:
        raise MailError("protocol", f"subject must be 1..{MAX_SUBJECT} characters")
    if not isinstance(body, str) or body.strip() == "":
        raise MailError("protocol", "body must be a non-empty string")
    if len(body) > MAX_OUTGOING_BODY:
        raise MailError("protocol", f"body must be at most {MAX_OUTGOING_BODY} characters")
    return {"to": to, "cc": cc, "subject": subject, "body": body}


def build_message(account: dict, request: dict) -> tuple[EmailMessage, bytes]:
    fields = validate_outgoing(request)
    sender = str(account.get("user") or "").strip()
    if not ADDRESS_RE.match(sender):
        raise MailError("config", "account.user is not an email address")
    message = EmailMessage()
    message["From"] = sender
    message["To"] = fields["to"]
    if fields["cc"] != "":
        message["Cc"] = fields["cc"]
    message["Subject"] = fields["subject"]
    message["Date"] = formatdate(localtime=True)
    message["Message-ID"] = make_msgid(domain=sender.split("@", 1)[1])
    message.set_content(fields["body"], subtype="plain", charset="utf-8")
    return message, message.as_bytes()


def append_message(imap, folder: str, raw: bytes, flags: str) -> None:
    mailbox = quote_mailbox(encode_mailbox(folder)).decode("ascii")
    typ, data = imap.append(mailbox, flags, imaplib.Time2Internaldate(time.time()), raw)
    if typ != "OK":
        raise MailError("protocol", f"APPEND to {folder!r} failed: {data!r}")


def draft_mail(imap, account: dict, request: dict) -> dict:
    """把草稿写入草稿夹；只 APPEND，不发送。草稿夹不可用时按候选名发现或创建。"""
    message, raw = build_message(account, request)
    requested = text_field(request, "folder") or str(account.get("draftFolder") or "").strip()
    if requested:
        folder = ensure_writable_folder(imap, requested)
    else:
        folder = discover_folder(imap, DRAFT_FOLDER_CANDIDATES) or ensure_writable_folder(
            imap, DEFAULT_DRAFT_FOLDER
        )
    append_message(imap, folder, raw, "\\Draft")
    result = {
        "folder": folder,
        "to": str(message["To"]),
        "subject": str(message["Subject"]),
        "messageId": str(message["Message-ID"]),
    }
    if message.get("Cc") is not None:
        result["cc"] = str(message["Cc"])
    return result


def smtp_endpoint(account: dict) -> tuple[str, int, bool]:
    """IMAP host 为 `imap.*` 时自动派生 `smtp.*`；可用 smtpHost/smtpPort/smtpSecure 覆盖。"""
    imap_host = str(account.get("host") or "").strip()
    explicit_host = str(account.get("smtpHost") or "").strip()
    if explicit_host != "":
        host = explicit_host
    elif imap_host.startswith("imap."):
        host = "smtp." + imap_host[5:]
    else:
        host = imap_host
    if host == "":
        raise MailError("config", "mail account is missing SMTP host")
    raw_secure = account.get("smtpSecure")
    if raw_secure is None:
        raw_secure = account.get("secure")
    secure = raw_secure is not False
    raw_port = account.get("smtpPort")
    if raw_port is None or raw_port == "":
        port = DEFAULT_SMTP_SSL_PORT if secure else DEFAULT_SMTP_STARTTLS_PORT
    else:
        if isinstance(raw_port, bool):
            raise MailError("config", "smtpPort must be an integer")
        try:
            port = int(raw_port)
        except (TypeError, ValueError) as error:
            raise MailError("config", "smtpPort must be an integer") from error
        if port <= 0 or port > 65535:
            raise MailError("config", "smtpPort must be an integer between 1 and 65535")
    return host, port, secure


def send_mail(account: dict, request: dict) -> dict:
    """经 SMTP 发送一封邮件；仅由 Node 侧在用户显式确认后调用。"""
    message, _raw = build_message(account, request)
    fields = validate_outgoing(request)
    user = str(account.get("user") or "").strip()
    password = account.get("password")
    if not isinstance(password, str) or password == "":
        raise MailError("config", "mail account is missing password")
    host, port, secure = smtp_endpoint(account)
    recipients = [fields["to"]]
    if fields["cc"] != "":
        recipients.append(fields["cc"])
    client = None
    try:
        try:
            if secure:
                client = smtplib.SMTP_SSL(
                    host,
                    port,
                    timeout=SMTP_TIMEOUT_SECONDS,
                    context=ssl.create_default_context(),
                )
            else:
                client = smtplib.SMTP(host, port, timeout=SMTP_TIMEOUT_SECONDS)
                client.starttls(context=ssl.create_default_context())
        except (socket.timeout, TimeoutError) as error:
            raise MailError("timeout", f"connect to {host}:{port} timed out") from error
        except (OSError, smtplib.SMTPException) as error:
            raise MailError("network", f"cannot connect to {host}:{port}: {error}") from error
        try:
            client.login(user, password)
        except smtplib.SMTPAuthenticationError as error:
            raise MailError("auth", f"login failed: {error}") from error
        except (smtplib.SMTPException, OSError) as error:
            raise MailError("network", f"SMTP login failed: {error}") from error
        try:
            client.send_message(message, from_addr=user, to_addrs=recipients)
        except smtplib.SMTPRecipientsRefused as error:
            raise MailError("protocol", f"recipients refused: {error}") from error
        except (smtplib.SMTPException, OSError) as error:
            raise MailError("protocol", f"send failed: {error}") from error
    finally:
        if client is not None:
            try:
                client.quit()
            except Exception:
                pass
    result = {
        "to": fields["to"],
        "subject": fields["subject"],
        "messageId": str(message["Message-ID"]),
    }
    if fields["cc"] != "":
        result["cc"] = fields["cc"]
    return result


def send_client_id(imap, user: str) -> None:
    """163/126 要求客户端先发 IMAP ID，否则 SELECT 返回 Unsafe Login。

    imaplib 没有公开 API；RFC 2971 的 ID 必须用 xatom 发完整命令并读回 tagged
    响应。失败不影响其他服务商。
    """
    safe_user = CONTROL_RE.sub("", user)
    try:
        imap.xatom(
            "ID",
            '("name" "wfxm" "version" "1.0" "vendor" "wfxm" '
            f'"support-email" {quote(safe_user)})',
        )
    except Exception:
        return


def connect(account: dict):
    host = str(account.get("host") or "").strip()
    user = str(account.get("user") or "").strip()
    password = account.get("password")
    if not host or not user or not isinstance(password, str) or password == "":
        raise MailError("config", "mail account is missing host/user/password")
    raw_port = account.get("port", 993)
    try:
        port = int(raw_port)
    except (TypeError, ValueError) as error:
        raise MailError("config", "mail account port must be an integer") from error
    secure = account.get("secure") is not False
    try:
        if secure:
            imap = imaplib.IMAP4_SSL(host, port, timeout=15)
        else:
            imap = imaplib.IMAP4(host, port, timeout=15)
            imap.starttls()
    except (socket.timeout, TimeoutError) as error:
        raise MailError("timeout", f"connect to {host}:{port} timed out") from error
    except OSError as error:
        raise MailError("network", f"cannot connect to {host}:{port}: {error}") from error
    try:
        imap.login(user, password)
    except imaplib.IMAP4.error as error:
        raise MailError("auth", f"login failed: {error}") from error
    send_client_id(imap, user)
    try:
        typ, data = imap.select("INBOX", readonly=True)
    except imaplib.IMAP4.error as error:
        raise MailError("protocol", f"cannot open INBOX: {error}") from error
    if typ != "OK":
        raise MailError("protocol", f"cannot open INBOX: {data!r}")
    return imap


def self_test() -> int:
    checks: list[str] = []

    def check(name: str, condition: bool) -> None:
        if not condition:
            raise MailError("protocol", f"self-test failed: {name}")
        checks.append(name)

    def expect_error(call) -> bool:
        try:
            call()
        except MailError:
            return True
        return False

    check("decode header", decode_header_value("=?UTF-8?B?5L2g5aW9?=") == "你好")
    check("imap date", imap_date("2026-11-18") == "18-Nov-2026")
    check("imap date rejects bad", expect_error(lambda: imap_date("2026/11/18")))
    check("html text", html_to_text("<p>hi<br>there</p>").replace("\n\n", "\n") == "hi\nthere")
    check("mailbox ascii", encode_mailbox("Archive") == b"Archive")
    check("mailbox ampersand", encode_mailbox("A&B") == b"A&-B")
    encoded = encode_mailbox("已归档")
    payload = encoded[1:-1].replace(b",", b"/")
    payload += b"=" * (-len(payload) % 4)
    check(
        "mailbox modified utf-7",
        encoded.startswith(b"&")
        and encoded.endswith(b"-")
        and base64.b64decode(payload).decode("utf-16-be") == "已归档",
    )
    check("draft candidates", "Drafts" in DRAFT_FOLDER_CANDIDATES and "草稿" in DRAFT_FOLDER_CANDIDATES)

    outgoing = validate_outgoing(
        {"to": "a@example.com", "cc": "b@example.com", "subject": "你好", "body": "第一行\n第二行"}
    )
    check("outgoing keeps newlines", outgoing["body"] == "第一行\n第二行")
    check("outgoing cc", outgoing["cc"] == "b@example.com")
    rejected = 0
    for bad in (
        {"to": "a@example.com\r\nBcc: x@example.com", "subject": "s", "body": "b"},
        {"to": "a@example.com", "subject": "s\nBcc: x@example.com", "body": "b"},
        {"to": "not-an-address", "subject": "s", "body": "b"},
        {"to": "a@example.com", "cc": "not-an-address", "subject": "s", "body": "b"},
        {"to": "a@example.com", "subject": "", "body": "b"},
        {"to": "a@example.com", "subject": "s", "body": "  "},
        {"to": "a@example.com", "subject": "x" * (MAX_SUBJECT + 1), "body": "b"},
        {"to": "a@example.com", "subject": "s", "body": "x" * (MAX_OUTGOING_BODY + 1)},
    ):
        try:
            validate_outgoing(bad)
        except MailError:
            rejected += 1
    check("outgoing rejects injection and invalid fields", rejected == 8)

    message, raw_message = build_message(
        {"user": "me@example.com"},
        {"to": "a@example.com", "cc": "b@example.com", "subject": "会议改期", "body": "改到周五"},
    )
    check("message from user", message["From"] == "me@example.com")
    check("message to", message["To"] == "a@example.com")
    check("message cc", message["Cc"] == "b@example.com")
    check("message subject", message["Subject"] == "会议改期")
    check("message has id", str(message["Message-ID"]).startswith("<"))
    check(
        "message raw utf-8",
        b"=?utf-8?" in raw_message.lower() or b"\xe4\xbc\x9a\xe8\xae\xae" in raw_message,
    )
    check(
        "draft message has no send header",
        b"To: a@example.com" in raw_message and b"Bcc:" not in raw_message,
    )

    raw = (
        "From: =?UTF-8?B?5byg5LiJ?= <a@example.com>\r\n"
        "To: b@example.com\r\n"
        "Subject: =?UTF-8?B?5L2g5aW9?=\r\n"
        "Date: Tue, 18 Nov 2026 10:00:00 +0800\r\n"
        "MIME-Version: 1.0\r\n"
        'Content-Type: multipart/mixed; boundary="BOUND"\r\n'
        "\r\n"
        "--BOUND\r\n"
        "Content-Type: text/plain; charset=utf-8\r\n"
        "\r\n"
        "Hello 世界\r\n"
        "--BOUND\r\n"
        "Content-Type: text/html; charset=utf-8\r\n"
        "\r\n"
        "<p>ignored</p>\r\n"
        "--BOUND\r\n"
        "Content-Type: text/plain; charset=utf-8\r\n"
        'Content-Disposition: attachment; filename="a.txt"\r\n'
        "\r\n"
        "attached\r\n"
        "--BOUND--\r\n"
    ).encode("utf-8")
    parsed = BytesParser(policy=email.policy.default).parsebytes(raw)
    body, truncated, attachments = extract_body(parsed, DEFAULT_BODY)
    check("plain body wins", body.startswith("Hello 世界"))
    check("not truncated", truncated is False)
    check("attachment listed", len(attachments) == 1 and attachments[0]["name"] == "a.txt")
    check("attachment indexed", attachments[0]["index"] == 1)
    check("attachment not in body", "attached" not in body)
    picked_parts = attachment_parts(parsed)
    picked_index, picked_part, picked_name = pick_attachment(picked_parts, {"index": 1})
    check("pick by index", picked_index == 1 and picked_name == "a.txt" and picked_part is not None)
    picked_by_name = pick_attachment(picked_parts, {"name": "A.TXT"})
    check("pick by name case-insensitive", picked_by_name[0] == 1)
    check("pick rejects bad index", expect_error(lambda: pick_attachment(picked_parts, {"index": 2})))
    check("pick rejects missing selector", expect_error(lambda: pick_attachment(picked_parts, {})))
    check("pick rejects wrong name", expect_error(lambda: pick_attachment(picked_parts, {"name": "b.txt"})))
    check("pick rejects no attachments", expect_error(lambda: pick_attachment([], {"index": 1})))
    check("attachment size cap", MAX_ATTACHMENT_BYTES == 10 * 1024 * 1024)
    check(
        "smtp derives 163 endpoint",
        smtp_endpoint({"host": "imap.163.com"}) == ("smtp.163.com", 465, True),
    )
    check(
        "smtp honors explicit overrides",
        smtp_endpoint(
            {"host": "imap.example.com", "smtpHost": "mail.example.com", "smtpPort": "587", "smtpSecure": False}
        )
        == ("mail.example.com", 587, False),
    )
    check("smtp rejects bad port", expect_error(lambda: smtp_endpoint({"host": "imap.163.com", "smtpPort": "0"})))
    check("subject decoded", decode_header_value(parsed.get("Subject")) == "你好")
    check(
        "local filter subject",
        matches_local({"from": "张三 <a@example.com>", "subject": "你好", "to": "", "seen": False}, {"subject": "你好"}),
    )
    check(
        "local filter unread",
        not matches_local({"from": "", "subject": "发票", "to": "", "seen": True}, {"query": "发票", "unread": True})
        and matches_local({"from": "", "subject": "发票", "to": "", "seen": False}, {"query": "发票", "unread": True}),
    )
    check("non-ascii detection", has_non_ascii("你好") and not has_non_ascii("hello"))

    print(json.dumps({"ok": True, "checks": len(checks)}, ensure_ascii=False))
    return 0


def emit_error(code: str, message: str) -> int:
    print(json.dumps({"ok": False, "code": code, "message": message}, ensure_ascii=False))
    return 0


def main() -> int:
    raw = sys.stdin.read()
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError as error:
        return emit_error("protocol", f"bad json input: {error}")
    if not isinstance(payload, dict):
        return emit_error("protocol", "input must be a JSON object")

    action = payload.get("action")
    if action == "self-test":
        return self_test()
    if action not in ("search", "read", "download", "draft", "send"):
        return emit_error("protocol", f"unknown action {action!r}")

    imap = None
    try:
        request = payload.get("request") or {}
        account = payload.get("account") or {}
        if not isinstance(request, dict) or not isinstance(account, dict):
            raise MailError("protocol", "request and account must be objects")
        if action == "send":
            result = send_mail(account, request)
            print(json.dumps({"ok": True, **result}, ensure_ascii=False))
            return 0
        imap = connect(account)
        if action == "search":
            result = search_mail(imap, request)
        elif action == "read":
            result = read_mail(imap, request)
        elif action == "download":
            result = download_mail(imap, request)
        else:
            result = draft_mail(imap, account, request)
        print(json.dumps({"ok": True, **result}, ensure_ascii=False))
        return 0
    except MailError as error:
        return emit_error(error.code, error.message)
    except (socket.timeout, TimeoutError) as error:
        return emit_error("timeout", str(error))
    except OSError as error:
        return emit_error("network", str(error))
    except imaplib.IMAP4.error as error:
        return emit_error("protocol", str(error))
    except Exception as error:  # 兜底：任何未分类异常都要以 JSON 返回
        return emit_error("protocol", f"{type(error).__name__}: {error}")
    finally:
        if imap is not None:
            try:
                imap.logout()
            except Exception:
                pass


if __name__ == "__main__":
    sys.exit(main())
