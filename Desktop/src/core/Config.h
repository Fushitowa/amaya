#pragma once

#include <QString>

namespace amaya {

struct DbConfig {
    QString host = QStringLiteral("127.0.0.1");
    int port = 3306;
    QString user = QStringLiteral("root");
    QString password;
    QString database = QStringLiteral("amaya");
};

// Where the database settings come from, in order:
//   1. the file named by the AMAYA_ENV_FILE environment variable
//   2. amaya.env next to amaya.exe (for an installed copy)
//   3. api/.env in a parent folder (while developing inside the repo, so both apps share one file)
// The file uses the same KEY=value lines as the API's .env (DB_HOST, DB_PORT, DB_USER,
// DB_PASSWORD, DB_NAME). Missing keys keep the same defaults the API uses.
class Config {
public:
    static const Config& instance();

    const DbConfig& db() const { return m_db; }
    // The file the settings were read from, or empty when only defaults are in use.
    const QString& sourceFile() const { return m_sourceFile; }

private:
    Config();
    DbConfig m_db;
    QString m_sourceFile;
};

} // namespace amaya
