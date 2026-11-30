"""Ticket logic: submission with AI triage, decision rules, replies, reopen, admin updates."""
import base64
import binascii
import re
import threading
import time
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone

from ai_service import CATEGORIES, AIError
from duplicates import find_candidates
from repo import now_iso

STATUSES = ("pending_ai", "ai_resolved", "open", "in_progress", "closed")
QUEUES = ("billing", "technical", "account", "general")
SUBJECT_LEN, BODY_LEN, REPLY_LEN = (3, 150), (10, 5000), (1, 5000)
IMAGE_RETENTION_DAYS = 3  # images are deleted this long after a ticket is closed
ARCHIVE_DAYS = 30  # archived tickets, with all their messages and images, are deleted this long after archiving
MAX_IMAGE_BYTES = 900_000  # stored in one Firestore document (1 MiB limit); the browser compresses first
IMAGE_SIGNATURES = {
    "image/jpeg": lambda b: b[:3] == b"\xff\xd8\xff",
    "image/png": lambda b: b[:8] == b"\x89PNG\r\n\x1a\n",
    "image/webp": lambda b: b[:4] == b"RIFF" and b[8:12] == b"WEBP",
}

MSG_DUPLICATE = "We're already tracking this issue and will update you here."
MSG_ESCALATED = "Thanks for reaching out. Your ticket is with our {queue} support team and an IT technician will reply here soon."
MSG_REOPENED = "Thanks for letting us know. Your ticket is back with our team and an IT technician will follow up here."


class ServiceError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


class RateLimiter:
    """In-memory sliding window per key. Per process, which is fine for a single Render instance."""

    def __init__(self, limit, window, message="You're sending tickets too quickly. Please wait a few minutes."):
        self.limit, self.window, self.message, self.hits = limit, window, message, defaultdict(deque)
        self.lock = threading.Lock()  # gunicorn runs threads

    def check(self, key):
        with self.lock:
            now, q = time.monotonic(), self.hits[key]
            while q and now - q[0] > self.window:
                q.popleft()
            if len(q) >= self.limit:
                raise ServiceError(self.message, 429)
            q.append(now)


def clean_text(value, name, bounds):
    text = (value or "").strip() if isinstance(value, str) else ""
    lo, hi = bounds
    if len(text) < lo:
        raise ServiceError(f"{name} must be at least {lo} characters.")
    if len(text) > hi:
        raise ServiceError(f"{name} must be at most {hi} characters.")
    return text


def queue_for(category):
    return category if category in QUEUES else "general"


def should_auto_resolve(ai, settings):
    return (ai.get("can_auto_resolve") is True
            and bool(ai.get("suggested_response"))
            and ai.get("confidence", 0) >= settings.auto_resolve_threshold
            and ai.get("priority", 5) < settings.escalation_priority)


class TypingTracker:
    """Who is typing in which ticket. Kept in memory with a short expiry: no database reads or writes.
    Fine for a single server instance; several instances would need a shared store."""

    TTL = 6.0  # seconds a typing signal stays valid; the browser re-sends every 3 s while typing

    def __init__(self, clock=time.monotonic):
        self.clock, self.lock = clock, threading.Lock()
        self.typing = defaultdict(dict)  # ticket id -> {uid: (expires, name, is_staff)}
        self.allowed = set()             # (ticket id, uid) pairs already permission-checked

    def is_allowed(self, tid, uid):
        return (tid, uid) in self.allowed

    def allow(self, tid, uid):
        with self.lock:
            if len(self.allowed) > 10000:
                self.allowed.clear()
            self.allowed.add((tid, uid))

    def ping(self, tid, user):
        with self.lock:
            self.typing[tid][user["uid"]] = (self.clock() + self.TTL, display_name(user), user.get("role") == "admin")

    def clear(self, tid, uid):
        with self.lock:
            self.typing.get(tid, {}).pop(uid, None)

    def active(self, tid, exclude_uid):
        """People typing in this ticket right now, other than the viewer."""
        now = self.clock()
        with self.lock:
            entries = self.typing.get(tid)
            if not entries:
                return []
            for uid in [u for u, (expires, *_) in entries.items() if expires <= now]:
                del entries[uid]
            if not entries:
                del self.typing[tid]
            return [{"name": name, "staff": staff} for uid, (_, name, staff) in entries.items() if uid != exclude_uid]


def urgency_sorted(tickets):
    """Highest priority first, then oldest first."""
    return sorted(tickets, key=lambda t: (-t.get("priority", 3), t.get("created_at", "")))


def audit(repo, action, actor, **fields):
    """Activity log entry. actor is the signed-in user, or a label such as "system".
    The username is stored with the entry so the log reads well even if names change later."""
    if isinstance(actor, dict):
        by, by_name = actor["uid"], display_name(actor)
    else:
        by, by_name = actor, actor.capitalize()
    repo.add_audit({"action": action, "by": by, "by_name": by_name, "at": now_iso(), **fields})


def display_name(user):
    """Username shown in the UI; emails are never displayed."""
    return (user.get("name") or user.get("email", "").split("@")[0] or "user")[:40]


def message(author_type, author_id, body, author_name=None):
    ts = now_iso()  # updated_at changes on delete, so live updates can pick up edits to old messages
    return {"author_type": author_type, "author_id": author_id, "author_name": author_name,
            "body": body, "created_at": ts, "updated_at": ts}


def message_view(m):
    """A message as sent to the browser: never reveals who hid it, or who deleted it by id."""
    out = {k: v for k, v in m.items() if k not in ("hidden_for", "deleted_by")}
    if m.get("deleted"):
        out["removed_by_staff"] = m.get("deleted_by") != m.get("author_id")
    return out


def visible_messages(repo, user, tid, since=None):
    """Messages for this viewer: those they deleted for themselves are left out."""
    return [message_view(m) for m in repo.list_messages(tid, since) if user["uid"] not in (m.get("hidden_for") or [])]


def overlap_since(raw):
    """Parse the client's 'since' timestamp and step back 10 s, so a message written a moment
    before a newer one is not skipped. The client de-duplicates by message id."""
    if not raw:
        return None
    try:
        ts = datetime.fromisoformat(raw.strip().replace(" ", "+").replace("Z", "+00:00"))  # "+" may arrive as a space
    except ValueError as exc:
        raise ServiceError("Invalid 'since' timestamp.") from exc
    return (ts - timedelta(seconds=10)).isoformat()


def user_view(t):
    """What a ticket owner may see: no AI internals, priority, or links to other tickets."""
    keys = ("id", "subject", "body", "status", "category", "created_at", "updated_at",
            "closed_at", "purge_after", "images_deleted")
    return {**{k: t.get(k) for k in keys}, "already_tracked": bool(t.get("duplicate_of")),
            "archived": bool(t.get("archived_at"))}


def _fallback_ai(settings, error, candidates):
    dup = candidates[0][0]["id"] if candidates and candidates[0][1] >= settings.duplicate_fallback_score else None
    return {"category": "general", "priority": 3, "confidence": 0.0, "can_auto_resolve": False,
            "suggested_response": "", "duplicate_of": dup, "reasoning": "",
            "provider": settings.ai_provider, "model": settings.ai_model, "latency_ms": None, "error": error}


def submit_ticket(repo, ai_service, settings, user, subject, body):
    subject = clean_text(subject, "Subject", SUBJECT_LEN)
    body = clean_text(body, "Description", BODY_LEN)
    candidates = find_candidates(subject, body, repo.recent_tickets(100), settings.duplicate_min_score)

    ts = now_iso()
    tid = repo.create_ticket({
        "user_id": user["uid"], "user_email": user.get("email", ""), "user_name": display_name(user),
        "subject": subject, "body": body,
        "category": "general", "priority": 3, "status": "pending_ai", "queue": "general",
        "assigned_to": None, "duplicate_of": None, "duplicate_count": 0, "ai": {},
        "created_at": ts, "updated_at": ts,
    })
    repo.add_message(tid, message("user", user["uid"], body, display_name(user)))

    try:
        ai = {**ai_service.analyze_ticket(subject, body, candidates), "error": None}
    except AIError as exc:  # the ticket is never lost because the AI is down
        ai = _fallback_ai(settings, str(exc), candidates)
    ai["overridden"] = False

    fields = {"category": ai["category"], "priority": ai["priority"], "queue": queue_for(ai["category"]),
              "ai": ai, "updated_at": now_iso()}
    if ai["duplicate_of"]:
        fields.update(status="open", duplicate_of=ai["duplicate_of"])
        repo.increment_duplicates(ai["duplicate_of"])
        repo.add_message(tid, message("system", None, MSG_DUPLICATE))
    elif should_auto_resolve(ai, settings):
        fields["status"] = "ai_resolved"
        repo.add_message(tid, message("ai", None, ai["suggested_response"]))
    else:
        fields["status"] = "open"
        repo.add_message(tid, message("system", None, MSG_ESCALATED.format(queue=fields["queue"])))
    repo.update_ticket(tid, fields)
    audit(repo, "ticket_created", user, ticket_id=tid, ticket_subject=subject, status=fields["status"],
          category=fields["category"], priority=fields["priority"], ai_error=bool(ai.get("error")))
    return repo.get_ticket(tid)


def get_visible_ticket(repo, user, tid):
    """Owners and admins only. Others get 404 so ticket IDs cannot be probed. Archived tickets are staff-only."""
    t = repo.get_ticket(tid)
    if not t or (user["role"] != "admin" and (t["user_id"] != user["uid"] or t.get("archived_at"))):
        raise ServiceError("Ticket not found.", 404)
    return t


def ensure_active(t):
    """Archived tickets are read-only until restored."""
    if t.get("archived_at"):
        raise ServiceError("This ticket is archived. Restore it first.", 409)


def archive_ticket(repo, admin, tid):
    """Soft delete: hides the ticket; it is deleted for good ARCHIVE_DAYS later unless restored."""
    t = get_visible_ticket(repo, admin, tid)
    ensure_active(t)
    now = datetime.now(timezone.utc)
    fields = {"archived_at": now.isoformat(), "delete_after": (now + timedelta(days=ARCHIVE_DAYS)).isoformat(),
              "archived_by": admin["uid"], "archived_by_name": display_name(admin), "updated_at": now_iso()}
    repo.update_ticket(tid, fields)
    if t.get("duplicate_of"):  # an archived report no longer counts toward its original
        repo.increment_duplicates(t["duplicate_of"], -1)
    audit(repo, "ticket_archived", admin, ticket_id=tid, ticket_subject=t["subject"], delete_after=fields["delete_after"])
    return repo.get_ticket(tid)


def restore_ticket(repo, admin, tid):
    t = get_visible_ticket(repo, admin, tid)
    if not t.get("archived_at"):
        raise ServiceError("This ticket isn't archived.", 409)
    repo.update_ticket(tid, {"archived_at": None, "delete_after": None, "archived_by": None,
                             "archived_by_name": None, "updated_at": now_iso()})
    if t.get("duplicate_of"):
        repo.increment_duplicates(t["duplicate_of"])
    audit(repo, "ticket_restored", admin, ticket_id=tid, ticket_subject=t["subject"])
    return repo.get_ticket(tid)


def delete_archived_tickets(repo, now=None):
    """Permanently deletes tickets archived ARCHIVE_DAYS ago: the ticket, its messages and its images."""
    now = now or now_iso()
    deleted = 0
    for t in repo.tickets_due_for_delete(now):
        for aid in repo.attachment_ids_for_ticket(t["id"]):
            repo.delete_attachment(aid)
        repo.delete_ticket(t["id"])
        audit(repo, "ticket_deleted", "system", ticket_id=t["id"], ticket_subject=t.get("subject"))
        deleted += 1
    return deleted


def reopen_ticket(repo, user, tid):
    t = get_visible_ticket(repo, user, tid)
    if t["user_id"] != user["uid"]:
        raise ServiceError("Ticket not found.", 404)
    if t["status"] != "ai_resolved":
        raise ServiceError("Only tickets answered by the AI can be reopened.", 409)
    repo.update_ticket(tid, {"status": "open", "priority": min(5, t["priority"] + 1), "updated_at": now_iso()})
    repo.add_message(tid, message("system", None, MSG_REOPENED))
    audit(repo, "reopen", user, ticket_id=tid, ticket_subject=t["subject"])
    return repo.get_ticket(tid)


USERNAME = re.compile(r"[A-Za-z0-9._-]{3,30}")  # same rule as the sign-up form
MAX_AVATAR_BYTES = 100_000  # the browser sends a 256 px JPEG of about 20 KB
AVATAR_URL = re.compile(r"data:(image/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)")


def public_user(u):
    """A user in lists: pictures are left out (they load separately, only where they are shown)."""
    return {k: v for k, v in u.items() if k not in ("avatar", "push_tokens")}


def visible_avatars(repo, viewer, uids):
    """Profile pictures for chat messages. Users chat only with IT staff, so they may see staff
    pictures and their own; staff may see everyone's. Anything else comes back as None."""
    out = {}
    for uid in uids:
        u = viewer if uid == viewer["uid"] else repo.get_user(uid)
        allowed = u and (uid == viewer["uid"] or viewer.get("role") == "admin" or u.get("role") == "admin")
        out[uid] = u.get("avatar") if allowed else None
    return out


def update_profile(repo, user, changes):
    """Change your own username and/or profile picture (a data URL, or null to remove it)."""
    fields = {}
    if "name" in changes:
        name = changes["name"].strip() if isinstance(changes["name"], str) else ""
        if not USERNAME.fullmatch(name):
            raise ServiceError("Username must be 3-30 characters: letters, numbers, dots, dashes, or underscores.")
        fields["name"] = name
    if "avatar" in changes:
        value = changes["avatar"]
        if value:
            m = AVATAR_URL.fullmatch(value) if isinstance(value, str) else None
            if not m:
                raise ServiceError("Invalid profile picture.")
            raw, _, _ = decode_image({"type": m[1], "data": m[2]})  # checks it is a real image
            if len(raw) > MAX_AVATAR_BYTES:
                raise ServiceError("That profile picture is too large.")
        fields["avatar"] = value or None
    if not fields:
        raise ServiceError("Nothing to update.")
    repo.update_user(user["uid"], fields)
    if "name" in fields and fields["name"] != user.get("name"):
        audit(repo, "profile_update", user, before={"name": user.get("name")}, after={"name": fields["name"]})
    return {**user, **fields}


def decode_image(image):
    """Validate an uploaded image: allowed type, real image bytes (checked by signature), size limit."""
    if not isinstance(image, dict):
        raise ServiceError("Invalid image.")
    ctype = image.get("type")
    if ctype not in IMAGE_SIGNATURES:
        raise ServiceError("Images must be JPEG, PNG, or WebP.")
    try:
        raw = base64.b64decode(image.get("data") or "", validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ServiceError("Invalid image data.") from exc
    if not raw:
        raise ServiceError("Invalid image data.")
    if len(raw) > MAX_IMAGE_BYTES:
        raise ServiceError("That image is too large to send. Try a smaller screenshot.")
    if not IMAGE_SIGNATURES[ctype](raw):
        raise ServiceError("That file isn't a valid image.")
    dims = [image.get(k) for k in ("width", "height")]
    ok = all(isinstance(d, int) and not isinstance(d, bool) and 0 < d <= 10000 for d in dims)
    return raw, ctype, dims if ok else [None, None]


def reply_ticket(repo, user, tid, body, image=None):
    t = get_visible_ticket(repo, user, tid)
    ensure_active(t)
    if image is None:
        body = clean_text(body, "Reply", REPLY_LEN)
    else:  # text is optional with an image
        body = body.strip() if isinstance(body, str) else ""
        if len(body) > REPLY_LEN[1]:
            raise ServiceError(f"Reply must be at most {REPLY_LEN[1]} characters.")
    is_owner = t["user_id"] == user["uid"]
    if is_owner and t["status"] == "closed":
        raise ServiceError("This ticket is closed. Please open a new ticket.", 409)
    if image is not None and (t["status"] == "closed" or t.get("images_deleted")):
        raise ServiceError("Images can't be added to this ticket anymore. Please open a new ticket.", 409)
    attachment = None
    if image is not None:
        raw, ctype, (width, height) = decode_image(image)
        aid = repo.add_attachment({"ticket_id": tid, "uploaded_by": user["uid"], "content_type": ctype,
                                   "data": raw, "size": len(raw), "created_at": now_iso()})
        attachment = {"id": aid, "type": ctype, "width": width, "height": height}
    fields = {"updated_at": now_iso()}
    if attachment:
        fields["has_images"] = True
    if is_owner and t["status"] == "ai_resolved":
        fields["status"] = "open"  # a follow-up question needs a human
    elif not is_owner and t["status"] in ("open", "pending_ai"):
        fields["status"] = "in_progress"
    claimed = not is_owner and not t.get("assigned_to")  # the first staff member to reply owns the ticket
    if claimed:
        fields["assigned_to"] = user["uid"]
    msg = message("user" if is_owner else "admin", user["uid"], body, display_name(user))
    if attachment:
        msg["attachment"] = attachment
    repo.add_message(tid, msg)
    repo.update_ticket(tid, fields)
    if claimed:
        after = {k: fields[k] for k in ("assigned_to", "status") if k in fields}
        audit(repo, "ticket_update", user, ticket_id=tid, ticket_subject=t["subject"],
              before={k: t.get(k) for k in after}, after=after, reason="first_reply")
    return repo.get_ticket(tid)


def get_attachment(repo, user, aid):
    """The image, only for people who can see its ticket. Others get 404."""
    a = repo.get_attachment(aid)
    if not a:
        raise ServiceError("Image not found.", 404)
    try:
        t = get_visible_ticket(repo, user, a["ticket_id"])
    except ServiceError as exc:
        raise ServiceError("Image not found.", 404) from exc
    if images_expired(t):  # enforced on read, even before the cleanup has removed the data
        raise ServiceError("This image was deleted after the ticket was closed.", 404)
    return a


def images_expired(t):
    return bool(t.get("images_deleted") or (t.get("purge_after") and t["purge_after"] <= now_iso()))


def purge_closed_images(repo, now=None):
    """Deletes images of tickets closed for IMAGE_RETENTION_DAYS. Returns how many were removed."""
    now = now or now_iso()
    removed = 0
    for t in repo.tickets_due_for_purge(now):
        for aid in repo.attachment_ids_for_ticket(t["id"]):
            repo.delete_attachment(aid)
            removed += 1
        repo.update_ticket(t["id"], {"images_deleted": True, "purge_after": None, "updated_at": now_iso()})
        audit(repo, "images_deleted", "system", ticket_id=t["id"], ticket_subject=t.get("subject"))
    return removed


STUCK_AFTER = timedelta(minutes=10)  # AI triage takes under a minute; longer means the server restarted mid-way


def recover_stuck_tickets(repo, now=None):
    """Moves tickets left in 'AI reviewing' (server restarted during triage) to the staff queue."""
    cutoff = ((now or datetime.now(timezone.utc)) - STUCK_AFTER).isoformat()
    recovered = 0
    for t in repo.tickets_with_status("pending_ai"):
        if t["updated_at"] > cutoff:
            continue
        ai = {**(t.get("ai") or {}), "overridden": False,
              "error": "AI triage was interrupted (the server restarted), so defaults were used."}
        repo.update_ticket(t["id"], {"status": "open", "ai": ai, "updated_at": now_iso()})
        repo.add_message(t["id"], message("system", None, MSG_ESCALATED.format(queue=t.get("queue", "general"))))
        audit(repo, "ticket_recovered", "system", ticket_id=t["id"], ticket_subject=t.get("subject"))
        recovered += 1
    return recovered


def set_push_token(repo, user, token, subscribe):
    """Turns notifications on or off for one device. A device belongs to one account at a time,
    so subscribing removes the token from anyone else (for example after a shared device changes hands)."""
    if not isinstance(token, str) or not 20 <= len(token) <= 4096:
        raise ServiceError("Invalid notification token.")
    for other in repo.users_with_push_token(token):
        if other["uid"] != user["uid"]:
            repo.update_user(other["uid"], {"push_tokens": [t for t in other["push_tokens"] if t != token]})
    tokens = [t for t in (repo.get_user(user["uid"]) or {}).get("push_tokens") or [] if t != token]
    if subscribe:
        tokens = (tokens + [token])[-10:]  # newest 10 devices
    repo.update_user(user["uid"], {"push_tokens": tokens})


def delete_message(repo, user, tid, mid, scope):
    """scope 'me' hides the message for this person only; 'everyone' erases its text and image for all.
    Everyone-deletes are allowed for your own messages, and for staff on any message."""
    t = get_visible_ticket(repo, user, tid)
    ensure_active(t)
    m = repo.get_message(tid, mid)
    if not m or user["uid"] in (m.get("hidden_for") or []):
        raise ServiceError("Message not found.", 404)
    if scope == "me":
        repo.hide_message(tid, mid, user["uid"])
        return None
    if scope != "everyone":
        raise ServiceError("Choose who to delete the message for.")
    if m.get("deleted"):
        raise ServiceError("This message was already deleted.", 409)
    if m.get("author_id") != user["uid"] and user["role"] != "admin":
        raise ServiceError("You can only delete your own messages for everyone.", 403)
    if m.get("attachment"):
        repo.delete_attachment(m["attachment"]["id"])
    ts = now_iso()
    repo.update_message(tid, mid, {"body": "", "attachment": None, "deleted": True, "deleted_by": user["uid"],
                                   "deleted_at": ts, "updated_at": ts})
    audit(repo, "message_delete", user, ticket_id=tid, ticket_subject=t["subject"], message_id=mid,
          author=m.get("author_id"), author_name=m.get("author_name"))
    return repo.get_message(tid, mid)


def admin_update(repo, admin, tid, changes):
    t = get_visible_ticket(repo, admin, tid)
    ensure_active(t)
    fields = {}
    if "status" in changes:
        if changes["status"] not in STATUSES or changes["status"] == "pending_ai":
            raise ServiceError("Invalid status.")
        fields["status"] = changes["status"]
    if "category" in changes:
        if changes["category"] not in CATEGORIES:
            raise ServiceError("Invalid category.")
        fields["category"] = changes["category"]
    if "priority" in changes:
        p = changes["priority"]
        if not isinstance(p, int) or isinstance(p, bool) or not 1 <= p <= 5:
            raise ServiceError("Priority must be a whole number from 1 to 5.")
        fields["priority"] = p
    if "queue" in changes:
        if changes["queue"] not in QUEUES:
            raise ServiceError("Invalid queue.")
        fields["queue"] = changes["queue"]
    if "assigned_to" in changes:
        uid = changes["assigned_to"] or None
        if uid and (repo.get_user(uid) or {}).get("role") != "admin":
            raise ServiceError("Tickets can only be assigned to support staff.")
        fields["assigned_to"] = uid
    if "duplicate_of" in changes:
        dup = changes["duplicate_of"] or None
        if dup and (dup == tid or not repo.get_ticket(dup)):
            raise ServiceError("The original ticket was not found.")
        fields["duplicate_of"] = dup

    fields = {k: v for k, v in fields.items() if v != t.get(k)}
    if not fields:
        return t
    if "duplicate_of" in fields:  # move the "N other reports" count from the old original to the new one
        if t.get("duplicate_of"):
            repo.increment_duplicates(t["duplicate_of"], -1)
        if fields["duplicate_of"]:
            repo.increment_duplicates(fields["duplicate_of"])
    if fields.get("status") == "closed":  # start the image deletion timer
        fields["closed_at"] = now_iso()
        if t.get("has_images") and not t.get("images_deleted"):
            due = datetime.now(timezone.utc) + timedelta(days=IMAGE_RETENTION_DAYS)
            fields["purge_after"] = due.isoformat()
    elif "status" in fields and t.get("status") == "closed":  # reopened: cancel the timer
        fields.update(closed_at=None, purge_after=None)
    ai = t.get("ai") or {}
    if ai and any(k in fields and fields[k] != ai.get(k) for k in ("category", "priority")):
        fields["ai"] = {**ai, "overridden": True}
    fields["updated_at"] = now_iso()
    repo.update_ticket(tid, fields)
    changed = {k: v for k, v in fields.items() if k not in ("ai", "updated_at")}
    audit(repo, "ticket_update", admin, ticket_id=tid, ticket_subject=t["subject"],
          before={k: t.get(k) for k in changed}, after=changed)
    return repo.get_ticket(tid)


def set_role(repo, admin, uid, role):
    if role not in ("user", "admin"):
        raise ServiceError("Role must be user or admin.")
    target = repo.get_user(uid)
    if not target:
        raise ServiceError("User not found.", 404)
    if uid == admin["uid"] and role != "admin":
        raise ServiceError("You can't remove your own admin role.", 409)
    if target.get("role") != role:
        repo.update_user(uid, {"role": role})
        audit(repo, "role_change", admin, user_id=uid, user_name=display_name(target),
              before=target.get("role"), after=role)
    return {**target, "role": role}
