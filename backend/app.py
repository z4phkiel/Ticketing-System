"""Flask JSON API: routes, CORS, and error handlers."""
import logging
import threading
import time

from flask import Flask, Response, current_app, g, jsonify, request
from werkzeug.exceptions import HTTPException

import push
import service
from ai_service import AIService
from auth import firebase_verifier, forget_user, role_required


from config import Settings
from repo import make_repo, now_iso


def _me(u):
    return {"uid": u["uid"], "email": u.get("email"), "name": u.get("name"), "role": u.get("role"),
            "avatar": u.get("avatar")}


def create_app(settings=None, repo=None, ai=None, verify_token=None, push_sender=None):
    settings = settings or Settings.from_env()
    app = Flask(__name__)
    app.config.update(
        SETTINGS=settings,
        REPO=repo or make_repo(settings),
        AI=ai or AIService(settings),
        VERIFY_TOKEN=verify_token or firebase_verifier(settings.firebase_project_id),
        LIMITER=service.RateLimiter(settings.tickets_per_window, settings.rate_window_seconds),
        REPLY_LIMITER=service.RateLimiter(settings.replies_per_minute, 60,
                                          "You're sending messages too quickly. Please wait a moment."),
        IMAGE_LIMITER=service.RateLimiter(10, 600, "You're sending images too quickly. Please wait a few minutes."),
        TYPING=service.TypingTracker(),
        # Firestore mode has Firebase credentials, so pushes go through FCM; the in-memory demo has none
        PUSH=push_sender or (push.fcm_sender if settings.data_store == "firestore" else None),
        TYPING_LIMITER=service.RateLimiter(40, 60, "Too many typing updates."),
        MAX_CONTENT_LENGTH=1536 * 1024,  # room for one compressed image (sent as base64) plus text
    )

    # Render's free plan has no scheduled jobs, so cleanup runs in the background at most once per
    # interval, triggered by normal traffic: expired images (reads already hide them on time) and
    # tickets left in AI review by a restart.
    sweep = {"next": 0.0, "lock": threading.Lock()}

    @app.before_request
    def background_sweep():
        if settings.sweep_seconds <= 0 or time.monotonic() < sweep["next"]:
            return
        if not sweep["lock"].acquire(blocking=False):
            return
        sweep["next"] = time.monotonic() + settings.sweep_seconds
        repo = app.config["REPO"]

        def run():
            try:
                removed = service.purge_closed_images(repo)
                recovered = service.recover_stuck_tickets(repo)
                deleted = service.delete_archived_tickets(repo)
                if removed or recovered or deleted:
                    logging.info("Cleanup: deleted %s images, recovered %s stuck tickets, deleted %s archived tickets",
                                 removed, recovered, deleted)
            except Exception:
                logging.exception("Background cleanup failed")
            finally:
                sweep["lock"].release()

        threading.Thread(target=run, daemon=True).start()

    @app.after_request
    def cors(res):
        origin = request.headers.get("Origin", "").rstrip("/")
        if origin in settings.frontend_origins:
            res.headers.update({
                "Access-Control-Allow-Origin": origin,
                "Access-Control-Allow-Headers": "Authorization, Content-Type",
                "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
                "Access-Control-Max-Age": "600",
                "Vary": "Origin",
            })
        return res

    @app.errorhandler(service.ServiceError)
    def service_error(exc):
        return jsonify(error=str(exc)), exc.status

    @app.errorhandler(HTTPException)
    def http_error(exc):
        return jsonify(error=exc.description), exc.code

    @app.errorhandler(Exception)
    def server_error(exc):
        logging.exception("Unhandled error")
        return jsonify(error="Something went wrong on our side. Please try again."), 500

    register_routes(app)
    return app


def _repo():
    return current_app.config["REPO"]


def _view(t):
    return t if g.user["role"] == "admin" else service.user_view(t)


def _messages(tid, since=None):
    return service.visible_messages(_repo(), g.user, tid, since)


def _json():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise service.ServiceError("Expected a JSON body.")
    return data


def register_routes(app):
    @app.get("/api/health")
    def health():
        return {"status": "ok"}

    @app.get("/api/me")
    @role_required()
    def me():
        return _me(g.user)

    @app.patch("/api/me")
    @role_required()
    def update_me():
        """Profile page: change your username and profile picture. Passwords are changed with Firebase Auth."""
        u = service.update_profile(_repo(), g.user, _json())
        forget_user(u["uid"])  # drop the cached profile so the change shows on the next request
        return _me(u)

    @app.post("/api/push/subscribe")
    @role_required()
    def push_subscribe():
        """Turn on notifications for this device (an FCM token from the browser)."""
        token = _json().get("token")
        service.set_push_token(_repo(), g.user, token, True)
        # proves delivery works end to end on this device, so it shows even with the app open
        push.notify(current_app.config["PUSH"], _repo(), g.user["uid"], "Notifications are on",
                    "You'll be notified here when the AI or IT support replies to your tickets.", token=token, force=True)
        return {"ok": True}

    @app.delete("/api/push/subscribe")
    @role_required()
    def push_unsubscribe():
        """Turn off notifications for this device (also called when signing out)."""
        service.set_push_token(_repo(), g.user, _json().get("token"), False)
        return {"ok": True}

    @app.post("/api/tickets")
    @role_required("user", "admin")
    def create_ticket():
        data = _json()
        current_app.config["LIMITER"].check(g.user["uid"])
        t = service.submit_ticket(_repo(), current_app.config["AI"], current_app.config["SETTINGS"],
                                  g.user, data.get("subject"), data.get("body"))
        if t["status"] == "ai_resolved":
            push.notify(current_app.config["PUSH"], _repo(), t["user_id"], t["subject"],
                        push.preview("AI assistant", t["ai"].get("suggested_response")), t["id"])
        return {"ticket": service.user_view(t), "messages": _messages(t["id"])}, 201

    @app.get("/api/tickets")
    @role_required("user")
    def my_tickets():
        """All of my tickets, or with ?since= only those changed since then (live list)."""
        now = now_iso()  # the next ?since= cursor; server time, so a wrong device clock can't skip updates
        since = service.overlap_since(request.args.get("since"))
        # the full list leaves archived tickets out; live updates include them (archived=true) so the page drops them
        items = (_repo().user_tickets_changed_since(g.user["uid"], since) if since
                 else [t for t in _repo().tickets_for_user(g.user["uid"]) if not t.get("archived_at")])
        items.sort(key=lambda t: t["created_at"], reverse=True)
        return {"tickets": [service.user_view(t) for t in items], "now": now}

    @app.get("/api/tickets/<tid>")
    @role_required("user", "admin")
    def ticket_detail(tid):
        t = service.get_visible_ticket(_repo(), g.user, tid)
        return {"ticket": _view(t), "messages": _messages(tid)}

    @app.get("/api/tickets/<tid>/messages")
    @role_required("user", "admin")
    def ticket_messages(tid):
        """Live updates: the ticket plus messages newer than ?since= (polled while a chat is open)."""
        t = service.get_visible_ticket(_repo(), g.user, tid)
        since = service.overlap_since(request.args.get("since"))
        typing = current_app.config["TYPING"].active(tid, g.user["uid"])
        return {"ticket": _view(t), "messages": _messages(tid, since), "typing": typing}

    @app.post("/api/tickets/<tid>/typing")
    @role_required("user", "admin")
    def typing(tid):
        """Typing signal, sent at most every few seconds while someone types. Nothing is stored in the database."""
        tracker = current_app.config["TYPING"]
        current_app.config["TYPING_LIMITER"].check(g.user["uid"])
        if not tracker.is_allowed(tid, g.user["uid"]):
            service.get_visible_ticket(_repo(), g.user, tid)  # 404 unless owner or staff
            tracker.allow(tid, g.user["uid"])
        tracker.ping(tid, g.user)
        return {"ok": True}

    @app.post("/api/tickets/<tid>/reply")
    @role_required("user", "admin")
    def reply(tid):
        data = _json()
        current_app.config["REPLY_LIMITER"].check(g.user["uid"])
        if data.get("image") is not None:
            current_app.config["IMAGE_LIMITER"].check(g.user["uid"])
        t = service.reply_ticket(_repo(), g.user, tid, data.get("body"), data.get("image"))
        current_app.config["TYPING"].clear(tid, g.user["uid"])
        if t["user_id"] != g.user["uid"]:  # staff replied: tell the ticket owner
            push.notify(current_app.config["PUSH"], _repo(), t["user_id"], t["subject"],
                        push.preview(f"{service.display_name(g.user)} (IT support)", data.get("body")), tid)
        return {"ticket": _view(t), "messages": _messages(tid)}

    @app.get("/api/attachments/<aid>")
    @role_required("user", "admin")
    def attachment(aid):
        """Image bytes for the ticket owner and staff. no-store: ticket data is not kept on the device."""
        a = service.get_attachment(_repo(), g.user, aid)
        res = Response(bytes(a["data"]), mimetype=a["content_type"])
        res.headers.update({"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
                            "Content-Disposition": "inline"})
        return res

    @app.delete("/api/tickets/<tid>/messages/<mid>")
    @role_required("user", "admin")
    def delete_message(tid, mid):
        """?scope=me hides it for you; ?scope=everyone erases it (your own messages, or any for staff)."""
        m = service.delete_message(_repo(), g.user, tid, mid, request.args.get("scope", "me"))
        return {"message": service.message_view(m) if m else None}

    @app.post("/api/tickets/<tid>/reopen")
    @role_required("user", "admin")
    def reopen(tid):
        t = service.reopen_ticket(_repo(), g.user, tid)
        return {"ticket": service.user_view(t), "messages": _messages(tid)}

    @app.get("/api/admin/tickets")
    @role_required("admin")
    def admin_tickets():
        """The queue, or with ?since= only tickets changed since then (live queue, few reads)."""
        now = now_iso()  # next ?since= cursor (server time)
        since = service.overlap_since(request.args.get("since"))
        # the full queue leaves archived tickets out; live updates include them (archived_at set) so the page drops them
        items = (_repo().tickets_changed_since(since) if since
                 else [t for t in _repo().recent_tickets(500) if not t.get("archived_at")])
        for key in ("status", "category", "queue"):
            value = request.args.get(key)
            if value:
                items = [t for t in items if t.get(key) == value]
        return {"tickets": service.urgency_sorted(items), "now": now}

    @app.patch("/api/admin/tickets/<tid>")
    @role_required("admin")
    def admin_update(tid):
        t = service.admin_update(_repo(), g.user, tid, _json())
        return {"ticket": t, "messages": _messages(tid)}

    @app.post("/api/admin/tickets/<tid>/archive")
    @role_required("admin")
    def archive_ticket(tid):
        """Soft delete: moves the ticket to the Archive; it is deleted for good after 30 days unless restored."""
        return {"ticket": service.archive_ticket(_repo(), g.user, tid)}

    @app.post("/api/admin/tickets/<tid>/restore")
    @role_required("admin")
    def restore_ticket(tid):
        return {"ticket": service.restore_ticket(_repo(), g.user, tid)}

    @app.get("/api/admin/archive")
    @role_required("admin")
    def archived_tickets():
        items = sorted(_repo().archived_tickets(), key=lambda t: t["archived_at"], reverse=True)
        return {"tickets": items}

    @app.get("/api/avatars")
    @role_required("user", "admin")
    def avatars():
        """?uids=a,b,c -> profile pictures of message authors in an open conversation."""
        uids = list(dict.fromkeys(u for u in request.args.get("uids", "").split(",") if u))[:50]
        return {"avatars": service.visible_avatars(_repo(), g.user, uids)}

    @app.get("/api/admin/activity")
    @role_required("admin")
    def admin_activity():
        """Activity log, newest first. ?before= pages back in time; ?after= returns only newer entries."""
        try:
            limit = max(1, min(int(request.args.get("limit", 50)), 100))
        except ValueError:
            limit = 50
        cursor = lambda k: (request.args.get(k) or "").strip().replace(" ", "+") or None  # noqa: E731 ("+" may arrive as a space)
        items = _repo().list_audit(cursor("before"), cursor("after"), limit)
        return {"entries": items, "more": len(items) == limit}

    @app.get("/api/admin/users")
    @role_required("admin")
    def admin_users():
        users = sorted(_repo().list_users(), key=lambda u: (u.get("role") != "admin", u.get("email", "")))
        return {"users": [service.public_user(u) for u in users]}

    @app.patch("/api/admin/users/<uid>")
    @role_required("admin")
    def admin_set_role(uid):
        user = service.set_role(_repo(), g.user, uid, _json().get("role"))
        forget_user(uid)  # apply the new role on their next request
        return {"user": service.public_user(user)}
