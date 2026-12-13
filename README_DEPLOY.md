# CYCLE IQ — Deployment Guide

Two parts to deploy:
1. **Frontend** → Vercel (the web scanner UI)
2. **Backend** → Render (the ml-service FastAPI server)

---

## PART 1 — Deploy ml-service backend to Render (FREE)

### Step 1 — Push ml-service to GitHub

1. Go to https://github.com and create a new repository called `cycleiq-ml-service`
2. Open PowerShell and run:

```powershell
cd "c:\Users\Lenovo\Documents\PathyaHealth 2\Project Test Strip Analyser\Project Test Strip Analyser\apps\ml-service"
git init
git add .
git commit -m "Initial ml-service"
git remote add origin https://github.com/YOUR_USERNAME/cycleiq-ml-service.git
git push -u origin main
```

### Step 2 — Deploy on Render

1. Go to https://render.com and sign up (free)
2. Click **New → Web Service**
3. Connect your GitHub account and select `cycleiq-ml-service`
4. Fill in these settings:

| Field | Value |
|---|---|
| Name | cycleiq-ml-service |
| Environment | Python 3 |
| Build Command | `pip install -r requirements.txt` |
| Start Command | `uvicorn app.main:app --host 0.0.0.0 --port $PORT` |
| Instance Type | Free |

5. Click **Create Web Service**
6. Wait ~3 minutes for it to build
7. Copy your URL — it looks like: `https://cycleiq-ml-service.onrender.com`

---

## PART 2 — Deploy frontend to Vercel

### Step 1 — Set your backend URL

Open `config.js` and set your Render URL:

```js
window.CYCLEIQ_API_URL = "https://cycleiq-ml-service.onrender.com";
```

### Step 2 — Copy assets into the web folder

Copy these files from scanner/assets into cycleiq-web/assets/:
- logo.png
- cassette_lh.png
- cassette_fsh.png

```powershell
Copy-Item "c:\Users\Lenovo\Documents\PathyaHealth 2\Sample code by Claude\scanner\assets\logo.png" "c:\Users\Lenovo\Documents\PathyaHealth 2\Sample code by Claude\cycleiq-web\assets\"
Copy-Item "c:\Users\Lenovo\Documents\PathyaHealth 2\Sample code by Claude\scanner\assets\cassette_lh.png" "c:\Users\Lenovo\Documents\PathyaHealth 2\Sample code by Claude\cycleiq-web\assets\"
Copy-Item "c:\Users\Lenovo\Documents\PathyaHealth 2\Sample code by Claude\scanner\assets\cassette_fsh.png" "c:\Users\Lenovo\Documents\PathyaHealth 2\Sample code by Claude\cycleiq-web\assets\"
```

### Step 3 — Push cycleiq-web to GitHub

1. Create a new repository called `cycleiq-web` on GitHub
2. Run:

```powershell
cd "c:\Users\Lenovo\Documents\PathyaHealth 2\Sample code by Claude\cycleiq-web"
git init
git add .
git commit -m "Initial web scanner"
git remote add origin https://github.com/YOUR_USERNAME/cycleiq-web.git
git push -u origin main
```

### Step 4 — Deploy on Vercel

1. Go to https://vercel.com and sign up (free)
2. Click **Add New → Project**
3. Import your `cycleiq-web` GitHub repository
4. Settings are auto-detected from vercel.json
5. Click **Deploy**
6. Your URL will be: `https://cycleiq-web.vercel.app`

---

## RESULT

- Users open `https://cycleiq-web.vercel.app` on any phone or desktop
- The page asks for camera permission
- They scan the test strip and get results
- Works on Android Chrome, iOS Safari, desktop Chrome/Firefox

---

## Updating the backend URL later

If your Render URL changes, just edit `config.js`:
```js
window.CYCLEIQ_API_URL = "https://new-url.onrender.com";
```
Then push to GitHub — Vercel redeploys automatically.

---

## Free tier limits

| Service | Free limit |
|---|---|
| Vercel | Unlimited static hosting |
| Render | 750 hours/month (spins down after 15 min idle) |

If the backend is sleeping (first request after idle), it takes ~30 seconds to wake up.
For production use, upgrade Render to a paid plan ($7/month) to avoid cold starts.
