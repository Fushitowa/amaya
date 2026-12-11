#include "Database.h"
#include "Config.h"

#include <mysql.h>
#include <errmsg.h>

#include <algorithm>
#include <cstring>
#include <memory>
#include <vector>

namespace amaya {
namespace {

// Same strict mode the API sets on every pooled connection (api/src/database.js).
constexpr const char* kSessionSetup =
    "SET time_zone = '+08:00', sql_mode = "
    "'STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'";

struct StmtCloser {
    void operator()(MYSQL_STMT* stmt) const { if (stmt) mysql_stmt_close(stmt); }
};
struct ResultFreer {
    void operator()(MYSQL_RES* res) const { if (res) mysql_free_result(res); }
};

bool isConnectionLost(unsigned int code) {
    return code == CR_SERVER_GONE_ERROR || code == CR_SERVER_LOST || code == 4031 /* idle timeout */;
}

QVariant convertColumn(const MYSQL_FIELD& field, const char* data, unsigned long length) {
    const bool isUnsigned = (field.flags & UNSIGNED_FLAG) != 0;
    switch (field.type) {
    case MYSQL_TYPE_TINY:
    case MYSQL_TYPE_SHORT:
    case MYSQL_TYPE_INT24:
    case MYSQL_TYPE_LONG:
    case MYSQL_TYPE_LONGLONG:
    case MYSQL_TYPE_YEAR: {
        const QByteArray text(data, static_cast<qsizetype>(length));
        if (isUnsigned) return QVariant::fromValue(text.toULongLong());
        return QVariant::fromValue(text.toLongLong());
    }
    case MYSQL_TYPE_FLOAT:
    case MYSQL_TYPE_DOUBLE:
        return QByteArray(data, static_cast<qsizetype>(length)).toDouble();
    case MYSQL_TYPE_BIT:
        return QByteArray(data, static_cast<qsizetype>(length));
    case MYSQL_TYPE_TINY_BLOB:
    case MYSQL_TYPE_MEDIUM_BLOB:
    case MYSQL_TYPE_LONG_BLOB:
    case MYSQL_TYPE_BLOB:
    case MYSQL_TYPE_STRING:
    case MYSQL_TYPE_VAR_STRING:
        if (field.charsetnr == 63) return QByteArray(data, static_cast<qsizetype>(length)); // binary
        return QString::fromUtf8(data, static_cast<qsizetype>(length));
    default:
        // DECIMAL, dates, times, ENUM, SET, JSON...: exact text.
        return QString::fromUtf8(data, static_cast<qsizetype>(length));
    }
}

} // namespace

DbError::DbError(int code, const QString& message)
    : std::runtime_error(message.toStdString()), m_code(code) {}

void initDatabaseLibrary() { mysql_library_init(0, nullptr, nullptr); }
void shutdownDatabaseLibrary() { mysql_library_end(); }

Db& Db::forThisThread() {
    thread_local Db db;
    return db;
}

Db::~Db() {
    disconnect();
    mysql_thread_end();
}

void Db::disconnect() {
    if (m_conn) {
        mysql_close(m_conn);
        m_conn = nullptr;
    }
    m_inTransaction = false;
}

[[noreturn]] void Db::fail(const QString& context) {
    const int code = m_conn ? static_cast<int>(mysql_errno(m_conn)) : 0;
    const QString detail = m_conn ? QString::fromUtf8(mysql_error(m_conn)) : QStringLiteral("no connection");
    throw DbError(code, context + QStringLiteral(": ") + detail);
}

void Db::connect() {
    disconnect();
    const DbConfig& cfg = Config::instance().db();
    m_conn = mysql_init(nullptr);
    if (!m_conn) throw DbError(0, QStringLiteral("Out of memory starting the database client."));

    const unsigned int connectTimeout = 5;
    const unsigned int ioTimeout = 30;
    mysql_optionsv(m_conn, MYSQL_SET_CHARSET_NAME, "utf8mb4");
    mysql_optionsv(m_conn, MYSQL_OPT_CONNECT_TIMEOUT, &connectTimeout);
    mysql_optionsv(m_conn, MYSQL_OPT_READ_TIMEOUT, &ioTimeout);
    mysql_optionsv(m_conn, MYSQL_OPT_WRITE_TIMEOUT, &ioTimeout);

    const QByteArray host = cfg.host.toUtf8();
    const QByteArray user = cfg.user.toUtf8();
    const QByteArray password = cfg.password.toUtf8();
    const QByteArray database = cfg.database.toUtf8();
    if (!mysql_real_connect(m_conn, host.constData(), user.constData(), password.constData(),
                            database.constData(), static_cast<unsigned int>(cfg.port), nullptr, 0)) {
        const int code = static_cast<int>(mysql_errno(m_conn));
        const QString detail = QString::fromUtf8(mysql_error(m_conn));
        disconnect();
        throw DbError(code, QStringLiteral("Could not connect to the database: ") + detail);
    }
    if (mysql_query(m_conn, kSessionSetup) != 0) fail(QStringLiteral("Setting up the session"));
}

void Db::ensureConnected() {
    if (!m_conn) {
        connect();
        return;
    }
    if (mysql_ping(m_conn) != 0) {
        if (m_inTransaction) fail(QStringLiteral("Lost the database connection during a transaction"));
        connect();
    }
}

Rows Db::query(const QString& sql, std::initializer_list<QVariant> params) {
    return run(sql, QVariantList(params), nullptr);
}

Rows Db::query(const QString& sql, const QVariantList& params) {
    return run(sql, params, nullptr);
}

Row Db::queryOne(const QString& sql, std::initializer_list<QVariant> params) {
    Rows rows = run(sql, QVariantList(params), nullptr);
    return rows.isEmpty() ? Row{} : rows.first();
}

quint64 Db::execute(const QString& sql, std::initializer_list<QVariant> params) {
    quint64 affected = 0;
    run(sql, QVariantList(params), &affected);
    return affected;
}

quint64 Db::execute(const QString& sql, const QVariantList& params) {
    quint64 affected = 0;
    run(sql, params, &affected);
    return affected;
}

void Db::begin() {
    ensureConnected();
    if (mysql_query(m_conn, "START TRANSACTION") != 0) fail(QStringLiteral("Starting a transaction"));
    m_inTransaction = true;
}

void Db::commit() {
    if (!m_conn) throw DbError(0, QStringLiteral("Commit without a connection"));
    if (mysql_query(m_conn, "COMMIT") != 0) fail(QStringLiteral("Committing"));
    m_inTransaction = false;
}

void Db::rollback() {
    if (!m_conn) { m_inTransaction = false; return; }
    const int rc = mysql_query(m_conn, "ROLLBACK");
    m_inTransaction = false;
    if (rc != 0) fail(QStringLiteral("Rolling back"));
}

Rows Db::run(const QString& sql, const QVariantList& params, quint64* affected) {
    if (!m_conn) connect();
    const QByteArray sqlText = sql.toUtf8();

    std::unique_ptr<MYSQL_STMT, StmtCloser> stmt(mysql_stmt_init(m_conn));
    if (!stmt) fail(QStringLiteral("Creating a statement"));

    if (mysql_stmt_prepare(stmt.get(), sqlText.constData(), static_cast<unsigned long>(sqlText.size())) != 0) {
        const unsigned int code = mysql_stmt_errno(stmt.get());
        if (isConnectionLost(code) && !m_inTransaction) {
            // The server dropped an idle connection: reconnect once and try again.
            stmt.reset();
            connect();
            return run(sql, params, affected);
        }
        throw DbError(static_cast<int>(code), QStringLiteral("Preparing SQL: ") + QString::fromUtf8(mysql_stmt_error(stmt.get())));
    }

    const unsigned long expected = mysql_stmt_param_count(stmt.get());
    if (expected != static_cast<unsigned long>(params.size()))
        throw DbError(0, QStringLiteral("SQL expects %1 values but %2 were given").arg(expected).arg(params.size()));

    // Parameter storage must stay alive until execute; reserve so nothing moves.
    std::vector<MYSQL_BIND> binds(params.size());
    std::vector<QByteArray> texts;
    std::vector<long long> ints;
    std::vector<unsigned long long> uints;
    std::vector<double> doubles;
    std::vector<unsigned long> lengths(params.size());
    texts.reserve(params.size());
    ints.reserve(params.size());
    uints.reserve(params.size());
    doubles.reserve(params.size());

    for (qsizetype i = 0; i < params.size(); ++i) {
        const QVariant& value = params[i];
        MYSQL_BIND& b = binds[static_cast<std::size_t>(i)];
        std::memset(&b, 0, sizeof(b));
        const int typeId = value.metaType().id();
        if (!value.isValid() || value.isNull()) {
            b.buffer_type = MYSQL_TYPE_NULL;
        } else if (typeId == QMetaType::Bool || typeId == QMetaType::Int || typeId == QMetaType::LongLong ||
                   typeId == QMetaType::Short || typeId == QMetaType::Long || typeId == QMetaType::SChar) {
            ints.push_back(value.toLongLong());
            b.buffer_type = MYSQL_TYPE_LONGLONG;
            b.buffer = &ints.back();
        } else if (typeId == QMetaType::UInt || typeId == QMetaType::ULongLong || typeId == QMetaType::UShort ||
                   typeId == QMetaType::ULong || typeId == QMetaType::UChar) {
            uints.push_back(value.toULongLong());
            b.buffer_type = MYSQL_TYPE_LONGLONG;
            b.buffer = &uints.back();
            b.is_unsigned = 1;
        } else if (typeId == QMetaType::Double || typeId == QMetaType::Float) {
            doubles.push_back(value.toDouble());
            b.buffer_type = MYSQL_TYPE_DOUBLE;
            b.buffer = &doubles.back();
        } else if (typeId == QMetaType::QByteArray) {
            texts.push_back(value.toByteArray());
            b.buffer_type = MYSQL_TYPE_BLOB;
            b.buffer = const_cast<char*>(texts.back().constData());
            lengths[static_cast<std::size_t>(i)] = static_cast<unsigned long>(texts.back().size());
            b.buffer_length = lengths[static_cast<std::size_t>(i)];
            b.length = &lengths[static_cast<std::size_t>(i)];
        } else {
            texts.push_back(value.toString().toUtf8());
            b.buffer_type = MYSQL_TYPE_STRING;
            b.buffer = const_cast<char*>(texts.back().constData());
            lengths[static_cast<std::size_t>(i)] = static_cast<unsigned long>(texts.back().size());
            b.buffer_length = lengths[static_cast<std::size_t>(i)];
            b.length = &lengths[static_cast<std::size_t>(i)];
        }
    }
    if (!binds.empty() && mysql_stmt_bind_param(stmt.get(), binds.data()) != 0)
        throw DbError(static_cast<int>(mysql_stmt_errno(stmt.get())), QString::fromUtf8(mysql_stmt_error(stmt.get())));

    if (mysql_stmt_execute(stmt.get()) != 0) {
        const unsigned int code = mysql_stmt_errno(stmt.get());
        throw DbError(static_cast<int>(code), QStringLiteral("Running SQL: ") + QString::fromUtf8(mysql_stmt_error(stmt.get())));
    }

    std::unique_ptr<MYSQL_RES, ResultFreer> meta(mysql_stmt_result_metadata(stmt.get()));
    if (!meta) {
        if (mysql_stmt_field_count(stmt.get()) != 0) fail(QStringLiteral("Reading result columns"));
        if (affected) *affected = mysql_stmt_affected_rows(stmt.get());
        m_lastInsertId = mysql_stmt_insert_id(stmt.get());
        return {};
    }

    const my_bool updateMaxLength = 1;
    mysql_stmt_attr_set(stmt.get(), STMT_ATTR_UPDATE_MAX_LENGTH, &updateMaxLength);
    if (mysql_stmt_store_result(stmt.get()) != 0)
        throw DbError(static_cast<int>(mysql_stmt_errno(stmt.get())), QString::fromUtf8(mysql_stmt_error(stmt.get())));

    const unsigned int columnCount = mysql_num_fields(meta.get());
    const MYSQL_FIELD* fields = mysql_fetch_fields(meta.get());

    std::vector<MYSQL_BIND> out(columnCount);
    std::vector<std::vector<char>> buffers(columnCount);
    std::vector<unsigned long> outLengths(columnCount, 0);
    std::vector<my_bool> outNull(columnCount, 0);
    std::vector<my_bool> outError(columnCount, 0);
    for (unsigned int c = 0; c < columnCount; ++c) {
        // Everything is fetched as text; max_length covers strings, 64 covers any number/date.
        const unsigned long size = std::max<unsigned long>(fields[c].max_length, 64) + 1;
        buffers[c].resize(size);
        std::memset(&out[c], 0, sizeof(MYSQL_BIND));
        out[c].buffer_type = MYSQL_TYPE_STRING;
        out[c].buffer = buffers[c].data();
        out[c].buffer_length = size;
        out[c].length = &outLengths[c];
        out[c].is_null = &outNull[c];
        out[c].error = &outError[c];
    }
    if (mysql_stmt_bind_result(stmt.get(), out.data()) != 0)
        throw DbError(static_cast<int>(mysql_stmt_errno(stmt.get())), QString::fromUtf8(mysql_stmt_error(stmt.get())));

    Rows rows;
    rows.reserve(static_cast<qsizetype>(mysql_stmt_num_rows(stmt.get())));
    while (true) {
        const int rc = mysql_stmt_fetch(stmt.get());
        if (rc == MYSQL_NO_DATA) break;
        if (rc == 1) throw DbError(static_cast<int>(mysql_stmt_errno(stmt.get())), QString::fromUtf8(mysql_stmt_error(stmt.get())));
        Row row;
        row.reserve(columnCount);
        for (unsigned int c = 0; c < columnCount; ++c) {
            const QString name = QString::fromUtf8(fields[c].name);
            if (outNull[c]) {
                row.insert(name, QVariant());
                continue;
            }
            if (outLengths[c] >= out[c].buffer_length) {
                // Value was bigger than the buffer: fetch this column again at full size.
                std::vector<char> big(outLengths[c] + 1);
                MYSQL_BIND again;
                std::memset(&again, 0, sizeof(again));
                unsigned long againLength = 0;
                again.buffer_type = MYSQL_TYPE_STRING;
                again.buffer = big.data();
                again.buffer_length = static_cast<unsigned long>(big.size());
                again.length = &againLength;
                if (mysql_stmt_fetch_column(stmt.get(), &again, c, 0) != 0)
                    throw DbError(static_cast<int>(mysql_stmt_errno(stmt.get())), QString::fromUtf8(mysql_stmt_error(stmt.get())));
                row.insert(name, convertColumn(fields[c], big.data(), againLength));
            } else {
                row.insert(name, convertColumn(fields[c], buffers[c].data(), outLengths[c]));
            }
        }
        rows.append(std::move(row));
    }
    if (affected) *affected = static_cast<quint64>(rows.size());
    return rows;
}

} // namespace amaya
