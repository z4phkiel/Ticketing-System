"""Adds sample tickets for one user, run through the real AI triage, so the app has data to show.

Usage (from the backend folder, with the project's Python):
  .venv/Scripts/python scripts/seed_tickets.py <username>   add the samples as that user
  .venv/Scripts/python scripts/seed_tickets.py --delete     remove every sample ticket again
Sample tickets are marked sample=True, so --delete never touches real tickets.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import service  # noqa: E402
from ai_service import AIService  # noqa: E402
from config import Settings  # noqa: E402
from repo import FirestoreRepo  # noqa: E402

# One per category; most are covered by knowledge_base.md, so the AI can answer them directly
SAMPLES = [
    ("Forgot my password", "I forgot my password and can't sign in to my work account. How do I reset it?"),
    ("Printer not printing", "I sent a document to the office printer twice but nothing comes out. The printer is on and has paper."),
    ("Laptop very slow", "My laptop has become very slow over the last few days. Programs take ages to open."),
    ("How do I install software?", "Where can I install approved software like Zoom on my work computer?"),
    ("Second monitor not detected", "I plugged in a second monitor but the screen stays black and Windows doesn't show it."),
    ("Extra software licences", "Our team needs two more Adobe Acrobat Pro licences. Who approves the purchase and how is it charged?"),
    ("Projector for Friday meeting", "Could someone from IT help set up the projector in meeting room B on Friday at 9am?"),
    ("Lost office keycard", "I lost my building access keycard on the way to work. Who do I contact to get a replacement?"),
]

# Urgent ones (P4-P5): never auto-answered, they go straight to the top of the staff queue
URGENT = [
    ("Email down for the whole office", "Nobody in our office can send or receive email since 8am. About 40 people are affected and clients can't reach us."),
    ("Clicked a phishing link", "I clicked a link in an email about my mailbox being full and typed my password on the page. I think it was a scam."),
    ("Shared drive files deleted", "All the files in the Finance folder on the shared drive disappeared this morning, including this month's reports."),
    ("Laptop won't turn on", "My laptop shows no lights and won't power on, even when plugged in. I can't do any work today."),
]
SAMPLES += URGENT


def add(repo, settings, username):
    user = next((u for u in repo.list_users() if u.get("name") == username), None)
    if not user:
        sys.exit(f"No user named {username!r}.")
    ai = AIService(settings)
    for subject, body in SAMPLES:
        t = service.submit_ticket(repo, ai, settings, user, subject, body)
        repo.update_ticket(t["id"], {"sample": True})
        note = "  (AI unavailable: defaults used)" if t["ai"].get("error") else ""
        print(f"{t['status']:12} {t['category']:10} P{t['priority']}  {subject}{note}")


def delete(repo):
    from google.cloud.firestore_v1.base_query import FieldFilter
    tickets = list(repo.db.collection("tickets").where(filter=FieldFilter("sample", "==", True)).stream())
    for snap in tickets:
        for m in snap.reference.collection("messages").stream():
            m.reference.delete()
        for e in repo.db.collection("audit_log").where(filter=FieldFilter("ticket_id", "==", snap.id)).stream():
            e.reference.delete()
        snap.reference.delete()
    print(f"Deleted {len(tickets)} sample tickets with their messages and activity entries.")


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    settings = Settings.from_env()
    repo = FirestoreRepo(settings)
    delete(repo) if sys.argv[1] == "--delete" else add(repo, settings, sys.argv[1])


if __name__ == "__main__":
    main()
