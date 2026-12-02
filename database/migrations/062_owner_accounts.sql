-- The three owner (admin) accounts: dex, markie and amaya.
-- Every other admin row is switched off and its sessions are revoked. The rows are kept, not
-- deleted, because past orders and ledger entries still point at them. The API also refuses
-- any admin whose username is not on this list (api/src/utils/ownerAccounts.js).
-- The starting password for all three is "admin". Change it after the first sign-in.

INSERT INTO users (username, display_name, password_hash, role, is_active, token_version)
SELECT 'dex', 'dex (admin)', '$2b$12$qv.22s9KQ.QFL5WRZU1wIuGlGPTMwjwqTks1aykfcZbFCiPnTF7TO', 'admin', 1, 1
 WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND LOWER(username) = 'dex');

INSERT INTO users (username, display_name, password_hash, role, is_active, token_version)
SELECT 'markie', 'markie (admin)', '$2b$12$qv.22s9KQ.QFL5WRZU1wIuGlGPTMwjwqTks1aykfcZbFCiPnTF7TO', 'admin', 1, 1
 WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND LOWER(username) = 'markie');

INSERT INTO users (username, display_name, password_hash, role, is_active, token_version)
SELECT 'amaya', 'amaya (admin)', '$2b$12$qv.22s9KQ.QFL5WRZU1wIuGlGPTMwjwqTks1aykfcZbFCiPnTF7TO', 'admin', 1, 1
 WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND LOWER(username) = 'amaya');

UPDATE users
   SET is_active = 0, token_version = token_version + 1
 WHERE role = 'admin'
   AND LOWER(username) NOT IN ('dex', 'markie', 'amaya');
