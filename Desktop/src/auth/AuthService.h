#pragma once

#include <QDateTime>
#include <QObject>
#include <QQueue>
#include <QTimer>
#include <QVariantList>
#include <QtQml/qqmlregistration.h>

namespace amaya {

// Sign-in and the signed-in session, exposed to QML as the `Auth` singleton.
//
// The rules are a port of api/src/routes/auth.js so both apps behave the same:
//   - "staff" + a picked cashier tile checks only that cashier's password.
//   - "staff" without a tile tries every active cashier (cashier passwords are unique).
//   - "admin" checks the active owner account.
//   - any other name matches a username or display name.
//   - an unknown account still runs one bcrypt check against a dummy hash, so a wrong
//     name takes as long as a wrong password and reveals nothing.
// While signed in, the account is re-checked every 30 seconds. Disabling it, deleting it or
// changing its password (from the web portal or this app) signs it out here too.
class AuthService : public QObject {
    Q_OBJECT
    QML_NAMED_ELEMENT(Auth)
    QML_SINGLETON

    Q_PROPERTY(bool busy READ busy NOTIFY busyChanged)
    Q_PROPERTY(QString errorText READ errorText NOTIFY errorTextChanged)
    Q_PROPERTY(QString noticeText READ noticeText NOTIFY noticeTextChanged)
    Q_PROPERTY(QVariantList cashierTiles READ cashierTiles NOTIFY cashierTilesChanged)
    Q_PROPERTY(bool signedIn READ signedIn NOTIFY sessionChanged)
    Q_PROPERTY(qulonglong userId READ userId NOTIFY sessionChanged)
    Q_PROPERTY(QString displayName READ displayName NOTIFY sessionChanged)
    Q_PROPERTY(QString role READ role NOTIFY sessionChanged)

public:
    explicit AuthService(QObject* parent = nullptr);

    bool busy() const { return m_busy; }
    QString errorText() const { return m_errorText; }
    QString noticeText() const { return m_noticeText; }
    QVariantList cashierTiles() const { return m_cashierTiles; }
    bool signedIn() const { return m_userId != 0; }
    qulonglong userId() const { return m_userId; }
    QString displayName() const { return m_displayName; }
    QString role() const { return m_role; }

    Q_INVOKABLE void refreshCashierTiles();
    Q_INVOKABLE void signIn(const QString& username, const QString& password);
    Q_INVOKABLE void signInCashier(qulonglong cashierId, const QString& password);
    Q_INVOKABLE void signOut();
    Q_INVOKABLE void clearMessages();

signals:
    void busyChanged();
    void errorTextChanged();
    void noticeTextChanged();
    void cashierTilesChanged();
    void sessionChanged();

private:
    struct Attempt {
        bool ok = false;
        QString error;
        qulonglong id = 0;
        QString displayName;
        QString role;
        QString passwordHash;
    };

    void startSignIn(const QString& username, const QString& password, qulonglong cashierId);
    void finishSignIn(const Attempt& attempt);
    bool takeRateLimitSlot();
    void checkSession();
    void endSession(const QString& notice);
    void setBusy(bool busy);
    void setErrorText(const QString& text);
    void setNoticeText(const QString& text);

    static Attempt authenticate(const QString& username, const QString& password, qulonglong cashierId);

    bool m_busy = false;
    QString m_errorText;
    QString m_noticeText;
    QVariantList m_cashierTiles;

    qulonglong m_userId = 0;
    QString m_displayName;
    QString m_role;
    QString m_passwordHash; // what the account's hash was at sign-in, to notice a password change

    QQueue<QDateTime> m_attempts;
    QTimer m_sessionTimer;
    bool m_checkingSession = false;
    quint64 m_sessionGeneration = 0;
};

} // namespace amaya
