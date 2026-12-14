- **MailClient publishes a rejected record into `dlq/` without replacing an entry already there.**
  Both paths choose a name with no record or `.reason` file, create the reason
  exclusively, link the record in, and remove the source only after both
  succeed; a busy mailbox lock leaves the record for a later pass.
