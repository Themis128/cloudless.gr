#!/usr/bin/env python3
"""gmail-local — stdio MCP server for baltzakis.themis@gmail.com.

Drop-in replacement for the org-level `gmail` MCP (gmailmcp.googleapis.com)
which currently fails with "Auth required" — no OAuth token is stored for
it. This server uses the LOCAL tokens instead:

  read  : %APPDATA%/devin/secrets/gmail-token.json      (gmail.readonly)
  send  : %APPDATA%/devin/secrets/gmail-send-token.json (gmail.modify)

Both refresh via ~/.config/google-calendar-mcp/gcp-oauth.keys.json.

Tools: gmail_search, gmail_read_thread, gmail_read_message, gmail_send,
gmail_list_drafts, gmail_get_draft, gmail_create_draft, gmail_update_draft,
gmail_send_draft, gmail_delete_draft.

Protocol: MCP stdio — newline-delimited JSON-RPC 2.0.
"""

import base64
import email.encoders
import email.header
import email.mime.application
import email.mime.base
import email.mime.multipart
import email.mime.text
import email.utils
import glob
import json
import os
import sys
import tempfile
import time
import urllib.parse
import urllib.request

DIR = os.path.dirname(os.path.abspath(__file__))


def _load_dotenv():
    """Seed GMAIL_* vars from ~/cu130-slim/.env — the WSL contract.

    The MCP host launches this script with no env block, so the token
    blobs/client creds live in the repo .env. Never overrides real env."""
    envp = os.path.expanduser("~/cu130-slim/.env")
    try:
        with open(envp, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line.startswith("GMAIL_") and "=" in line:
                    k, v = line.split("=", 1)
                    os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))
    except OSError:
        pass


_load_dotenv()


def _secret_dirs():
    """Candidate dirs holding gmail-token.json / gmail-send-token.json."""
    dirs = []
    appdata = os.environ.get("APPDATA")
    if appdata:
        dirs.append(os.path.join(appdata, "devin", "secrets"))
    dirs += sorted(glob.glob("/mnt/c/Users/*/AppData/Roaming/devin/secrets"))
    dirs += [
        os.path.expanduser("~/.config/devin/secrets"),
        os.path.expanduser("~/.local/share/devin/secrets"),
    ]
    env = os.environ.get("GMAIL_LOCAL_SECRETS_DIR")
    if env:
        dirs.insert(0, env)
    return dirs


def _token_file(name):
    for d in _secret_dirs():
        p = os.path.join(d, name)
        if os.path.isfile(p):
            return p
    raise FileNotFoundError(f"{name} not found in any of: {', '.join(_secret_dirs())}")


def _oauth_keys_file():
    cands = [
        os.environ.get("GMAIL_LOCAL_OAUTH_KEYS"),
        os.path.expanduser("~/.config/google-calendar-mcp/gcp-oauth.keys.json"),
    ]
    cands += sorted(glob.glob("/mnt/c/Users/*/.config/google-calendar-mcp/gcp-oauth.keys.json"))
    for c in cands:
        if c and os.path.isfile(c):
            return c
    raise FileNotFoundError(f"gcp-oauth.keys.json not found in: {cands}")


def _do_refresh(t):
    """Return access_token for token dict t, refreshing in place if needed."""
    if t.get("expires_at", 0) >= time.time() + 30:
        return t["access_token"]
    ci = _oauth_client()
    data = urllib.parse.urlencode(
        {
            "client_id": ci["client_id"],
            "client_secret": ci["client_secret"],
            "refresh_token": t["refresh_token"],
            "grant_type": "refresh_token",
        }
    ).encode()
    n = json.loads(urllib.request.urlopen(ci["token_uri"], data=data, timeout=30).read())
    t.update(n)
    t["expires_at"] = time.time() + n.get("expires_in", 3600) - 60
    return t["access_token"]


def _refresh(tfile):
    """Refresh an OAuth token file in place if expired; return access_token."""
    t = json.load(open(tfile))
    if t.get("expires_at", 0) < time.time() + 30:
        _do_refresh(t)
        # atomic write — a plain open(tfile,"w") truncates first, so a
        # concurrent reader could see an empty/partial token file; unique
        # tmp name per call so concurrent refreshers don't collide
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(tfile), suffix=".tmp")
        try:
            with os.fdopen(fd, "w") as f:
                json.dump(t, f)
            os.replace(tmp, tfile)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
    return t["access_token"]


def _token(env_var, fname):
    """Resolve a token: env JSON blob (WSL .env contract) or file (Windows)."""
    blob = os.environ.get(env_var)
    if blob:
        return _do_refresh(json.loads(blob))
    return _refresh(_token_file(fname))


def read_token():
    return _token("GMAIL_TOKEN_JSON", "gmail-token.json")


def send_token():
    return _token("GMAIL_SEND_TOKEN_JSON", "gmail-send-token.json")


def _api(base, token, path, payload=None, method="GET"):
    url = base + path
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
        },
    )
    return json.loads(urllib.request.urlopen(req, timeout=60).read())


def READ_API(path, payload=None, method="GET"):
    return _api(
        "https://gmail.googleapis.com/gmail/v1/users/me/",
        read_token(),
        path,
        payload,
        method,
    )


def _oauth_client():
    cid = os.environ.get("GMAIL_OAUTH_CLIENT_ID")
    csec = os.environ.get("GMAIL_OAUTH_CLIENT_SECRET")
    if cid and csec:
        return {
            "client_id": cid,
            "client_secret": csec,
            "token_uri": "https://oauth2.googleapis.com/token",
        }
    k = json.load(open(_oauth_keys_file()))
    return k.get("installed") or k.get("web")


def send_api(path, payload=None, method="GET"):
    return _api(
        "https://gmail.googleapis.com/gmail/v1/users/me/",
        send_token(),
        path,
        payload,
        method,
    )


def header(m, name):
    p = m.get("payload", m)
    return next(
        (h["value"] for h in p.get("headers", []) if h["name"].lower() == name.lower()),
        "",
    )


def _is_attachment_part(payload):
    # mirror attachments() detection — filename, attachmentId, attachment
    # disposition, or Content-ID all mark a part as non-body
    if payload.get("filename") or payload.get("body", {}).get("attachmentId"):
        return True
    if _part_header(payload, "Content-ID"):
        return True
    return _part_header(payload, "Content-Disposition").startswith("attachment")


def body_text(payload):
    if payload.get("mimeType") == "text/plain" and not _is_attachment_part(payload):
        data = payload.get("body", {}).get("data")
        if data:
            return base64.urlsafe_b64decode(data).decode("utf-8", "replace")
    for part in payload.get("parts", []):
        t = body_text(part)
        if t:
            return t
    return ""


def body_html(payload):
    if payload.get("mimeType") == "text/html" and not _is_attachment_part(payload):
        data = payload.get("body", {}).get("data")
        if data:
            return base64.urlsafe_b64decode(data).decode("utf-8", "replace")
    for part in payload.get("parts", []):
        t = body_html(part)
        if t:
            return t
    return ""


def _part_header(payload, name):
    return next(
        (h["value"] for h in payload.get("headers", []) if h["name"].lower() == name.lower()),
        "",
    )


def attachments(payload, include_data=False):
    out = []
    # a part is an attachment if it has a filename, an attachmentId, an
    # attachment/inline disposition, or a Content-ID — filename-less inline
    # parts are attachments too
    disp = _part_header(payload, "Content-Disposition").split(";")[0].lower()
    is_att = bool(
        payload.get("filename")
        or payload.get("body", {}).get("attachmentId")
        or disp == "attachment"
        or _part_header(payload, "Content-ID")
    )
    if is_att and not payload.get("mimeType", "").startswith("multipart/"):
        entry = {
            "filename": payload.get("filename"),
            "mimeType": payload.get("mimeType"),
            "size": payload.get("body", {}).get("size", 0),
            "attachmentId": payload.get("body", {}).get("attachmentId"),
            "contentId": _part_header(payload, "Content-ID"),
            "disposition": _part_header(payload, "Content-Disposition").split(";")[0].lower(),
        }
        # raw bytes only for internal rebuild paths — never leak into tool output
        if include_data:
            entry["bodyData"] = payload.get("body", {}).get("data")
        out.append(entry)
    for part in payload.get("parts", []):
        out += attachments(part, include_data)
    return out


def t_search(args):
    q = args.get("query", "")
    maxn = int(args.get("max_results", 20))
    mode = args.get("mode", "threads")  # threads | messages
    if mode == "messages":
        res = READ_API("messages?q=" + urllib.parse.quote(q) + "&maxResults=" + str(maxn))
        out = []
        for m in res.get("messages", []):
            f = READ_API(
                "messages/"
                + m["id"]
                + "?format=metadata"
                + "&metadataHeaders=Subject&metadataHeaders=From"
                + "&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Date"
            )
            out.append(
                {
                    "id": f["id"],
                    "threadId": f.get("threadId"),
                    "date": header(f, "Date"),
                    "from": header(f, "From"),
                    "to": header(f, "To"),
                    "cc": header(f, "Cc"),
                    "subject": header(f, "Subject"),
                    "labelIds": f.get("labelIds", []),
                    "snippet": f.get("snippet", ""),
                }
            )
        return {"messages": out}
    res = READ_API("threads?q=" + urllib.parse.quote(q) + "&maxResults=" + str(maxn))
    out = []
    for t in res.get("threads", []):
        th = READ_API(
            "threads/"
            + t["id"]
            + "?format=metadata"
            + "&metadataHeaders=Subject&metadataHeaders=From"
            + "&metadataHeaders=To&metadataHeaders=Date"
        )
        msgs = th.get("messages", [])
        if not msgs:
            continue
        last = msgs[-1]
        out.append(
            {
                "threadId": t["id"],
                "messageCount": len(msgs),
                "date": header(last, "Date"),
                "from": header(last, "From"),
                "to": header(last, "To"),
                "subject": header(last, "Subject"),
                "snippet": last.get("snippet", ""),
            }
        )
    return {"threads": out}


def t_read_thread(args):
    tid = args["thread_id"]
    maxchars = int(args.get("max_chars", 8000))
    th = READ_API("threads/" + tid + "?format=full")
    msgs = []
    for m in th.get("messages", []):
        p = m.get("payload", {})
        txt = body_text(p)
        msgs.append(
            {
                "id": m["id"],
                "date": header(m, "Date"),
                "from": header(m, "From"),
                "to": header(m, "To"),
                "cc": header(m, "Cc"),
                "subject": header(m, "Subject"),
                "messageIdHeader": header(m, "Message-ID"),
                "labelIds": m.get("labelIds", []),
                "attachments": attachments(p),
                "body": txt[:maxchars] + ("\n...[truncated]" if len(txt) > maxchars else ""),
            }
        )
    return {"threadId": tid, "messages": msgs}


def t_read_message(args):
    mid = args["message_id"]
    maxchars = int(args.get("max_chars", 8000))
    m = READ_API("messages/" + mid + "?format=full")
    p = m.get("payload", {})
    txt = body_text(p)
    return {
        "id": m["id"],
        "threadId": m.get("threadId"),
        "date": header(m, "Date"),
        "from": header(m, "From"),
        "to": header(m, "To"),
        "cc": header(m, "Cc"),
        "subject": header(m, "Subject"),
        "messageIdHeader": header(m, "Message-ID"),
        "labelIds": m.get("labelIds", []),
        "attachments": attachments(p),
        "body": txt[:maxchars] + ("\n...[truncated]" if len(txt) > maxchars else ""),
    }


def _mime_message(
    to,
    subject,
    body,
    cc=None,
    bcc=None,
    in_reply_to=None,
    references=None,
    html_body=None,
    attach_parts=None,
):
    text_part = email.mime.text.MIMEText(body, "plain", "utf-8")
    if html_body:
        content = email.mime.multipart.MIMEMultipart("alternative")
        content.attach(text_part)
        content.attach(email.mime.text.MIMEText(html_body, "html", "utf-8"))
    else:
        content = text_part

    def _mk_part(att):
        maintype, _, subtype = (att.get("mimeType") or "application/octet-stream").partition("/")
        part = email.mime.base.MIMEBase(maintype, subtype or "octet-stream")
        part.set_payload(att["data"])
        email.encoders.encode_base64(part)
        if att.get("contentId"):
            cid = att["contentId"]
            part["Content-ID"] = cid if cid.startswith("<") else f"<{cid}>"
        part.add_header(
            "Content-Disposition",
            att.get("disposition") or "attachment",
            filename=att.get("filename") or "attachment",
        )
        return part

    if attach_parts:
        # inline cid: parts belong in multipart/related around the body,
        # regular attachments stay siblings under multipart/mixed
        # explicit disposition wins: an "attachment" part stays an
        # attachment even when it also carries a Content-ID
        inline = [
            a
            for a in attach_parts
            if a.get("disposition") == "inline"
            or (a.get("contentId") and a.get("disposition") != "attachment")
        ]
        regular = [a for a in attach_parts if a not in inline]
        if inline:
            related = email.mime.multipart.MIMEMultipart("related")
            related.attach(content)
            for att in inline:
                related.attach(_mk_part(att))
            content = related
        if regular:
            msg = email.mime.multipart.MIMEMultipart()
            msg.attach(content)
            for att in regular:
                msg.attach(_mk_part(att))
        else:
            msg = content
    else:
        msg = content
    msg["To"] = to
    if cc:
        msg["Cc"] = cc
    if bcc:
        msg["Bcc"] = bcc
    # copied headers arrive RFC 2047-encoded; decode once or Header() double-encodes
    try:
        subject_dec = str(email.header.make_header(email.header.decode_header(subject or "")))
    except Exception:
        subject_dec = subject or ""
    msg["Subject"] = email.header.Header(subject_dec, "utf-8")
    me = "baltzakis.themis@gmail.com"
    msg["From"] = email.utils.formataddr(("Themistoklis Baltzakis", me))
    msg["Date"] = email.utils.formatdate(localtime=True)
    if in_reply_to:
        msg["In-Reply-To"] = in_reply_to
    if references:
        msg["References"] = references
    return base64.urlsafe_b64encode(msg.as_bytes()).decode()


def _recipients(args):
    payload = {"raw": _mime_for(args)}
    if args.get("thread_id"):
        payload["threadId"] = args["thread_id"]
    return payload


def t_send(args):
    r = send_api("messages/send", _recipients(args), method="POST")
    return {
        "id": r.get("id"),
        "threadId": r.get("threadId"),
        "labelIds": r.get("labelIds"),
    }


def _cc_bcc(args, key):
    v = args.get(key)
    if isinstance(v, list):
        return ", ".join(v)
    return v


def _mime_for(args):
    tos = args["to"] if isinstance(args["to"], list) else [args["to"]]
    return _mime_message(
        ", ".join(tos),
        args["subject"],
        args["body"],
        cc=_cc_bcc(args, "cc"),
        bcc=_cc_bcc(args, "bcc"),
        in_reply_to=args.get("in_reply_to"),
        references=args.get("references"),
        html_body=args.get("html_body"),
        attach_parts=args.get("attach_parts"),
    )


def t_create_draft(args):
    body = {"message": {"raw": _mime_for(args)}}
    if args.get("thread_id"):
        body["message"]["threadId"] = args["thread_id"]
    r = send_api("drafts", body, method="POST")
    m = r.get("message", {})
    return {
        "id": r.get("id"),
        "message": {"id": m.get("id"), "threadId": m.get("threadId")},
    }


def t_list_drafts(args):
    res = send_api("drafts?maxResults=" + str(int(args.get("max_results", 20))))
    out = []
    for d in res.get("drafts", []):
        dd = send_api(
            "drafts/"
            + d["id"]
            + "?format=metadata"
            + "&metadataHeaders=Subject&metadataHeaders=To&metadataHeaders=Date"
        )
        m = dd.get("message", {})
        out.append(
            {
                "id": d["id"],
                "messageId": m.get("id"),
                "threadId": m.get("threadId"),
                "date": header(m, "Date"),
                "to": header(m, "To"),
                "subject": header(m, "Subject"),
            }
        )
    return {"drafts": out}


def t_get_draft(args):
    dd = send_api("drafts/" + args["draft_id"] + "?format=full")
    m = dd.get("message", {})
    p = m.get("payload", {})
    maxchars = int(args.get("max_chars", 12000))
    txt = body_text(p)
    return {
        "id": dd.get("id"),
        "messageId": m.get("id"),
        "threadId": m.get("threadId"),
        "date": header(m, "Date"),
        "to": header(m, "To"),
        "cc": header(m, "Cc"),
        "bcc": header(m, "Bcc"),
        "subject": header(m, "Subject"),
        "in_reply_to": header(m, "In-Reply-To"),
        "references": header(m, "References"),
        "attachments": attachments(p),
        "body": txt[:maxchars] + ("\n...[truncated]" if len(txt) > maxchars else ""),
    }


def _fetch_attachments(message_id, atts):
    out = []
    for a in atts:
        # small/inline parts carry bytes in body.data instead of an attachmentId
        if a.get("bodyData") and not a.get("attachmentId"):
            data = base64.urlsafe_b64decode(a["bodyData"])
        elif a.get("attachmentId"):
            r = send_api(f"messages/{message_id}/attachments/{a['attachmentId']}")
            data = base64.urlsafe_b64decode(r["data"])
        else:
            continue
        out.append(
            {
                "filename": a.get("filename"),
                "mimeType": a.get("mimeType"),
                "contentId": a.get("contentId"),
                "disposition": a.get("disposition"),
                "data": data,
            }
        )
    return out


def t_update_draft(args):
    """Replace a draft's message. Omitted fields fall back to the current
    draft's values (merge semantics) since the API replaces wholesale."""
    dd = send_api("drafts/" + args["draft_id"] + "?format=full")
    m = dd.get("message", {})
    p = m.get("payload", {})
    merged = {
        "to": args.get("to", header(m, "To")),
        "subject": args.get("subject", header(m, "Subject")),
        "body": args.get("body", body_text(p)),
        "cc": args.get("cc", header(m, "Cc")),
        "bcc": args.get("bcc", header(m, "Bcc")),
        "in_reply_to": args.get("in_reply_to", header(m, "In-Reply-To")),
        "references": args.get("references", header(m, "References")),
        # a new plain body with no html_body must not keep the stale html part
        "html_body": args.get("html_body", body_html(p) if "body" not in args else None),
        "attach_parts": _fetch_attachments(m.get("id"), attachments(p, include_data=True)),
    }
    body = {"message": {"raw": _mime_for(merged)}}
    if m.get("threadId"):
        body["message"]["threadId"] = m["threadId"]
    r = send_api("drafts/" + args["draft_id"], body, method="PUT")
    m = r.get("message", {})
    return {
        "id": r.get("id"),
        "message": {"id": m.get("id"), "threadId": m.get("threadId")},
    }


def t_send_draft(args):
    r = send_api("drafts/send", {"id": args["draft_id"]}, method="POST")
    return {
        "id": r.get("id"),
        "threadId": r.get("threadId"),
        "labelIds": r.get("labelIds"),
    }


def t_delete_draft(args):
    req = urllib.request.Request(
        "https://gmail.googleapis.com/gmail/v1/users/me/drafts/" + args["draft_id"],
        method="DELETE",
        headers={"Authorization": "Bearer " + send_token()},
    )
    urllib.request.urlopen(req, timeout=30).read()
    return {"deleted": args["draft_id"]}


TOOLS = [
    {
        "name": "gmail_search",
        "description": 'Search Gmail (baltzakis.themis@gmail.com). mode=threads returns thread summaries; mode=messages returns individual message metadata. Query uses Gmail search syntax (from:, to:, subject:, newer_than:, "phrase").',
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string"},
                "max_results": {"type": "integer", "default": 20},
                "mode": {
                    "type": "string",
                    "enum": ["threads", "messages"],
                    "default": "threads",
                },
            },
            "required": ["query"],
        },
    },
    {
        "name": "gmail_read_thread",
        "description": "Read all messages in a Gmail thread (full bodies, attachments metadata).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "thread_id": {"type": "string"},
                "max_chars": {"type": "integer", "default": 8000},
            },
            "required": ["thread_id"],
        },
    },
    {
        "name": "gmail_read_message",
        "description": "Read a single Gmail message by message id (full body + attachment names).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "message_id": {"type": "string"},
                "max_chars": {"type": "integer", "default": 8000},
            },
            "required": ["message_id"],
        },
    },
    {
        "name": "gmail_send",
        "description": "Send an email FROM baltzakis.themis@gmail.com via the Gmail API (gmail.modify token). Supports threading via thread_id + in_reply_to/references headers.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "to": {"type": ["string", "array"], "items": {"type": "string"}},
                "subject": {"type": "string"},
                "body": {"type": "string", "description": "Plain text body (UTF-8 ok)"},
                "cc": {"type": ["string", "array"], "items": {"type": "string"}},
                "bcc": {"type": ["string", "array"], "items": {"type": "string"}},
                "thread_id": {"type": "string"},
                "in_reply_to": {
                    "type": "string",
                    "description": "parent Message-ID header",
                },
                "references": {"type": "string"},
            },
            "required": ["to", "subject", "body"],
        },
    },
    {
        "name": "gmail_create_draft",
        "description": "Create a Gmail draft (optionally threaded).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "to": {"type": ["string", "array"], "items": {"type": "string"}},
                "subject": {"type": "string"},
                "body": {"type": "string"},
                "cc": {"type": ["string", "array"], "items": {"type": "string"}},
                "thread_id": {"type": "string"},
                "in_reply_to": {"type": "string"},
                "references": {"type": "string"},
            },
            "required": ["to", "subject", "body"],
        },
    },
    {
        "name": "gmail_list_drafts",
        "description": "List Gmail drafts.",
        "inputSchema": {
            "type": "object",
            "properties": {"max_results": {"type": "integer", "default": 20}},
        },
    },
    {
        "name": "gmail_get_draft",
        "description": "Read a Gmail draft by id (to/cc/bcc/subject + full body).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "draft_id": {"type": "string"},
                "max_chars": {"type": "integer", "default": 12000},
            },
            "required": ["draft_id"],
        },
    },
    {
        "name": "gmail_update_draft",
        "description": "Update an existing Gmail draft. Merge semantics: omitted fields keep the draft's current values.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "draft_id": {"type": "string"},
                "to": {"type": ["string", "array"], "items": {"type": "string"}},
                "subject": {"type": "string"},
                "body": {"type": "string"},
                "cc": {"type": ["string", "array"], "items": {"type": "string"}},
                "bcc": {"type": ["string", "array"], "items": {"type": "string"}},
            },
            "required": ["draft_id"],
        },
    },
    {
        "name": "gmail_send_draft",
        "description": "Send an existing Gmail draft by id.",
        "inputSchema": {
            "type": "object",
            "properties": {"draft_id": {"type": "string"}},
            "required": ["draft_id"],
        },
    },
    {
        "name": "gmail_delete_draft",
        "description": "Delete a Gmail draft by id.",
        "inputSchema": {
            "type": "object",
            "properties": {"draft_id": {"type": "string"}},
            "required": ["draft_id"],
        },
    },
]

DISPATCH = {
    "gmail_search": t_search,
    "gmail_read_thread": t_read_thread,
    "gmail_read_message": t_read_message,
    "gmail_send": t_send,
    "gmail_create_draft": t_create_draft,
    "gmail_list_drafts": t_list_drafts,
    "gmail_get_draft": t_get_draft,
    "gmail_update_draft": t_update_draft,
    "gmail_send_draft": t_send_draft,
    "gmail_delete_draft": t_delete_draft,
}


def _fix_str(s):
    """Devin's MCP transport delivers non-ASCII args as UTF-8 bytes mapped to
    surrogateescape codepoints (\\udc80-\\udcff). Re-encode to recover the
    original bytes, then decode as UTF-8."""
    if not isinstance(s, str) or not any(0xD800 <= ord(c) <= 0xDFFF for c in s):
        return s
    try:
        return s.encode("utf-8", "surrogateescape").decode("utf-8")
    except (UnicodeEncodeError, UnicodeDecodeError):
        return s.encode("utf-8", "replace").decode("utf-8", "replace")


def _fix_args(o):
    if isinstance(o, str):
        return _fix_str(o)
    if isinstance(o, list):
        return [_fix_args(v) for v in o]
    if isinstance(o, dict):
        return {k: _fix_args(v) for k, v in o.items()}
    return o


def reply(mid, result=None, error=None):
    msg = {"jsonrpc": "2.0", "id": mid}
    if error is not None:
        msg["error"] = error
    else:
        msg["result"] = result
    sys.stdout.write(json.dumps(msg, ensure_ascii=True) + "\n")
    sys.stdout.flush()


def main():
    try:
        sys.stdin.reconfigure(encoding="utf-8", errors="surrogateescape")
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError:
            continue
        mid = req.get("id")
        method = req.get("method", "")
        params = req.get("params") or {}

        if method == "initialize":
            reply(
                mid,
                {
                    "protocolVersion": params.get("protocolVersion", "2025-03-26"),
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "gmail-local", "version": "1.0.0"},
                },
            )
        elif method in ("notifications/initialized", "notifications/cancelled"):
            pass
        elif method == "ping":
            reply(mid, {})
        elif method == "tools/list":
            reply(mid, {"tools": TOOLS})
        elif method == "tools/call":
            name = params.get("name", "")
            args = _fix_args(params.get("arguments") or {})
            fn = DISPATCH.get(name)
            if not fn:
                reply(mid, error={"code": -32601, "message": "unknown tool " + name})
                continue
            try:
                res = fn(args)
                reply(
                    mid,
                    {
                        "content": [
                            {
                                "type": "text",
                                "text": json.dumps(res, ensure_ascii=True, indent=1),
                            }
                        ],
                        "isError": False,
                    },
                )
            except Exception as e:
                reply(
                    mid,
                    {
                        "content": [{"type": "text", "text": "ERROR: " + str(e)}],
                        "isError": True,
                    },
                )
        elif mid is not None:
            reply(mid, error={"code": -32601, "message": "method not found: " + method})


if __name__ == "__main__":
    main()
