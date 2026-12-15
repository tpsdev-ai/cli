- **`tps mail check` reports a `dlq/` directory-read failure during re-drive and continues.**
  One diagnostic line names the failure, the `new/` promotion and `cur/` lease
  sweep still run, and the check returns the messages it delivered. That check
  runs no automatic GC; a later check whose re-drive listing succeeds and whose
  promotions do not throw runs it.
