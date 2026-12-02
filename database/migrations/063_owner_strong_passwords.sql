-- Replaces the starting password of the three owner accounts with long random ones.
-- Only accounts that still have the starting password are touched, so a password an owner
-- chose later is never overwritten. Sessions signed in with the old password are signed out.

UPDATE users SET password_hash = '$2b$12$miyg97I/HpebXX/NoIU7heAgCI1pRyPVaeAOeUVBqMSpUI54rixHi', token_version = token_version + 1
 WHERE role = 'admin' AND LOWER(username) = 'dex'
   AND password_hash = '$2b$12$qv.22s9KQ.QFL5WRZU1wIuGlGPTMwjwqTks1aykfcZbFCiPnTF7TO';

UPDATE users SET password_hash = '$2b$12$/D6a.v.d1ZPDOkk9drWZvugYso9cUAlo5fs/pcWaV7IanS21rkqha', token_version = token_version + 1
 WHERE role = 'admin' AND LOWER(username) = 'markie'
   AND password_hash = '$2b$12$qv.22s9KQ.QFL5WRZU1wIuGlGPTMwjwqTks1aykfcZbFCiPnTF7TO';

UPDATE users SET password_hash = '$2b$12$QumdANbO2AEjMMA.Ccuj1uFKSZgqdIJibUb.SGOTNWNk.eNpgoDT2', token_version = token_version + 1
 WHERE role = 'admin' AND LOWER(username) = 'amaya'
   AND password_hash = '$2b$12$qv.22s9KQ.QFL5WRZU1wIuGlGPTMwjwqTks1aykfcZbFCiPnTF7TO';
