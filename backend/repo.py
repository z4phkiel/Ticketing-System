"""All data access. FirestoreRepo for real use, MemoryRepo for tests and local demos."""
import copy
import itertools
import json
import os
from datetime import datetime, timezone
from pathlib import Path


def now_iso():
    return datetime.now(timezone.utc).isoformat()


class MemoryRepo:
    def __init__(self):
        self.users, self.tickets, self.messages, self.audit, self.attachments = {}, {}, {}, [], {}
        self._ids = itertools.count(1)

    def _id(self):
        return f"t{next(self._ids):05d}"

    # users
    def get_user(self, uid):
        return copy.deepcopy(self.users.get(uid))

    def create_user(self, uid, data):
        self.users[uid] = {**data, "uid": uid}
        return self.get_user(uid)

    def update_user(self, uid, fields):
        self.users[uid].update(fields)

    def list_users(self):
        return copy.deepcopy(list(self.users.values()))

    def find_user_by_email(self, email):
        return next((copy.deepcopy(u) for u in self.users.values() if u.get("email") == email), None)

    # tickets
    def create_ticket(self, data):
        tid = self._id()
        self.tickets[tid] = {**data, "id": tid}
        self.messages[tid] = []
        return tid

    def get_ticket(self, tid):
        return copy.deepcopy(self.tickets.get(tid))

    def update_ticket(self, tid, fields):
        self.tickets[tid].update(copy.deepcopy(fields))

    def increment_duplicates(self, tid, by=1):
        t = self.tickets.get(tid)
        if t:
            t["duplicate_count"] = max(0, t.get("duplicate_count", 0) + by)

    def tickets_with_status(self, status):
        return copy.deepcopy([t for t in self.tickets.values() if t.get("status") == status])

    def users_with_push_token(self, token):
        return copy.deepcopy([u for u in self.users.values() if token in (u.get("push_tokens") or [])])

    def tickets_for_user(self, uid):
        return copy.deepcopy([t for t in self.tickets.values() if t["user_id"] == uid])

    def recent_tickets(self, limit):
        items = sorted(self.tickets.values(), key=lambda t: t["created_at"], reverse=True)
        return copy.deepcopy(items[:limit])

    def tickets_changed_since(self, since, limit=200):
        items = sorted((t for t in self.tickets.values() if t["updated_at"] > since), key=lambda t: t["updated_at"])
        return copy.deepcopy(items[:limit])

    def user_tickets_changed_since(self, uid, since):
        return copy.deepcopy([t for t in self.tickets.values() if t["user_id"] == uid and t["updated_at"] > since])

    # messages and audit
    def add_message(self, tid, data):
        self.messages[tid].append({**data, "id": f"m{len(self.messages[tid]) + 1}"})

    def list_messages(self, tid, since=None):
        changed = lambda m: m.get("updated_at", m["created_at"]) > since  # noqa: E731
        return copy.deepcopy([m for m in self.messages.get(tid, []) if not since or changed(m)])

    def get_message(self, tid, mid):
        return copy.deepcopy(next((m for m in self.messages.get(tid, []) if m["id"] == mid), None))

    def update_message(self, tid, mid, fields):
        next(m for m in self.messages[tid] if m["id"] == mid).update(copy.deepcopy(fields))

    def hide_message(self, tid, mid, uid):
        m = next(m for m in self.messages[tid] if m["id"] == mid)
        if uid not in m.setdefault("hidden_for", []):
            m["hidden_for"].append(uid)

    def add_audit(self, data):
        self.audit.append({**data, "id": f"e{len(self.audit) + 1}"})

    def list_audit(self, before=None, after=None, limit=50):
        items = [e for e in self.audit if (not before or e["at"] < before) and (not after or e["at"] > after)]
        return copy.deepcopy(sorted(items, key=lambda e: e["at"], reverse=True)[:limit])

    # image attachments
    def add_attachment(self, data):
        aid = f"a{next(self._ids):05d}"
        self.attachments[aid] = {**data, "id": aid}
        return aid

    def get_attachment(self, aid):
        return copy.deepcopy(self.attachments.get(aid))

    def delete_attachment(self, aid):
        self.attachments.pop(aid, None)

    def attachment_ids_for_ticket(self, tid):
        return [aid for aid, a in self.attachments.items() if a["ticket_id"] == tid]

    def tickets_due_for_purge(self, now):
        return copy.deepcopy([t for t in self.tickets.values() if t.get("purge_after") and t["purge_after"] <= now])

    def archived_tickets(self):
        return copy.deepcopy([t for t in self.tickets.values() if t.get("archived_at")])

    def tickets_due_for_delete(self, now):
        return copy.deepcopy([t for t in self.tickets.values() if t.get("delete_after") and t["delete_after"] <= now])

    def delete_ticket(self, tid):
        self.tickets.pop(tid, None)
        self.messages.pop(tid, None)


class FirestoreRepo:
    def __init__(self, settings):
        import firebase_admin
        from firebase_admin import credentials, firestore

        raw = settings.firebase_credentials.strip()
        if not raw:
            raise RuntimeError("FIREBASE_CREDENTIALS_JSON is not set (service-account JSON or a path to it). "
                               "Set DATA_STORE=memory to run without Firestore.")
        if raw.startswith("{"):
            info = json.loads(raw)
        else:  # a path; relative paths are resolved from the backend folder
            path = Path(os.path.expanduser(raw))
            path = path if path.is_absolute() else Path(__file__).resolve().parent / path
            info = json.loads(path.read_text(encoding="utf-8"))
        if not firebase_admin._apps:
            firebase_admin.initialize_app(credentials.Certificate(info))
        self._fs = firestore
        self.db = firestore.client()

    def _where(self, col, field, value):
        from google.cloud.firestore_v1.base_query import FieldFilter
        return self.db.collection(col).where(filter=FieldFilter(field, "==", value))

    @staticmethod
    def _doc(snap):
        return {**snap.to_dict(), "id": snap.id} if snap.exists else None

    # users
    def get_user(self, uid):
        snap = self.db.collection("users").document(uid).get()
        return {**snap.to_dict(), "uid": uid} if snap.exists else None

    def create_user(self, uid, data):
        self.db.collection("users").document(uid).set(data)
        return {**data, "uid": uid}

    def update_user(self, uid, fields):
        self.db.collection("users").document(uid).update(fields)

    def list_users(self):
        return [{**s.to_dict(), "uid": s.id} for s in self.db.collection("users").limit(500).stream()]

    def find_user_by_email(self, email):
        snaps = list(self._where("users", "email", email).limit(1).stream())
        return {**snaps[0].to_dict(), "uid": snaps[0].id} if snaps else None

    # tickets
    def create_ticket(self, data):
        ref = self.db.collection("tickets").document()
        ref.set(data)
        return ref.id

    def get_ticket(self, tid):
        return self._doc(self.db.collection("tickets").document(tid).get())

    def update_ticket(self, tid, fields):
        self.db.collection("tickets").document(tid).update(fields)

    def increment_duplicates(self, tid, by=1):
        self.db.collection("tickets").document(tid).update({"duplicate_count": self._fs.Increment(by)})

    def tickets_with_status(self, status):
        return [self._doc(s) for s in self._where("tickets", "status", status).stream()]

    def users_with_push_token(self, token):
        from google.cloud.firestore_v1.base_query import FieldFilter
        q = self.db.collection("users").where(filter=FieldFilter("push_tokens", "array_contains", token))
        return [{**s.to_dict(), "uid": s.id} for s in q.stream()]

    def tickets_for_user(self, uid):
        return [self._doc(s) for s in self._where("tickets", "user_id", uid).stream()]

    def recent_tickets(self, limit):
        q = self.db.collection("tickets").order_by("created_at", direction="DESCENDING").limit(limit)
        return [self._doc(s) for s in q.stream()]

    def tickets_changed_since(self, since, limit=200):
        """Live queue: only tickets updated after 'since' are read (usually none or a few)."""
        from google.cloud.firestore_v1.base_query import FieldFilter
        q = (self.db.collection("tickets").where(filter=FieldFilter("updated_at", ">", since))
             .order_by("updated_at").limit(limit))
        return [self._doc(s) for s in q.stream()]

    def user_tickets_changed_since(self, uid, since):
        """Live list for one user. Uses the (user_id, updated_at) index from firestore.indexes.json;
        until that index is deployed, falls back to reading the user's tickets."""
        from google.cloud.firestore_v1.base_query import FieldFilter
        try:
            q = self._where("tickets", "user_id", uid).where(filter=FieldFilter("updated_at", ">", since))
            return [self._doc(s) for s in q.stream()]
        except Exception:  # FailedPrecondition: index not built yet
            return [t for t in self.tickets_for_user(uid) if t.get("updated_at", "") > since]

    # messages and audit
    def add_message(self, tid, data):
        self.db.collection("tickets").document(tid).collection("messages").add(data)

    def list_messages(self, tid, since=None):
        """All messages, or only those newer than 'since' (cheap polling: few document reads)."""
        from google.cloud.firestore_v1.base_query import FieldFilter
        q = self.db.collection("tickets").document(tid).collection("messages")
        if since:  # new or changed (e.g. deleted) messages
            q = q.where(filter=FieldFilter("updated_at", ">", since)).order_by("updated_at")
        else:
            q = q.order_by("created_at")
        items = [{**s.to_dict(), "id": s.id} for s in q.stream()]
        return sorted(items, key=lambda m: m["created_at"])

    def _message_ref(self, tid, mid):
        return self.db.collection("tickets").document(tid).collection("messages").document(mid)

    def get_message(self, tid, mid):
        return self._doc(self._message_ref(tid, mid).get())

    def update_message(self, tid, mid, fields):
        self._message_ref(tid, mid).update(fields)

    def hide_message(self, tid, mid, uid):
        self._message_ref(tid, mid).update({"hidden_for": self._fs.ArrayUnion([uid])})

    def add_audit(self, data):
        self.db.collection("audit_log").add(data)

    def list_audit(self, before=None, after=None, limit=50):
        from google.cloud.firestore_v1.base_query import FieldFilter
        q = self.db.collection("audit_log")
        if before:
            q = q.where(filter=FieldFilter("at", "<", before))
        if after:
            q = q.where(filter=FieldFilter("at", ">", after))
        q = q.order_by("at", direction="DESCENDING").limit(limit)
        return [{**s.to_dict(), "id": s.id} for s in q.stream()]

    # image attachments: one document each (bytes field, under Firestore's 1 MiB document limit)
    def add_attachment(self, data):
        ref = self.db.collection("attachments").document()
        ref.set(data)
        return ref.id

    def get_attachment(self, aid):
        return self._doc(self.db.collection("attachments").document(aid).get())

    def delete_attachment(self, aid):
        self.db.collection("attachments").document(aid).delete()

    def attachment_ids_for_ticket(self, tid):
        return [s.id for s in self._where("attachments", "ticket_id", tid).select(["ticket_id"]).stream()]

    def tickets_due_for_purge(self, now):
        from google.cloud.firestore_v1.base_query import FieldFilter
        q = self.db.collection("tickets").where(filter=FieldFilter("purge_after", "<=", now))
        return [self._doc(s) for s in q.stream()]

    def archived_tickets(self):
        from google.cloud.firestore_v1.base_query import FieldFilter
        q = self.db.collection("tickets").where(filter=FieldFilter("archived_at", ">", ""))  # null is left out
        return [self._doc(s) for s in q.stream()]

    def tickets_due_for_delete(self, now):
        from google.cloud.firestore_v1.base_query import FieldFilter
        q = self.db.collection("tickets").where(filter=FieldFilter("delete_after", "<=", now))
        return [self._doc(s) for s in q.stream()]

    def delete_ticket(self, tid):
        """Deletes the ticket and its messages (Firestore keeps sub-collections unless deleted one by one)."""
        ref = self.db.collection("tickets").document(tid)
        for m in ref.collection("messages").stream():
            m.reference.delete()
        ref.delete()


def make_repo(settings):
    return MemoryRepo() if settings.data_store == "memory" else FirestoreRepo(settings)
