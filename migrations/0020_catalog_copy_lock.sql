CREATE TABLE catalog_copy_lock (
  id TINYINT UNSIGNED NOT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB;
INSERT INTO catalog_copy_lock (id) VALUES (1);
