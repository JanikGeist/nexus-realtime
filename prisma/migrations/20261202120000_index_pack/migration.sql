-- The user cleanup updates and deletes by rooms.created_by and
-- messages.sender_id; without an index each one scans the table and locks
-- every scanned row inside the cleanup transaction. rooms.created_by also
-- serves the createdBy branch of the room list's OR. Secondary index builds
-- run in place without blocking reads or writes.
ALTER TABLE `rooms` ADD INDEX `rooms_created_by_idx`(`created_by`);

ALTER TABLE `messages` ADD INDEX `messages_sender_id_idx`(`sender_id`);
