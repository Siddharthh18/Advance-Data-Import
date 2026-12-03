# Deploy on an Ubuntu server (end‑to‑end)

This runs the app on your own Ubuntu VPS behind Nginx with HTTPS. Supabase stays
hosted (your database/auth live there — nothing to install for that). Copy‑paste
the blocks in order. Replace `yourdomain.com` and `USER` with your real values.

> Time: ~20–30 min. You need: an Ubuntu 22.04/24.04 server with sudo + a public IP,
> a **domain name** pointed at that IP (an `A` record — required for Google login
> to work over HTTPS), your Supabase keys, and your Anthropic API key.

---

## 0. Point your domain at the server

In your DNS provider, add an **A record**: `yourdomain.com → <server public IP>`.
Give it a few minutes to propagate. (Check with `ping yourdomain.com`.)

---

## 1. Connect and update the server

```bash
ssh USER@<server-ip>
sudo apt update && sudo apt upgrade -y
sudo apt install -y unzip
```

## 2. Firewall

```bash
sudo apt install -y ufw
sudo ufw allow OpenSSH
sudo ufw allow 80
sudo ufw allow 443
sudo ufw --force enable
```

## 3. Install Node.js 20 LTS

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
node -v && npm -v        # expect v20.x
```

## 4. Get the project onto the server

**From your laptop** (where the zip is):

```bash
scp advanced-data-import.zip USER@<server-ip>:/home/USER/
```

**Back on the server:**

```bash
cd ~
unzip advanced-data-import.zip
cd advanced-data-import
```

*(If you keep the code in Git instead, `git clone <repo>` and `cd` into it.)*

## 5. Create the production `.env.local`

```bash
nano .env.local
```

Paste this and fill in your real values, then save (Ctrl+O, Enter, Ctrl+X):

```
NEXT_PUBLIC_SUPABASE_URL=https://YOUR-PROJECT.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=YOUR-ANON-KEY
SUPABASE_SERVICE_ROLE_KEY=YOUR-SERVICE-ROLE-SECRET
ANTHROPIC_API_KEY=sk-ant-xxxx
ANTHROPIC_MODEL=claude-haiku-5-5
NEXT_PUBLIC_SITE_URL=https://yourdomain.com
```

Lock it down so only you can read it:

```bash
chmod 600 .env.local
```

> The `NEXT_PUBLIC_*` values are baked in at build time, so `.env.local` must exist
> **before** the build in the next step. `NEXT_PUBLIC_SITE_URL` must be your real
> `https://` domain.

## 6. Install dependencies and build

```bash
npm install
npm run build
```

## 7. Keep it running with PM2

PM2 restarts the app if it crashes and on server reboot.

```bash
sudo npm install -g pm2
pm2 start npm --name data-import -- start
pm2 save
pm2 startup        # <-- run the exact command it prints back
```

The app is now live on `http://127.0.0.1:3000` on the server. Check it:

```bash
curl -I http://127.0.0.1:3000      # expect HTTP/1.1 200 or 307
pm2 logs data-import --lines 20     # see logs
```

## 8. Put Nginx in front (domain → app)

```bash
sudo apt install -y nginx
sudo nano /etc/nginx/sites-available/data-import
```

Paste (change `yourdomain.com`):

```nginx
server {
    listen 80;
    server_name yourdomain.com;

    # allow large spreadsheet uploads
    client_max_body_size 50M;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;

        # allow long imports/exports to finish
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
```

Enable it and reload:

```bash
sudo ln -s /etc/nginx/sites-available/data-import /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default      # remove the default page
sudo nginx -t                                    # test config
sudo systemctl reload nginx
```

Now `http://yourdomain.com` should load the app.

## 9. Add HTTPS (free, auto‑renewing)

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d yourdomain.com
```

Answer the prompts (enter an email, agree) and choose **redirect** (force HTTPS).
Certbot rewrites the Nginx config for TLS and sets up auto‑renewal. Test renewal:

```bash
sudo certbot renew --dry-run
```

Your site is now at **https://yourdomain.com**.

## 10. Point Supabase + Google at the live URL

**Supabase Dashboard → Authentication → URL Configuration:**
- **Site URL:** `https://yourdomain.com`
- **Redirect URLs:** add `https://yourdomain.com/**`

**Google Cloud → your OAuth client:** no change needed — the authorized redirect URI
stays the Supabase callback `https://<your-ref>.supabase.co/auth/v1/callback`.

**Database:** if you haven't already, run `supabase/schema.sql` then
`supabase/update.sql` in the Supabase SQL Editor.

Open **https://yourdomain.com**, sign in with Google, and you're live. 🎉

---

## Updating the app later

```bash
cd ~/advanced-data-import
# replace the changed files (scp a new zip and unzip over, or `git pull`)
npm install
npm run build
pm2 restart data-import
```

## Handy commands

```bash
pm2 status                  # is it running?
pm2 logs data-import        # live logs
pm2 restart data-import     # restart after a change
sudo systemctl reload nginx # after editing Nginx
```

## Notes & gotchas

- **Big imports work here.** Unlike serverless (Vercel), a VPS has no function
  time limit, so large Google Sheet imports and CSV exports run to completion.
  The Nginx `client_max_body_size 50M` + `proxy_read_timeout 300s` above cover it.
- **RAM:** parsing/importing very large files server‑side needs memory. Use a box
  with **2 GB+** RAM (4 GB if you routinely import 100k‑row files).
- **Secrets:** `SUPABASE_SERVICE_ROLE_KEY` and `ANTHROPIC_API_KEY` live only in
  `.env.local` on the server (chmod 600). They are never sent to the browser.
- **Self‑hosting Supabase too** (optional, advanced): you can run Supabase via
  Docker on the same or another server, but it's a separate, heavier setup. The
  managed Supabase cloud is simpler and is assumed here.
- **Costs:** the AI assistant uses `claude-haiku-5-5` with prompt caching, so token
  spend is tiny. Watch usage in the Anthropic Console if you want to confirm.
