# AMAYA security threat model

Last reviewed: 2026-12-01

This document describes how an attacker would try to break into the AMAYA POS, what earlier studies say about those attacks, which gaps the system had, and what now stops each one. It covers the hosted setup: the customer and portal sites on Vercel, the Express API and MySQL database on Railway, and the PayMongo webhook.

## 1. What we protect

| Asset | Why an attacker wants it | Where it lives |
|---|---|---|
| Ingredient inventory, unit costs and recipes | Business secrets: costing, suppliers, margins | MySQL `inventory_items`, `product_ingredients` |
| Sales, ledger and payroll records | Financial data; tampering hides theft | MySQL `orders`, `journal_entries`, payroll tables |
| Owner and cashier accounts | Full control of the store | MySQL `users` (bcrypt hashes) |
| GCash payment records | Payment fraud, fake "paid" orders | MySQL `payment_transactions` |
| Sign-in tokens (JWT) | Acting as the owner without a password | Browser session storage |

## 2. Trust boundaries

1. Browser to Vercel: Vercel serves static files only and stores none of the store's data.
2. Browser to the Railway API: this is the only way to reach the data. Apart from the public menu, the login screen, product images and the PayMongo webhook, every route needs a signed-in user with the right role.
3. API to MySQL: traffic stays on Railway's private network, which is WireGuard-encrypted. The database has no public TCP proxy and no domain.
4. PayMongo to the API: each webhook is signed with HMAC, and the API re-checks the payment with PayMongo before acting on it.

## 3. What earlier studies say

Stolen or guessed passwords are the most common way in. In the Verizon 2025 Data Breach Investigations Report, about 88% of breaches in the Basic Web Application Attacks pattern used stolen credentials, and brute force appeared in roughly 56% of them (Verizon DBIR 2025, Figure 56, as analysed by Shortridge). Ransomware was part of 88% of breaches at small and medium businesses.

The OWASP Top 10:2025 puts Broken Access Control first (A01) and Security Misconfiguration second (A02), up from fifth place. Authentication Failures (A07) and Security Logging and Alerting Failures (A09) are also on the list. For APIs in particular, the OWASP API Security Top 10 (2023) ranks Broken Object Level Authorization first, Broken Authentication second and Unrestricted Resource Consumption fourth.

NIST SP 800-63B-4, section 3.2.2, says failed sign-ins must be throttled per account. It caps consecutive failed attempts on one account at 100 and recommends waiting periods that grow after each failure.

On files, the OWASP File Upload Cheat Sheet warns that the Content-Type is chosen by the sender, so it has to be checked against the file's real signature (its magic bytes). Exports can carry attacks too. The OWASP Web Security Testing Guide describes CSV (formula) injection, CWE-1236, where a cell starting with `=`, `+`, `-`, `@`, a tab or a newline runs as a formula when the file is opened in Excel.

Several lab studies of Fail2ban (JUMIN 2025; Merkurius; KOMETS; and the IPS Fail2ban study, which also tested a WordPress login) found that blocking an address after a few failed logins stopped brute force. A Swedish comparative thesis (DiVA) found rule-based banning weaker against slow, spread-out attacks. For that reason AMAYA locks the targeted account as well as the address.

## 4. Attacks, gaps and counters

| # | Attack | How it is done | Gap before this review | Counter in AMAYA now |
|---|---|---|---|---|
| 1 | Password guessing on the owner | Try many passwords for username `admin` | Username is predictable; only a per-address limit of 10 tries / 15 min | Owner account locks after 5 wrong passwords (1, 5, 15, 30, 60 min, growing); every wrong password is a strike against the address |
| 2 | Password spraying | One common password tried against many accounts | Cashier login checks one guess against every cashier | Each wrong login is a strike; 10 strikes in 15 min blocks the address |
| 3 | Distributed guessing (botnet) | Spread guesses over many addresses | Limits were per address only | Account lock applies from every address (NIST 800-63B 3.2.2) |
| 4 | Reconnaissance scanning | Request `/.env`, `/.git/config`, `/wp-admin`, `*.php` | Answered 404 forever, scanning cost nothing | First probe blocks the address immediately |
| 5 | SQL injection | `' or 1=1 --`, `UNION SELECT` in parameters | None: all queries are parameterized | Still parameterized; injection payloads in the URL also block the sender |
| 6 | Cross-site scripting (XSS) | Inject a script that steals the session token | No Content-Security-Policy on the sites | Strict CSP (scripts only from the site itself), React escaping, `nosniff` |
| 7 | Forged sign-in token | Hand-made JWT claiming `role: admin` | Rejected, but not noticed | Signature, issuer, audience and token version are verified; each forged token is a strike and is logged |
| 8 | Broken access control | Cashier calls owner-only API routes, or reads costs | Role checks existed; attempts left no trace | Role checks on every route; cost fields hidden from cashiers; every refused owner-only action is logged |
| 9 | Malicious file upload | Upload HTML or a script labelled as `image/png` | Only the declared type was checked | SVG refused; size capped; the real file signature must match the declared type, on upload and again before an image is served |
| 10 | Data theft through exports | Download reports in bulk; booby-trapped cells | Admin-only and rate-limited, but not audited | Exports stay owner-only and rate-limited, formula cells are neutralized, each download is logged with who and where, and files are not cached |
| 11 | Flooding / denial of service | Thousands of requests per minute | Limits only on login and a few routes | 1,500 requests per 5 min per address across the API; over-limit requests are strikes; body size capped |
| 12 | Clickjacking | Load the portal in a hidden frame | No frame protection on Vercel | `X-Frame-Options: DENY` and `frame-ancestors 'none'` |
| 13 | Fake payment confirmation | Post a fake "paid" webhook | None: HMAC check and re-fetch from PayMongo already | Unchanged |
| 14 | Direct database attack | Connect to MySQL from the internet | None: private network only | Unchanged; production refuses `root` or an empty DB password |
| 15 | Leaked backups or secrets | Read dumps or `.env` from GitHub | Older test dumps were committed to history | Whole `database/backups/` folder and `.env` are ignored |
| 16 | Vulnerable libraries | Exploit a known bug in a dependency | `react-router` had 3 advisories | Updated; `npm audit` reports 0 production vulnerabilities |

## 5. How the automatic block works

Each suspicious action gives the sender's address strikes. Ten strikes inside 15 minutes block the address.

| Action | Strikes |
|---|---|
| Probe for secret files, attack payload in the URL, or a known hacking tool (sqlmap, nikto, nmap, hydra and others) | 10 (instant block) |
| Forged or tampered sign-in token (each distinct token counts once) | 2 |
| Request refused by a rate limit | 2 |
| Wrong password at sign-in or Switch Cashier | 1 |
| Request for a page outside the API's real sections | 1 |

Each new block for the same address lasts longer than the last: 30 minutes, 2 hours, 12 hours, 1 day, then 7 days. Blocks are saved in `security_ip_blocks` and reloaded every minute, so they survive a restart. Every automatic block sends the owner a notification and shows up in Settings > Security, where the owner can lift it or block an address by hand for anything from 1 hour to permanently.

Some addresses are never blocked: the server itself, private store-network addresses (so the shop's own Wi-Fi cannot lock out its cashiers), and anything listed in `IP_ALLOWLIST`. Normal use does not add strikes either. A missing page under a real API section (which happens when the portal is newer than the server) is not counted, an expired token is not counted, and a stale token that a browser keeps sending counts only once.

The `security_events` table keeps 90 days of sign-ins, failed passwords, account locks, attacks, blocks, refused owner-only actions and data exports.

## 6. Operating it

- Set `IP_ALLOWLIST` on Railway to the store's public internet address (comma-separated; CIDR ranges allowed) so the shop can never be blocked.
- If something goes wrong, `IP_GUARD=off` turns blocking off at once while still logging events.
- To unblock someone: Settings > Security > Blocked addresses > Unblock.
- Check Settings > Security weekly. Many "Wrong password" or "Signed in" entries from an unknown address mean someone has, or is guessing, a password.

## 7. Remaining risks and next steps

1. The owner account has no second factor. Since stolen passwords cause most breaches, a one-time code (TOTP) for the admin account would remove most of the remaining risk.
2. Whoever controls the GitHub, Railway and Vercel accounts controls the data, so two-factor sign-in should be on for all three.
3. Account locks are kept in memory and reset when the API restarts. Address blocks are stored and do not.
4. The guard assumes one API instance, because strike counts are kept per process. Running several Railway replicas would need a shared store such as Redis.
5. Address blocking cannot stop a large botnet or an attacker rotating IPv6 addresses. A CDN firewall in front of the API (for example Cloudflare) would handle that.
6. Railway's free plan has no scheduled database backups. The store should upgrade or export the database regularly to a safe place outside the project.
7. The minimum cashier password is 6 characters. Because cashiers sign in by password alone, a new password that matches another cashier's is refused, which tells the owner that it is already in use.

## 8. Verification

- `tests/securityGuard.test.js`: 7 tests covering probe detection (and no false alarms on normal portal URLs), never-blocked addresses, instant and threshold blocks, growing block lengths, forged-token counting and account locks.
- `tests/phase2Hardening.test.js`: disguised uploads (HTML or JPEG labelled as PNG) are refused.
- A live simulation against the real server passed all 12 scenarios: secret-file probe, SQL injection, sqlmap, owner lock after 5 wrong passwords, the lock holding from a second address, password spraying, forged tokens, a stale token not blocking, hidden-page scanning, deploy skew not blocking, a LAN device never blocked, and 30 normal menu loads untouched.

## References

- Verizon, 2025 Data Breach Investigations Report, SMB snapshot: https://www.verizon.com/business/resources/infographics/2025-dbir-smb-snapshot.pdf
- K. Shortridge, analysis of the 2025 DBIR: https://kellyshortridge.com/blog/posts/shortridge-makes-sense-of-verizon-dbir-2025/
- OWASP Top 10:2025: https://top10.owasp.org/2025/0x00_2025-Introduction/
- OWASP API Security Top 10 (2023): https://owasp.org/API-Security/editions/2023/en/0x11-t10/
- NIST SP 800-63B-4, Digital Identity Guidelines: https://pages.nist.gov/800-63-4/sp800-63b.html
- OWASP File Upload Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html
- OWASP WSTG, CSV Injection: https://wstg.owasp.org/latest/4-Web_Application_Security_Testing/07-Injection/21-CSV_Injection/
- Pengujian Fail2Ban sebagai Mekanisme Pertahanan terhadap Serangan Brute Force (JUMIN, 2025): https://ejournal.sisfokomtek.org/index.php/jumin/article/view/7891
- Analisis Keamanan Layanan SSH terhadap Brute Force Attack (Merkurius): https://journal.arteii.or.id/index.php/Merkurius/article/view/949
- Implementation of IPS Fail2ban on Server for DDoS and Brute Force Attacks: https://www.researchgate.net/publication/373087411
- Detection of SSH Brute-Force Attacks Using Machine Learning: A Comparative Study with Fail2Ban and PAM Tally2 (DiVA): https://www.diva-portal.org/smash/get/diva2:1981478/FULLTEXT01.pdf
- Railway security documentation: https://docs.railway.com/enterprise/security
- Vercel security headers: https://vercel.com/docs/cdn-security/security-headers
