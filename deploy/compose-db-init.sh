#!/usr/bin/env bash
(
set -euo pipefail

for password in "$AW_DB_MIGRATE_PASSWORD" "$AW_DB_APP_PASSWORD" "$AW_DB_BACKUP_PASSWORD"; do
  if [[ ! "$password" =~ ^Aw9![a-f0-9]{64}$ ]]; then
    echo 'Invalid workspace database password format' >&2
    exit 1
  fi
done

MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb --protocol=socket --user=root <<SQL
CREATE DATABASE agent_workspace CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'aw_migrate'@'%' IDENTIFIED BY '${AW_DB_MIGRATE_PASSWORD}';
CREATE USER 'aw_app'@'%' IDENTIFIED BY '${AW_DB_APP_PASSWORD}';
CREATE USER 'aw_backup'@'%' IDENTIFIED BY '${AW_DB_BACKUP_PASSWORD}';
GRANT CREATE, ALTER, DROP, INDEX, REFERENCES, SELECT, INSERT, UPDATE, DELETE ON \`agent\\_workspace\`.* TO 'aw_migrate'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE ON \`agent\\_workspace\`.* TO 'aw_app'@'%';
GRANT SELECT, SHOW VIEW, TRIGGER, LOCK TABLES ON \`agent\\_workspace\`.* TO 'aw_backup'@'%';
SQL
)
