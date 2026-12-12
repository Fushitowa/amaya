-- The "admin" owner account with the password "admin" (requested by Markie, 2026-12-12).
-- "admin" is a weak, well-known password. Change it from Settings after the first sign-in.
-- Creates the account if missing; if an old "admin" row exists it is switched back on with this password.

INSERT INTO users (username, display_name, password_hash, role, is_active, token_version)
SELECT 'admin', 'admin (admin)', '$2b$12$qv.22s9KQ.QFL5WRZU1wIuGlGPTMwjwqTks1aykfcZbFCiPnTF7TO', 'admin', 1, 1
 WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND LOWER(username) = 'admin');

UPDATE users
   SET password_hash = '$2b$12$qv.22s9KQ.QFL5WRZU1wIuGlGPTMwjwqTks1aykfcZbFCiPnTF7TO',
       display_name = 'admin (admin)', is_active = 1, token_version = token_version + 1
 WHERE role = 'admin' AND LOWER(username) = 'admin';
