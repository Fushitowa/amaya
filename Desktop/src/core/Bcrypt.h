#pragma once

#include <QByteArray>
#include <QString>

namespace amaya::bcrypt {

// The API rejects passwords longer than this many UTF-8 bytes (bcrypt only reads the first 72).
inline constexpr int kMaxPasswordBytes = 72;

// The cost the API uses for every stored password (bcrypt.hash(password, 12)).
inline constexpr int kDefaultCost = 12;

// A valid hash that matches no password, used so a failed lookup takes as long as a real check.
// Same value the API uses (DUMMY_HASH in api/src/routes/auth.js).
inline constexpr const char* kDummyHash = "$2a$12$e8Y5t1hKq9w2N7vU4jF.peGzL5fXb9qW0K8r3Z7Y2x8U1c4m6V8qS";

bool isWithinLimit(const QString& password);

// Hashes with a fresh random salt. Output looks like "$2b$12$<22 salt chars><31 hash chars>".
QString hash(const QString& password, int cost = kDefaultCost);

// True when password matches the stored hash ($2a$, $2b$ or $2y$). Compares in constant time.
bool verify(const QString& password, const QString& storedHash);

// Exposed for tests: hashes with the salt (and cost) taken from an existing "$2x$NN$salt..." string.
QString hashWithSalt(const QString& password, const QString& saltString, bool* ok = nullptr);

} // namespace amaya::bcrypt
