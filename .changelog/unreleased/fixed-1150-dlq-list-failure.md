- **`tps mail check` reports a `dlq/` directory-read failure during re-drive and continues.**
  One diagnostic line names the failure, the `new/` promotion and `cur/` lease
  sweep still run, and the check returns the messages it delivered. That check
  runs no automatic GC; a later check attempts it when it reaches the GC stage
  with a successful re-drive listing and no promotion that throws.
