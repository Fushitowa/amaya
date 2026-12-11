#include "Config.h"

#include <QCoreApplication>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QHash>
#include <QTextStream>

namespace amaya {
namespace {

QString findEnvFile() {
    const QString fromEnv = qEnvironmentVariable("AMAYA_ENV_FILE");
    if (!fromEnv.isEmpty() && QFileInfo::exists(fromEnv)) return fromEnv;

    const QDir exeDir(QCoreApplication::applicationDirPath());
    const QString beside = exeDir.filePath(QStringLiteral("amaya.env"));
    if (QFileInfo::exists(beside)) return beside;

    QDir dir = exeDir;
    for (int depth = 0; depth < 8; ++depth) {
        const QString candidate = dir.filePath(QStringLiteral("api/.env"));
        if (QFileInfo::exists(candidate)) return candidate;
        if (!dir.cdUp()) break;
    }
    return {};
}

QHash<QString, QString> parseEnv(const QString& path) {
    QHash<QString, QString> values;
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly | QIODevice::Text)) return values;
    QTextStream in(&file);
    in.setEncoding(QStringConverter::Utf8);
    while (!in.atEnd()) {
        QString line = in.readLine().trimmed();
        if (line.isEmpty() || line.startsWith(u'#')) continue;
        if (line.startsWith(QStringLiteral("export "))) line = line.mid(7).trimmed();
        const qsizetype eq = line.indexOf(u'=');
        if (eq <= 0) continue;
        const QString key = line.left(eq).trimmed();
        QString value = line.mid(eq + 1).trimmed();
        if (value.size() >= 2 && ((value.startsWith(u'"') && value.endsWith(u'"')) || (value.startsWith(u'\'') && value.endsWith(u'\'')))) {
            value = value.mid(1, value.size() - 2);
        } else {
            const qsizetype hash = value.indexOf(QStringLiteral(" #"));
            if (hash >= 0) value = value.left(hash).trimmed();
        }
        values.insert(key, value);
    }
    return values;
}

} // namespace

const Config& Config::instance() {
    static const Config config;
    return config;
}

Config::Config() {
    m_sourceFile = findEnvFile();
    if (m_sourceFile.isEmpty()) return;
    const auto env = parseEnv(m_sourceFile);
    if (env.contains(QStringLiteral("DB_HOST")) && !env.value(QStringLiteral("DB_HOST")).isEmpty()) m_db.host = env.value(QStringLiteral("DB_HOST"));
    bool ok = false;
    const int port = env.value(QStringLiteral("DB_PORT")).toInt(&ok);
    if (ok && port > 0 && port < 65536) m_db.port = port;
    if (!env.value(QStringLiteral("DB_USER")).isEmpty()) m_db.user = env.value(QStringLiteral("DB_USER"));
    m_db.password = env.value(QStringLiteral("DB_PASSWORD"));
    if (!env.value(QStringLiteral("DB_NAME")).isEmpty()) m_db.database = env.value(QStringLiteral("DB_NAME"));
}

} // namespace amaya
