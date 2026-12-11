#pragma once

#include <QHash>
#include <QList>
#include <QString>
#include <QVariant>

#include <initializer_list>
#include <stdexcept>

struct st_mysql;

namespace amaya {

// A database failure. message() is safe to log; it is not meant to be shown to cashiers.
class DbError : public std::runtime_error {
public:
    DbError(int code, const QString& message);
    int code() const { return m_code; }
    QString message() const { return QString::fromUtf8(what()); }
    // A foreign key blocked a delete or update (MariaDB 1451 / 1452).
    bool isForeignKey() const { return m_code == 1451 || m_code == 1452; }
    bool isDuplicate() const { return m_code == 1062; }

private:
    int m_code;
};

using Row = QHash<QString, QVariant>;
using Rows = QList<Row>;

// One MariaDB connection per thread (MariaDB connections must not be shared between threads).
// Every statement is a server-side prepared statement, so parameter values are never pasted
// into SQL text. Each connection starts with the same time_zone (+08:00) and strict sql_mode
// the Node API sets, so both apps read and write data the same way.
//
// Column values come back as: integers -> qlonglong / qulonglong, FLOAT/DOUBLE -> double,
// DECIMAL -> QString (exact, so money never picks up floating-point error), dates and text ->
// QString, binary columns -> QByteArray, SQL NULL -> a null QVariant.
class Db {
public:
    static Db& forThisThread();

    Rows query(const QString& sql, std::initializer_list<QVariant> params = {});
    Rows query(const QString& sql, const QVariantList& params);
    // First row, or an empty Row when there is none.
    Row queryOne(const QString& sql, std::initializer_list<QVariant> params = {});
    // Runs INSERT/UPDATE/DELETE and returns the number of affected rows.
    quint64 execute(const QString& sql, std::initializer_list<QVariant> params = {});
    quint64 execute(const QString& sql, const QVariantList& params);
    quint64 lastInsertId() const { return m_lastInsertId; }

    void begin();
    void commit();
    void rollback();
    bool inTransaction() const { return m_inTransaction; }

    // Connects (if needed) and pings the server. Throws DbError when it is unreachable.
    void ensureConnected();

    ~Db();
    Db(const Db&) = delete;
    Db& operator=(const Db&) = delete;

private:
    Db() = default;
    void connect();
    void disconnect();
    Rows run(const QString& sql, const QVariantList& params, quint64* affected);
    [[noreturn]] void fail(const QString& context);

    st_mysql* m_conn = nullptr;
    quint64 m_lastInsertId = 0;
    bool m_inTransaction = false;
};

// Rolls back automatically unless commit() was called. Use for any multi-statement change.
class Transaction {
public:
    explicit Transaction(Db& db) : m_db(db) { m_db.begin(); }
    ~Transaction() {
        if (!m_done) {
            try { m_db.rollback(); } catch (...) {}
        }
    }
    void commit() { m_db.commit(); m_done = true; }
    Transaction(const Transaction&) = delete;
    Transaction& operator=(const Transaction&) = delete;

private:
    Db& m_db;
    bool m_done = false;
};

// Call once at startup and once at exit (wraps mysql_library_init / mysql_library_end).
void initDatabaseLibrary();
void shutdownDatabaseLibrary();

} // namespace amaya
