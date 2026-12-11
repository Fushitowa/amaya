// bcrypt for Amaya Desktop.
//
// A direct port of the algorithm in bcryptjs, the library the Node API uses, so hashes made by
// either side verify on the other. bcryptjs licence:
//
//   Copyright (c) 2012 Nevins Bartolomeo, (c) 2012 Shane Girish, (c) 2025 Daniel Wirtz.
//   Redistribution and use in source and binary forms, with or without modification, are
//   permitted provided that the following conditions are met: 1. Redistributions of source code
//   must retain the above copyright notice, this list of conditions and the following disclaimer.
//   2. Redistributions in binary form must reproduce the above copyright notice, this list of
//   conditions and the following disclaimer in the documentation and/or other materials provided
//   with the distribution. 3. The name of the author may not be used to endorse or promote
//   products derived from this software without specific prior written permission.
//   THIS SOFTWARE IS PROVIDED BY THE AUTHOR "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES ARE
//   DISCLAIMED. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY DAMAGES ARISING IN ANY WAY OUT OF
//   THE USE OF THIS SOFTWARE.

#include "Bcrypt.h"
#include "BcryptTables.h"

#include <QRandomGenerator>

#include <array>
#include <cstdint>
#include <vector>

namespace amaya::bcrypt {
namespace {

constexpr int kSaltLen = 16;
constexpr int kRounds = 16;
constexpr std::array<std::uint32_t, 6> kCipherText = {
    0x4f727068, 0x65616e42, 0x65686f6c, 0x64657253, 0x63727944, 0x6f756274, // "OrpheanBeholderScryDoubt"
};

const char kBase64Code[] = "./ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

int base64Index(char c) {
    if (c == '.') return 0;
    if (c == '/') return 1;
    if (c >= 'A' && c <= 'Z') return c - 'A' + 2;
    if (c >= 'a' && c <= 'z') return c - 'a' + 28;
    if (c >= '0' && c <= '9') return c - '0' + 54;
    return -1;
}

QByteArray base64Encode(const std::uint8_t* bytes, int len) {
    QByteArray out;
    int off = 0;
    while (off < len) {
        int c1 = bytes[off++];
        out.append(kBase64Code[(c1 >> 2) & 0x3f]);
        c1 = (c1 & 0x03) << 4;
        if (off >= len) { out.append(kBase64Code[c1 & 0x3f]); break; }
        int c2 = bytes[off++];
        c1 |= (c2 >> 4) & 0x0f;
        out.append(kBase64Code[c1 & 0x3f]);
        c1 = (c2 & 0x0f) << 2;
        if (off >= len) { out.append(kBase64Code[c1 & 0x3f]); break; }
        c2 = bytes[off++];
        c1 |= (c2 >> 6) & 0x03;
        out.append(kBase64Code[c1 & 0x3f]);
        out.append(kBase64Code[c2 & 0x3f]);
    }
    return out;
}

std::vector<std::uint8_t> base64Decode(const QByteArray& s, int maxLen) {
    std::vector<std::uint8_t> out;
    int off = 0;
    const int slen = static_cast<int>(s.size());
    while (off < slen - 1 && static_cast<int>(out.size()) < maxLen) {
        const int c1 = base64Index(s[off++]);
        const int c2 = base64Index(s[off++]);
        if (c1 == -1 || c2 == -1) break;
        out.push_back(static_cast<std::uint8_t>((c1 << 2) | ((c2 & 0x30) >> 4)));
        if (static_cast<int>(out.size()) >= maxLen || off >= slen) break;
        const int c3 = base64Index(s[off++]);
        if (c3 == -1) break;
        out.push_back(static_cast<std::uint8_t>(((c2 & 0x0f) << 4) | ((c3 & 0x3c) >> 2)));
        if (static_cast<int>(out.size()) >= maxLen || off >= slen) break;
        const int c4 = base64Index(s[off++]);
        if (c4 == -1) break;
        out.push_back(static_cast<std::uint8_t>(((c3 & 0x03) << 6) | c4));
    }
    return out;
}

struct State {
    std::array<std::uint32_t, 18> P;
    std::array<std::uint32_t, 1024> S;
};

inline std::uint32_t feistel(const State& st, std::uint32_t x) {
    std::uint32_t n = st.S[x >> 24];
    n += st.S[0x100 | ((x >> 16) & 0xff)];
    n ^= st.S[0x200 | ((x >> 8) & 0xff)];
    n += st.S[0x300 | (x & 0xff)];
    return n;
}

void encipher(const State& st, std::uint32_t& left, std::uint32_t& right) {
    std::uint32_t l = left ^ st.P[0];
    std::uint32_t r = right;
    for (int i = 1; i <= kRounds; i += 2) {
        r ^= feistel(st, l) ^ st.P[i];
        l ^= feistel(st, r) ^ st.P[i + 1];
    }
    left = r ^ st.P[kRounds + 1];
    right = l;
}

std::uint32_t streamToWord(const std::vector<std::uint8_t>& data, std::size_t& off) {
    std::uint32_t word = 0;
    for (int i = 0; i < 4; ++i) {
        word = (word << 8) | data[off];
        off = (off + 1) % data.size();
    }
    return word;
}

void expandKey(State& st, const std::vector<std::uint8_t>& key) {
    std::size_t off = 0;
    for (auto& p : st.P) p ^= streamToWord(key, off);
    std::uint32_t l = 0, r = 0;
    for (std::size_t i = 0; i < st.P.size(); i += 2) { encipher(st, l, r); st.P[i] = l; st.P[i + 1] = r; }
    for (std::size_t i = 0; i < st.S.size(); i += 2) { encipher(st, l, r); st.S[i] = l; st.S[i + 1] = r; }
}

void expandKeyWithSalt(State& st, const std::vector<std::uint8_t>& salt, const std::vector<std::uint8_t>& key) {
    std::size_t keyOff = 0;
    for (auto& p : st.P) p ^= streamToWord(key, keyOff);
    std::size_t saltOff = 0;
    std::uint32_t l = 0, r = 0;
    for (std::size_t i = 0; i < st.P.size(); i += 2) {
        l ^= streamToWord(salt, saltOff);
        r ^= streamToWord(salt, saltOff);
        encipher(st, l, r);
        st.P[i] = l; st.P[i + 1] = r;
    }
    for (std::size_t i = 0; i < st.S.size(); i += 2) {
        l ^= streamToWord(salt, saltOff);
        r ^= streamToWord(salt, saltOff);
        encipher(st, l, r);
        st.S[i] = l; st.S[i + 1] = r;
    }
}

std::array<std::uint8_t, 24> cryptRaw(const std::vector<std::uint8_t>& password, const std::vector<std::uint8_t>& salt, int logRounds) {
    State st;
    std::copy(std::begin(bcrypt_tables::P_ORIG), std::end(bcrypt_tables::P_ORIG), st.P.begin());
    std::copy(std::begin(bcrypt_tables::S_ORIG), std::end(bcrypt_tables::S_ORIG), st.S.begin());

    expandKeyWithSalt(st, salt, password);
    const std::uint64_t rounds = std::uint64_t{1} << logRounds;
    for (std::uint64_t i = 0; i < rounds; ++i) {
        expandKey(st, password);
        expandKey(st, salt);
    }

    std::array<std::uint32_t, 6> cdata = kCipherText;
    for (int i = 0; i < 64; ++i)
        for (std::size_t j = 0; j < cdata.size(); j += 2) encipher(st, cdata[j], cdata[j + 1]);

    std::array<std::uint8_t, 24> out{};
    for (std::size_t i = 0; i < cdata.size(); ++i) {
        out[i * 4] = static_cast<std::uint8_t>(cdata[i] >> 24);
        out[i * 4 + 1] = static_cast<std::uint8_t>(cdata[i] >> 16);
        out[i * 4 + 2] = static_cast<std::uint8_t>(cdata[i] >> 8);
        out[i * 4 + 3] = static_cast<std::uint8_t>(cdata[i]);
    }
    return out;
}

bool constantTimeEquals(const QByteArray& a, const QByteArray& b) {
    if (a.size() != b.size()) return false;
    unsigned char diff = 0;
    for (qsizetype i = 0; i < a.size(); ++i) diff |= static_cast<unsigned char>(a[i] ^ b[i]);
    return diff == 0;
}

} // namespace

bool isWithinLimit(const QString& password) {
    return password.toUtf8().size() <= kMaxPasswordBytes;
}

QString hashWithSalt(const QString& password, const QString& saltString, bool* ok) {
    if (ok) *ok = false;
    const QByteArray salt = saltString.toLatin1();
    if (salt.size() < 7 || salt[0] != '$' || salt[1] != '2') return {};

    char minor = 0;
    int offset = 3;
    if (salt[2] != '$') {
        minor = salt[2];
        if ((minor != 'a' && minor != 'b' && minor != 'y') || salt[3] != '$') return {};
        offset = 4;
    }
    if (salt.size() < offset + 3 + 22 || salt[offset + 2] != '$') return {};
    const char d1 = salt[offset], d2 = salt[offset + 1];
    if (d1 < '0' || d1 > '9' || d2 < '0' || d2 > '9') return {};
    const int logRounds = (d1 - '0') * 10 + (d2 - '0');
    if (logRounds < 4 || logRounds > 31) return {};

    const std::vector<std::uint8_t> saltBytes = base64Decode(salt.mid(offset + 3, 22), kSaltLen);
    if (static_cast<int>(saltBytes.size()) != kSaltLen) return {};

    QByteArray pw = password.toUtf8();
    if (minor >= 'a') pw.append('\0');
    std::vector<std::uint8_t> pwBytes(pw.begin(), pw.end());
    if (pwBytes.empty()) pwBytes.push_back(0); // "$2$" with an empty password: avoid modulo by zero

    const auto raw = cryptRaw(pwBytes, saltBytes, logRounds);

    QByteArray out("$2");
    if (minor) out.append(minor);
    out.append('$');
    out.append(QByteArray::number(logRounds).rightJustified(2, '0'));
    out.append('$');
    out.append(base64Encode(saltBytes.data(), kSaltLen));
    out.append(base64Encode(raw.data(), static_cast<int>(raw.size()) - 1));
    if (ok) *ok = true;
    return QString::fromLatin1(out);
}

QString hash(const QString& password, int cost) {
    std::array<std::uint8_t, kSaltLen> salt{};
    auto* rng = QRandomGenerator::system();
    for (auto& b : salt) b = static_cast<std::uint8_t>(rng->bounded(256));
    QByteArray prefix("$2b$");
    prefix.append(QByteArray::number(cost).rightJustified(2, '0'));
    prefix.append('$');
    prefix.append(base64Encode(salt.data(), kSaltLen));
    return hashWithSalt(password, QString::fromLatin1(prefix));
}

bool verify(const QString& password, const QString& storedHash) {
    if (storedHash.size() < 60) return false;
    bool ok = false;
    const QString computed = hashWithSalt(password, storedHash.left(29), &ok);
    return ok && constantTimeEquals(computed.toLatin1(), storedHash.toLatin1());
}

} // namespace amaya::bcrypt
