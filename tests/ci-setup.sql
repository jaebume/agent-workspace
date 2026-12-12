-- Disposable CI server only. The service port is published to the runner loopback.
CREATE DATABASE agent_workspace_contract CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE DATABASE agent_workspace_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE DATABASE agent_workspace_restore_ci CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'aw_migrate'@'%' IDENTIFIED BY 'aw-ci-migrate';
CREATE USER 'aw_app'@'%' IDENTIFIED BY 'aw-ci-app';
CREATE USER 'aw_backup'@'%' IDENTIFIED BY 'aw-ci-backup';
GRANT CREATE, ALTER, DROP, INDEX, REFERENCES, SELECT, INSERT, UPDATE, DELETE ON `agent\_workspace\_contract`.* TO 'aw_migrate'@'%';
GRANT CREATE, ALTER, DROP, INDEX, REFERENCES, SELECT, INSERT, UPDATE, DELETE ON `agent\_workspace\_test`.* TO 'aw_migrate'@'%';
GRANT CREATE, ALTER, DROP, INDEX, REFERENCES, SELECT, INSERT, UPDATE, DELETE ON `agent\_workspace\_restore\_ci`.* TO 'aw_migrate'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE ON `agent\_workspace\_contract`.* TO 'aw_app'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE ON `agent\_workspace\_test`.* TO 'aw_app'@'%';
GRANT SELECT, SHOW VIEW, TRIGGER, LOCK TABLES ON `agent\_workspace\_test`.* TO 'aw_backup'@'%';
