- **MailClient publishes a rejected record into `dlq/` without replacing an entry there.**
  The reason file is created with an exclusive open and the record is
  hard-linked in, so neither replaces an existing file; a failed mailbox-lock
  acquisition leaves the source in place. When the source directory and `dlq/`
  are one directory, the record stays in place. When the link or the source
  unlink fails, removal of what this call created is attempted, best effort.
