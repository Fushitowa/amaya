# Deploying AMAYA online

Three pieces: **MySQL database** + **API (Express)** + **two Vercel sites** (customer and portal).
Nothing here copies your local recipes or data. A fresh database only gets empty tables, the default
account chart and the 9 menu category names.

## 0. Before anything goes online
- The GitHub repo `Fushitowa/amaya` is **public**. Make it **Private** (GitHub > Settings > Danger Zone).
- `docs/*.docx` (product and ingredient sheets) are tracked in git. Remove them from the repo if they hold real recipes:
  `git rm --cached docs/*.docx` and add `docs/*.docx` to `.gitignore`.
- `database/backups/*.sql|json` and `api/.env` are already ignored. Never commit them.
- Commit your pending work, then push.

## 1. Database
Local AMAYA runs on MariaDB (XAMPP). Prefer a MariaDB/MySQL host (Railway MySQL, Aiven, TiDB Cloud).
1. Create an empty database called `amaya`.
2. Create a **dedicated user** (the API refuses `root` or an empty password in production):
   ```sql
   CREATE USER 'amaya_app'@'%' IDENTIFIED BY '<long-random-password>';
   GRANT ALL PRIVILEGES ON amaya.* TO 'amaya_app'@'%';
   ```

## 2. API (Render or Railway)
- Root directory: `api` - Build: `npm install` - Start: `npm start`
- Environment variables:

| Name | Value |
|---|---|
| `NODE_ENV` | `production` |
| `TRUST_PROXY` | `1` |
| `DB_HOST` / `DB_PORT` / `DB_NAME` | from step 1 |
| `DB_USER` / `DB_PASSWORD` | the `amaya_app` user |
| `JWT_SECRET` | random, 32+ characters |
| `WEB_ORIGIN` | your two Vercel URLs, comma-separated (fill in after step 4) |

- Check `https://<api-host>/api/health` returns `status: ok`.

## 3. Create tables and first admin
In the API shell (or locally with the hosted DB values in a temporary `.env`):
```
npm run db:migrate
npm run user:create
```

## 4. Vercel (two projects from the same repo)
Both use the root `vercel.json` (page refresh fallback). Set per project:

| | Customer site | Portal site |
|---|---|---|
| Build command | `npm run build:customer` | `npm run build:portal` |
| Output directory | `dist/customer` | `dist/portal` |
| `VITE_API_URL` | `https://<api-host>/api` | `https://<api-host>/api` |
| `VITE_CUSTOMER_URL` | - | the customer site URL |

Then put both Vercel URLs into the API's `WEB_ORIGIN` and redeploy the API.

## 5. Test
Log in to the portal, add a menu item and recipe by hand, make a test order, open the receipt.
Turn on automatic database backups at your DB host.
