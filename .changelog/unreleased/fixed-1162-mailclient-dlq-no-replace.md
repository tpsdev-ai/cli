- **MailClient publishes a rejected record into `dlq/` without replacing an entry there.**
  When the source and `dlq/` are different directories, the reason file is
  created with an exclusive open and the record is hard-linked in, so neither
  replaces an existing file. A failed mailbox-lock acquisition leaves the source
  in place. When the source and `dlq/` are different directories, a record name
  longer than 210 bytes is published under a fresh name. When the source
  directory and `dlq/` are one directory, the record
  stays in place. When the link or the source
  unlink fails, removal of what this call created is attempted, best effort.
