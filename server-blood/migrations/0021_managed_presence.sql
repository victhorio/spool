-- Poll validation already requires every running managed session to be in the
-- managed list. Registration only adds to that list. Avoid a second, quadratic
-- membership check on each presence update.
ALTER TABLE machine_presence DROP CONSTRAINT machine_presence_check1;
