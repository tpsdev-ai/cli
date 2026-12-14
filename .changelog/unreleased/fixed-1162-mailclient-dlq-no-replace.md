- **MailClient publishes a rejected record into `dlq/` without replacing an entry there.**
  Both paths choose a name with no record or `.reason` file, create the reason
  exclusively, link the record in, and remove the source only after both
  succeed; a failed mailbox-lock acquisition leaves the source in place. When
  the source directory and `dlq/` are one directory, the record keeps its name
  and its reason file; when a later step fails, removing the reason this call
  created is attempted, best-effort.
