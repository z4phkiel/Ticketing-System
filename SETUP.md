# Setup checklist

How to get a copy of AI Support Desk running. Tick each box in order.

## 1. Install the tools

- [ ] **Python 3.12 or newer** (python.org). On Windows the `py` command must work.
- [ ] **Node.js** (nodejs.org), only needed for the Firebase CLI.
- [ ] **Firebase CLI**: `npm install -g firebase-tools`, then `firebase login`.
- [ ] **Python packages**: `cd backend`, then `python -m venv .venv` and
      `.venv/Scripts/python -m pip install -r requirements.txt` (macOS/Linux: `.venv/bin/python`).
      `run.py` does this for you on its first run.

You do not need `npm install` in the project folder: the pages load Firebase from Google's CDN.

## 2. Create the Firebase project

Skip this section if the copy should share an existing Firebase project.

- [ ] Firebase console: **Add project**.
- [ ] **Build > Authentication > Sign-in method**: enable **Email/Password**.
- [ ] **Build > Firestore Database > Create database**: production mode. Pick the location once
      (it can't be changed), and put the same location in `firebase.json` under `firestore.location`.
- [ ] **Project settings > General > Your apps**: add a **Web app** and keep its config values for step 4.
- [ ] **Project settings > Service accounts > Generate new private key**: save the file as
      `backend/service-account.json`. It is a secret and git-ignored; never share or commit it.
- [ ] **Project settings > Cloud Messaging > Web Push certificates > Generate key pair**: keep the
      public key for step 4 (push notifications). Skip it and notifications stay off.
- [ ] Point the CLI at the project: `firebase use --add` (updates `.firebaserc`).

## 3. Get a Gemini API key

- [ ] Google AI Studio (aistudio.google.com) > **Get API key**. Keep it for step 4.

## 4. Create the three files that are not in the repository

These hold keys, so they are git-ignored on purpose.

- [ ] **`.env`** in the project root: copy `.env.example` to `.env` and fill in `gemini_key`.
      `FIREBASE_CREDENTIALS_JSON=service-account.json` can stay as it is.
- [ ] **`backend/service-account.json`**: the file downloaded in step 2, saved under this name.
      `backend/service-account.example.json` shows what it looks like (placeholder values only;
      the app can't use it).
- [ ] **`public/js/config.js`**: copy `public/js/config.example.js`, then fill in the web app config
      from step 2 and `VAPID_KEY` (Web Push public key). `API_BASE` stays as it is for now.

## 5. Deploy the database rules and index

- [ ] `firebase deploy --only firestore`. The index takes a few minutes to build; the app works meanwhile.

## 6. Run it locally

- [ ] Double-click **`run.py`** (or `py run.py`). It starts the API on port 8000 and the site on
      http://localhost:5000, and opens the browser.
- [ ] **Create account** in the app, then make yourself IT staff (sign in once first):
      `cd backend` and `.venv/Scripts/python scripts/make_admin.py you@example.com`.
      Further admins can be promoted in the app under **Users**.
- [ ] Optional: run the tests with `cd backend` and `.venv/Scripts/python -m pytest -q`.

## 7. Deploy online

**Backend (Render)**

- [ ] Push the project to GitHub (check that `.env`, `service-account.json` and `config.js` are not included).
- [ ] Render > **New > Web Service** from the repository:
      - Root Directory: `backend`
      - Build Command: `pip install -r requirements.txt`
      - Start Command: `gunicorn wsgi:app --timeout 60 --threads 8`
      - Instance Type: Free
      - Health Check Path (Advanced): `/api/health`
- [ ] **Secret Files**: add `service-account.json` with the file's contents.
- [ ] **Environment variables**:
      - `gemini_key`: your Gemini key
      - `FIREBASE_CREDENTIALS_JSON`: `/etc/secrets/service-account.json`
      - `FIREBASE_PROJECT_ID`: your Firebase project id
      - `FRONTEND_ORIGINS`: `https://<project-id>.web.app,https://<project-id>.firebaseapp.com`
- [ ] Wait for "Your service is live", then check `https://<service>.onrender.com/api/health`.
- [ ] Update `render.yaml` with your project id and site addresses if you use it as a Blueprint.

**Frontend (Firebase Hosting)**

- [ ] Put the Render address into `API_BASE` in `public/js/config.js`.
- [ ] `firebase deploy --only hosting`.
- [ ] Open `https://<project-id>.web.app` and sign in.

## 8. Check it works

- [ ] Submit a ticket as a user: the AI sorts it (or it goes to staff if Gemini is busy).
- [ ] As IT staff, the ticket appears in the queue and you can reply.
- [ ] Notifications: as a user, account menu > **Settings**, turn on **Ticket updates** (on iPhone, add the app to the Home
      Screen first). A test notification arrives.
- [ ] Install the app from the browser and check the offline page with the network off.

## When you change frontend files later

- [ ] Bump `SHELL` in `public/sw.js` (for example `shell-v26`) so installed copies update.
- [ ] If you change `icons/sprite.svg`, also bump `?v=` everywhere it appears (pages, `js/app.js`, `sw.js`).
