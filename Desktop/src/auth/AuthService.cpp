#include "AuthService.h"

#include "../core/Bcrypt.h"
#include "../core/Database.h"

#include <QFuture>
#include <QLoggingCategory>
#include <QtConcurrent/QtConcurrentRun>

#include <cmath>

Q_LOGGING_CATEGORY(lcAuth, "amaya.auth")

namespace amaya {
namespace {

// Same limit the API applies to /api/auth/login in production: 10 tries per 15 minutes.
constexpr int kMaxAttempts = 10;
constexpr qint64 kAttemptWindowSecs = 15 * 60;
constexpr int kSessionCheckMs = 30 * 1000;

const QString kInvalid = QStringLiteral("Invalid username or password.");
const QString kDbDown = QStringLiteral("Can't reach the database. Make sure MySQL is running in XAMPP, then try again.");

QString cashierName(const Row& row) {
    const QString name = row.value(QStringLiteral("display_name")).toString().trimmed();
    return name.isEmpty() ? QStringLiteral("Cashier %1").arg(row.value(QStringLiteral("id")).toULongLong()) : name;
}

QString initialsOf(const QString& name) {
    const QStringList parts = name.simplified().split(u' ', Qt::SkipEmptyParts);
    if (parts.isEmpty()) return QStringLiteral("?");
    if (parts.size() == 1) return parts.first().left(2).toUpper();
    return (parts.first().left(1) + parts.last().left(1)).toUpper();
}

const char* kStaffColumns = "SELECT id, username, display_name, password_hash, role, is_active FROM users ";

} // namespace

AuthService::AuthService(QObject* parent) : QObject(parent) {
    m_sessionTimer.setInterval(kSessionCheckMs);
    connect(&m_sessionTimer, &QTimer::timeout, this, &AuthService::checkSession);
}

void AuthService::setBusy(bool busy) {
    if (m_busy == busy) return;
    m_busy = busy;
    emit busyChanged();
}

void AuthService::setErrorText(const QString& text) {
    if (m_errorText == text) return;
    m_errorText = text;
    emit errorTextChanged();
}

void AuthService::setNoticeText(const QString& text) {
    if (m_noticeText == text) return;
    m_noticeText = text;
    emit noticeTextChanged();
}

void AuthService::clearMessages() {
    setErrorText({});
    setNoticeText({});
}

void AuthService::refreshCashierTiles() {
    QtConcurrent::run([]() -> QVariantList {
        QVariantList tiles;
        try {
            const Rows rows = Db::forThisThread().query(QStringLiteral(
                "SELECT id, display_name FROM users WHERE role = 'staff' AND is_active = 1 ORDER BY display_name, id"));
            for (const Row& row : rows) {
                const QString name = cashierName(row);
                tiles.append(QVariantMap{
                    {QStringLiteral("id"), row.value(QStringLiteral("id")).toULongLong()},
                    {QStringLiteral("name"), name},
                    {QStringLiteral("initials"), initialsOf(name)},
                });
            }
        } catch (const DbError& error) {
            // The plain username form still works without tiles.
            qCWarning(lcAuth) << "Loading cashier tiles failed:" << error.message();
        }
        return tiles;
    }).then(this, [this](const QVariantList& tiles) {
        m_cashierTiles = tiles;
        emit cashierTilesChanged();
    });
}

bool AuthService::takeRateLimitSlot() {
    const QDateTime now = QDateTime::currentDateTimeUtc();
    while (!m_attempts.isEmpty() && m_attempts.head().secsTo(now) >= kAttemptWindowSecs) m_attempts.dequeue();
    if (m_attempts.size() >= kMaxAttempts) {
        const qint64 waitSecs = kAttemptWindowSecs - m_attempts.head().secsTo(now);
        const int minutes = std::max(1, static_cast<int>(std::ceil(waitSecs / 60.0)));
        setErrorText(QStringLiteral("Too many sign-in attempts. Wait %1 %2, then try again.")
                         .arg(minutes)
                         .arg(minutes == 1 ? QStringLiteral("minute") : QStringLiteral("minutes")));
        return false;
    }
    m_attempts.enqueue(now);
    return true;
}

void AuthService::signIn(const QString& username, const QString& password) {
    startSignIn(username, password, 0);
}

void AuthService::signInCashier(qulonglong cashierId, const QString& password) {
    startSignIn(QStringLiteral("staff"), password, cashierId);
}

void AuthService::startSignIn(const QString& username, const QString& password, qulonglong cashierId) {
    if (m_busy) return;
    setNoticeText({});
    if (username.trimmed().isEmpty() || password.isEmpty()) {
        setErrorText(cashierId ? QStringLiteral("Enter your password.") : QStringLiteral("Enter your username and password."));
        return;
    }
    if (!bcrypt::isWithinLimit(password)) {
        setErrorText(QStringLiteral("Password must not exceed 72 bytes."));
        return;
    }
    if (!takeRateLimitSlot()) return;

    setErrorText({});
    setBusy(true);
    QtConcurrent::run(&AuthService::authenticate, username.trimmed(), password, cashierId)
        .then(this, [this](const Attempt& attempt) { finishSignIn(attempt); });
}

AuthService::Attempt AuthService::authenticate(const QString& username, const QString& password, qulonglong cashierId) {
    Attempt result;
    try {
        Db& db = Db::forThisThread();
        const QString clean = username.toLower();
        Row matched;

        if (clean == QLatin1String("staff")) {
            if (cashierId != 0) {
                const Row target = db.queryOne(QString::fromLatin1(kStaffColumns) +
                    QStringLiteral("WHERE id = ? AND role = 'staff' AND is_active = 1 LIMIT 1"), {cashierId});
                const QString hash = target.isEmpty() ? QString::fromLatin1(bcrypt::kDummyHash) : target.value(QStringLiteral("password_hash")).toString();
                if (bcrypt::verify(password, hash) && !target.isEmpty()) matched = target;
            } else {
                const Rows staff = db.query(QString::fromLatin1(kStaffColumns) +
                    QStringLiteral("WHERE role = 'staff' AND is_active = 1 ORDER BY id ASC"));
                for (const Row& row : staff) {
                    if (bcrypt::verify(password, row.value(QStringLiteral("password_hash")).toString())) {
                        matched = row;
                        break;
                    }
                }
                if (matched.isEmpty()) bcrypt::verify(password, QString::fromLatin1(bcrypt::kDummyHash));
            }
        } else if (clean == QLatin1String("admin")) {
            const Row admin = db.queryOne(QString::fromLatin1(kStaffColumns) +
                QStringLiteral("WHERE role = 'admin' AND is_active = 1 LIMIT 1"));
            const QString hash = admin.isEmpty() ? QString::fromLatin1(bcrypt::kDummyHash) : admin.value(QStringLiteral("password_hash")).toString();
            if (bcrypt::verify(password, hash) && !admin.isEmpty()) matched = admin;
        } else {
            const Row user = db.queryOne(QString::fromLatin1(kStaffColumns) +
                QStringLiteral("WHERE (LOWER(username) = ? OR LOWER(display_name) = ?) LIMIT 1"), {clean, clean});
            const QString hash = user.isEmpty() ? QString::fromLatin1(bcrypt::kDummyHash) : user.value(QStringLiteral("password_hash")).toString();
            const bool passwordOk = bcrypt::verify(password, hash);
            if (!user.isEmpty() && user.value(QStringLiteral("is_active")).toLongLong() == 1 && passwordOk) matched = user;
        }

        if (matched.isEmpty()) {
            result.error = kInvalid;
            return result;
        }
        result.ok = true;
        result.id = matched.value(QStringLiteral("id")).toULongLong();
        result.role = matched.value(QStringLiteral("role")).toString();
        result.passwordHash = matched.value(QStringLiteral("password_hash")).toString();
        const QString name = matched.value(QStringLiteral("display_name")).toString().trimmed();
        result.displayName = !name.isEmpty() ? name
            : (result.role == QLatin1String("admin") ? QStringLiteral("Admin (Owner)") : QStringLiteral("Cashier %1").arg(result.id));
    } catch (const DbError& error) {
        qCWarning(lcAuth) << "Sign-in failed:" << error.message();
        result.ok = false;
        result.error = kDbDown;
    }
    return result;
}

void AuthService::finishSignIn(const Attempt& attempt) {
    setBusy(false);
    if (!attempt.ok) {
        setErrorText(attempt.error);
        return;
    }
    ++m_sessionGeneration;
    m_userId = attempt.id;
    m_displayName = attempt.displayName;
    m_role = attempt.role;
    m_passwordHash = attempt.passwordHash;
    setErrorText({});
    m_sessionTimer.start();
    emit sessionChanged();
}

void AuthService::signOut() {
    endSession({});
}

void AuthService::endSession(const QString& notice) {
    if (!signedIn()) return;
    ++m_sessionGeneration;
    m_sessionTimer.stop();
    m_userId = 0;
    m_displayName.clear();
    m_role.clear();
    m_passwordHash.clear();
    setErrorText({});
    setNoticeText(notice);
    emit sessionChanged();
    refreshCashierTiles();
}

void AuthService::checkSession() {
    if (!signedIn() || m_checkingSession) return;
    m_checkingSession = true;
    const qulonglong id = m_userId;
    const quint64 generation = m_sessionGeneration;

    QtConcurrent::run([id]() -> std::pair<bool, Row> {
        try {
            return {true, Db::forThisThread().queryOne(
                QStringLiteral("SELECT role, is_active, password_hash FROM users WHERE id = ? LIMIT 1"), {id})};
        } catch (const DbError& error) {
            qCWarning(lcAuth) << "Session check could not reach the database:" << error.message();
            return {false, Row{}};
        }
    }).then(this, [this, generation](const std::pair<bool, Row>& result) {
        m_checkingSession = false;
        if (generation != m_sessionGeneration || !signedIn()) return; // signed out meanwhile
        if (!result.first) return; // database briefly unreachable: keep the session, check again later
        const Row& row = result.second;
        const bool stillValid = !row.isEmpty()
            && row.value(QStringLiteral("is_active")).toLongLong() == 1
            && row.value(QStringLiteral("role")).toString() == m_role
            && row.value(QStringLiteral("password_hash")).toString() == m_passwordHash;
        if (!stillValid) {
            endSession(QStringLiteral("You were signed out because this account was disabled, removed, or its password was changed."));
        }
    });
}

} // namespace amaya
