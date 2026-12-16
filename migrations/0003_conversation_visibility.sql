-- NULL means visible. A new message beyond this sequence resurfaces the thread.
ALTER TABLE conversation_members ADD COLUMN hidden_through_seq INTEGER;
